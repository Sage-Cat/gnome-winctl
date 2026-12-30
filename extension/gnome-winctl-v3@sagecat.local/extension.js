import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {
    anchorHasPhysicalIdentity,
    anchorLabel,
    applyDisplayConfigIdentities,
    captureMonitorAnchor,
    captureMonitorIntent,
    displayConfigLogicalMonitors,
    monitorForAnchor,
} from './monitorPolicy.js';
import {QuietRestore} from './quietRestore.js';
import {BUILD_REVISION} from './buildInfo.js';

const BUS_NAME = 'org.sagecat.GnomeWinCtl1';
const OBJECT_PATH = '/org/sagecat/GnomeWinCtl1';
const DISPLAY_CONFIG_BUS = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_CONFIG_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_CONFIG_INTERFACE = 'org.gnome.Mutter.DisplayConfig';
const INTERFACE_XML = `
<node>
  <interface name="org.sagecat.GnomeWinCtl1">
    <method name="GetCapabilities">
      <arg type="s" direction="out" name="capabilities"/>
    </method>
    <method name="GetState">
      <arg type="s" direction="out" name="state"/>
    </method>
    <method name="ListWindows">
      <arg type="s" direction="out" name="windows"/>
    </method>
    <method name="ListMonitors">
      <arg type="s" direction="out" name="monitors"/>
    </method>
    <method name="ListWorkspaces">
      <arg type="s" direction="out" name="workspaces"/>
    </method>
    <method name="CloseWindow">
      <arg type="s" direction="in" name="identity"/>
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="EditWorkspaces">
      <arg type="s" direction="in" name="request"/>
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="PlaceWindow">
      <arg type="s" direction="in" name="selector"/>
      <arg type="s" direction="in" name="target"/>
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="QuietRestore">
      <arg type="s" direction="in" name="token"/>
      <arg type="u" direction="in" name="seconds"/>
      <arg type="s" direction="in" name="options"/>
      <arg type="s" direction="out" name="result"/>
    </method>
  </interface>
</node>`;

const CAPABILITIES = [
    'list_windows',
    'list_monitors',
    'list_workspaces',
    'close_window',
    'close_x11_window',
    'close_transient',
    'edit_workspaces',
    'place_window',
    'window_state',
    'monitor_intent',
    'monitor_recovery',
    'quiet_restore',
    'runtime_build',
    'one_way_v1',
];

const TOPOLOGY_EVENT_GRACE_MS = 500;
const RECONNECT_SETTLE_MS = 1500;
const TARGET_VISIBLE_MS = 1000;
const SIZE_VISIBLE_MS = 10000;
// Meta.WindowSuspendState is not exported. Hidden and covered windows are not active.
const SUSPEND_STATE_ACTIVE = 1;
const WINDOW_STATES = ['normal', 'maximized', 'fullscreen', 'minimized'];
const UNCONSTRAINED_GRAB_FLAG = 1024;
const MOVE_GRABS = new Set([Meta.GrabOp.MOVING, Meta.GrabOp.KEYBOARD_MOVING]);

function normalWindows() {
    return global.get_window_actors()
        .map(actor => actor.meta_window)
        .filter(window => window && window.get_window_type() === Meta.WindowType.NORMAL);
}

const CLOSE_REFUSALS = {
    invalid_request: 'provide a valid ID, PID, workspace name and enable epoch',
    stale_epoch: 'window identity belongs to a different extension enable epoch',
    screen_unavailable: 'the screen is locked or shielded',
    missing_workspace: 'the requested workspace does not exist',
    dynamic_workspaces: 'named close requires static workspaces',
    workspace_name_changed: 'the requested workspace name is not unique',
    ambiguous_id: 'the window ID is ambiguous',
    workspace_changed: 'the window is no longer on the requested workspace',
    pid_changed: 'the window no longer has the requested PID',
    unsupported_window: 'only normal managed windows can be closed',
    sticky: 'the window is visible on all workspaces',
    transient: 'the window is a transient or has a transient child',
    unsupported_client: 'the window is not a native Wayland client',
    shared_x11_client: 'the X11 client has a window outside the requested workspace',
    not_closable: 'the compositor does not allow this window to be closed',
    invalid_pid: 'the compositor has no valid client PID',
};

function transientParents(windows) {
    return new Set(windows.map(window => window.get_transient_for()).filter(Boolean));
}

function closeBlocker(window, parents, allowX11 = false, allowTransient = false) {
    if (window.get_window_type() !== Meta.WindowType.NORMAL || window.is_override_redirect())
        return 'unsupported_window';
    if (window.is_on_all_workspaces())
        return 'sticky';
    if (!allowTransient && (window.get_transient_for() || parents.has(window)))
        return 'transient';
    // Mutter's X11 delete can fall back to XKillClient when WM_DELETE_WINDOW is absent,
    // so an X11 close needs the caller's explicit consent.
    if (!allowX11 && window.get_client_type() !== Meta.WindowClientType.WAYLAND)
        return 'unsupported_client';
    if (!window.can_close())
        return 'not_closable';
    if (window.get_pid() <= 0)
        return 'invalid_pid';
    return null;
}

// Transient descendants of a window, deepest first, following transient_for.
function transientFamily(window, windows) {
    const depths = new Map([[window, 0]]);
    let frontier = [window];
    while (frontier.length) {
        const next = [];
        for (const parent of frontier) {
            for (const child of windows) {
                if (!depths.has(child) && child.get_transient_for() === parent) {
                    depths.set(child, depths.get(parent) + 1);
                    next.push(child);
                }
            }
        }
        frontier = next;
    }
    return [...depths.entries()].sort((a, b) => b[1] - a[1]).map(([item]) => item);
}

function closeRefused(reason) {
    return JSON.stringify({status: 'refused', reason, message: CLOSE_REFUSALS[reason]});
}

// Desktop Icons NG marks its per-monitor windows; Mutter simply moves them when
// a workspace is removed, so they hold nothing.
function isDesktopIcons(window) {
    return Boolean(window.customJS_ding);
}

function blockingWindows(workspace, windows, listed) {
    return windows.filter(window => !listed.has(window) && !isDesktopIcons(window) && !window.is_override_redirect() &&
        !window.is_on_all_workspaces() && window.get_workspace() === workspace &&
        ![Meta.WindowType.DESKTOP, Meta.WindowType.DOCK].includes(window.get_window_type()));
}

function workspaceBlockers(workspace, windows, listed) {
    return blockingWindows(workspace, windows, listed).length;
}

const WINDOW_TYPE_NAMES = [
    'NORMAL', 'DESKTOP', 'DOCK', 'DIALOG', 'MODAL_DIALOG', 'TOOLBAR', 'MENU', 'UTILITY',
    'SPLASHSCREEN', 'DROPDOWN_MENU', 'POPUP_MENU', 'TOOLTIP', 'NOTIFICATION', 'COMBO', 'DND',
    'OVERRIDE_OTHER',
];

function windowTypeName(window) {
    const type = window.get_window_type();
    const name = WINDOW_TYPE_NAMES.find(item => Meta.WindowType[item] === type);
    return name ? name.toLowerCase() : 'unknown';
}

function normalizeAppId(value) {
    const normalized = String(value ?? '').trim().toLowerCase();
    return normalized.endsWith('.desktop') ? normalized.slice(0, -8) : normalized;
}

function appIds(window) {
    const values = [
        window.get_gtk_application_id?.(),
        window.get_wm_class?.(),
        window.get_wm_class_instance?.(),
        window.get_sandboxed_app_id?.(),
    ];
    return [...new Set(values.filter(Boolean).map(normalizeAppId))];
}

function stateOf(window) {
    if (window.is_fullscreen())
        return 'fullscreen';
    if (window.minimized)
        return 'minimized';
    if (window.get_maximized() !== 0)
        return 'maximized';
    return 'normal';
}

function parseObject(value, label) {
    let result;
    try {
        result = JSON.parse(value);
    } catch (error) {
        throw new Error(`${label} is not valid JSON: ${error.message}`);
    }
    if (!result || Array.isArray(result) || typeof result !== 'object')
        throw new Error(`${label} must be a JSON object`);
    return result;
}

function integer(value, fallback = 0) {
    const result = Number.parseInt(value, 10);
    return Number.isFinite(result) ? result : fallback;
}

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(value, maximum));
}

export default class GnomeWinCtlExtension extends Extension {
    enable() {
        this._enableEpoch = GLib.uuid_string_random();
        try {
            this._enable();
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    _timeout(priority, delay, callback) {
        const epoch = this._enableEpoch;
        return GLib.timeout_add(priority, delay, () =>
            this._enableEpoch === epoch ? callback() : GLib.SOURCE_REMOVE);
    }

    _enable() {
        this._records = new Map();
        this._screenShieldSignals = [];
        this._overviewSignals = [];
        this._displayConfigMonitors = [];
        this._displayConfigCacheValid = false;
        this._displayConfigGeneration = 0;
        this._displayConfigSignal = 0;
        this._displayConfigRefreshing = false;
        this._displayConfigCancellable = new Gio.Cancellable();
        this._identityReady = false;
        // After a display change the windows settle first; one pass then follows.
        this._reconnect = {settling: false, pending: false, source: 0};
        this._workspaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._quiet = this._createQuietRestore();
        this._quietly(() => this._quiet.repay());
        this._windowCreatedId = global.display.connect('window-created', (_display, window) => {
            this._quietly(() => this._quiet.windowCreated(window));
            this._trackWindow(window, false);
        });
        this._grabBeginId = global.display.connect('grab-op-begin', (_display, window, grabOp) => {
            if (window && MOVE_GRABS.has(grabOp & ~UNCONSTRAINED_GRAB_FLAG))
                this._onDragBegin(window);
        });
        this._grabEndId = global.display.connect('grab-op-end', (_display, window, grabOp) => {
            if (window && MOVE_GRABS.has(grabOp & ~UNCONSTRAINED_GRAB_FLAG))
                this._onDragEnd(window);
        });
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this._onMonitorsChanged());
        this._connectScreenShield();
        this._connectOverviewDrag();
        this._subscribeDisplayConfig();
        this._refreshDisplayConfig();
        this._exported = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, this);
        this._exported.export(Gio.DBus.session, OBJECT_PATH);
        this._ownerId = Gio.bus_own_name_on_connection(
            Gio.DBus.session,
            BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            null,
            null,
        );
    }

    disable() {
        this._enableEpoch = null;
        const release = action => {
            try { action(); } catch (error) {
                console.error(`gnome-winctl: resource cleanup failed: ${error.message}`);
            }
        };
        // Stop externally callable resources before dismantling their state.
        release(() => this._exported?.unexport());
        this._exported = null;
        if (this._ownerId)
            release(() => Gio.bus_unown_name(this._ownerId));
        this._ownerId = 0;
        release(() => this._quiet?.disable());
        this._quiet = null;
        release(() => this._displayConfigCancellable?.cancel());
        this._displayConfigCancellable = null;
        if (this._displayConfigSignal)
            release(() => Gio.DBus.session.signal_unsubscribe(this._displayConfigSignal));
        this._displayConfigSignal = 0;
        for (const signal of this._overviewSignals ?? [])
            release(() => Main.overview.disconnect(signal));
        this._overviewSignals = [];
        for (const signal of this._screenShieldSignals ?? [])
            release(() => Main.screenShield?.disconnect(signal));
        this._screenShieldSignals = [];
        for (const [object, field] of [
            [Main.layoutManager, '_monitorsChangedId'],
            [global.display, '_grabEndId'], [global.display, '_grabBeginId'],
            [global.display, '_windowCreatedId'],
        ]) {
            if (this[field])
                release(() => object.disconnect(this[field]));
            this[field] = 0;
        }
        if (this._reconnect?.source)
            release(() => GLib.source_remove(this._reconnect.source));
        this._reconnect = null;
        for (const window of this._records?.keys() ?? [])
            release(() => this._untrackWindow(window));
        this._records = null;
        this._displayConfigMonitors = [];
        this._workspaceSettings = null;
        this._mutterSettings = null;
    }

    // The restore lease must never break tracking or placement.
    _quietly(action) {
        try {
            action();
        } catch (error) {
            console.error(`gnome-winctl: restore lease failed: ${error.message}`);
        }
    }

    _createQuietRestore() {
        const path = GLib.build_filenamev([GLib.get_user_state_dir(), 'gnome-winctl', 'focus-new-windows']);
        return new QuietRestore({
            display: global.display,
            appIds,
            normalType: Meta.WindowType.NORMAL,
            isX11: window => window.get_client_type() !== Meta.WindowClientType.WAYLAND,
            activeWorkspace: () => this._workspaceName(global.workspace_manager.get_active_workspace_index()),
            hasWorkspace: name => this._workspaceIndex(name) !== null,
            shows: (window, name, monitor = window.get_monitor()) =>
                name === this._workspaceName(global.workspace_manager.get_active_workspace_index()) ||
                this._mutterSettings.get_boolean('workspaces-only-on-primary') &&
                monitor !== Main.layoutManager.primaryIndex,
            assign: (window, name) => {
                const index = this._workspaceIndex(name);
                if (index !== null)
                    window.change_workspace(global.workspace_manager.get_workspace_by_index(index));
            },
            focus: {
                get: () => this._workspaceSettings.get_string('focus-new-windows'),
                set: mode => this._workspaceSettings.set_string('focus-new-windows', mode),
            },
            saved: {
                read: () => GLib.file_test(path, GLib.FileTest.EXISTS)
                    ? new TextDecoder().decode(GLib.file_get_contents(path)[1]).trim()
                    : null,
                write: mode => {
                    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
                    GLib.file_set_contents(path, mode);
                },
                remove: () => GLib.unlink(path),
            },
            now: () => Math.floor(GLib.get_monotonic_time() / 1000),
            timeout: (ms, callback) => this._timeout(GLib.PRIORITY_DEFAULT, ms, callback),
            removeSource: id => GLib.source_remove(id),
            log: message => console.log(`gnome-winctl: ${message}`),
            ended: () => {
                if (this._enableEpoch)
                    this._onLeaseEnd();
            },
        });
    }

    _screenUnavailable() {
        return Boolean(Main.screenShield?.active || Main.screenShield?.locked);
    }

    _connectScreenShield() {
        const shield = Main.screenShield;
        if (!shield)
            return;
        for (const signal of ['active-changed', 'locked-changed', 'wake-up-screen'])
            this._screenShieldSignals.push(shield.connect(signal, () => this._onScreenShieldChanged()));
    }

    // An unlock changes no display: waiting moves and a pending pass just follow.
    _onScreenShieldChanged() {
        if (this._screenUnavailable())
            return;
        this._flushWaiting();
        this._runReconnectPass();
    }

    // What the lease held back follows now; an unreadable monitor counts as missing.
    _onLeaseEnd() {
        for (const [window, record] of this._records) {
            const target = record.target;
            if (!target?.waiting)
                continue;
            if (target.monitor && !this._identitiesKnown())
                target.anyway = true;
            this._issueWaiting(window, record);
            if (target.waiting && !record.ready)
                this._quietly(() => this._quiet.moving(window, target.workspace, false, record.shown));
        }
        this._runReconnectPass();
    }

    _onMonitorsChanged() {
        this._beginReconnect();
        this._displayConfigCacheValid = false;
        this._refreshDisplayConfig();
    }

    _subscribeDisplayConfig() {
        const epoch = this._enableEpoch;
        this._displayConfigSignal = Gio.DBus.session.signal_subscribe(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_INTERFACE,
            'MonitorsChanged',
            DISPLAY_CONFIG_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            () => {
                if (this._enableEpoch === epoch)
                    this._onMonitorsChanged();
            },
        );
    }

    _refreshDisplayConfig() {
        const generation = ++this._displayConfigGeneration;
        const epoch = this._enableEpoch;
        this._displayConfigRefreshing = true;
        Gio.DBus.session.call(
            DISPLAY_CONFIG_BUS,
            DISPLAY_CONFIG_PATH,
            DISPLAY_CONFIG_INTERFACE,
            'GetCurrentState',
            null,
            null,
            Gio.DBusCallFlags.NONE,
            3000,
            this._displayConfigCancellable,
            (connection, result) => {
                let state = null;
                let error = null;
                try {
                    state = connection.call_finish(result).deepUnpack();
                } catch (caught) {
                    error = caught;
                }
                if (this._enableEpoch !== epoch || generation !== this._displayConfigGeneration)
                    return;
                this._displayConfigRefreshing = false;
                this._displayConfigMonitors = state ? displayConfigLogicalMonitors(state) : [];
                this._displayConfigCacheValid = Boolean(state);
                if (!state)
                    console.warn(`gnome-winctl: DisplayConfig refresh failed: ${error?.message ?? 'unknown error'}`);
                if (!this._identityReady) {
                    this._identityReady = true;
                    for (const actor of global.get_window_actors())
                        this._trackWindow(actor.meta_window, true);
                }
                this._upgradeMonitorIdentities();
                if (this._reconnect.settling) {
                    if (!this._reconnect.source)
                        this._settleDisplays();
                } else if (this._identitiesKnown()) {
                    // Only with identities, so that this never starts another read.
                    this._flushWaiting();
                    this._runReconnectPass();
                }
            },
        );
    }

    // DisplayConfig matches the monitors of the Shell, which may be newer or older.
    _identitiesKnown() {
        const logical = this._displayConfigMonitors;
        const layout = Main.layoutManager.monitors;
        return this._displayConfigCacheValid && !this._displayConfigRefreshing &&
            logical.length === layout.length &&
            layout.every(monitor => logical.some(item => item.x === monitor.x && item.y === monitor.y));
    }

    // Whoever needs identities that are unknown starts a new read.
    _useIdentities() {
        if (this._identitiesKnown())
            return true;
        if (!this._displayConfigRefreshing)
            this._refreshDisplayConfig();
        return false;
    }

    // An anchor known by position only gets its identity while no display changed.
    _upgradeMonitorIdentities() {
        if (!this._identitiesKnown() || this._reconnect.pending)
            return;
        const monitors = this._monitors();
        for (const record of this._records.values()) {
            if (!record.anchor || anchorHasPhysicalIdentity(record.anchor))
                continue;
            const monitor = monitorForAnchor(record.anchor, monitors);
            if (monitor && anchorHasPhysicalIdentity(captureMonitorAnchor(monitor)))
                record.anchor = captureMonitorAnchor(monitor);
        }
    }

    _connectOverviewDrag() {
        this._overviewSignals.push(Main.overview.connect(
            'window-drag-begin', (_overview, window) => this._onDragBegin(window)));
        this._overviewSignals.push(Main.overview.connect(
            'window-drag-end', (_overview, window) => this._onDragEnd(window)));
        // Shell snaps a cancelled drag back and still emits drag-end.
        this._overviewSignals.push(Main.overview.connect('window-drag-cancelled', (_overview, window) => {
            const record = this._records.get(window);
            if (record)
                record.dragCancelled = true;
        }));
    }

    // One record per normal window: the monitor it belongs to (its anchor), its
    // readiness for a first move and the target of the last requested move.
    _trackWindow(window, shown) {
        if (!window || window.get_window_type() !== Meta.WindowType.NORMAL)
            return null;
        let record = this._records.get(window);
        if (record)
            return record;
        record = {
            anchor: null, shown, ready: shown, later: 0, commit: 0,
            target: null, asked: null, again: 0, growing: null, visible: 0, actorSignals: [],
            dragging: false, dragCancelled: false, moving: false, signals: [],
        };
        this._records.set(window, record);
        if (shown)
            this._rememberMonitor(window, record);
        const on = (signal, callback) => record.signals.push(window.connect(signal, callback));
        on('unmanaged', () => this._untrackWindow(window));
        on('monitor-changed', () => this._onWindowMonitorChanged(window, record));
        on('workspace-changed', () => this._onWindowWorkspaceChanged(window, record));
        on('shown', () => {
            record.shown = true;
            this._checkReady(window, record);
        });
        on('notify::appears-focused', () => this._askAgain(window, record));
        on('notify::suspend-state', () => {
            this._askAgain(window, record);
            this._watchTarget(window, record);
        });
        on('size-changed', () => {
            const {width, height} = window.get_frame_rect();
            if (width === record.asked?.[2] && height === record.asked[3]) {
                record.asked = null;
                this._watchTarget(window, record);
            }
            this._checkReady(window, record);
        });
        on('position-changed', () => this._checkReady(window, record));
        this._watchActor(window, record);
        return record;
    }

    // An X11 window may get the surface it draws on after its size and its place.
    _watchActor(window, record) {
        const actor = window.get_compositor_private();
        const on = (object, signal, callback) => record.actorSignals.push([object, object.connect(signal, callback)]);
        let texture = null;
        const watchTexture = () => {
            if (texture === actor.get_texture())
                return;
            texture = actor.get_texture();
            on(texture, 'size-changed', () => {
                this._checkReady(window, record);
                this._askAgain(window, record);
            });
        };
        on(actor, 'child-added', () => {
            watchTexture();
            this._checkReady(window, record);
        });
        // At Shell shutdown the actor goes before the window.
        on(actor, 'destroy', () => {
            record.actorSignals = [];
        });
        watchTexture();
    }

    _untrackWindow(window) {
        const record = this._records?.get(window);
        if (!record)
            return;
        this._dropTarget(record);
        for (const later of [record.later, record.again].filter(Boolean))
            global.compositor.get_laters().remove(later);
        if (record.commit)
            GLib.source_remove(record.commit);
        for (const id of record.signals)
            window.disconnect(id);
        for (const [object, id] of record.actorSignals)
            object.disconnect(id);
        this._records.delete(window);
    }

    // Until the window takes the size it was asked for, the request follows each new
    // drawing, because an app may answer an older request first, and each change of
    // the focus or the visibility, because GNOME may send the old size again then.
    // Not at once: GNOME aborts if a window that it is closing gets a size.
    _askAgain(window, record) {
        if (!record.asked || record.again)
            return;
        record.again = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            record.again = 0;
            if (record.asked)
                window.move_resize_frame(true, ...record.asked);
            return GLib.SOURCE_REMOVE;
        });
    }

    // A new window takes a move once it has content and GNOME has given it its
    // first place: two CALC_SHOWING steps after it got a size, a place or a drawing.
    _checkReady(window, record) {
        if (record.ready || record.later)
            return;
        const laters = global.compositor.get_laters();
        const epoch = this._enableEpoch;
        let steps = 2;
        const step = () => {
            record.later = 0;
            if (this._enableEpoch !== epoch)
                return GLib.SOURCE_REMOVE;
            if (--steps > 0) {
                record.later = laters.add(Meta.LaterType.CALC_SHOWING, step);
            } else if (window.get_compositor_private()?.get_texture()?.get_texture()) {
                record.ready = true;
                this._rememberMonitor(window, record);
                this._issueWaiting(window, record);
            }
            return GLib.SOURCE_REMOVE;
        };
        record.later = laters.add(Meta.LaterType.CALC_SHOWING, step);
    }

    _rememberMonitor(window, record) {
        const monitor = this._monitors().find(item => item.index === window.get_monitor());
        if (!monitor)
            return;
        record.anchor = captureMonitorAnchor(monitor);
    }

    _cancelCommit(record) {
        if (record.commit)
            GLib.source_remove(record.commit);
        record.commit = 0;
    }

    _dropTarget(record) {
        if (record.visible)
            GLib.source_remove(record.visible);
        record.visible = 0;
        this._stopGrowing(record);
        record.target = null;
        record.asked = null;
    }

    _stopGrowing(record) {
        const {texture, signal, later} = record.growing ?? {};
        record.growing = null;
        if (signal)
            texture.disconnect(signal);
        if (later)
            global.compositor.get_laters().remove(later);
    }

    // An app that draws without the graphics card names its new size one drawing
    // too early, and GNOME then keeps the window's area at the old drawing. So a
    // window that grows is maximized only after it has drawn its full size.
    _maximizeDrawn(window, record) {
        const texture = window.get_compositor_private().get_texture();
        const growing = {texture, later: 0};
        growing.signal = texture.connect('size-changed', () => {
            // Not at once: GNOME is still taking the drawing in.
            growing.later ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
                growing.later = 0;
                // A drawing of the place it had before: the app has not taken this one yet.
                if (window.get_monitor() !== record.target.sent)
                    return GLib.SOURCE_REMOVE;
                this._stopGrowing(record);
                window.maximize(Meta.MaximizeFlags.BOTH);
                this._watchTarget(window, record);
                return GLib.SOURCE_REMOVE;
            });
        });
        record.growing = growing;
    }

    // A window on a hidden workspace or behind others often takes its size only when
    // first shown, so the target stays on record until it was visible for a second.
    // A busy app gets ten to take its size.
    _watchTarget(window, record) {
        if (record.visible)
            GLib.source_remove(record.visible);
        record.visible = 0;
        const target = record.target;
        if (!target || target.waiting || record.growing || this._screenUnavailable() ||
            window.suspend_state !== SUSPEND_STATE_ACTIVE)
            return;
        const {x, y, width, height} = window.get_frame_rect();
        const there = !record.asked || [x, y, width, height].every((value, index) => value === record.asked[index]);
        const limit = there ? TARGET_VISIBLE_MS : SIZE_VISIBLE_MS;
        record.visible = this._timeout(GLib.PRIORITY_DEFAULT, limit, () => {
            record.visible = 0;
            if (this._screenUnavailable())
                return GLib.SOURCE_REMOVE;
            record.asked = null;
            if (target.displaced) {
                // The size the window took on the primary monitor, to tell a later change.
                const {width, height} = window.get_frame_rect();
                target.given.size ??= {width, height};
            } else {
                this._dropTarget(record);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Whether a displaced window still has the state and size the mover gave it.
    _asGiven(window, {state, size}) {
        if (stateOf(window) !== state)
            return false;
        const frame = window.get_frame_rect();
        return state !== 'normal' || !size || frame.width === size.width && frame.height === size.height;
    }

    _onDragBegin(window) {
        const record = this._trackWindow(window, true);
        if (!record)
            return;
        record.dragging = true;
        record.dragCancelled = false;
        this._cancelCommit(record);
        this._dropTarget(record);
    }

    _onDragEnd(window) {
        const record = this._records.get(window);
        if (!record?.dragging)
            return;
        record.dragging = false;
        if (!record.dragCancelled && !this._screenUnavailable())
            this._rememberMonitor(window, record);
    }

    // A change that neither a requested move nor the displays caused is yours.
    _onWindowMonitorChanged(window, record) {
        if (!record.ready || record.moving || record.dragging || this._screenUnavailable() ||
            record.target && !record.target.waiting && window.get_monitor() === record.target.sent)
            return;
        // GNOME moves windows about while the displays settle, and so does an app
        // that draws an older request late. Your shortcuts move only the focused one.
        if ((this._reconnect.settling || record.target) && window !== global.display.focus_window)
            return;
        // GNOME may report a moved window before the display change behind it,
        // which then cancels this.
        this._cancelCommit(record);
        record.commit = this._timeout(GLib.PRIORITY_DEFAULT, TOPOLOGY_EVENT_GRACE_MS, () => {
            record.commit = 0;
            if (!this._screenUnavailable()) {
                this._rememberMonitor(window, record);
                this._dropTarget(record);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _onWindowWorkspaceChanged(window, record) {
        if (!record.ready || record.moving || !record.target || window.is_on_all_workspaces() ||
            this._screenUnavailable())
            return;
        if (this._workspaceName(window.get_workspace()?.index()) === record.target.workspace)
            return;
        // You moved a displaced window: it stays on the monitor it is on.
        if (record.target.displaced)
            this._rememberMonitor(window, record);
        this._dropTarget(record);
    }

    _beginReconnect() {
        const reconnect = this._reconnect;
        reconnect.settling = true;
        reconnect.pending = true;
        for (const record of this._records.values())
            this._cancelCommit(record);
        if (reconnect.source)
            GLib.source_remove(reconnect.source);
        reconnect.source = this._timeout(GLib.PRIORITY_DEFAULT, RECONNECT_SETTLE_MS, () => {
            reconnect.source = 0;
            if (!this._displayConfigRefreshing)
                this._settleDisplays();
            return GLib.SOURCE_REMOVE;
        });
    }

    _settleDisplays() {
        this._reconnect.settling = false;
        this._upgradeMonitorIdentities();
        for (const [window, record] of this._records) {
            // Monitor numbers may have changed under the moves already issued.
            if (record.target && !record.target.waiting)
                record.target.sent = window.get_monitor();
        }
        this._flushWaiting();
        this._runReconnectPass();
    }

    _flushWaiting() {
        for (const [window, record] of this._records) {
            this._issueWaiting(window, record);
            this._watchTarget(window, record);
        }
    }

    // Move every displaced window back once, over all workspaces.
    _runReconnectPass() {
        const reconnect = this._reconnect;
        if (!reconnect?.pending || reconnect.settling || this._screenUnavailable() || this._quiet?.active ||
            !this._useIdentities())
            return;
        reconnect.pending = false;
        const monitors = this._monitors();
        for (const [window, record] of this._records) {
            // A pending commit is your move.
            if (!record.ready || record.dragging || record.commit || record.target?.waiting)
                continue;
            const target = record.target;
            if (target?.displaced) {
                const own = monitorForAnchor(captureMonitorIntent(target.monitor), monitors);
                if (!own)
                    continue;
                if (record.growing || this._asGiven(window, target.given)) {
                    this._issueSafely(window, record);
                    continue;
                }
                // You changed its size or state: it only returns to its monitor.
                this._dropTarget(record);
                record.anchor = captureMonitorAnchor(own);
            }
            const anchored = monitorForAnchor(record.anchor, monitors);
            if (!anchored || anchored.index === window.get_monitor())
                continue;
            if (record.target)
                record.target.sent = anchored.index;
            record.moving = true;
            window.move_to_monitor(anchored.index);
            record.moving = false;
            console.log(`gnome-winctl: moved back stable=${window.get_stable_sequence()} ` +
                `to ${anchorLabel(record.anchor)}`);
        }
    }

    _monitorPolicyState() {
        return {
            enabled: true,
            tracked_windows: this._records?.size ?? 0,
            recovery_active: Boolean(this._reconnect?.settling),
            screen_unavailable: this._screenUnavailable(),
            display_identity_ready: this._identityReady,
            display_identity_cache_valid: this._displayConfigCacheValid,
            display_identity_refreshing: this._displayConfigRefreshing,
        };
    }

    _monitors() {
        const monitors = Main.layoutManager.monitors.map(monitor => ({
            index: monitor.index,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            scale: global.display.get_monitor_scale(monitor.index),
            primary: monitor.index === Main.layoutManager.primaryIndex,
            connector: '',
            vendor: '',
            product: '',
            serial: '',
            edid_checksum: '',
            physical_identities: [],
        }));
        return this._identitiesKnown()
            ? applyDisplayConfigIdentities(monitors, this._displayConfigMonitors)
            : monitors;
    }

    _workspaces(windows = global.display.list_all_windows(), listed = this._listedWindows(windows)) {
        const manager = global.workspace_manager;
        const names = this._workspaceSettings.get_strv('workspace-names');
        const result = [];
        for (let index = 0; index < manager.n_workspaces; index++) {
            const workspace = manager.get_workspace_by_index(index);
            result.push({
                index,
                name: this._workspaceName(index, names),
                named: Boolean(names[index]),
                active: index === manager.get_active_workspace_index(),
                n_windows: workspace?.list_windows?.().filter(
                    window => window.get_window_type() === Meta.WindowType.NORMAL,
                ).length ?? 0,
                blocking_windows: workspaceBlockers(workspace, windows, listed),
                blockers: blockingWindows(workspace, windows, listed).map(window => window.get_stable_sequence()),
            });
        }
        return result;
    }

    _windowRecord(window, monitors = this._monitors()) {
        const rect = window.get_frame_rect();
        const monitorIndex = window.get_monitor();
        const monitor = monitors.find(item => item.index === monitorIndex) ?? null;
        const area = window.get_workspace()?.get_work_area_for_monitor(monitorIndex);
        return {
            id: window.get_stable_sequence(),
            pid: window.get_pid(),
            title: window.get_title() ?? '',
            app_id: window.get_gtk_application_id?.() ?? '',
            app_ids: appIds(window),
            wm_class: window.get_wm_class?.() ?? '',
            wm_class_instance: window.get_wm_class_instance?.() ?? '',
            workspace: window.get_workspace()?.index() ?? 0,
            workspace_name: this._workspaceName(window.get_workspace()?.index() ?? 0),
            monitor: monitorIndex,
            monitor_geometry: monitor,
            monitor_work_area: area
                ? {x: area.x, y: area.y, width: area.width, height: area.height}
                : null,
            geometry: {x: rect.x, y: rect.y, width: rect.width, height: rect.height},
            geometry_relative: {
                x: rect.x - (monitor?.x ?? 0),
                y: rect.y - (monitor?.y ?? 0),
                width: rect.width,
                height: rect.height,
            },
            state: stateOf(window),
            active: window.has_focus(),
        };
    }

    _listedWindows(windows) {
        const managed = new Set(windows);
        return new Set(normalWindows().filter(window => managed.has(window)));
    }

    _windows(monitors, windows, listed) {
        const parents = transientParents(windows);
        return [...listed].map(window => {
            const record = this._records?.get(window);
            // The monitor a save should keep: not connected, or about to get its window back.
            const anchored = record?.anchor && monitorForAnchor(record.anchor, monitors);
            const away = record?.anchor && (!anchored ||
                this._reconnect.pending && anchored.index !== window.get_monitor());
            const intent = away ? captureMonitorIntent(record.anchor) : null;
            const {workspace, monitor, geometry, state} = record?.target ?? {};
            return {
                ...this._windowRecord(window, monitors),
                ...(intent ? {monitor_intent: intent} : {}),
                ...(record?.target ? {target: {workspace, monitor, geometry, state}} : {}),
                sticky: window.is_on_all_workspaces(),
                transient_for: window.get_transient_for()?.get_stable_sequence() ?? null,
                client_type: window.get_client_type() === Meta.WindowClientType.WAYLAND ? 'wayland' : 'x11',
                close_blocker: closeBlocker(window, parents),
            };
        });
    }

    // Managed windows missing from the main list (non-NORMAL types or windows
    // without an actor), excluding override-redirect, desktop and dock surfaces.
    _otherWindows(windows, listed) {
        const parents = transientParents(windows);
        return windows.filter(window => !listed.has(window) && !window.is_override_redirect() &&
            ![Meta.WindowType.DESKTOP, Meta.WindowType.DOCK].includes(window.get_window_type()))
            .map(window => ({
                id: window.get_stable_sequence(),
                pid: window.get_pid(),
                type: windowTypeName(window),
                workspace: window.get_workspace()?.index() ?? null,
                sticky: window.is_on_all_workspaces(),
                transient_for: window.get_transient_for()?.get_stable_sequence() ?? null,
                title: window.get_title() ?? '',
                wm_class: window.get_wm_class?.() ?? '',
                client_type: window.get_client_type() === Meta.WindowClientType.WAYLAND ? 'wayland' : 'x11',
                desktop_icons: isDesktopIcons(window),
                close_blocker: closeBlocker(window, parents),
            }));
    }

    GetCapabilities() {
        return JSON.stringify({
            interface: BUS_NAME,
            interface_version: 1,
            build: {uuid: this.uuid, version: this.metadata?.version ?? 1, revision: BUILD_REVISION},
            enable_epoch: this._enableEpoch,
            capabilities: CAPABILITIES,
        });
    }

    GetState() {
        const monitors = this._monitors();
        const windows = global.display.list_all_windows();
        const listed = this._listedWindows(windows);
        return JSON.stringify({
            interface: BUS_NAME,
            interface_version: 1,
            build: {uuid: this.uuid, version: this.metadata?.version ?? 1, revision: BUILD_REVISION},
            enable_epoch: this._enableEpoch,
            capabilities: CAPABILITIES,
            dynamic_workspaces: this._mutterSettings.get_boolean('dynamic-workspaces'),
            screen_unavailable: this._screenUnavailable(),
            quiet_restore: this._quiet?.status() ?? null,
            active_workspace: global.workspace_manager.get_active_workspace().index(),
            monitors,
            workspaces: this._workspaces(windows, listed),
            windows: this._windows(monitors, windows, listed),
            other_windows: this._otherWindows(windows, listed),
            monitor_policy: this._monitorPolicyState(),
        });
    }

    ListWindows() {
        const windows = global.display.list_all_windows();
        return JSON.stringify(this._windows(this._monitors(), windows, this._listedWindows(windows)));
    }

    ListMonitors() {
        return JSON.stringify(this._monitors());
    }

    ListWorkspaces() {
        return JSON.stringify(this._workspaces());
    }

    CloseWindow(identityJson) {
        let identity;
        try {
            identity = parseObject(identityJson, 'identity');
        } catch {
            return closeRefused('invalid_request');
        }
        const {id, pid, epoch, workspace_name: name, allow_x11: allowX11 = false, allow_transient: allowTransient = false} = identity;
        if (!Number.isSafeInteger(id) || id < 1 || id > 0xffffffff ||
            !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff ||
            typeof epoch !== 'string' || !epoch || typeof name !== 'string' || !name ||
            typeof allowX11 !== 'boolean' || typeof allowTransient !== 'boolean')
            return closeRefused('invalid_request');
        if (epoch !== this._enableEpoch)
            return closeRefused('stale_epoch');
        if (this._screenUnavailable())
            return closeRefused('screen_unavailable');
        if (this._mutterSettings.get_boolean('dynamic-workspaces'))
            return closeRefused('dynamic_workspaces');

        const manager = global.workspace_manager;
        const index = this._workspaceIndex(name);
        if (index === null)
            return closeRefused('missing_workspace');
        const names = this._alignedWorkspaceNames();
        if (names.indexOf(name) !== names.lastIndexOf(name))
            return closeRefused('workspace_name_changed');
        const workspace = manager.get_workspace_by_index(index);

        // Resolve all checks and send the close to this Meta.Window in one Shell callback.
        const windows = global.display.list_all_windows();
        const matches = windows.filter(window => window.get_stable_sequence() === id);
        if (!matches.length)
            return JSON.stringify({status: 'absent'});
        if (matches.length !== 1)
            return closeRefused('ambiguous_id');
        const [window] = matches;
        const parents = transientParents(windows);
        const family = allowTransient ? transientFamily(window, windows) : [window];
        // Every member must be closable before any of them receives a delete.
        for (const member of [window, ...family.filter(item => item !== window)]) {
            const blocker = closeBlocker(member, parents, allowX11, allowTransient);
            if (blocker)
                return closeRefused(blocker);
        }
        if (window.get_workspace() !== workspace)
            return closeRefused('workspace_changed');
        if (window.get_pid() !== pid)
            return closeRefused('pid_changed');
        // Mutter may terminate an X11 client that ignores WM_DELETE_WINDOW.
        // Recheck its complete live process inventory in the same callback,
        // so a window opened elsewhere after the caller's preflight is safe.
        if (family.some(member => member.get_client_type() !== Meta.WindowClientType.WAYLAND &&
            windows.some(other => other.get_pid() === member.get_pid() &&
                (other.get_workspace() !== workspace || other.is_on_all_workspaces()))))
            return closeRefused('shared_x11_client');
        const time = global.get_current_time();
        for (const member of family)
            member.delete(time);
        return JSON.stringify({
            status: 'requested',
            ...(allowTransient ? {closed: family.map(member => member.get_stable_sequence())} : {}),
        });
    }

    // Names are indexed by workspace; pad or trim them to the live workspace count.
    _alignedWorkspaceNames() {
        const count = global.workspace_manager.n_workspaces;
        const names = this._workspaceSettings.get_strv('workspace-names').slice(0, count);
        while (names.length < count)
            names.push('');
        return names;
    }

    // Mutter keeps the workspace count in `num-workspaces` and names by index, so
    // both settings are rewritten in this same Shell callback as the workspace edit.
    _commitWorkspaceNames(names) {
        const count = global.workspace_manager.n_workspaces;
        this._workspaceSettings.set_strv('workspace-names', names);
        if (this._workspaceSettings.get_int('num-workspaces') !== count)
            this._workspaceSettings.set_int('num-workspaces', count);
    }

    // Add the missing names where `order` puts them, then remove the named empty slots.
    EditWorkspaces(requestJson) {
        const {insert = [], remove = [], order = [], epoch} = parseObject(requestJson, 'request');
        if (![insert, remove, order].every(list => Array.isArray(list) &&
            list.every(name => typeof name === 'string' && name)) || insert.some(name => !order.includes(name)))
            throw new Error('insert, remove and order must list names; order must contain every insert');
        const manager = global.workspace_manager;
        const names = this._alignedWorkspaceNames();
        const refused = [];
        const refuse = (name, reason) => refused.push({name, reason});
        const find = name => names.findIndex(item => item.toLowerCase() === name.toLowerCase());
        const reason = epoch !== this._enableEpoch ? 'stale_epoch'
            : this._mutterSettings.get_boolean('dynamic-workspaces') ? 'dynamic_workspaces' : null;
        if (reason) {
            for (const name of [...insert, ...remove])
                refuse(name, reason);
        } else {
            for (const name of order.filter(item => insert.includes(item))) {
                if (find(name) >= 0)
                    continue;
                // Before the next configured name, so every other slot keeps its order.
                const next = order.slice(order.indexOf(name) + 1).map(find).find(index => index >= 0);
                const index = next ?? names.length;
                const workspace = manager.append_new_workspace(false, global.get_current_time());
                manager.reorder_workspace(workspace, index);
                names.splice(index, 0, name);
            }
            for (const name of remove) {
                const index = find(name);
                if (index < 0)
                    continue;
                const workspace = manager.get_workspace_by_index(index);
                if (names.length <= 1) {
                    refuse(name, 'last_workspace');
                } else if (workspaceBlockers(workspace, global.display.list_all_windows(), new Set())) {
                    refuse(name, 'workspace_blocked');
                } else {
                    manager.remove_workspace(workspace, global.get_current_time());
                    names.splice(index, 1);
                }
            }
            this._commitWorkspaceNames(names);
        }
        return JSON.stringify({workspaces: names.map((name, index) => ({index, name})), refused});
    }

    _matches(window, selector) {
        if (selector.id !== undefined && window.get_stable_sequence() !== integer(selector.id, -1))
            return false;
        if (selector.pid !== undefined && window.get_pid() !== integer(selector.pid, -1))
            return false;
        if (selector.title !== undefined && (window.get_title() ?? '') !== String(selector.title))
            return false;
        if (selector.app_id !== undefined && !appIds(window).includes(normalizeAppId(selector.app_id)))
            return false;
        return Object.keys(selector).some(key => ['id', 'pid', 'title', 'app_id'].includes(key));
    }

    // Workspaces are kept by name: an edit of the slots shifts their numbers.
    _workspaceName(index, names = this._workspaceSettings.get_strv('workspace-names')) {
        return names[index] || `Workspace ${index + 1}`;
    }

    _workspaceIndex(value) {
        const count = global.workspace_manager.n_workspaces;
        if (Number.isInteger(value))
            return value >= 0 && value < count ? value : null;
        const names = this._workspaceSettings.get_strv('workspace-names');
        for (let index = 0; index < count; index++) {
            if (this._workspaceName(index, names) === value)
                return index;
        }
        return null;
    }

    // The requested target with its workspace by name; missing fields stay missing.
    _requestedTarget(target) {
        const index = this._workspaceIndex(target.workspace);
        if (index === null)
            throw new Error('the requested workspace does not exist');
        const {monitor, geometry, state} = target;
        const result = {workspace: this._workspaceName(index)};
        if (monitor !== undefined) {
            const {connector, vendor, product, serial} = monitor ?? {};
            if (!captureMonitorIntent({connector, vendor, product, serial}))
                throw new Error('monitor must name a physical identity');
            result.monitor = {connector, vendor, product, serial};
        }
        if (geometry !== undefined) {
            const {x, y, width, height} = geometry ?? {};
            if (![x, y, width, height].every(Number.isInteger) || width < 1 || height < 1)
                throw new Error('geometry needs whole x, y, width and height');
            result.geometry = {x, y, width, height};
        }
        if (state !== undefined) {
            if (!WINDOW_STATES.includes(state))
                throw new Error(`unknown window state ${state}`);
            result.state = state;
        }
        return result;
    }

    // One call sequence per requested move. Nothing reads the result back.
    _issue(window, record) {
        const target = record.target;
        const index = this._workspaceIndex(target.workspace);
        if (index === null) {
            this._dropTarget(record);
            return;
        }
        const workspace = global.workspace_manager.get_workspace_by_index(index);
        const monitors = this._monitors();
        const primary = monitors.find(item => item.primary) ?? monitors[0];
        const wanted = captureMonitorIntent(target.monitor);
        const own = wanted && monitorForAnchor(wanted, monitors);
        const monitor = wanted ? own ?? primary
            : monitors.find(item => item.index === window.get_monitor()) ?? primary;
        Object.assign(target, {waiting: false, displaced: Boolean(wanted && !own), sent: monitor.index});
        if (wanted)
            record.anchor = own ? captureMonitorAnchor(own) : wanted;
        // Placed without identities: a pass moves it once they are known.
        if (target.displaced && !this._identitiesKnown())
            this._reconnect.pending = true;
        this._cancelCommit(record);
        this._quietly(() => this._quiet.moving(
            window, target.workspace, target.state === 'minimized', record.shown, monitor.index));
        const {geometry, state} = target;
        const area = workspace.get_work_area_for_monitor(monitor.index);
        const before = window.get_frame_rect();
        const grows = window.resizeable && window.get_client_type() === Meta.WindowClientType.WAYLAND &&
            (before.width < area.width || before.height < area.height);
        this._stopGrowing(record);
        record.moving = true;
        try {
            if (state) {
                if (window.minimized)
                    window.unminimize();
                if (window.is_fullscreen())
                    window.unmake_fullscreen();
                if (window.get_maximized())
                    window.unmaximize(Meta.MaximizeFlags.BOTH);
            }
            // First the monitor: if only the primary one has workspaces, a window
            // of another monitor cannot get one.
            if (wanted)
                window.move_to_monitor(monitor.index);
            window.change_workspace(workspace);
            if (state === 'maximized') {
                record.asked = [area.x, area.y, area.width, area.height];
                window.move_resize_frame(true, ...record.asked);
            } else if (geometry) {
                const width = Math.min(geometry.width, area.width);
                const height = Math.min(geometry.height, area.height);
                record.asked = [
                    clamp(monitor.x + geometry.x, area.x, area.x + area.width - width),
                    clamp(monitor.y + geometry.y, area.y, area.y + area.height - height),
                    width, height];
                window.move_resize_frame(true, ...record.asked);
            }
            if (state === 'maximized' && grows)
                this._maximizeDrawn(window, record);
            else if (state === 'maximized')
                window.maximize(Meta.MaximizeFlags.BOTH);
            else if (state === 'minimized')
                window.minimize();
            else if (state === 'fullscreen') {
                record.asked = [monitor.x, monitor.y, monitor.width, monitor.height];
                window.make_fullscreen();
            }
        } finally {
            record.moving = false;
        }
        if (target.displaced)
            target.given = {state: state ?? stateOf(window), size: null};
        console.log(`gnome-winctl: placed stable=${window.get_stable_sequence()} ` +
            `workspace=${target.workspace} monitor=${monitor.index} state=${state ?? 'kept'}`);
        this._watchTarget(window, record);
    }

    _issueSafely(window, record) {
        try {
            this._issue(window, record);
        } catch (error) {
            console.error(`gnome-winctl: move of stable=${window.get_stable_sequence()} failed: ${error.message}`);
        }
    }

    _canIssue(record) {
        return record.ready && !this._screenUnavailable() && !this._reconnect.settling &&
            (!record.target?.monitor || record.target.anyway || this._useIdentities());
    }

    // A window that GNOME has not shown yet must not appear anywhere else first:
    // it gets its workspace now, the rest when it can take it.
    _assignEarly(window, record) {
        const {workspace} = record.target;
        this._quietly(() => this._quiet.moving(window, workspace, false, record.shown));
        record.moving = true;
        try {
            window.change_workspace(global.workspace_manager.get_workspace_by_index(this._workspaceIndex(workspace)));
        } finally {
            record.moving = false;
        }
    }

    _issueWaiting(window, record) {
        if (record.target?.waiting && !record.dragging && this._canIssue(record))
            this._issueSafely(window, record);
    }

    PlaceWindow(selectorJson, targetJson) {
        const answer = (status, message) => JSON.stringify({status, message});
        try {
            const selector = parseObject(selectorJson, 'selector');
            const target = parseObject(targetJson, 'target');
            const matches = normalWindows().filter(window => this._matches(window, selector));
            const window = matches.length === 1 ? matches[0] : null;
            // The expected window has ended, whatever becomes of its move.
            this._quietly(() => this._quiet.claim(window, target.key));
            if (!window)
                return answer('failed', matches.length ? `${matches.length} windows match selector` : 'no window matches selector');
            const request = this._requestedTarget(target);
            const record = this._trackWindow(window, true);
            this._dropTarget(record);
            record.target = request;
            const wanted = captureMonitorIntent(request.monitor);
            const displaced = Boolean(wanted && this._useIdentities() && !monitorForAnchor(wanted, this._monitors()));
            const waiting = !this._canIssue(record);
            if (waiting) {
                Object.assign(request, {waiting, displaced});
                if (!record.ready)
                    this._assignEarly(window, record);
                this._checkReady(window, record);
                this._watchTarget(window, record);
            } else {
                this._issue(window, record);
            }
            if (displaced)
                return answer('displaced', 'the monitor is not connected; the window goes to the primary one');
            return waiting
                ? answer('deferred', 'the move follows when GNOME can take it')
                : answer('applied', 'the move was issued');
        } catch (error) {
            return answer('failed', error.message);
        }
    }

    QuietRestore(token, seconds, optionsJson) {
        const options = optionsJson ? parseObject(optionsJson, 'options') : {};
        return JSON.stringify(this._quiet.lease(token, seconds, options));
    }
}
