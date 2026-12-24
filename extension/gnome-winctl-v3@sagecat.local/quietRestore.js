// Quiet restoration: while a session manager holds a lease, windows that a
// restore opens or stages are veiled (transparent and input-transparent) until
// their placement settles, and restoration cannot take the user's keyboard
// focus or active workspace. Mutter 46 does not apply monitor moves or maximize
// to windows hidden on inactive workspaces, so staging still happens on the
// active workspace; the veil only keeps it out of sight. Every compositor
// dependency is injected so the policy runs without GNOME Shell.

export const MAX_LEASE_MS = 600 * 1000;
// A matching window born this soon after the user's own key, button or touch
// input is treated as the user's window and never veiled.
export const USER_INPUT_GRACE_MS = 3000;
// An unclaimed newborn window is revealed after this long even during a lease.
export const DEFAULT_HOLD_MS = 90 * 1000;
// A placement that never settles cannot keep its window veiled longer.
export const CLAIM_LIMIT_MS = 120 * 1000;
export const TICK_MS = 250;
// Bursts of activations from restored windows are reverted; an application
// that keeps activating is left alone until the minute's count drops again.
export const MAX_WORKSPACE_REVERTS = 30;
export const WORKSPACE_REVERT_WINDOW_MS = 60 * 1000;

function normalizeAppId(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return normalized.endsWith('.desktop') ? normalized.slice(0, -8) : normalized;
}

// Milliseconds from an earlier 32-bit server timestamp, or Infinity.
function serverAge(now, then) {
    if (!then)
        return Infinity;
    const age = (now - then) >>> 0;
    return age < 0x80000000 ? age : Infinity;
}

export function parseLease(seconds, options) {
    const lease = Number(seconds);
    if (!Number.isFinite(lease) || lease < 0)
        throw new Error('lease seconds must be a non-negative number');
    const appIds = options?.app_ids ?? [];
    if (!Array.isArray(appIds) || appIds.some(item => typeof item !== 'string'))
        throw new Error('app_ids must be a list of strings');
    const hold = options?.hold_seconds ?? DEFAULT_HOLD_MS / 1000;
    if (!Number.isFinite(hold) || hold < 0)
        throw new Error('hold_seconds must be a non-negative number');
    return {
        ms: Math.min(Math.round(lease * 1000), MAX_LEASE_MS),
        appIds: new Set(appIds.map(normalizeAppId).filter(Boolean)),
        holdMs: Math.min(Math.round(hold * 1000), MAX_LEASE_MS),
    };
}

export class QuietRestore {
    // host: {display, workspaceManager, windowManager, stage, workspaceProto,
    //   appIds(window), isCandidate(window), mostRecentWindow(predicate),
    //   eventTime(), serverNow(), actionTime(), isUserInputEvent(event),
    //   isSettled(token), now() (ms), timeout(ms, fn), idle(fn),
    //   removeSource(id), log(message)}
    constructor(host) {
        this._host = host;
        this._leases = new Map();
        this._veils = new Map();
        this._born = new Map();
        // Visible newborn windows of restored applications that appeared while
        // the user worked in another application. Focus that reaches them
        // without user input is returned to the user's window.
        this._unadopted = new Map();
        this._signals = [];
        this._tick = 0;
        this._refocusSource = 0;
        this._revertSource = 0;
        this._jsActivations = 0;
        this._reverting = false;
        this._reverts = 0;
        this._revertTimes = [];
        this._guardPaused = false;
        this._userFocus = null;
        this._revertFocus = null;
        this._userWorkspace = null;
        this._shellInputAt = -Infinity;
        this._wrapped = null;
        this._animationOverride = false;
    }

    get active() {
        return this._leases.size > 0;
    }

    isVeiled(window) {
        return this._veils.has(window);
    }

    status() {
        return {
            active: this.active,
            leases: this._leases.size,
            veiled: this._veils.size,
            workspace_reverts: this._reverts,
        };
    }

    // Begin or renew one lease; seconds 0 ends it. Quiet mode lasts while any
    // lease is current.
    lease(token, seconds, options = {}) {
        if (typeof token !== 'string' || !token || token.length > 128)
            throw new Error('lease token must be a non-empty string');
        const lease = parseLease(seconds, options);
        if (lease.ms === 0) {
            this._leases.delete(token);
        } else {
            const wasActive = this.active;
            this._leases.set(token, {...lease, expires: this._host.now() + lease.ms});
            if (!wasActive) {
                try {
                    this._begin();
                } catch (error) {
                    this._leases.delete(token);
                    this._finish('could not begin');
                    throw error;
                }
            }
        }
        if (!this.active)
            this._finish('lease ended');
        return {token, ...this.status()};
    }

    disable() {
        this._leases.clear();
        this._finish('disabled');
        for (const record of [...this._veils.values()])
            this._unveil(record.window, 'disabled');
        if (this._tick)
            this._host.removeSource(this._tick);
        this._tick = 0;
    }

    // A new window during quiet mode: veil it before its first frame when it
    // belongs to an application the restore is opening.
    windowCreated(window) {
        if (!this.active)
            return;
        const host = this._host;
        const bornAt = host.now();
        const userInput = this._recentUserInput();
        const focused = host.display.focus_window;
        const focusIds = focused ? host.appIds(focused) : [];
        const userFocus = this._userFocus;
        const record = {window, bornAt, signals: [], decided: false};
        const decide = () => {
            if (record.decided || !this.active)
                return;
            if (!host.isCandidate(window))
                return;
            const ids = host.appIds(window);
            if (!ids.some(id => this._appIds().has(id)))
                return;
            record.decided = true;
            if (!userInput)
                this._veil(window, 'born');
            else if (!ids.some(id => focusIds.includes(id)))
                this._leaveUnadopted(window, bornAt, userFocus);
        };
        const stop = () => {
            record.decided = true;
            for (const id of record.signals)
                window.disconnect(id);
            record.signals = [];
            this._born.delete(window);
        };
        for (const signal of ['notify::wm-class', 'notify::gtk-application-id', 'notify::title'])
            record.signals.push(window.connect(signal, decide));
        record.signals.push(window.connect('shown', stop));
        record.signals.push(window.connect('unmanaged', stop));
        this._born.set(window, {stop});
        decide();
    }

    // A placement request owns this window. Staged placements of windows the
    // user is not using are veiled during quiet mode; a veiled window stays
    // veiled until its request settles.
    claim(window, token, {staged = false} = {}) {
        const record = this._veils.get(window);
        if (record) {
            record.token = token;
            record.claimedAt = this._host.now();
            return true;
        }
        if (!this.active || !staged || this._host.display.focus_window === window)
            return false;
        const veil = this._veil(window, 'staged');
        if (!veil)
            return false;
        veil.token = token;
        veil.claimedAt = this._host.now();
        return true;
    }

    _appIds() {
        const ids = new Set();
        for (const lease of this._leases.values()) {
            for (const id of lease.appIds)
                ids.add(id);
        }
        return ids;
    }

    _holdMs() {
        return Math.max(0, ...[...this._leases.values()].map(lease => lease.holdMs));
    }

    _recentUserInput() {
        const host = this._host;
        if (host.eventTime() !== 0)
            return true;
        if (host.now() - this._shellInputAt < USER_INPUT_GRACE_MS)
            return true;
        return serverAge(host.serverNow(), host.display.get_last_user_time()) < USER_INPUT_GRACE_MS;
    }

    _begin() {
        const host = this._host;
        this._reverts = 0;
        this._revertTimes = [];
        this._guardPaused = false;
        this._userFocus = host.display.focus_window ?? null;
        this._userWorkspace = host.workspaceManager.get_active_workspace();
        const connect = (object, signal, callback) => this._signals.push([object, object.connect(signal, callback)]);
        connect(host.display, 'notify::focus-window', () => this._onFocusChanged());
        connect(host.display, 'window-demands-attention', (_display, window) => this._onAttention(window));
        connect(host.display, 'window-marked-urgent', (_display, window) => this._onAttention(window));
        connect(host.workspaceManager, 'active-workspace-changed', () => this._onWorkspaceChanged());
        connect(host.stage, 'captured-event', (_stage, event) => {
            if (host.isUserInputEvent(event))
                this._shellInputAt = host.now();
            return false;
        });
        this._wrapActivations();
        if (!this._tick)
            this._tick = host.timeout(TICK_MS, () => this._onTick());
        host.log(`quiet restore began apps=${[...this._appIds()].join(',')}`);
    }

    _finish(reason) {
        const host = this._host;
        for (const [object, id] of this._signals)
            object.disconnect(id);
        this._signals = [];
        for (const source of [this._refocusSource, this._revertSource])
            if (source)
                host.removeSource(source);
        this._refocusSource = 0;
        this._revertSource = 0;
        this._restoreAnimations();
        this._unwrapActivations();
        for (const {stop} of [...this._born.values()])
            stop();
        for (const window of [...this._unadopted.keys()])
            this._adopt(window);
        // Claimed windows stay veiled until their placement settles or the
        // claim limit; nothing else is left out of sight. The tick stops by
        // itself once nothing is veiled.
        for (const record of [...this._veils.values()]) {
            if (!record.token)
                this._unveil(record.window, reason);
        }
        this._userFocus = null;
        this._userWorkspace = null;
    }

    _onTick() {
        const host = this._host;
        const now = host.now();
        for (const [token, lease] of this._leases) {
            if (now >= lease.expires)
                this._leases.delete(token);
        }
        if (!this.active && this._signals.length)
            this._finish('lease expired');
        const hold = this._holdMs();
        for (const record of [...this._veils.values()]) {
            const {window} = record;
            let reason = null;
            if (!this.active && host.display.focus_window === window) {
                // Without the focus guard a focused window must be visible.
                reason = 'focused';
            } else if (record.token) {
                if (host.isSettled(record.token))
                    reason = 'placement settled';
                else if (now - record.claimedAt >= CLAIM_LIMIT_MS)
                    reason = 'claim limit';
            } else if (!this.active || now - record.veiledAt >= hold) {
                reason = 'unclaimed';
            } else if (!host.isCandidate(window)) {
                reason = 'not a restored window';
            }
            if (reason)
                this._unveil(window, reason);
            else
                this._applyInputVeil(record);
        }
        if (this.active || this._veils.size)
            return true;
        this._tick = 0;
        return false;
    }

    _veil(window, reason) {
        const actor = window.get_compositor_private();
        if (!actor)
            return null;
        const host = this._host;
        const record = {
            window, actor, reason, token: null, claimedAt: 0, veiledAt: host.now(),
            opacity: actor.opacity, reactive: new Map(), signals: [],
        };
        host.windowManager.skipNextEffect(actor);
        actor.opacity = 0;
        // A map, unminimize or size effect can ease the actor back into view.
        record.signals.push([actor, actor.connect('notify::opacity', () => {
            if (this._veils.get(window) === record && actor.opacity !== 0)
                actor.opacity = 0;
        })]);
        record.signals.push([window, window.connect('unmanaged', () => this._forget(window))]);
        this._veils.set(window, record);
        this._applyInputVeil(record);
        if (!this._tick)
            this._tick = host.timeout(TICK_MS, () => this._onTick());
        if (host.display.focus_window === window)
            this._queueRefocus();
        host.log(`veiled window ${window.get_id()} reason=${reason}`);
        return record;
    }

    // Surfaces can be added while veiled; keep every one out of picking.
    _applyInputVeil(record) {
        const visit = actor => {
            if (!record.reactive.has(actor)) {
                record.reactive.set(actor, actor.reactive);
                actor.reactive = false;
            } else if (actor.reactive) {
                actor.reactive = false;
            }
            for (const child of actor.get_children())
                visit(child);
        };
        try {
            visit(record.actor);
        } catch (error) {
            this._host.log(`input veil failed for window ${record.window.get_id()}: ${error.message}`);
        }
    }

    _unveil(window, reason) {
        const record = this._veils.get(window);
        if (!record)
            return;
        const host = this._host;
        this._veils.delete(window);
        for (const [object, id] of record.signals)
            object.disconnect(id);
        for (const [actor, reactive] of record.reactive) {
            try {
                actor.reactive = reactive;
            } catch {
                // A surface destroyed while veiled has nothing to restore.
            }
        }
        try {
            record.actor.opacity = record.opacity || 255;
            // A restored window revealed where the user is working stays
            // below the user's windows; it must not cover them.
            if (reason !== 'user' && window.get_workspace() === host.workspaceManager.get_active_workspace() &&
                host.display.focus_window !== window)
                window.lower();
            host.log(`revealed window ${window.get_id()} reason=${reason}`);
        } catch (error) {
            host.log(`could not reveal a window: ${error.message}`);
        }
    }

    _forget(window) {
        const record = this._veils.get(window);
        if (!record)
            return;
        this._veils.delete(window);
        for (const [object, id] of record.signals) {
            try {
                object.disconnect(id);
            } catch {
                // The actor can already be destroyed.
            }
        }
        if (this._userFocus === window)
            this._userFocus = null;
    }

    _owned(window) {
        return this._veils.has(window);
    }

    _leaveUnadopted(window, bornAt, userFocus) {
        if (this._unadopted.has(window))
            return;
        const unmanaged = window.connect('unmanaged', () => this._adopt(window));
        this._unadopted.set(window, {bornAt, unmanaged});
        // Focus may have reached the window before its application was known.
        if (this._userFocus === window)
            this._userFocus = userFocus;
        if (this._host.display.focus_window === window)
            this._queueRefocus();
        this._host.log(`left window ${window.get_id()} visible without focus: born during user input elsewhere`);
    }

    // An unadopted window keeps that status for the hold period, while the
    // restore can still claim it; the user's own click adopts it at once.
    _unadoptedNow(window) {
        const record = this._unadopted.get(window);
        if (!record)
            return false;
        if (this._host.now() - record.bornAt < this._holdMs())
            return true;
        this._adopt(window);
        return false;
    }

    _adopt(window) {
        const record = this._unadopted.get(window);
        if (!record)
            return;
        this._unadopted.delete(window);
        try {
            window.disconnect(record.unmanaged);
        } catch {
            // An unmanaged window may already have dropped its handlers.
        }
    }

    _onFocusChanged() {
        const host = this._host;
        const focus = host.display.focus_window;
        if (host.eventTime() !== 0) {
            // The user chose this window: reveal it if it was veiled.
            if (focus) {
                this._userFocus = focus;
                this._adopt(focus);
                if (this._veils.has(focus))
                    this._unveil(focus, 'user');
            }
            return;
        }
        // Focus that arrives with a reverted activation is not the user's.
        if (!focus || this._revertSource)
            return;
        if (!this._owned(focus) && !this._unadoptedNow(focus)) {
            this._userFocus = focus;
            return;
        }
        this._queueRefocus();
    }

    _queueRefocus() {
        if (this._refocusSource)
            return;
        this._refocusSource = this._host.idle(() => {
            this._refocusSource = 0;
            this._refocus();
            return false;
        });
    }

    _usable(window) {
        try {
            return Boolean(window && window.get_compositor_private() && window.get_workspace() &&
                !this._owned(window) && !this._unadoptedNow(window) &&
                window.get_workspace() === this._host.workspaceManager.get_active_workspace());
        } catch {
            return false;
        }
    }

    _refocus() {
        const host = this._host;
        const focus = host.display.focus_window;
        if (!focus || (!this._owned(focus) && !this._unadoptedNow(focus)))
            return;
        const time = host.actionTime();
        const target = this._usable(this._userFocus) ? this._userFocus : host.mostRecentWindow(window => this._usable(window));
        if (target) {
            target.focus(time);
            host.log(`returned focus from restored window ${focus.get_id()} to ${target.get_id()}`);
        } else {
            // Keystrokes must never reach a window the user cannot see.
            host.display.unset_input_focus(time);
            host.log(`removed focus from restored window ${focus.get_id()}`);
        }
    }

    _onAttention(window) {
        // "Is ready" notifications for windows still being placed.
        if (this._owned(window)) {
            window.unset_demands_attention();
            this._host.log(`dismissed attention request from restored window ${window.get_id()}`);
        }
    }

    _workspaceExists(workspace) {
        const manager = this._host.workspaceManager;
        try {
            for (let index = 0; workspace && index < manager.get_n_workspaces(); index++) {
                if (manager.get_workspace_by_index(index) === workspace)
                    return true;
            }
        } catch {
            // A failing lookup cannot prove the workspace still exists.
        }
        return false;
    }

    _onWorkspaceChanged() {
        const host = this._host;
        const active = host.workspaceManager.get_active_workspace();
        if (this._reverting || host.eventTime() !== 0 || this._jsActivations > 0 ||
            !this._workspaceExists(this._userWorkspace)) {
            this._userWorkspace = active;
            return;
        }
        if (active === this._userWorkspace || this._revertSource)
            return;
        const now = host.now();
        this._revertTimes = this._revertTimes.filter(at => now - at < WORKSPACE_REVERT_WINDOW_MS);
        if (this._revertTimes.length >= MAX_WORKSPACE_REVERTS) {
            if (!this._guardPaused)
                host.log(`workspace guard paused after ${MAX_WORKSPACE_REVERTS} activation requests within a minute`);
            this._guardPaused = true;
            this._userWorkspace = active;
            return;
        }
        if (this._guardPaused) {
            this._guardPaused = false;
            host.log('workspace guard resumed');
        }
        // An application activated a window elsewhere without user input.
        // Mutter moves focus only after this signal.
        this._reverts += 1;
        this._revertTimes.push(now);
        this._revertFocus = this._userFocus;
        this._suppressAnimations();
        this._revertSource = host.idle(() => {
            this._revertSource = 0;
            this._revertWorkspace();
            return false;
        });
    }

    _revertWorkspace() {
        const host = this._host;
        const workspace = this._userWorkspace;
        const current = host.workspaceManager.get_active_workspace();
        try {
            if (!this._wrapped || !this._workspaceExists(workspace) || current === workspace)
                return;
            const time = host.actionTime();
            const focus = this._revertFocus;
            this._userFocus = focus;
            this._reverting = true;
            let focusable = false;
            try {
                focusable = Boolean(focus?.get_compositor_private()) && focus.get_workspace() === workspace;
            } catch {
                focusable = false;
            }
            if (focusable)
                this._wrapped.activate_with_focus.call(workspace, focus, time);
            else
                this._wrapped.activate.call(workspace, time);
            host.log(`returned to workspace ${workspace.index()} after an activation without user input from ${current.index()}`);
        } catch (error) {
            host.log(`workspace guard could not return: ${error.message}`);
        } finally {
            this._reverting = false;
            this._restoreAnimations();
        }
    }

    _suppressAnimations() {
        const wm = this._host.windowManager;
        if (this._animationOverride || Object.hasOwn(wm, '_shouldAnimate'))
            return;
        wm._shouldAnimate = () => false;
        this._animationOverride = true;
    }

    _restoreAnimations() {
        if (!this._animationOverride)
            return;
        delete this._host.windowManager._shouldAnimate;
        this._animationOverride = false;
    }

    // Shell and extensions activate workspaces in JavaScript on purpose (the
    // overview, notifications, layout tools); only compositor-side requests
    // from applications are reverted.
    _wrapActivations() {
        const proto = this._host.workspaceProto;
        if (this._wrapped)
            return;
        const original = {activate: proto.activate, activate_with_focus: proto.activate_with_focus};
        const guard = this;
        const wrap = name => function (...args) {
            guard._jsActivations += 1;
            try {
                return original[name].apply(this, args);
            } finally {
                guard._jsActivations -= 1;
            }
        };
        const wrappers = {activate: wrap('activate'), activate_with_focus: wrap('activate_with_focus')};
        proto.activate = wrappers.activate;
        proto.activate_with_focus = wrappers.activate_with_focus;
        this._wrapped = {...original, wrappers};
    }

    _unwrapActivations() {
        if (!this._wrapped)
            return;
        const proto = this._host.workspaceProto;
        for (const name of ['activate', 'activate_with_focus']) {
            // Another extension may have wrapped ours; never drop its layer.
            if (proto[name] === this._wrapped.wrappers[name])
                proto[name] = this._wrapped[name];
            else
                this._host.log(`left workspace ${name} wrapper in place under another override`);
        }
        this._wrapped = null;
    }
}
