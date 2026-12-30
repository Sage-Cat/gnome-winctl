// A small stand-in for GNOME Shell: enough of the compositor to enable the
// extension, drive its signals and record every call it makes on a window.
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import * as monitorPolicy from '../extension/gnome-winctl-v3@sagecat.local/monitorPolicy.js';
import * as quietRestore from '../extension/gnome-winctl-v3@sagecat.local/quietRestore.js';

const SOURCE = readFileSync(new URL('../extension/gnome-winctl-v3@sagecat.local/extension.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\n/gm, '').replace('export default class', 'class');

export const WAYLAND = 0;
export const X11 = 1;
export const NORMAL = 0;
export const DIALOG = 3;

export const DISPLAYS = [
    {connector: 'LEFT-1', vendor: 'Acme', product: 'Small', serial: 'L', x: 0, width: 1000, height: 1000},
    {connector: 'MID-1', vendor: 'Acme', product: 'Large', serial: 'M', x: 1000, width: 2000, height: 1200, primary: true},
    {connector: 'RIGHT-1', vendor: 'Acme', product: 'Small', serial: 'R', x: 3000, width: 1000, height: 1000},
];

export const identity = ({connector, vendor, product, serial}) => ({connector, vendor, product, serial});

class Emitter {
    handlers = new Map();
    nextId = 1;

    connect(name, callback) {
        const id = this.nextId++;
        this.handlers.set(id, [name, callback]);
        return id;
    }

    disconnect(id) {
        this.handlers.delete(id);
    }

    emit(name, ...args) {
        for (const [signal, callback] of [...this.handlers.values()]) {
            if (signal === name)
                callback(this, ...args);
        }
    }
}

export function desktop({workspaces = ['Main', 'Study', 'Games'], displays = DISPLAYS, files = new Map()} = {}) {
    let now = 0;
    let sequence = 0;
    const timers = new Map();
    const laters = new Map();
    const replies = [];
    const logs = [];
    const settings = new Map(Object.entries({
        'workspace-names': [...workspaces], 'num-workspaces': workspaces.length,
        'focus-new-windows': 'smart', 'dynamic-workspaces': false,
    }));
    const windows = [];
    const slots = [];
    let displayList = displays;
    let displayConfigChanged = null;

    const source = (queue, entry) => {
        queue.set(++sequence, entry);
        return sequence;
    };

    class Workspace {
        index() { return slots.indexOf(this); }
        list_windows() { return windows.filter(window => window.workspace === this); }
        get_work_area_for_monitor(index) {
            const monitor = Main.layoutManager.monitors[index];
            return {x: monitor.x, y: 30, width: monitor.width, height: monitor.height - 30};
        }
    }
    workspaces.forEach(() => slots.push(new Workspace()));
    let active = slots[0];
    const manager = {
        get n_workspaces() { return slots.length; },
        get_workspace_by_index: index => slots[index] ?? null,
        get_active_workspace: () => active,
        get_active_workspace_index: () => active.index(),
        append_new_workspace() {
            slots.push(new Workspace());
            return slots.at(-1);
        },
        reorder_workspace(workspace, index) {
            slots.splice(workspace.index(), 1);
            slots.splice(index, 0, workspace);
        },
        remove_workspace(workspace) { slots.splice(workspace.index(), 1); },
    };

    class Window extends Emitter {
        constructor({app = 'editor', type = NORMAL, client = WAYLAND, parent = null, title = 'window',
            workspace = active, monitor = 1, shown = false, size = shown} = {}) {
            super();
            this.id = windows.length + 1;
            Object.assign(this, {app, type, client, parent, title, workspace, monitor});
            this.frame = size ? {x: 1100, y: 100, width: 600, height: 400} : {x: 0, y: 0, width: 0, height: 0};
            this.content = shown;
            this.surface = shown || client === WAYLAND;
            this.minimized = false;
            this.maximized = 0;
            this.fullscreen = false;
            this.calls = [];
            this.draws = true;
            this.resizeable = true;
            this.suspend_state = shown ? 1 : 2;
            this.texture = Object.assign(new Emitter(), {get_texture: () => this.content ? {} : null});
            this.actor = Object.assign(new Emitter(), {
                meta_window: this,
                get_texture: () => this.surface ? this.texture : null,
            });
        }

        get_window_type() { return this.type; }
        get_transient_for() { return this.parent; }
        get_client_type() { return this.client; }
        get_stable_sequence() { return this.id; }
        get_id() { return this.id; }
        get_pid() { return 100 + this.id; }
        get_title() { return this.title; }
        get_wm_class() { return this.app; }
        get_wm_class_instance() { return this.app; }
        get_gtk_application_id() { return null; }
        get_sandboxed_app_id() { return null; }
        get_frame_rect() { return {...this.frame}; }
        get_monitor() { return this.monitor; }
        get_workspace() { return this.workspace; }
        get_compositor_private() { return this.actor; }
        get_maximized() { return this.maximized; }
        is_fullscreen() { return this.fullscreen; }
        is_on_all_workspaces() { return false; }
        is_override_redirect() { return false; }
        has_focus() { return false; }
        can_close() { return true; }
        delete() { this.calls.push(['delete']); }
        unset_demands_attention() {}
        activate() { throw new Error('a window was activated'); }
        focus() { throw new Error('a window was focused'); }
        raise() { throw new Error('a window was raised'); }

        change_workspace(workspace) {
            this.calls.push(['change_workspace', settings.get('workspace-names')[workspace.index()]]);
            if (workspace !== this.workspace) {
                this.workspace = workspace;
                this.emit('workspace-changed');
            }
        }

        move_to_monitor(index) {
            this.calls.push(['move_to_monitor', index]);
            this.relocate(index);
        }

        move_resize_frame(_user, x, y, width, height) {
            this.calls.push(['move_resize_frame', x, y, width, height]);
            this.resize({x, y, width, height});
        }

        resize({x, y, width, height}) {
            const resized = width !== this.frame.width || height !== this.frame.height;
            this.frame = this.draws ? {x, y, width, height} : {...this.frame, x, y};
            if (resized && this.draws) {
                source(laters, () => {
                    this.emit('size-changed');
                    this.redraw();
                });
            }
        }

        maximize() { this.calls.push(['maximize']); this.maximized = 3; }
        unmaximize() { this.calls.push(['unmaximize']); this.maximized = 0; }
        make_fullscreen() {
            this.calls.push(['make_fullscreen']);
            this.fullscreen = true;
            this.resize(Main.layoutManager.monitors[this.monitor]);
        }
        unmake_fullscreen() { this.calls.push(['unmake_fullscreen']); this.fullscreen = false; }
        minimize() { this.calls.push(['minimize']); this.minimized = true; this.emit('notify::minimized'); }
        unminimize() { this.calls.push(['unminimize']); this.minimized = false; this.emit('notify::minimized'); }

        // The compositor side of the tests.
        relocate(index) {
            if (index !== this.monitor) {
                const old = this.monitor;
                this.monitor = index;
                this.emit('monitor-changed', old);
            }
        }

        // The first commit: a size, later the content.
        draw() {
            this.frame = {x: 1100, y: 100, width: 600, height: 400};
            this.content = true;
            this.emit('size-changed');
        }

        // An X11 window has its size and place before the surface it draws on.
        drawLate() {
            this.surface = true;
            this.actor.emit('child-added');
            this.content = true;
            this.redraw();
        }

        // The app has drawn the size it was asked for.
        redraw() { this.texture.emit('size-changed'); }

        show() {
            this.visible(true);
            this.emit('shown');
        }

        // On a hidden workspace, minimized or covered by other windows: not visible.
        visible(value) {
            this.suspend_state = value ? 1 : 2;
            this.emit('notify::suspend-state');
        }

        close() {
            windows.splice(windows.indexOf(this), 1);
            this.emit('unmanaged');
        }

        count(name) { return this.calls.filter(call => call[0] === name).length; }
    }

    const display = Object.assign(new Emitter(), {
        list_all_windows: () => [...windows],
        get_monitor_scale: () => 1,
        get_current_time: () => 1,
    });
    const overview = new Emitter();
    const shield = Object.assign(new Emitter(), {active: false, locked: false});
    const layout = Object.assign(new Emitter(), {monitors: [], primaryIndex: 0});
    const Main = {layoutManager: layout, overview, screenShield: shield};
    const applyDisplays = () => {
        layout.monitors = displayList.map((item, index) =>
            ({index, x: item.x, y: 0, width: item.width, height: item.height}));
        layout.primaryIndex = Math.max(0, displayList.findIndex(item => item.primary));
    };
    applyDisplays();

    class Settings {
        get_strv(key) { return [...settings.get(key)]; }
        set_strv(key, value) { settings.set(key, [...value]); }
        get_int(key) { return settings.get(key); }
        set_int(key, value) { settings.set(key, value); }
        get_string(key) { return settings.get(key); }
        set_string(key, value) { settings.set(key, value); }
        get_boolean(key) { return settings.get(key); }
    }

    const bus = {
        signal_subscribe: (...args) => { displayConfigChanged = args.at(-1); return 1; },
        signal_unsubscribe: () => {},
        call(...args) {
            const failed = api.failReads;
            api.reads++;
            const logical = displayList.map(item => [item.x, 0, 1, 0, Boolean(item.primary),
                [[item.connector, item.vendor, item.product, item.serial]], {}]);
            replies.push(() => args.at(-1)({call_finish: () => {
                if (failed)
                    throw new Error('no reply');
                return {deepUnpack: () => [1, [], logical, {}]};
            }}, null));
        },
    };
    const Gio = {
        Settings,
        Cancellable: class { cancel() {} },
        DBus: {session: bus},
        DBusCallFlags: {}, DBusSignalFlags: {}, BusNameOwnerFlags: {},
        DBusExportedObject: {wrapJSObject: () => ({export: () => {}, unexport: () => {}})},
        bus_own_name_on_connection: () => 1,
        bus_unown_name: () => {},
    };
    const GLib = {
        SOURCE_REMOVE: false, SOURCE_CONTINUE: true, PRIORITY_DEFAULT: 0,
        FileTest: {EXISTS: 1},
        uuid_string_random: () => `epoch-${++sequence}`,
        get_monotonic_time: () => now * 1000,
        timeout_add: (_priority, ms, callback) => source(timers, {at: now + ms, ms, callback}),
        source_remove: id => timers.delete(id),
        get_user_state_dir: () => '/state',
        build_filenamev: parts => parts.join('/'),
        path_get_dirname: path => path.slice(0, path.lastIndexOf('/')),
        mkdir_with_parents: () => 0,
        file_test: path => files.has(path),
        file_get_contents: path => [true, new TextEncoder().encode(files.get(path))],
        file_set_contents: (path, value) => files.set(path, value),
        unlink: path => files.delete(path),
    };
    const Meta = {
        WindowType: {NORMAL, DESKTOP: 1, DOCK: 2, DIALOG},
        WindowClientType: {WAYLAND, X11},
        LaterType: {CALC_SHOWING: 1, BEFORE_REDRAW: 2},
        MaximizeFlags: {BOTH: 3},
        GrabOp: {MOVING: 1, KEYBOARD_MOVING: 2},
    };
    const global = {
        display,
        workspace_manager: manager,
        get_window_actors: () => windows.map(window => window.actor),
        get_current_time: () => 1,
        compositor: {get_laters: () => ({
            add: (_type, callback) => source(laters, callback),
            remove: id => laters.delete(id),
        })},
    };
    const note = line => logs.push(line);
    const Extension = runInNewContext(`${SOURCE}\nGnomeWinCtlExtension;`, {
        ...monitorPolicy, ...quietRestore, BUILD_REVISION: 'test-revision',
        Extension: class {}, GLib, Gio, Meta, Main, global, TextDecoder,
        console: {log: note, warn: note, error: note},
    });
    const extension = new Extension();

    // Run what the main loop would run within `ms`.
    function advance(ms = 0) {
        const end = now + ms;
        for (;;) {
            while (replies.length || laters.size) {
                replies.splice(0).forEach(reply => reply());
                for (const [id, callback] of [...laters]) {
                    if (laters.delete(id))
                        callback();
                }
            }
            const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due)
                break;
            const [id, timer] = due;
            now = Math.max(now, timer.at);
            if (!timer.callback())
                timers.delete(id);
            else
                timer.at += timer.ms;
        }
        now = end;
    }

    const api = {
        extension, logs, files, settings, windows, advance,
        reads: 0,
        failReads: false,
        focus(window) { display.focus_window = window; },
        names: () => settings.get('workspace-names'),
        enable() {
            extension.enable();
            advance();
            return api;
        },
        // An existing, already shown window.
        open(options = {}) {
            const window = new Window({shown: true, ...options, workspace: slots[options.on ?? active.index()]});
            windows.push(window);
            if (extension._records) {
                display.emit('window-created', window);
                extension._records.get(window) && Object.assign(extension._records.get(window), {ready: true, shown: true});
                extension._records.get(window) && extension._rememberMonitor(window, extension._records.get(window));
            }
            return window;
        },
        // A new window, before its first size.
        create(options = {}) {
            const window = new Window({...options, workspace: options.on === undefined ? active : slots[options.on]});
            windows.push(window);
            display.emit('window-created', window);
            return window;
        },
        activate(name) { active = slots[settings.get('workspace-names').indexOf(name)]; },
        workspaceOf: window => settings.get('workspace-names')[window.workspace.index()],
        lease(expected, {token = 'restore', seconds = 200} = {}) {
            return JSON.parse(extension.QuietRestore(token, seconds, JSON.stringify({
                app_ids: [...new Set(expected.map(([, app]) => app))],
                windows: expected.map(([key, app, workspace]) => ({key, app_ids: [app], workspace})),
            })));
        },
        place: (window, target) => JSON.parse(extension.PlaceWindow(JSON.stringify({id: window.id}), JSON.stringify(target))),
        state: () => JSON.parse(extension.GetState()),
        listed: window => api.state().windows.find(item => item.id === window.id),
        lock(locked) {
            shield.locked = locked;
            shield.emit('locked-changed');
        },
        // Unplug or plug displays: GNOME moves the windows before it says so.
        displays(next, moves = []) {
            displayList = next;
            applyDisplays();
            for (const [window, index] of moves)
                window.relocate(index);
            layout.emit('monitors-changed');
            displayConfigChanged();
        },
        drag(window, move) {
            display.emit('grab-op-begin', window, 1);
            move();
            display.emit('grab-op-end', window, 1);
        },
        overviewDrag(window, move) {
            overview.emit('window-drag-begin', window);
            move();
            overview.emit('window-drag-end', window);
        },
        slot: index => slots[index],
    };
    return api;
}
