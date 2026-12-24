import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import * as monitorPolicy from '../extension/gnome-winctl-v3@sagecat.local/monitorPolicy.js';
import * as windowPlacement from '../extension/gnome-winctl-v3@sagecat.local/windowPlacement.js';
import * as requests from '../extension/gnome-winctl-v3@sagecat.local/placementRequests.js';
import * as quietRestore from '../extension/gnome-winctl-v3@sagecat.local/quietRestore.js';

function fixture({Gio = {}, Main = {}, Meta = {}, display = {}, getWindowActors = () => []} = {}) {
    let clock = 0;
    const timers = new Map();
    let next = 0;
    const workspaces = [0, 1].map(index => ({index: () => index,
        get_work_area_for_monitor: monitor => ({x: monitor * 1000, y: 30, width: 1000, height: 970})}));
    let active = workspaces[0];
    const manager = {n_workspaces: 2, get_workspace_by_index: index => workspaces[index],
        get_active_workspace: () => active, get_active_workspace_index: () => active.index()};
    const GLib = {
        get_monotonic_time: () => clock, uuid_string_random: () => `token-${++next}`,
        timeout_add: (_priority, _ms, callback) => { const id = ++next; timers.set(id, callback); return id; },
        source_remove: id => timers.delete(id), SOURCE_REMOVE: false, SOURCE_CONTINUE: true,
    };
    const source = readFileSync(new URL('../extension/gnome-winctl-v3@sagecat.local/extension.js', import.meta.url), 'utf8');
    const ExtensionClass = runInNewContext(source.replace(/^import[\s\S]*?;\n/gm, '').replace('export default class', 'class') + '\nGnomeWinCtlExtension;', {
        ...monitorPolicy, ...windowPlacement, ...requests, ...quietRestore, BUILD_REVISION: 'test-revision',
        Extension: class {}, GLib, Gio, Main, console, Clutter: {EventType: {}},
        Meta: {GrabOp: {}, DisplayDirection: {}, WindowType: {NORMAL: 0}, Workspace: {prototype: {}}, TabList: {}, ...Meta},
        global: {display, workspace_manager: manager, get_window_actors: getWindowActors, get_current_time: () => 100},
    });
    const extension = Object.create(ExtensionClass.prototype);
    extension._enableEpoch = 'epoch-one';
    extension._requests = new requests.PlacementRequests(GLib.get_monotonic_time);
    extension._expectations = [];
    extension._retrySources = new Set();
    extension._windowSequence = 0;
    extension._monitorRecords = new Map();
    extension._screenUnavailable = () => false;
    extension._trackWindow = () => true;
    extension._workspaceSettings = {get_strv: () => ['One', 'Two']};
    let monitors = [{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'A'},
        {index: 1, x: 1000, y: 0, width: 1000, height: 1000, serial: 'B'}];
    extension._monitors = () => monitors;
    const window = {
        workspace: workspaces[0], monitor: 0, geometry: {x: 0, y: 0, width: 100, height: 100}, state: 'normal',
        get_workspace() { return this.workspace; }, change_workspace(value) { this.workspace = value; },
        get_stable_sequence: () => 42, get_window_type: () => 0,
    };
    extension._windowRecord = value => ({workspace: value.workspace.index(), monitor: value.monitor, geometry: value.geometry, state: value.state});
    extension._beginExplicitPlacement = value => {
        let record = extension._monitorRecords.get(value);
        if (!record) { record = {dragCount: 0}; extension._monitorRecords.set(value, record); }
        extension._awaitInitialFrame(value, record);
        record.deferredPlacement = null;
        return record;
    };
    extension._endExplicitPlacement = () => {};
    extension._applyResolvedPlacement = (value, target) => { value.monitor = target.monitor; value.geometry = target.geometry; value.state = target.state; };
    function tick(elapsed = 100000) {
        clock += elapsed;
        for (const [id, callback] of [...timers]) {
            if (callback() === false) timers.delete(id);
        }
    }
    return {extension, window, timers, tick, manager,
        activate: index => { active = workspaces[index]; },
        setMonitors: value => { monitors = value; },
        advance: amount => { clock += amount; }};
}

const target = {workspace: 1, monitor: 1, geometry: {x: 20, y: 30, width: 200, height: 100}, clamp: false};

function closeFixture() {
    const types = {NORMAL: 0, DESKTOP: 1, DOCK: 2, DIALOG: 3, MODAL_DIALOG: 4, UTILITY: 5};
    const clients = {WAYLAND: 0, X11: 1};
    const windows = [];
    const actorWindows = [];
    const requests = [];
    const f = fixture({
        display: {list_all_windows: () => windows},
        Meta: {WindowType: types, WindowClientType: clients},
        getWindowActors: () => actorWindows.map(meta_window => ({meta_window})),
    });
    f.extension._mutterSettings = {get_boolean: () => false};
    f.extension._monitorPolicyState = () => ({});
    f.extension._windowRecord = window => ({id: window.id, pid: window.pid, workspace: window.workspace.index()});
    const windowOn = (index, properties = {}, listed = true) => {
        const window = {
            id: 42 + windows.length, pid: 123, workspace: f.manager.get_workspace_by_index(index),
            type: types.NORMAL, client: clients.WAYLAND, parent: null, sticky: false, override: false, closable: true,
            ...properties,
            get_stable_sequence() { return this.id; },
            get_pid() { return this.pid; },
            get_workspace() { return this.workspace; },
            get_window_type() { return this.type; },
            get_client_type() { return this.client; },
            get_transient_for() { return this.parent; },
            is_on_all_workspaces() { return this.sticky; },
            is_override_redirect() { return this.override; },
            can_close() { return this.closable; },
            get_title() { return this.title ?? ''; },
            get_wm_class() { return this.wmClass ?? ''; },
            delete(time) { requests.push([this.id, time]); },
        };
        windows.push(window);
        if (listed)
            actorWindows.push(window);
        return window;
    };
    const window = windowOn(1);
    const identity = {id: window.id, pid: window.pid, workspace: 1, epoch: f.extension._enableEpoch};
    const close = (patch = {}) => JSON.parse(f.extension.CloseWindow(JSON.stringify({...identity, ...patch})));
    return {...f, requests, window, windowOn, windows, types, clients, close};
}

test('native close targets an exact inactive window even when another workspace shares its PID', () => {
    const f = closeFixture();
    f.windowOn(0);
    assert.equal(f.close({workspace_name: 'Two'}).status, 'requested');
    assert.deepEqual(f.requests, [[f.window.id, 100]]);
    assert.equal(f.manager.get_active_workspace().index(), 0);
    f.windows.shift();
    assert.equal(f.close().status, 'absent');
    assert.deepEqual(JSON.parse(f.extension.ListWindows()).map(window => window.id), [43]);
    assert.deepEqual(f.requests, [[f.window.id, 100]]);
});

test('stale epoch, changed PID or workspace, invalid inputs and ambiguous IDs refuse natively', () => {
    const f = closeFixture();
    assert.equal(f.close({id: '42'}).reason, 'invalid_request');
    assert.equal(f.close({pid: 0}).reason, 'invalid_request');
    assert.equal(f.close({pid: 456}).reason, 'pid_changed');
    assert.equal(f.close({workspace: 0}).reason, 'workspace_changed');
    assert.equal(f.close({workspace: 2}).reason, 'missing_workspace');
    f.extension._enableEpoch = 'epoch-two';
    assert.equal(f.close().reason, 'stale_epoch');
    assert.equal(f.close({id: 98}).reason, 'stale_epoch');
    f.windowOn(0, {id: 42});
    assert.equal(f.close({epoch: 'epoch-two'}).reason, 'ambiguous_id');
    assert.deepEqual(f.requests, []);
});

test('native close protects sticky windows, dialogs, transient parents and unsupported clients', () => {
    const f = closeFixture();
    const parent = f.windowOn(0);
    const dialog = f.windowOn(1, {type: f.types.DIALOG, parent: f.window});
    assert.equal(f.close().reason, 'transient');
    assert.equal(f.close({id: dialog.id}).reason, 'unsupported_window');
    f.windows.pop();
    f.window.parent = parent;
    assert.equal(f.close().reason, 'transient');
    f.window.parent = null;
    f.window.sticky = true;
    assert.equal(f.close().reason, 'sticky');
    f.window.sticky = false;
    f.window.client = f.clients.X11;
    assert.equal(f.close().reason, 'unsupported_client');
    f.window.client = f.clients.WAYLAND;
    f.window.closable = false;
    assert.equal(f.close().reason, 'not_closable');
    assert.deepEqual(f.requests, []);
});

test('named close rechecks screen, static workspace identity and standalone dialogs', () => {
    const f = closeFixture();
    const name = {workspace_name: 'Two'};
    f.extension._screenUnavailable = () => true;
    assert.equal(f.close(name).reason, 'screen_unavailable');
    f.extension._screenUnavailable = () => false;
    f.extension._mutterSettings.get_boolean = () => true;
    assert.equal(f.close(name).reason, 'dynamic_workspaces');
    f.extension._mutterSettings.get_boolean = () => false;
    f.extension._workspaceSettings.get_strv = () => ['Two', 'Two'];
    assert.equal(f.close(name).reason, 'workspace_name_changed');
    f.extension._workspaceSettings.get_strv = () => ['One', 'Renamed'];
    assert.equal(f.close(name).reason, 'workspace_name_changed');
    f.extension._workspaceSettings.get_strv = () => ['One', 'Two'];
    f.windowOn(1, {type: f.types.DIALOG});
    assert.equal(f.close(name).reason, 'workspace_blocked');
    assert.deepEqual(f.requests, []);
});

test('X11 windows close only with explicit consent and keep every other blocker', () => {
    const f = closeFixture();
    f.window.client = f.clients.X11;
    assert.equal(f.close().reason, 'unsupported_client');
    assert.equal(f.close({allow_x11: false}).reason, 'unsupported_client');
    assert.equal(f.close({allow_x11: 'yes'}).reason, 'invalid_request');
    assert.deepEqual(f.requests, []);
    assert.equal(f.close({allow_x11: true, workspace_name: 'Two'}).status, 'requested');
    assert.deepEqual(f.requests, [[f.window.id, 100]]);
    f.requests.length = 0;
    const parent = f.windowOn(0);
    for (const [patch, reason] of [
        [{type: f.types.DIALOG}, 'unsupported_window'], [{override: true}, 'unsupported_window'],
        [{sticky: true}, 'sticky'], [{parent}, 'transient'], [{closable: false}, 'not_closable'],
        [{pid: -1}, 'invalid_pid'],
    ]) {
        const window = f.windowOn(0, {client: f.clients.X11, ...patch});
        const identity = {id: window.id, pid: window.pid > 0 ? window.pid : 123, workspace: 0};
        assert.equal(f.close({...identity, allow_x11: true}).reason, reason, reason);
    }
    f.extension._enableEpoch = 'epoch-two';
    assert.equal(f.close({allow_x11: true}).reason, 'stale_epoch');
    f.extension._enableEpoch = 'epoch-one';
    f.extension._screenUnavailable = () => true;
    assert.equal(f.close({allow_x11: true}).reason, 'screen_unavailable');
    f.extension._screenUnavailable = () => false;
    f.windowOn(1, {type: f.types.DIALOG});
    assert.equal(f.close({allow_x11: true, workspace_name: 'Two'}).reason, 'workspace_blocked');
    assert.deepEqual(f.requests, []);
});

test('X11 close refuses a shared client outside the exact workspace', () => {
    const f = closeFixture();
    f.window.client = f.clients.X11;
    const sibling = f.windowOn(0, {pid: f.window.pid, client: f.clients.X11});
    const refusal = f.close({allow_x11: true});
    assert.equal(refusal.reason, 'shared_x11_client');
    assert.match(refusal.message, /outside the requested workspace/);
    assert.deepEqual(f.requests, []);
    sibling.workspace = f.window.workspace;
    sibling.sticky = true;
    assert.equal(f.close({allow_x11: true}).reason, 'shared_x11_client');
    assert.deepEqual(f.requests, []);
    sibling.sticky = false;
    assert.equal(f.close({allow_x11: true}).status, 'requested');
    assert.deepEqual(f.requests, [[f.window.id, 100]]);
});

test('transient consent closes the family deepest first and keeps every other check', () => {
    const f = closeFixture();
    const child = f.windowOn(1, {parent: f.window});
    const grandchild = f.windowOn(1, {parent: child});
    const other = f.windowOn(1);
    // Without consent the parent and the child stay protected.
    assert.equal(f.close().reason, 'transient');
    assert.equal(f.close({id: child.id}).reason, 'transient');
    assert.deepEqual(f.requests, []);
    const state = JSON.parse(f.extension.GetState());
    assert.deepEqual(state.windows.map(window => [window.id, window.transient_for]), [
        [f.window.id, null], [child.id, f.window.id], [grandchild.id, child.id], [other.id, null]]);
    const closed = f.close({allow_transient: true});
    assert.deepEqual(closed, {status: 'requested', closed: [grandchild.id, child.id, f.window.id]});
    assert.deepEqual(f.requests, [[grandchild.id, 100], [child.id, 100], [f.window.id, 100]]);
    f.requests.length = 0;
    // A transient window alone is closed directly.
    assert.deepEqual(f.close({id: child.id, allow_transient: true}).closed, [grandchild.id, child.id]);
    assert.deepEqual(f.close({id: grandchild.id, allow_transient: true}).closed, [grandchild.id]);
    assert.equal(f.close({allow_transient: 1}).reason, 'invalid_request');
});

test('transient consent still refuses a family with an unsafe member before any delete', () => {
    for (const [patch, reason] of [
        [{client: 1}, 'unsupported_client'], [{closable: false}, 'not_closable'],
        [{sticky: true}, 'sticky'], [{override: true}, 'unsupported_window'], [{pid: -1}, 'invalid_pid'],
    ]) {
        const f = closeFixture();
        const child = f.windowOn(1, {parent: f.window, ...patch});
        assert.equal(f.close({allow_transient: true}).reason, reason, reason);
        assert.deepEqual(f.requests, [], reason);
        child.client = 0;
    }
    const f = closeFixture();
    const child = f.windowOn(1, {parent: f.window, client: f.clients.X11});
    assert.equal(f.close({allow_transient: true}).reason, 'unsupported_client');
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.close({allow_transient: true, allow_x11: true}).closed, [child.id, f.window.id]);
    assert.equal(f.window.client, f.clients.WAYLAND);
});

test('other_windows lists managed windows missing from the main list and workspaces name their blockers', () => {
    const f = closeFixture();
    const dialog = f.windowOn(1, {type: f.types.DIALOG, parent: f.window, title: 'Prefs', wmClass: 'app'});
    const utility = f.windowOn(0, {type: f.types.UTILITY, client: f.clients.X11, sticky: true});
    const modal = f.windowOn(1, {type: f.types.MODAL_DIALOG});
    const actorless = f.windowOn(0, {}, false);
    f.windowOn(1, {type: f.types.DESKTOP});
    f.windowOn(1, {type: f.types.DOCK});
    f.windowOn(1, {type: f.types.DIALOG, override: true});
    const state = JSON.parse(f.extension.GetState());
    assert.deepEqual(state.other_windows.map(window => [window.id, window.type]), [
        [dialog.id, 'dialog'], [utility.id, 'utility'], [modal.id, 'modal_dialog'], [actorless.id, 'normal']]);
    assert.deepEqual(state.other_windows[0], {
        id: dialog.id, pid: 123, type: 'dialog', workspace: 1, sticky: false, transient_for: f.window.id,
        title: 'Prefs', wm_class: 'app', client_type: 'wayland', desktop_icons: false, close_blocker: 'unsupported_window'});
    assert.deepEqual([state.other_windows[1].sticky, state.other_windows[1].client_type,
        state.other_windows[1].close_blocker], [true, 'x11', 'unsupported_window']);
    assert.equal(state.other_windows[3].close_blocker, null);
    assert.equal(state.other_windows[3].workspace, 0);
    // Sticky windows are listed but are not blockers; the count stays for compatibility.
    assert.deepEqual(state.workspaces.map(workspace => [workspace.blocking_windows, workspace.blockers]), [
        [1, [actorless.id]], [2, [dialog.id, modal.id]]]);
});

test('desktop icon windows are listed as such but never block a workspace', () => {
    const f = editFixture();
    const icons = f.windowAt(1, {customJS_ding: {}, wmClass: 'gjs', title: 'Desktop Icons 1'}, false);
    let state = JSON.parse(f.extension.GetState());
    assert.deepEqual(state.workspaces.map(workspace => [workspace.blocking_windows, workspace.blockers]),
        [[0, []], [0, []], [0, []]]);
    const entry = state.other_windows.find(window => window.id === icons.id);
    assert.equal(entry.desktop_icons, true);
    assert.equal(entry.wm_class, 'gjs');
    // Named close and removal treat the workspace as empty.
    const listed = f.windowAt(1);
    assert.equal(f.close({id: listed.id, workspace: 1, workspace_name: 'Two'}).status, 'requested');
    f.windows.splice(f.windows.indexOf(listed), 1);
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'Two'}).status, 'removed');
    // An unmarked non-NORMAL window still blocks, and is not flagged.
    const dialog = f.windowAt(1, {type: f.types.DIALOG});
    state = JSON.parse(f.extension.GetState());
    assert.deepEqual(state.workspaces[1].blockers, [dialog.id]);
    assert.equal(state.other_windows.find(window => window.id === dialog.id).desktop_icons, false);
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'Three'}).reason, 'workspace_blocked');
    const late = f.windowAt(1);
    assert.equal(f.close({id: late.id, workspace: 1, workspace_name: 'Three'}).reason, 'workspace_blocked');
});

test('window list reports the client type and capabilities advertise the new operations', () => {
    const f = closeFixture();
    f.windowOn(0, {client: f.clients.X11});
    const state = JSON.parse(f.extension.GetState());
    assert.deepEqual(state.windows.map(window => [window.client_type, window.close_blocker]), [
        ['wayland', null], ['x11', 'unsupported_client'],
    ]);
    assert.ok(state.capabilities.includes('close_x11_window'));
    assert.ok(state.capabilities.includes('close_transient'));
    assert.ok(state.capabilities.includes('edit_workspaces'));
    assert.ok(JSON.parse(f.extension.GetCapabilities()).capabilities.includes('edit_workspaces'));
});

function editFixture(names = ['One', 'Two', 'Three']) {
    const f = closeFixture();
    const settings = {names: [...names], num: names.length, log: []};
    const list = [];
    const make = () => {
        const workspace = {index: () => list.indexOf(workspace), get_work_area_for_monitor: () => ({x: 0, y: 0, width: 1, height: 1})};
        return workspace;
    };
    for (let i = 0; i < names.length; i++) list.push(make());
    f.windows.length = 0;
    Object.defineProperty(f.manager, 'n_workspaces', {get: () => list.length});
    f.manager.get_workspace_by_index = index => list[index];
    f.manager.remove_workspace = workspace => { settings.log.push('remove'); list.splice(list.indexOf(workspace), 1); };
    f.manager.append_new_workspace = () => { settings.log.push('append'); const w = make(); list.push(w); return w; };
    f.manager.reorder_workspace = (workspace, index) => {
        settings.log.push('reorder'); list.splice(list.indexOf(workspace), 1); list.splice(index, 0, workspace);
    };
    f.extension._workspaceSettings = {
        get_strv: () => [...settings.names], set_strv: (_key, value) => { settings.log.push('names'); settings.names = [...value]; },
        get_int: () => settings.num, set_int: (_key, value) => { settings.log.push('num'); settings.num = value; },
    };
    const windowAt = (index, properties = {}, listed = true) => f.windowOn(0, {workspace: list[index], ...properties}, listed);
    const call = (method, patch = {}) => JSON.parse(f.extension[method](JSON.stringify({epoch: 'epoch-one', ...patch})));
    return {...f, settings, list, windowAt, call};
}

test('workspace removal refuses unsafe requests and changes nothing', () => {
    const f = editFixture();
    const base = {index: 1, workspace_name: 'Two'};
    const refuse = (patch, reason) => {
        const before = [...f.settings.names];
        assert.equal(f.call('RemoveWorkspace', {...base, ...patch}).reason, reason, reason);
        assert.deepEqual(f.settings.names, before);
        assert.equal(f.list.length, 3);
    };
    refuse({epoch: 'old'}, 'stale_epoch');
    refuse({index: '1'}, 'invalid_request');
    refuse({workspace_name: ''}, 'invalid_request');
    refuse({index: 5, workspace_name: 'X'}, 'missing_workspace');
    refuse({workspace_name: 'One'}, 'workspace_name_changed');
    f.settings.names = ['One', 'Two', 'Two'];
    refuse({}, 'workspace_name_changed');
    f.settings.names = ['One', 'Two', 'Three'];
    f.extension._screenUnavailable = () => true;
    refuse({}, 'screen_unavailable');
    f.extension._screenUnavailable = () => false;
    f.extension._mutterSettings.get_boolean = () => true;
    refuse({}, 'dynamic_workspaces');
    f.extension._mutterSettings.get_boolean = () => false;
    for (const properties of [{}, {type: f.types.DIALOG}, {client: f.clients.X11}]) {
        const window = f.windowAt(1, properties);
        refuse({}, 'workspace_blocked');
        f.windows.splice(f.windows.indexOf(window), 1);
    }
    assert.deepEqual(f.settings.log, []);
});

test('workspace removal ignores sticky, desktop, dock and override-redirect windows and refuses the last workspace', () => {
    const f = editFixture();
    f.windowAt(1, {sticky: true});
    f.windowAt(1, {type: f.types.DESKTOP});
    f.windowAt(1, {type: f.types.DOCK});
    f.windowAt(1, {override: true});
    const kept = f.windowAt(2);
    const result = f.call('RemoveWorkspace', {index: 1, workspace_name: 'Two'});
    assert.deepEqual(result, {status: 'removed', workspaces: [{index: 0, name: 'One'}, {index: 1, name: 'Three'}]});
    assert.deepEqual(f.settings.names, ['One', 'Three']);
    assert.equal(f.settings.num, 2);
    assert.equal(f.list.length, 2);
    assert.equal(kept.workspace.index(), 1);
    assert.deepEqual(f.settings.log, ['remove', 'names', 'num']);
    const single = editFixture(['Only']);
    assert.equal(single.call('RemoveWorkspace', {index: 0, workspace_name: 'Only'}).reason, 'last_workspace');
    assert.equal(single.list.length, 1);
});

test('workspace removal keeps names aligned when the stored list is short or long', () => {
    const f = editFixture(['One', 'Two', 'Three']);
    f.settings.names = ['One', 'Two'];
    assert.deepEqual(f.call('RemoveWorkspace', {index: 1, workspace_name: 'Two'}).workspaces,
        [{index: 0, name: 'One'}, {index: 1, name: ''}]);
    const g = editFixture(['One', 'Two']);
    g.settings.names = ['One', 'Two', 'Stale'];
    g.call('RemoveWorkspace', {index: 0, workspace_name: 'One'});
    assert.deepEqual(g.settings.names, ['Two']);
});

test('workspace insertion refuses unsafe requests and changes nothing', () => {
    const f = editFixture();
    const refuse = (patch, reason) => {
        assert.equal(f.call('InsertWorkspace', {index: 1, workspace_name: 'New', ...patch}).reason, reason, reason);
        assert.deepEqual(f.settings.names, ['One', 'Two', 'Three']);
        assert.equal(f.list.length, 3);
    };
    refuse({workspace_name: 'Two'}, 'workspace_exists');
    refuse({index: 4}, 'invalid_index');
    refuse({index: -1}, 'invalid_request');
    refuse({workspace_name: 5}, 'invalid_request');
    refuse({epoch: 'old'}, 'stale_epoch');
    f.extension._screenUnavailable = () => true;
    refuse({}, 'screen_unavailable');
    f.extension._screenUnavailable = () => false;
    f.extension._mutterSettings.get_boolean = () => true;
    refuse({}, 'dynamic_workspaces');
    assert.deepEqual(f.settings.log, []);
});

test('workspace edits refuse while a placement, deferred placement or reservation holds indices', () => {
    const f = editFixture();
    const edits = () => [
        f.call('RemoveWorkspace', {index: 1, workspace_name: 'Two'}),
        f.call('InsertWorkspace', {index: 1, workspace_name: 'New'}),
    ];
    const refused = () => edits().map(result => result.reason);
    const unchanged = () => {
        assert.deepEqual(f.settings.names, ['One', 'Two', 'Three']);
        assert.deepEqual(f.settings.log, []);
    };
    // A pending expectation: an accepted request plus its reservation.
    f.extension._requests.create('reserved', target, null);
    f.extension._expectations.push({token: 'reserved', selector: {}, minSequence: 0});
    assert.deepEqual(refused(), ['placements_pending', 'placements_pending']);
    unchanged();
    f.extension._requests.update('reserved', 'cancelled');
    f.extension._expectations.length = 0;
    // An active (applied) request still blocks.
    f.extension._requests.create('applied', target, null);
    f.extension._requests.update('applied', 'applied');
    assert.deepEqual(refused(), ['placements_pending', 'placements_pending']);
    unchanged();
    f.extension._requests.update('applied', 'cancelled');
    assert.equal(f.call('InsertWorkspace', {index: 1, workspace_name: 'New'}).status, 'inserted');
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'New'}).status, 'removed');
});

function deferFixture(names = ['A', 'B', 'C', 'D']) {
    const f = editFixture(names);
    const defer = (token, workspace) => {
        const intent = {workspace, monitor: 1, geometry: target.geometry};
        f.extension._requests.create(token, intent, null);
        f.extension._requests.update(token, 'deferred', {deferred: true, target: intent, resolved_target: {...intent}});
        const owner = {};
        f.extension._monitorRecords.set(owner, {deferredPlacement: {token, target: intent}});
        return {intent, record: f.extension._monitorRecords.get(owner)};
    };
    return {...f, defer, stored: token => f.extension._requests.get(token)};
}

test('a deferred placement does not block edits and follows its named workspace', () => {
    for (const [method, patch, expected] of [
        ['InsertWorkspace', {index: 2, workspace_name: 'New'}, [0, 1, 3, 4]],
        ['InsertWorkspace', {index: 0, workspace_name: 'New'}, [1, 2, 3, 4]],
        ['InsertWorkspace', {index: 4, workspace_name: 'New'}, [0, 1, 2, 3]],
        ['RemoveWorkspace', {index: 1, workspace_name: 'B'}, [0, null, 1, 2]],
        ['RemoveWorkspace', {index: 3, workspace_name: 'D'}, [0, 1, 2, null]],
        ['RemoveWorkspace', {index: 0, workspace_name: 'A'}, [null, 0, 1, 2]],
    ]) {
        const f = deferFixture();
        const items = [0, 1, 2, 3].map(index => expected[index] === null ? null : f.defer(`t${index}`, index));
        const before = ['A', 'B', 'C', 'D'];
        const result = f.call(method, patch);
        assert.ok(['inserted', 'removed'].includes(result.status), `${method} ${JSON.stringify(patch)} ${result.reason}`);
        items.forEach((item, index) => {
            if (!item)
                return;
            const workspace = item.record.deferredPlacement.target.workspace;
            assert.equal(workspace, expected[index], `${method} ${patch.index} target ${index}`);
            // The window lands on the same named workspace after its monitor returns.
            assert.equal(f.settings.names[workspace], before[index]);
            assert.equal(f.stored(`t${index}`).target.workspace, expected[index]);
            assert.equal(f.stored(`t${index}`).resolved_target.workspace, expected[index]);
            assert.equal(f.stored(`t${index}`).status, 'deferred');
        });
    }
});

test('a deferred placement for the removed workspace refuses the removal and nothing shifts', () => {
    const f = deferFixture();
    const kept = f.defer('keep', 3);
    f.defer('gone', 1);
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'B'}).reason, 'placements_pending');
    assert.equal(kept.record.deferredPlacement.target.workspace, 3);
    assert.deepEqual(f.settings.log, []);
    assert.deepEqual(f.settings.names, ['A', 'B', 'C', 'D']);
    f.extension._requests.update('gone', 'cancelled');
    f.extension._monitorRecords.forEach(record => { if (record.deferredPlacement.token === 'gone') record.deferredPlacement = null; });
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'B'}).status, 'removed');
    assert.equal(kept.record.deferredPlacement.target.workspace, 2);
});

test('workspace insertion compares names without regard to case', () => {
    const f = editFixture(['Gaming', 'Two']);
    assert.equal(f.call('InsertWorkspace', {index: 1, workspace_name: 'gaming'}).reason, 'workspace_exists');
    assert.equal(f.call('InsertWorkspace', {index: 1, workspace_name: 'GAMING'}).reason, 'workspace_exists');
    assert.deepEqual(f.settings.names, ['Gaming', 'Two']);
    f.settings.names = ['Gaming', 'gaming'];
    assert.equal(f.call('RemoveWorkspace', {index: 1, workspace_name: 'gaming'}).reason, 'workspace_name_changed');
});

test('workspace insertion places the name at the slot and keeps windows on their workspaces', () => {
    const f = editFixture();
    const windows = [0, 1, 2].map(index => f.windowAt(index));
    const middle = f.call('InsertWorkspace', {index: 1, workspace_name: 'New'});
    assert.deepEqual(middle, {status: 'inserted', workspaces: [
        {index: 0, name: 'One'}, {index: 1, name: 'New'}, {index: 2, name: 'Two'}, {index: 3, name: 'Three'}]});
    assert.deepEqual(windows.map(window => window.workspace.index()), [0, 2, 3]);
    assert.equal(f.settings.num, 4);
    assert.deepEqual(f.settings.log, ['append', 'reorder', 'names', 'num']);
    assert.equal(f.call('InsertWorkspace', {index: 0, workspace_name: 'First'}).workspaces[0].name, 'First');
    assert.equal(f.call('InsertWorkspace', {index: 5, workspace_name: 'Last'}).workspaces[5].name, 'Last');
    assert.deepEqual(f.settings.names, ['First', 'One', 'New', 'Two', 'Three', 'Last']);
    assert.equal(f.list.length, 6);
    assert.deepEqual(windows.map(window => window.workspace.index()), [1, 3, 4]);
});

test('state exposes blockers and ignores desktop, dock and sticky windows when counting unnamed clients', () => {
    const f = closeFixture();
    f.extension._workspaceSettings.get_strv = () => ['', 'Two'];
    f.windowOn(1, {type: f.types.DIALOG, parent: f.window});
    const sticky = f.windowOn(1, {sticky: true});
    f.windowOn(1, {type: f.types.DESKTOP});
    f.windowOn(1, {type: f.types.DOCK});
    f.windowOn(1, {type: f.types.DIALOG, override: true});
    f.windowOn(1, {}, false);
    f.windowOn(0, {type: f.types.DIALOG, sticky: true});
    const state = JSON.parse(f.extension.GetState());
    assert.equal(state.enable_epoch, 'epoch-one');
    assert.equal(state.dynamic_workspaces, false);
    assert.equal(state.screen_unavailable, false);
    assert.ok(state.capabilities.includes('close_window'));
    assert.deepEqual(state.workspaces.map(workspace => [workspace.named, workspace.blocking_windows]), [[false, 0], [true, 2]]);
    assert.deepEqual(state.windows.map(window => [window.id, window.sticky, window.close_blocker]), [
        [f.window.id, false, 'transient'], [sticky.id, true, 'sticky'],
    ]);
});

test('windows retain a pending physical anchor alongside the observed compositor frame', () => {
    const f = closeFixture();
    f.extension._windowRecord = Object.getPrototypeOf(f.extension)._windowRecord;
    const frame = {x: 20, y: 30, width: 200, height: 100};
    Object.assign(f.window, {
        get_title: () => 'Terminal', get_monitor: () => 0, get_frame_rect: () => frame,
        has_focus: () => false, is_fullscreen: () => false, get_maximized: () => 0,
    });
    const listed = () => JSON.parse(f.extension.ListWindows())[0];
    const record = {workspaceRecoveryPending: true,
        anchor: monitorPolicy.captureMonitorAnchor({index: 1, x: 1000, connector: 'HDMI-2', serial: 'B'})};
    assert.equal(listed().monitor_intent, undefined);
    f.extension._monitorRecords.set(f.window, record);

    const observed = listed();
    assert.deepEqual(JSON.parse(f.extension.GetState()).windows[0], observed);
    assert.equal(observed.monitor, 0);
    assert.equal(observed.monitor_geometry.index, 0);
    assert.deepEqual(observed.geometry, frame);
    assert.deepEqual(observed.geometry_relative, frame);
    assert.equal(observed.monitor_intent.connector, 'HDMI-2');
    assert.equal(observed.monitor_intent.serial, 'B');
    assert.equal(observed.monitor_intent.fallback, null);
    assert.equal(requests.placementVerified(observed, {
        workspace: 1, monitor: 1, geometry: frame, state: 'normal',
    }), false);

    record.workspaceRecoveryPending = false;
    assert.equal(listed().monitor_intent, undefined);
    record.workspaceRecoveryPending = true;
    record.anchor = monitorPolicy.captureMonitorAnchor({index: 1, x: 1000});
    assert.equal(listed().monitor_intent, undefined);
});

function coveredClient() {
    const focus = {id: 'other-application'};
    const display = {focus_window: focus};
    const f = fixture({display, Meta: {MaximizeFlags: {BOTH: 3}}});
    let exposed = false;
    let raises = 0;
    Object.assign(f.window, {
        unminimize() {}, is_fullscreen: () => false, unmaximize() {},
        get_frame_rect() { return {...this.geometry}; },
        move_to_monitor(monitor) { this.monitor = monitor; },
        raise() { exposed = true; raises++; },
        activate() { assert.fail('placement must not activate the client'); },
        move_resize_frame(_userOp, x, y, width, height) {
            // A pending configure may hold position as well as size until the
            // covered client produces a new buffer.
            if (exposed)
                Object.assign(this.geometry, {x, y, width, height});
        },
    });
    f.extension._applyResolvedPlacement = Object.getPrototypeOf(f.extension)._applyResolvedPlacement;
    return {...f, display, focus, raises: () => raises};
}

test('covered client finishes an explicit resize and inactive handoff without taking focus', () => {
    const f = coveredClient();
    const staged = f.extension._applyPlacement(f.window, {...target, workspace: 0});
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(staged.token)).status, 'verified');
    assert.equal(f.raises(), 1);
    const final = f.extension._applyPlacement(f.window, target);
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(final.token)).status, 'verified');
    assert.equal(f.raises(), 1, 'settled handoff must not restack the window again');
    assert.equal(f.display.focus_window, f.focus);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('position-only placement exposes a pending client but a verified no-op does not restack it', () => {
    const f = coveredClient();
    const sameSize = {...target, workspace: 0, geometry: {...target.geometry, width: 100}};
    for (let attempt = 0; attempt < 2; attempt++) {
        const result = f.extension._applyPlacement(f.window, sameSize);
        f.tick();
        assert.equal(JSON.parse(f.extension.ExpectationStatus(result.token)).status, 'verified');
    }
    assert.equal(f.raises(), 1);
    assert.equal(f.display.focus_window, f.focus);
});

test('inactive or locked placement cannot expose a covered client', () => {
    for (const locked of [false, true]) {
        const f = coveredClient();
        f.extension._screenUnavailable = () => locked;
        const result = f.extension._applyPlacement(f.window, {...target, workspace: locked ? 0 : 1});
        assert.equal(result.status, 'deferred');
        assert.equal(f.raises(), 0);
        assert.equal(f.display.focus_window, f.focus);
    }
});

test('deferred placement remains owned, resolves reordered physical monitor, and verifies after replay', () => {
    const f = fixture();
    const result = f.extension._applyPlacement(f.window, target);
    assert.equal(result.status, 'deferred');
    assert.equal(result.placed, false);
    assert.ok(result.token);
    f.setMonitors([{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'B'},
        {index: 1, x: 1000, y: 0, width: 1000, height: 1000, serial: 'A'}]);
    f.activate(1);
    f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'test');
    f.tick();
    const status = JSON.parse(f.extension.ExpectationStatus(result.token));
    assert.equal(status.status, 'verified');
    assert.equal(status.window.monitor, 0);
    assert.equal(status.window.geometry.x, 20);
});

test('deferred replay failure reaches original token and is not retried as success', () => {
    const f = fixture();
    const result = f.extension._applyPlacement(f.window, target);
    f.activate(1);
    f.extension._applyResolvedPlacement = () => { throw Error('compositor rejected geometry'); };
    f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'test');
    const status = JSON.parse(f.extension.ExpectationStatus(result.token));
    assert.equal(status.status, 'failed');
    assert.match(status.message, /rejected/);
    assert.equal(f.extension._monitorRecords.get(f.window).deferredPlacement, null);
});

test('cancelled requests never replay, even when cancellation is repeated', () => {
    for (const repeat of [true, false]) {
        const f = fixture();
        const result = f.extension._applyPlacement(f.window, target);
        assert.equal(f.extension.CancelExpectation(result.token), true);
        if (repeat) assert.equal(f.extension.CancelExpectation(result.token), false);
        f.activate(1);
        let applied = false;
        f.extension._applyResolvedPlacement = () => { applied = true; };
        f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'test');
        assert.equal(applied, false);
    }
});

test('deferred intent survives the caller wait deadline but missing monitor fails closed', () => {
    const f = fixture();
    const result = f.extension._applyPlacement(f.window, target);
    f.advance(600000000);
    assert.equal(JSON.parse(f.extension.ExpectationStatus(result.token)).status, 'deferred');
    f.setMonitors([{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'A'}]);
    f.activate(1);
    f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'test');
    assert.equal(JSON.parse(f.extension.ExpectationStatus(result.token)).status, 'failed');
    assert.equal(f.window.monitor, 0);
    assert.equal(f.window.geometry.width, 100);
});

test('unmatched reservations expire without consuming a later new window', () => {
    const f = fixture();
    const token = f.extension.ExpectWindow('{"app_id":"app"}', JSON.stringify(target), 1000);
    f.advance(2000000);
    assert.equal(JSON.parse(f.extension.ExpectationStatus(token)).status, 'expired');
    assert.equal(f.extension._expectations.length, 0);
});

test('older window retry cannot consume a newly created expectation', () => {
    const f = fixture();
    f.extension._matches = () => true;
    f.extension._windowCreated(f.window);
    const token = f.extension.ExpectWindow('{"app_id":"app"}', JSON.stringify(target), 20000);
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(token)).status, 'accepted');
});

test('terminal request history is count and age bounded; active requests remain owned', () => {
    let now = 0;
    const ledger = new requests.PlacementRequests(() => now, {maxTerminal: 2, terminalAge: 10});
    ledger.create('active', {}, 100);
    for (const id of ['one', 'two', 'three']) { ledger.create(id, {}, 100); ledger.update(id, 'failed'); now++; }
    assert.equal(ledger.get('one').status, 'unknown');
    assert.equal(ledger.get('active').status, 'accepted');
    now = 20;
    assert.equal(ledger.get('three').status, 'unknown');
    assert.equal(ledger.get('active').status, 'accepted');
});

test('a delayed timer cannot run in a newer enable epoch', () => {
    const f = fixture();
    let runs = 0;
    f.extension._timeout(0, 10, () => { runs++; return false; });
    f.extension._enableEpoch = 'epoch-two';
    f.tick();
    assert.equal(runs, 0);
});

test('old DisplayConfig reply cannot change new epoch cache or pending counters', () => {
    let callback;
    const f = fixture({Gio: {DBusCallFlags: {NONE: 0}, DBus: {session: {call: (...args) => { callback = args.at(-1); }}}}});
    const extension = f.extension;
    extension._displayConfigCancellable = {};
    extension._displayConfigGeneration = 0;
    extension._displayConfigPending = 0;
    extension._refreshDisplayConfig('test');
    extension._enableEpoch = 'epoch-two';
    extension._displayConfigCancellable = {};
    extension._displayConfigGeneration = 1; // Same numeric generation in a new enable.
    extension._displayConfigPending = 7;
    extension._displayConfigCacheValid = true;
    callback({call_finish: () => ({deepUnpack: () => []})}, {});
    assert.equal(extension._displayConfigPending, 7);
    assert.equal(extension._displayConfigCacheValid, true);
});

test('partial enable failure unwinds acquired signals, cancellable and exported object', () => {
    let next = 0;
    const acquired = new Set();
    const signals = {connect: () => { const id = ++next; acquired.add(id); return id; }, disconnect: id => acquired.delete(id)};
    let cancelled = false;
    let unexported = false;
    const f = fixture({
        Gio: {
            Cancellable: class { cancel() { cancelled = true; } },
            Settings: class {},
            DBus: {session: {}},
            DBusExportedObject: {wrapJSObject: () => ({export() { throw Error('export conflict'); }, unexport() { unexported = true; }})},
        },
        Main: {layoutManager: signals, overview: signals}, display: signals,
    });
    Object.assign(f.manager, signals);
    f.extension._subscribeDisplayConfig = () => {};
    f.extension._refreshDisplayConfig = () => {};
    assert.throws(() => f.extension.enable(), /export conflict/);
    assert.equal(acquired.size, 0);
    assert.equal(cancelled, true);
    assert.equal(unexported, true);
    assert.equal(f.extension._enableEpoch, null);
});

test('missing keybinding ownership API preserves native handlers', () => {
    let called = false;
    const f = fixture({Meta: {keybindings_set_custom_handler: () => { called = true; }}});
    f.extension._installMonitorMoveBindings();
    assert.equal(called, false);
    assert.match(f.extension._monitorBindingCompatibility, /native bindings retained/);
});

test('handler restoration preserves an owner installed after this extension', () => {
    const previous = () => {};
    let current = previous;
    const f = fixture({Meta: {
        keybindings_get_custom_handler: () => current,
        keybindings_set_custom_handler: (_name, handler) => { current = handler; return true; },
    }});
    f.extension._monitorMoveBindings = [{name: 'test', handler: current, previous}];
    const later = () => {};
    current = later;
    f.extension._restoreMonitorMoveBindings();
    assert.equal(current, later);
});

test('runtime capabilities identify exact loaded build and enable epoch', () => {
    const f = fixture();
    f.extension.uuid = 'test-uuid';
    f.extension.metadata = {version: 3};
    const result = JSON.parse(f.extension.GetCapabilities());
    assert.equal(result.build.revision, 'test-revision');
    assert.equal(result.enable_epoch, 'epoch-one');
    assert.ok(result.capabilities.includes('placement_lifecycle_v2'));
});

test('a matching new window retains its original reservation token through deferred replay', () => {
    const f = fixture();
    f.extension._matches = () => true;
    const token = f.extension.ExpectWindow('{"app_id":"app"}', JSON.stringify(target), 20000);
    f.extension._windowCreated(f.window);
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(token)).status, 'deferred');
    f.activate(1);
    f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'test');
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(token)).status, 'verified');
});

test('a compositor that accepts calls without applying geometry never produces verified success', () => {
    const f = fixture();
    f.extension._applyResolvedPlacement = () => {};
    const result = f.extension._applyPlacement(f.window, {...target, workspace: 0});
    assert.equal(result.status, 'applied');
    assert.equal(result.placed, false);
    for (let attempt = 0; attempt < 100; attempt++) f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(result.token)).status, 'failed');
});

test('maximized and fullscreen verification uses current area rather than obsolete normal geometry', () => {
    for (const state of ['maximized', 'fullscreen']) {
        const area = {x: 0, y: 0, width: 900, height: 900};
        const target = {workspace: 1, monitor: 0, state,
            geometry: {x: 20, y: 30, width: 100, height: 100}, verification_geometry: area};
        assert.equal(requests.placementVerified(
            {workspace: 1, monitor: 0, state, geometry: area}, target), true);
        assert.equal(requests.placementVerified(
            {workspace: 1, monitor: 0, state, geometry: {...area, width: 3840, height: 2030}}, target), false);
    }
});

test('a settled off-workspace handoff verifies without another compositor resize or activation', () => {
    const f = fixture();
    f.window.monitor = 1;
    f.window.state = 'maximized';
    f.window.geometry = {x: 1000, y: 30, width: 1000, height: 970};
    let resized = false;
    f.extension._applyResolvedPlacement = () => { resized = true; };
    const result = f.extension._applyPlacement(f.window, {...target, state: 'maximized'});
    assert.equal(result.status, 'applied');
    assert.equal(result.deferred, false);
    assert.equal(resized, false);
    assert.equal(f.extension._monitorRecords.get(f.window).deferredPlacement, null);
    f.tick();
    assert.equal(JSON.parse(f.extension.ExpectationStatus(result.token)).status, 'verified');
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('an inactive maximized window with its previous monitor size stays deferred', () => {
    const f = fixture();
    f.window.monitor = 1;
    f.window.state = 'maximized';
    f.window.geometry = {x: 1000, y: 30, width: 2000, height: 1970};
    const result = f.extension._applyPlacement(f.window, {...target, state: 'maximized'});
    assert.equal(result.status, 'deferred');
    assert.equal(result.placed, false);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('work area and fullscreen frame are resolved independently from saved normal geometry', () => {
    const f = fixture();
    const maximized = f.extension._resolvedTarget({...target, state: 'maximized'});
    const fullscreen = f.extension._resolvedTarget({...target, state: 'fullscreen'});
    assert.equal(JSON.stringify(maximized.verification_geometry), JSON.stringify({x: 1000, y: 30, width: 1000, height: 970}));
    assert.equal(JSON.stringify(fullscreen.verification_geometry), JSON.stringify({x: 1000, y: 0, width: 1000, height: 1000}));
    assert.equal(maximized.geometry.width, 200);
});

function maximizingClient() {
    const f = coveredClient();
    let maximizes = 0;
    Object.assign(f.window, {
        state: 'maximized',
        unmaximize() { this.state = 'normal'; },
        move_resize_frame(_userOp, x, y) {
            // Size increments/limits make the requested normal size inexact.
            this.geometry = {x, y, width: 317, height: 291};
        },
        maximize() {
            maximizes++;
            this.state = 'maximized';
            this.geometry = {x: this.monitor * 1000, y: 30, width: 1000, height: 970};
        },
    });
    return {...f, maximizes: () => maximizes,
        tickAfter: amount => { f.advance(amount); f.tick(0); }};
}

const maximizedTarget = {...target, workspace: 0, state: 'maximized'};

test('one owned request stages then verifies only the final inactive destination', () => {
    const f = coveredClient();
    const result = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    assert.equal(result.handoff_owned, true);
    assert.equal(result.resolved_target.workspace, 1);
    assert.equal(f.window.workspace.index(), 0);
    f.tick();
    assert.equal(f.window.workspace.index(), 0, 'normal frame must remain stable before handoff');
    for (let i = 0; i < 4; i++) f.tick();
    assert.equal(f.extension._requests.get(result.token).status, 'applied');
    assert.equal(f.window.workspace.index(), 1);
    f.tick();
    assert.equal(f.extension._requests.get(result.token).status, 'verified');
    assert.equal(f.display.focus_window, f.focus);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('normal, minimized, maximized and fullscreen states reach the final destination through one receipt', () => {
    for (const state of ['normal', 'minimized', 'maximized', 'fullscreen']) {
        const f = fixture();
        const applied = [];
        f.extension._applyResolvedPlacement = (window, destination) => {
            applied.push({...destination});
            Object.assign(window, {monitor: destination.monitor, state: destination.state,
                geometry: destination.verification_geometry || destination.geometry});
        };
        f.window.minimize = function () { this.state = 'minimized'; };
        const result = f.extension._applyPlacement(f.window, {...target, state, stage_before_handoff: true});
        assert.equal(result.handoff_owned, true);
        for (let i = 0; i < 8; i++) f.tick();
        assert.equal(f.extension._requests.get(result.token).status, 'verified', state);
        assert.equal(f.window.state, state);
        assert.equal(f.window.workspace.index(), 1);
        assert.equal(f.manager.get_active_workspace().index(), 0);
        assert.equal(applied.length, 1, 'the settled final handoff does not request another resize');
    }
});

test('locked handoff keeps the final target without moving or exposing a window', () => {
    const f = coveredClient();
    f.window.change_workspace(f.manager.get_workspace_by_index(1));
    f.extension._screenUnavailable = () => true;
    const result = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    assert.equal(result.status, 'deferred');
    assert.equal(result.handoff_owned, true);
    assert.equal(f.window.monitor, 0);
    assert.equal(f.raises(), 0);
    const record = f.extension._monitorRecords.get(f.window);
    assert.equal(f.extension._applyDeferredPlacement(f.window, record, 'still-locked'), false);
    f.extension._screenUnavailable = () => false;
    assert.equal(f.extension._applyDeferredPlacement(f.window, record, 'unlocked'), true);
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(result.token).status, 'verified');
    assert.equal(f.window.workspace.index(), 1);
    assert.equal(f.window.monitor, 1);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('lock between configure and handoff resumes the same final receipt after hours', () => {
    const f = maximizingClient();
    const result = f.extension._applyPlacement(f.window, {...target, state: 'maximized', stage_before_handoff: true});
    f.tickAfter(100000);
    f.extension._screenUnavailable = () => true;
    f.tickAfter(100000);
    assert.equal(f.extension._requests.get(result.token).status, 'deferred');
    assert.equal(f.maximizes(), 0);
    f.advance(4 * 60 * 60 * 1000000);
    assert.equal(f.extension._requests.get(result.token).status, 'deferred');
    f.extension._screenUnavailable = () => false;
    f.extension._applyDeferredPlacement(f.window, f.extension._monitorRecords.get(f.window), 'unlocked');
    for (let i = 0; i < 8; i++) f.tickAfter(100000);
    assert.equal(f.extension._requests.get(result.token).status, 'verified');
    assert.equal(f.window.workspace.index(), 1);
    assert.equal(f.window.monitor, 1);
    assert.equal(f.maximizes(), 1);
});

test('every staged handoff interrupted by a lock resumes together', () => {
    const f = fixture();
    const secondWindow = {...f.window, geometry: {...f.window.geometry}};
    f.extension._screenUnavailable = () => true;
    const first = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    const second = f.extension._applyPlacement(secondWindow, {...target, stage_before_handoff: true});
    assert.deepEqual([first.status, second.status], ['deferred', 'deferred']);
    f.extension._screenUnavailable = () => false;
    f.extension._resumeStagedHandoff();
    for (const token of [first.token, second.token])
        assert.equal(f.extension._requests.get(token).status, 'applied');
    for (let i = 0; i < 14; i++) f.tick();
    for (const token of [first.token, second.token])
        assert.equal(f.extension._requests.get(token).status, 'verified');
    assert.deepEqual([f.window.workspace.index(), secondWindow.workspace.index()], [1, 1]);
});

test('cancelled or superseded locked handoff cannot replay after unlock', () => {
    for (const cancel of [true, false]) {
        const f = coveredClient();
        f.extension._screenUnavailable = () => true;
        const first = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
        const oldRecord = {...f.extension._monitorRecords.get(f.window)};
        if (cancel) f.extension.CancelExpectation(first.token);
        else f.extension._applyPlacement(f.window, {...target, workspace: 0, monitor: 0, stage_before_handoff: true});
        f.extension._screenUnavailable = () => false;
        assert.equal(f.extension._applyDeferredPlacement(f.window, oldRecord, 'unlocked'), false);
        assert.equal(f.extension._requests.get(first.token).status, 'cancelled');
        assert.equal(f.raises(), 0);
    }
});

test('concurrent handoffs stage side by side and each reaches its own final target', () => {
    const f = fixture();
    const secondWindow = {...f.window, geometry: {...f.window.geometry}};
    const first = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    const second = f.extension._applyPlacement(secondWindow, {...target, stage_before_handoff: true});
    assert.equal(first.status, 'applied');
    assert.equal(second.status, 'applied', 'the second handoff does not wait for the first');
    assert.equal(secondWindow.monitor, 1);
    const retry = f.extension._applyPlacement(secondWindow, {...target, stage_before_handoff: true});
    assert.equal(retry.token, second.token, 'retries keep the original observable receipt');
    for (let i = 0; i < 14; i++) f.tick();
    for (const token of [first.token, second.token])
        assert.equal(f.extension._requests.get(token).status, 'verified');
    for (const window of [f.window, secondWindow]) {
        assert.equal(window.workspace.index(), 1);
        assert.equal(window.monitor, 1);
    }
});

test('maximize waits for a settled normal frame without demanding impossible normal dimensions', () => {
    const f = maximizingClient();
    const result = f.extension._applyPlacement(f.window, maximizedTarget);
    assert.equal(result.status, 'applied');
    assert.equal(f.maximizes(), 0, 'never unmaximize and remaximize in one turn');
    for (let i = 0; i < 4; i++) f.tickAfter(100000);
    assert.equal(f.maximizes(), 0);
    f.tickAfter(100000);
    assert.equal(f.maximizes(), 1);
    f.tickAfter(100000);
    assert.equal(f.extension._requests.get(result.token).status, 'verified');
    assert.equal(f.display.focus_window, f.focus);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('a slow client whose normal frame settles after 3.6 s is still maximized, verified and handed off', () => {
    const f = maximizingClient();
    const result = f.extension._applyPlacement(f.window, {...maximizedTarget, workspace: 1, stage_before_handoff: true});
    // The frame keeps changing for longer than the former four-second limit.
    for (let i = 0; i < 36; i++) {
        f.window.geometry.width++;
        f.tickAfter(100000);
    }
    assert.equal(f.maximizes(), 0);
    assert.equal(f.extension._requests.get(result.token).status, 'applied');
    for (let i = 0; i < 6; i++) f.tickAfter(100000);
    assert.equal(f.maximizes(), 1);
    for (let i = 0; i < 4; i++) f.tickAfter(100000);
    assert.equal(f.extension._requests.get(result.token).status, 'verified');
    assert.equal(f.window.workspace.index(), 1);
    assert.equal(f.window.state, 'maximized');
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('a changing normal frame resets the maximize stability interval', () => {
    const f = maximizingClient();
    f.extension._applyPlacement(f.window, maximizedTarget);
    for (let i = 0; i < 4; i++) f.tickAfter(100000);
    f.window.geometry.width++;
    f.tickAfter(100000);
    for (let i = 0; i < 3; i++) f.tickAfter(100000);
    assert.equal(f.maximizes(), 0);
    f.tickAfter(100000);
    assert.equal(f.maximizes(), 1);
});

test('identical in-flight placements reuse ownership instead of restarting preparation', () => {
    const f = maximizingClient();
    const first = f.extension._applyPlacement(f.window, maximizedTarget);
    for (let i = 0; i < 4; i++) f.tickAfter(100000);
    const second = f.extension._applyPlacement(f.window, {...maximizedTarget});
    assert.equal(second.token, first.token);
    assert.equal(f.raises(), 1);
    f.tickAfter(100000);
    assert.equal(f.maximizes(), 1);
    f.tickAfter(100000);
    assert.equal(f.extension._requests.get(first.token).status, 'verified');
});

test('a final handoff upgrades an unowned placement and survives ordinary supervisor retries', () => {
    const f = fixture();
    const legacy = f.extension._applyPlacement(f.window, target);
    assert.notEqual(legacy.handoff_owned, true);
    const owned = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    assert.notEqual(owned.token, legacy.token);
    assert.equal(owned.handoff_owned, true);
    assert.equal(f.extension._requests.get(legacy.token).status, 'cancelled');
    const retry = f.extension._applyPlacement(f.window, target);
    assert.equal(retry.token, owned.token);
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(owned.token).status, 'verified');
    assert.equal(f.window.workspace.index(), target.workspace);
});

test('cancel, lock, workspace, ownership, topology and epoch changes prevent delayed maximize', () => {
    for (const change of ['cancel', 'lock', 'workspace', 'owner', 'topology', 'epoch']) {
        const f = maximizingClient();
        const first = f.extension._applyPlacement(f.window, maximizedTarget);
        f.tickAfter(100000);
        if (change === 'cancel') f.extension.CancelExpectation(first.token);
        if (change === 'lock') f.extension._screenUnavailable = () => true;
        if (change === 'workspace') f.activate(1);
        if (change === 'owner') f.extension._monitorRecords.get(f.window).requestToken = 'another-request';
        if (change === 'topology') f.setMonitors([{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'A'}]);
        if (change === 'epoch') f.extension._enableEpoch = 'epoch-two';
        for (let i = 0; i < 8; i++) f.tickAfter(100000);
        assert.equal(f.maximizes(), 0, change);
        assert.notEqual(f.extension._requests.get(first.token).status, 'verified', change);
    }
});

test('a normal frame that never settles fails within the original bounded request', () => {
    const f = maximizingClient();
    const first = f.extension._applyPlacement(f.window, maximizedTarget);
    for (let i = 0; i < 99; i++) {
        f.window.geometry.width++;
        f.tickAfter(100000);
        assert.equal(f.extension._requests.get(first.token).status, 'applied');
    }
    f.window.geometry.width++;
    f.tickAfter(100000);
    assert.equal(f.maximizes(), 0);
    assert.equal(f.extension._requests.get(first.token).status, 'failed');
    assert.equal(f.extension._requests.get(first.token).message, 'placement verification deadline elapsed');
    assert.equal(f.timers.size, 0);
});

test('deduplication never reuses a request bound to stale topology or an expired verifier', () => {
    for (const change of ['topology', 'deadline']) {
        const f = maximizingClient();
        const first = f.extension._applyPlacement(f.window, maximizedTarget);
        if (change === 'topology') {
            f.setMonitors([{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'B'},
                {index: 1, x: 1000, y: 0, width: 1000, height: 1000, serial: 'A'}]);
        } else {
            f.advance(10100000); // No callback has run yet.
        }
        const second = f.extension._applyPlacement(f.window, first.target);
        assert.notEqual(second.token, first.token, change);
        assert.equal(f.extension._requests.get(first.token).status, 'cancelled', change);
        assert.equal(f.raises(), 2, change);
    }
});

test('a delayed callback cannot maximize after its wall-clock deadline', () => {
    const f = maximizingClient();
    const first = f.extension._applyPlacement(f.window, maximizedTarget);
    f.tickAfter(100000);
    f.tickAfter(10100000);
    assert.equal(f.maximizes(), 0);
    assert.equal(f.extension._requests.get(first.token).status, 'failed');
    assert.equal(f.timers.size, 0);
});

test('a public reservation keeps its own completion and cancellation handle', () => {
    for (const cancel of [false, true]) {
        const f = maximizingClient();
        f.extension._matches = () => true;
        const reserved = f.extension.ExpectWindow('{"app_id":"app"}', JSON.stringify(maximizedTarget), 20000);
        const direct = f.extension._applyPlacement(f.window, maximizedTarget);
        f.extension._windowCreated(f.window);
        f.tickAfter(100000);
        assert.equal(f.extension._requests.get(direct.token).status, 'cancelled');
        assert.equal(f.extension._requests.get(reserved).status, 'applied');
        assert.equal(f.extension._monitorRecords.get(f.window).requestToken, reserved);
        if (cancel) f.extension.CancelExpectation(reserved);
        for (let i = 0; i < 7; i++) f.tickAfter(100000);
        assert.equal(f.extension._requests.get(reserved).status, cancel ? 'cancelled' : 'verified');
        assert.equal(f.maximizes(), cancel ? 0 : 1);
    }
});


function unmappedClient() {
    const f = fixture();
    const signals = new Map();
    let sequence = 0;
    f.window.geometry = {x: 0, y: 0, width: 0, height: 0};
    f.window.connect = (name, callback) => { const id = ++sequence; signals.set(id, {name, callback}); return id; };
    f.window.disconnect = id => signals.delete(id);
    const map = () => {
        // First size signal precedes Mutter's default initial cascade position.
        f.window.geometry = {x: 0, y: 0, width: 800, height: 635};
        for (const signal of [...signals.values()])
            if (signal.name === 'size-changed') signal.callback();
        Object.assign(f.window.geometry, {x: 166, y: 132});
    };
    return {...f, signals, map};
}

test('a direct request waits for initial Wayland placement before applying once on the same token', () => {
    const f = unmappedClient();
    const apply = f.extension._applyResolvedPlacement;
    const applied = [];
    f.extension._applyResolvedPlacement = (window, target) => {
        applied.push({...window.geometry});
        apply(window, target);
    };
    const saved = {...target, workspace: 0};
    const pending = f.extension._applyPlacement(f.window, saved);
    assert.equal(pending.status, 'deferred');
    assert.equal(pending.handoff_owned, undefined);
    assert.equal(f.extension._applyPlacement(f.window, saved).token, pending.token);
    assert.equal(applied.length, 0);
    assert.equal(f.window.monitor, 0);
    f.map();
    assert.equal(applied.length, 0);

    f.tick();
    assert.deepEqual(applied, [{x: 166, y: 132, width: 800, height: 635}]);
    f.tick();
    const verified = JSON.parse(f.extension.ExpectationStatus(pending.token));
    assert.equal(verified.status, 'verified');
    assert.equal(verified.token, pending.token);
    assert.equal(verified.window.monitor, 1);
    assert.deepEqual(verified.window.geometry, {...saved.geometry, x: 1020});
    assert.equal(f.signals.size, 0);
    assert.equal(applied.length, 1);
});

test('a direct request assigns the destination workspace and waits for its activation', () => {
    const f = unmappedClient();
    const pending = f.extension._applyPlacement(f.window, target);
    assert.equal(pending.status, 'deferred');
    assert.equal(f.window.workspace.index(), 1);
    assert.equal(f.manager.get_active_workspace_index(), 0);
    f.map();
    f.tick();
    assert.equal(f.extension._requests.get(pending.token).status, 'deferred');
    assert.equal(f.window.monitor, 0);

    f.activate(1);
    f.extension._restoreActiveWorkspace('workspace-activated');
    f.tick();
    assert.equal(f.extension._requests.get(pending.token).status, 'verified');
    assert.equal(f.window.monitor, 1);
});

test('cancelling an unmapped placement leaves no monitor move for recovery', () => {
    for (const staged of [false, true]) {
        const f = unmappedClient();
        const prototype = Object.getPrototypeOf(f.extension);
        for (const method of ['_trackWindow', '_beginExplicitPlacement', '_endExplicitPlacement'])
            f.extension[method] = prototype[method];
        f.extension._recovery = {active: false, reasons: new Set(), source: 0, generation: 0, pass: 0, totalMoved: 0};
        f.window.get_monitor = () => f.window.monitor;
        f.window.get_pid = () => 333;
        f.window.move_to_monitor = index => { f.window.monitor = index; };

        const pending = f.extension._applyPlacement(f.window, {...target, workspace: 0, stage_before_handoff: staged});
        assert.equal(pending.status, 'deferred');
        assert.equal(f.extension.CancelExpectation(pending.token), true);
        f.map();
        // The zero-delay first-frame callback runs before monitor grace timers.
        const [id, firstFrame] = [...f.timers].at(-1);
        if (firstFrame() === false)
            f.timers.delete(id);
        for (let i = 0; i < 5; i++) f.tick(1000000);

        assert.equal(f.extension._requests.get(pending.token).status, 'cancelled');
        assert.equal(f.window.monitor, 0);
        assert.equal(f.extension._monitorRecords.get(f.window).anchor.serial, 'A');
    }
});

test('a zero-size new window retains its final receipt until initial placement finishes', () => {
    const f = unmappedClient();
    const saved = {...target, workspace: 0, monitor: 0,
        geometry: {x: 116, y: 82, width: 800, height: 635}, stage_before_handoff: true};
    const pending = f.extension._applyPlacement(f.window, saved);
    assert.equal(pending.status, 'deferred');
    assert.equal(pending.handoff_owned, true);
    assert.equal(f.window.geometry.width, 0, 'a surface without a frame is never configured');
    f.advance(3600000000);
    f.tick();
    assert.equal(f.extension._requests.get(pending.token).status, 'deferred');
    f.map();
    assert.equal(f.window.geometry.x, 166, 'initial placement completes before the owned move');
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(pending.token).status, 'verified');
    assert.deepEqual({...f.window.geometry}, saved.geometry);
    assert.equal(f.signals.size, 0);
});

test('an unmapped window does not block another window from finishing the native queue', () => {
    const f = unmappedClient();
    const mapped = {...f.window, geometry: {x: 10, y: 20, width: 500, height: 300}};
    const waiting = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    const ready = f.extension._applyPlacement(mapped, {...target, stage_before_handoff: true});
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(waiting.token).status, 'deferred');
    assert.equal(f.extension._requests.get(ready.token).status, 'verified');
    f.map();
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(waiting.token).status, 'verified');
});

for (const staged of [false, true]) {
    test(`initial-frame readiness preserves lock, cancellation and cleanup for ${staged ? 'staged' : 'direct'} requests`, () => {
        for (const change of ['lock', 'cancel', 'unmanage']) {
            const f = unmappedClient();
            const waiting = f.extension._applyPlacement(f.window, {
                ...target, workspace: staged ? 1 : 0, stage_before_handoff: staged,
            });
            if (change === 'lock') f.extension._screenUnavailable = () => true;
            if (change === 'cancel') f.extension.CancelExpectation(waiting.token);
            f.map();
            if (change === 'unmanage') f.extension._untrackWindow(f.window);
            if (change === 'lock') f.advance(3600000000);
            for (let i = 0; i < 8; i++) f.tick();
            assert.equal(f.window.geometry.x, 166, change);
            assert.equal(f.signals.size, 0, change);
            assert.equal(f.extension._requests.get(waiting.token).status,
                change === 'lock' ? 'deferred' : change === 'cancel' ? 'cancelled' : 'failed');
            if (change === 'lock') {
                f.extension._screenUnavailable = () => false;
                f.extension._restoreActiveWorkspace('screen-unlocked');
                for (let i = 0; i < 8; i++) f.tick();
                assert.equal(f.extension._requests.get(waiting.token).status, 'verified');
            }
        }
    });
}

test('a new final request supersedes an unmapped request without reviving its receipt', () => {
    const f = unmappedClient();
    const first = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    const changed = {...target, workspace: 0, geometry: {...target.geometry, x: 90}, stage_before_handoff: true};
    const second = f.extension._applyPlacement(f.window, changed);
    assert.notEqual(first.token, second.token);
    assert.equal(f.signals.size, 1);
    f.map();
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(first.token).status, 'cancelled');
    assert.equal(f.extension._requests.get(second.token).status, 'verified');
    assert.equal(f.window.geometry.x, 1090);
    assert.equal(f.window.workspace.index(), 0);
});

function latePositionClient() {
    const f = coveredClient();
    let destination;
    let resizes = 0;
    let moves = 0;
    f.window.move_resize_frame = function (_userOp, x, y, width, height) {
        resizes++;
        destination = {x, y, width, height};
    };
    f.window.move_frame = function (_userOp, x, y) {
        moves++;
        Object.assign(this.geometry, {x, y});
    };
    const acknowledgeSize = () => { f.window.geometry = {...destination,
        x: destination.x + 25, y: destination.y + 29}; };
    return {...f, acknowledgeSize, resizes: () => resizes, moves: () => moves};
}

test('late client position is corrected once after size acknowledgement and verified before handoff', () => {
    const f = latePositionClient();
    const receipt = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    for (let i = 0; i < 3; i++) f.tick();
    assert.equal(f.moves(), 0, 'position correction must wait for the resize acknowledgement');
    f.acknowledgeSize();
    f.tick();
    assert.equal(f.moves(), 1);
    assert.equal(f.resizes(), 1, 'position correction never restarts the resize handshake');
    assert.equal(f.window.workspace.index(), 0);
    for (let i = 0; i < 4; i++) f.tick();
    assert.equal(f.window.workspace.index(), 0, 'exact geometry must settle before inactive handoff');
    f.tick();
    assert.equal(f.window.workspace.index(), 1);
    f.tick();
    assert.equal(f.extension._requests.get(receipt.token).status, 'verified');
    assert.equal(f.resizes(), 1);
    assert.equal(f.moves(), 1);
    assert.equal(f.display.focus_window, f.focus);
    assert.equal(f.manager.get_active_workspace().index(), 0);
});

test('normal position instability never produces success or repeated corrections', () => {
    const f = latePositionClient();
    const receipt = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    f.acknowledgeSize();
    f.tick();
    for (let i = 0; i < 100; i++) {
        f.window.geometry.x = i % 2 ? 1045 : 1020;
        f.tick();
    }
    assert.equal(f.extension._requests.get(receipt.token).status, 'failed');
    assert.equal(f.moves(), 1);
    assert.equal(f.resizes(), 1);
    assert.equal(f.window.workspace.index(), 0);
});

test('normal correction respects cancellation, grabs, topology, epoch and the original deadline', () => {
    for (const change of ['cancel', 'grab', 'overview', 'owner', 'topology', 'epoch', 'deadline', 'lock']) {
        const f = latePositionClient();
        const receipt = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
        f.acknowledgeSize();
        if (change === 'cancel') f.extension.CancelExpectation(receipt.token);
        if (change === 'grab') f.extension._monitorRecords.get(f.window).grabActive = true;
        if (change === 'overview') f.extension._monitorRecords.get(f.window).overviewDrag = true;
        if (change === 'owner') f.extension._monitorRecords.get(f.window).requestToken = 'new-owner';
        if (change === 'topology') f.setMonitors([{index: 0, primary: true, x: 0, y: 0, width: 1000, height: 1000, serial: 'A'}]);
        if (change === 'epoch') f.extension._enableEpoch = 'epoch-two';
        if (change === 'deadline') f.advance(10100000);
        if (change === 'lock') f.extension._screenUnavailable = () => true;
        f.tick();
        assert.equal(f.moves(), 0, change);
        assert.equal(f.resizes(), 1, change);
        assert.notEqual(f.extension._requests.get(receipt.token).status, 'verified', change);
        assert.equal(f.window.workspace.index(), 0, change);
    }
});

test('workspace activation during configure rejoins the native queue with the same final intent', () => {
    const f = latePositionClient();
    const receipt = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
    f.activate(1);
    f.tick();
    assert.equal(f.extension._monitorRecords.get(f.window).requestToken, receipt.token);
    assert.equal(f.extension._requests.get(receipt.token).status, 'applied');
    assert.equal(f.window.workspace.index(), 1);
    f.acknowledgeSize();
    for (let i = 0; i < 8; i++) f.tick();
    assert.equal(f.extension._requests.get(receipt.token).status, 'verified');
    assert.equal(f.extension._requests.get(receipt.token).target.workspace, 1);
    assert.equal(f.display.focus_window, f.focus);
    assert.equal(f.manager.get_active_workspace().index(), 1);
});

// The compositor can drop the first explicit placement of a window that is
// still being mapped. `lose` is how many move_resize_frame calls are ignored
// (the window keeps its initial frame); `skew` offsets what later calls produce.
function lossyClient({lose = 1, skew = null} = {}) {
    const f = coveredClient();
    let resizes = 0;
    f.window.move_resize_frame = function (_userOp, x, y, width, height) {
        if (++resizes <= lose) {
            if (skew)
                this.geometry = {x: x + skew.x, y: y + skew.y, width, height};
            return;
        }
        this.geometry = {x, y, width, height};
    };
    const logs = [];
    const original = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); };
    const restore = () => { console.log = original; };
    return {...f, resizes: () => resizes, logs, restore};
}

const reapplyLog = (token, phase, mode) =>
    `gnome-winctl: reapplied stalled placement token=${token} phase=${phase} mode=${mode}`;

test('a staged normal placement lost to the initial placement is reapplied once and then handed off', () => {
    const f = lossyClient();
    try {
        const receipt = f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
        for (let i = 0; i < 9; i++) f.tick();
        assert.equal(f.resizes(), 1, 'no reapply before the frame has been stuck for one second');
        for (let i = 0; i < 30; i++) f.tick();
        assert.equal(f.resizes(), 2);
        assert.equal(f.extension._requests.get(receipt.token).status, 'verified');
        assert.equal(f.window.workspace.index(), 1);
        assert.deepEqual(f.logs, [reapplyLog(receipt.token, 'normal', 'staged')]);
    } finally { f.restore(); }
});

test('a direct normal placement whose position was overridden is reapplied once', () => {
    const f = lossyClient({skew: {x: 25, y: 4}});
    try {
        const receipt = f.extension._applyPlacement(f.window, {...target, workspace: 0});
        for (let i = 0; i < 20; i++) f.tick();
        assert.equal(f.resizes(), 2);
        assert.equal(f.extension._requests.get(receipt.token).status, 'verified');
        assert.deepEqual(f.logs, [reapplyLog(receipt.token, 'normal', 'direct')]);
    } finally { f.restore(); }
});

test('a frame that keeps changing is not reapplied until it has been stuck for one second', () => {
    const f = lossyClient();
    try {
        const receipt = f.extension._applyPlacement(f.window, {...target, workspace: 0});
        for (let i = 0; i < 30; i++) {
            f.window.geometry.width++;
            f.tick();
        }
        assert.equal(f.resizes(), 1);
        assert.equal(f.extension._requests.get(receipt.token).status, 'applied');
        for (let i = 0; i < 12; i++) f.tick();
        assert.equal(f.resizes(), 2);
        assert.equal(f.extension._requests.get(receipt.token).status, 'verified');
    } finally { f.restore(); }
});

test('a client that never honours the request is reapplied exactly once before the original failure', () => {
    const f = lossyClient({lose: Infinity});
    try {
        const receipt = f.extension._applyPlacement(f.window, {...target, workspace: 0});
        for (let i = 0; i < 120; i++) f.tick();
        const request = f.extension._requests.get(receipt.token);
        assert.equal(f.resizes(), 2);
        assert.equal(request.status, 'failed');
        assert.equal(request.message, 'placement verification deadline elapsed');
        assert.equal(request.verification.reapplied, true);
        assert.equal(f.logs.length, 1);
    } finally { f.restore(); }
});

test('a window under a grab or overview drag is not reapplied', () => {
    for (const flag of ['grabActive', 'overviewDrag']) {
        const f = lossyClient();
        try {
            f.extension._applyPlacement(f.window, {...target, workspace: 0});
            f.extension._monitorRecords.get(f.window)[flag] = true;
            for (let i = 0; i < 30; i++) f.tick();
            assert.equal(f.resizes(), 1, flag);
            assert.deepEqual(f.logs, [], flag);
        } finally { f.restore(); }
    }
});

test('a drag that ended during the pass still prevents reapplying to the end of that pass', () => {
    const f = lossyClient({lose: Infinity});
    try {
        const receipt = f.extension._applyPlacement(f.window, {...target, workspace: 0});
        f.tick();
        const record = f.extension._monitorRecords.get(f.window);
        record.grabActive = true;
        record.dragCount++;
        f.tick();
        record.grabActive = false;
        for (let i = 0; i < 120; i++) f.tick();
        assert.equal(f.resizes(), 1);
        assert.equal(f.extension._requests.get(receipt.token).verification.reapplied, false);
        assert.deepEqual(f.logs, []);
    } finally { f.restore(); }
});

test('the final handoff pass and a minimized target are never reapplied', () => {
    const f = lossyClient({lose: 0});
    try {
        f.extension._applyPlacement(f.window, {...target, stage_before_handoff: true});
        for (let i = 0; i < 30 && f.window.workspace.index() !== 1; i++) f.tick();
        assert.equal(f.window.workspace.index(), 1);
        f.window.geometry = {...f.window.geometry, x: f.window.geometry.x + 50};
        for (let i = 0; i < 30; i++) f.tick();
        assert.equal(f.resizes(), 1);
        assert.deepEqual(f.logs, []);
    } finally { f.restore(); }
    const g = lossyClient({lose: 0});
    try {
        g.window.minimize = () => {};
        g.extension._applyPlacement(g.window, {...target, workspace: 0, state: 'minimized'});
        for (let i = 0; i < 30; i++) g.tick();
        assert.equal(g.resizes(), 1);
        assert.deepEqual(g.logs, []);
    } finally { g.restore(); }
});
