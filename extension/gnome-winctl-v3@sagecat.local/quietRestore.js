// Restore lease: while a session manager holds one, windows of the listed
// applications do not announce themselves with "is ready" notifications, and a
// new window of an expected application gets its workspace before GNOME shows it
// for the first time. No window is activated, raised or focused: while one waits
// for its first show on the active workspace, focus-new-windows is lent as
// strict. Every compositor dependency is injected so this runs without GNOME Shell.

export const MAX_LEASE_MS = 600 * 1000;
// A wait that no lease bounds, after a move that had to follow the lease.
export const LOOSE_WAIT_MS = 5000;

function normalizeAppId(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return normalized.endsWith('.desktop') ? normalized.slice(0, -8) : normalized;
}

export function parseLease(seconds, options) {
    const lease = Number(seconds);
    if (!Number.isFinite(lease) || lease < 0)
        throw new Error('lease seconds must be a non-negative number');
    const appIds = options?.app_ids ?? [];
    if (!Array.isArray(appIds) || appIds.some(item => typeof item !== 'string'))
        throw new Error('app_ids must be a list of strings');
    const windows = options?.windows ?? [];
    if (!Array.isArray(windows) || windows.some(item => typeof item?.key !== 'string' || !item.key ||
        typeof item.workspace !== 'string' || !item.workspace || !Array.isArray(item.app_ids)))
        throw new Error('windows must be a list of {key, app_ids, workspace}');
    return {
        ms: Math.min(Math.round(lease * 1000), MAX_LEASE_MS),
        appIds: new Set(appIds.map(normalizeAppId).filter(Boolean)),
        windows: new Map(windows.map(item => [item.key,
            {appIds: item.app_ids.map(normalizeAppId), workspace: item.workspace}])),
    };
}

export class QuietRestore {
    // host: {display, appIds(window), isX11(window), activeWorkspace() -> name,
    //   hasWorkspace(name), shows(window, name, monitor): whether you would see it,
    //   assign(window, name), focus: {get(), set(mode)},
    //   saved: {read() -> mode or null, write(mode), remove()}, now() (ms),
    //   timeout(ms, fn), removeSource(id), log(message), ended()}
    constructor(host) {
        this._host = host;
        this._leases = new Map();
        // Windows created during a lease: their handlers and where they are held.
        this._born = new Map();
        // Windows that wait for their first show on the active workspace.
        this._waiting = new Map();
        this._signals = [];
        this._expiry = 0;
    }

    get active() {
        return this._leases.size > 0;
    }

    status() {
        return {active: this.active, leases: this._leases.size};
    }

    // Begin or replace one lease; seconds 0 ends it. Quiet mode lasts while any
    // lease is current.
    lease(token, seconds, options = {}) {
        if (typeof token !== 'string' || !token || token.length > 128)
            throw new Error('lease token must be a non-empty string');
        const {ms, appIds, windows} = parseLease(seconds, options);
        const wasActive = this.active;
        if (ms === 0)
            this._drop(token);
        else
            this._leases.set(token, {appIds, windows, expires: this._host.now() + ms});
        if (this.active && !wasActive)
            this._begin();
        else if (!this.active && wasActive)
            this._finish('lease ended');
        this._scheduleExpiry();
        return {token, ...this.status()};
    }

    disable() {
        this._leases.clear();
        if (this._signals.length)
            this._finish('disabled');
        this._endWaits();
        this._scheduleExpiry();
    }

    // Put the user's focus setting back if a loan is still on record.
    repay() {
        const mode = this._host.saved.read();
        if (mode === null)
            return;
        this._host.focus.set(mode);
        this._host.saved.remove();
    }

    windowCreated(window) {
        if (!this.active || this._born.has(window))
            return;
        const entry = {signals: [], decided: false, used: false, shown: false, held: null};
        this._born.set(window, entry);
        const on = (signal, callback) => entry.signals.push(window.connect(signal, callback));
        on('unmanaged', () => this._forget(window));
        on('shown', () => { entry.shown = true; });
        // An X11 window has its user time already, so it counts as a restored one.
        if (this._host.isX11(window)) {
            this._decide(window, entry);
            return;
        }
        on('notify::user-time', () => { entry.used = true; });
        for (const signal of ['size-changed', 'position-changed'])
            on(signal, () => this._decide(window, entry));
    }

    // A PlaceWindow names this window, its key, or both.
    claim(window, key) {
        const entry = this._born.get(window);
        if (entry) {
            entry.decided = true;
            entry.held = null;
        }
        let ended = false;
        for (const lease of this._leases.values())
            ended = lease.windows.delete(key) || ended;
        if (ended)
            this._sendHome();
    }

    // A move is about to take a window to the named workspace, and to a monitor if
    // it is given. This holds without a lease too: a deferred move may follow it.
    moving(window, workspace, minimized, shown, monitor) {
        if (shown)
            return;
        if (!minimized && this._host.shows(window, workspace, monitor))
            this._wait(window);
        else
            this._stopWaiting(window);
    }

    _expected(window) {
        const ids = this._host.appIds(window);
        return [...this._leases].flatMap(([token, lease]) => [...lease.windows.values()]
            .filter(item => item.appIds.some(id => ids.includes(id)))
            .map(item => ({token, workspace: item.workspace})));
    }

    _decide(window, entry) {
        if (entry.decided)
            return;
        const frame = window.get_frame_rect();
        if (!this._host.isX11(window) && !(frame.width > 0 && frame.height > 0))
            return;
        entry.decided = true;
        // GNOME moves the parents of a dialog along with it.
        if (entry.used || window.get_window_type() !== this._host.normalType || window.get_transient_for())
            return;
        const expected = this._expected(window).filter(item => this._host.hasWorkspace(item.workspace));
        if (!expected.length)
            return;
        const active = this._host.activeWorkspace();
        const workspace = (expected.find(item => item.workspace !== active) ?? expected[0]).workspace;
        entry.held = {home: active, tokens: new Set(expected.map(item => item.token))};
        if (this._host.shows(window, workspace))
            this._wait(window);
        this._host.assign(window, workspace);
    }

    // Every expected window of an application is placed: its other held windows
    // go to the workspace that was active when they appeared.
    _sendHome() {
        for (const [window, entry] of this._born) {
            if (!entry.held || this._expected(window).length)
                continue;
            const {home} = entry.held;
            entry.held = null;
            this.moving(window, home, window.minimized, entry.shown);
            this._host.assign(window, home);
        }
    }

    _wait(window) {
        if (this._waiting.has(window))
            return;
        if (!this._waiting.size) {
            const mode = this._host.focus.get();
            if (mode !== 'strict') {
                this._host.saved.write(mode);
                this._host.focus.set('strict');
            }
        }
        const stop = () => this._stopWaiting(window);
        const wait = {timer: 0, signals: [
            window.connect('shown', stop),
            window.connect('unmanaged', stop),
            window.connect('notify::minimized', () => {
                if (window.minimized)
                    stop();
            }),
        ]};
        if (!this.active) {
            wait.timer = this._host.timeout(LOOSE_WAIT_MS, () => {
                wait.timer = 0;
                stop();
                return false;
            });
        }
        this._waiting.set(window, wait);
    }

    _stopWaiting(window) {
        const wait = this._waiting.get(window);
        if (!wait)
            return;
        this._waiting.delete(window);
        if (wait.timer)
            this._host.removeSource(wait.timer);
        for (const id of wait.signals)
            window.disconnect(id);
        if (!this._waiting.size)
            this.repay();
    }

    _endWaits() {
        for (const window of [...this._waiting.keys()])
            this._stopWaiting(window);
    }

    _drop(token) {
        this._leases.delete(token);
        for (const entry of this._born.values()) {
            entry.held?.tokens.delete(token);
            if (entry.held && !entry.held.tokens.size)
                entry.held = null;
        }
    }

    _begin() {
        const display = this._host.display;
        for (const signal of ['window-demands-attention', 'window-marked-urgent'])
            this._signals.push(display.connect(signal, (_display, window) => this._onAttention(window)));
        this._host.log(`quiet restore began apps=${[...this._appIds()].join(',')}`);
    }

    _finish(reason) {
        for (const id of this._signals)
            this._host.display.disconnect(id);
        this._signals = [];
        for (const window of [...this._born.keys()])
            this._forget(window);
        this._endWaits();
        this._host.log(`quiet restore ended reason=${reason}`);
        this._host.ended();
    }

    _forget(window) {
        const entry = this._born.get(window);
        if (!entry)
            return;
        this._born.delete(window);
        for (const id of entry.signals) {
            try {
                window.disconnect(id);
            } catch {
                // An unmanaged window may already have dropped its handlers.
            }
        }
    }

    _appIds() {
        const ids = new Set();
        for (const lease of this._leases.values()) {
            for (const id of lease.appIds)
                ids.add(id);
        }
        return ids;
    }

    _onAttention(window) {
        if (!this._born.has(window))
            return;
        const restored = this._appIds();
        if (!this._host.appIds(window).some(id => restored.has(id)))
            return;
        window.unset_demands_attention();
        this._host.log(`dismissed attention request from restored window ${window.get_id()}`);
    }

    _scheduleExpiry() {
        const host = this._host;
        if (this._expiry)
            host.removeSource(this._expiry);
        this._expiry = 0;
        if (!this.active)
            return;
        const next = Math.min(...[...this._leases.values()].map(lease => lease.expires));
        this._expiry = host.timeout(Math.max(0, next - host.now()), () => {
            this._expiry = 0;
            const now = host.now();
            for (const [token, lease] of this._leases) {
                if (now >= lease.expires)
                    this._drop(token);
            }
            if (!this.active)
                this._finish('lease expired');
            this._scheduleExpiry();
            return false;
        });
    }
}
