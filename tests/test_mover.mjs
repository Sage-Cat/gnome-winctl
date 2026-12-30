import assert from 'node:assert/strict';
import test from 'node:test';

import {DIALOG, DISPLAYS, X11, desktop, identity} from './fake_shell.mjs';

const STATE_FILE = '/state/gnome-winctl/focus-new-windows';
const [LEFT, MID, RIGHT] = DISPLAYS.map(identity);
const GEOMETRY = {x: 100, y: 120, width: 800, height: 640};
const target = (extra = {}) => ({workspace: 'Study', monitor: LEFT, geometry: GEOMETRY, state: 'normal', ...extra});
// Objects made inside the extension's realm compare by value.
const plain = value => JSON.parse(JSON.stringify(value));
const sequence = window => window.calls.map(call => call[0]);
const setup = options => desktop(options).enable();

test('the capability list names the one-way mover and no verification', () => {
    const {capabilities} = setup().state();
    for (const name of ['one_way_v1', 'edit_workspaces', 'close_window', 'quiet_restore'])
        assert.ok(capabilities.includes(name), name);
    for (const name of ['placement_lifecycle_v2', 'staged_placement_handoff', 'expect_window',
        'expectation_status', 'cancel_expectation'])
        assert.ok(!capabilities.includes(name), name);
});

test('each saved state is one call sequence and nothing follows it', () => {
    const last = {normal: [], maximized: ['maximize'], fullscreen: ['make_fullscreen'], minimized: ['minimize']};
    for (const [state, extra] of Object.entries(last)) {
        const d = setup();
        const window = d.open();
        window.maximized = 3;
        assert.deepEqual(d.place(window, target({state})).status, 'applied');
        d.advance(60000);
        assert.deepEqual(sequence(window),
            ['unmaximize', 'move_to_monitor', 'change_workspace', 'move_resize_frame', ...extra], state);
        assert.deepEqual(window.calls[3], ['move_resize_frame',
            ...(state === 'maximized' ? [0, 30, 1000, 970] : [100, 120, 800, 640])]);
        assert.equal(d.workspaceOf(window), 'Study');
    }
});

test('a shown window keeps its target for one second in each state', () => {
    for (const state of ['normal', 'maximized', 'fullscreen']) {
        const d = setup();
        const window = d.open();
        window.visible(true);
        for (const place of ['a new place', 'the place it has']) {
            d.place(window, target({state}));
            d.advance(1001);
            assert.equal(d.listed(window).target, undefined, `${state}, ${place}`);
        }
    }
});

test('a window that grows is maximized only after it has drawn its full size', () => {
    const d = setup();
    const window = d.open();
    window.draws = false;
    d.place(window, target({state: 'maximized'}));
    window.visible(true);
    d.advance(60000);
    assert.equal(window.count('maximize'), 0);
    assert.equal(d.listed(window).target.state, 'maximized', 'a save still takes the saved state');
    window.redraw();
    assert.equal(window.count('maximize'), 0, 'not while GNOME takes the drawing in');
    window.redraw();
    d.advance(60000);
    window.redraw();
    d.advance(60000);
    assert.equal(window.count('maximize'), 1);
    assert.equal(d.listed(window).target, undefined);
});

test('a late drawing of the previous monitor does not end the wait', () => {
    const d = setup();
    const window = d.open();
    window.draws = false;
    d.place(window, target({monitor: RIGHT, state: 'maximized'}));
    for (const [monitor, maximized] of [[1, 0], [2, 1]]) {
        window.monitor = monitor;
        window.redraw();
        d.advance();
        assert.equal(window.count('maximize'), maximized);
    }
});

test('a window that is large enough, has a fixed size or draws through X11 is maximized at once', () => {
    for (const [options, change] of [
        [{}, window => { window.frame = {x: 1000, y: 30, width: 2000, height: 1170}; }],
        [{}, window => { window.resizeable = false; }],
        [{client: X11}, () => {}],
    ]) {
        const d = setup();
        const window = d.open(options);
        change(window);
        window.draws = false;
        d.place(window, target({state: 'maximized'}));
        assert.equal(window.count('maximize'), 1);
    }
});

test('a drag, a new move and a closed window end the wait for the drawing', () => {
    for (const change of [
        (d, window) => d.drag(window, () => {}),
        (d, window) => d.place(window, target()),
        (d, window) => window.close(),
    ]) {
        const d = setup();
        const window = d.open();
        window.draws = false;
        d.place(window, target({state: 'maximized'}));
        window.redraw();
        change(d, window);
        window.redraw();
        d.advance(60000);
        assert.equal(window.count('maximize'), 0);
    }
});

test('a displaced window that waits for its drawing gets its whole target back', () => {
    const d = setup({displays: [DISPLAYS[0], DISPLAYS[1]]});
    const window = d.open({on: 2});
    window.draws = false;
    d.place(window, target({monitor: RIGHT, state: 'maximized'}));
    d.advance(2000);
    window.calls.length = 0;
    d.displays(DISPLAYS);
    d.advance(60000);
    assert.deepEqual(sequence(window), ['move_to_monitor', 'change_workspace', 'move_resize_frame']);
    window.redraw();
    d.advance();
    assert.equal(window.count('maximize'), 1);
});

test('the normal rectangle is relative to the monitor and clamped to its work area', () => {
    const d = setup();
    const window = d.open();
    d.place(window, target({monitor: RIGHT, geometry: {x: 900, y: 0, width: 5000, height: 200}}));
    assert.deepEqual(window.calls.at(-1), ['move_resize_frame', 3000, 30, 1000, 200]);
});

test('a request with a workspace and a key alone changes only the workspace', () => {
    const d = setup();
    const window = d.open();
    window.maximized = 3;
    assert.equal(d.place(window, {workspace: 'Games', key: 'games/window-1'}).status, 'applied');
    assert.deepEqual(window.calls, [['change_workspace', 'Games']]);
});

test('a request that cannot start answers failed and touches nothing', () => {
    const d = setup();
    const window = d.open({title: 'twin'});
    d.open({title: 'twin'});
    for (const [selector, request] of [
        [{id: 99}, target()], [{title: 'twin'}, target()], [{id: window.id}, target({workspace: 'Nowhere'})],
        [{id: window.id}, target({workspace: 7})], [{id: window.id}, target({state: 'tiled'})],
        [{id: window.id}, target({geometry: {x: 0, y: 0}})],
    ]) {
        const answer = JSON.parse(d.extension.PlaceWindow(JSON.stringify(selector), JSON.stringify(request)));
        assert.equal(answer.status, 'failed', JSON.stringify([selector, request]));
        assert.ok(answer.message);
    }
    assert.deepEqual(window.calls, []);
});

test('a number names a workspace for use by hand', () => {
    const d = setup();
    const window = d.open();
    assert.equal(d.place(window, {workspace: 2}).status, 'applied');
    assert.equal(d.workspaceOf(window), 'Games');
});

test('a new window is moved once, two steps after it has content', () => {
    const d = setup();
    const window = d.create();
    assert.equal(d.place(window, target()).status, 'deferred');
    assert.deepEqual(window.calls, [['change_workspace', 'Study']], 'GNOME must not show it elsewhere first');
    assert.equal(d.listed(window).target.workspace, 'Study');
    window.draw();
    assert.equal(window.calls.length, 1, 'GNOME still has to give the window its first place');
    d.advance();
    window.emit('position-changed');
    window.emit('size-changed');
    d.advance(5000);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('an X11 window that draws after it got its size and place is moved then', () => {
    const d = setup();
    const window = d.create({client: X11, size: true});
    d.place(window, target());
    window.emit('position-changed');
    d.advance(5000);
    assert.equal(window.count('move_resize_frame'), 0, 'it has nothing to show yet');
    window.drawLate();
    d.advance(5000);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('a waiting move is dropped when you move the window or it closes', () => {
    for (const interrupt of [
        (d, window) => d.drag(window, () => {}),
        (d, window) => d.overviewDrag(window, () => {}),
        (_d, window) => window.close(),
    ]) {
        const d = setup();
        const window = d.create();
        d.place(window, target());
        interrupt(d, window);
        window.draw();
        d.advance(5000);
        assert.deepEqual(window.calls, [['change_workspace', 'Study']]);
    }
});

test('while the screen is locked a move waits and is then issued once', () => {
    const d = setup();
    const window = d.open();
    d.lock(true);
    assert.equal(d.place(window, target()).status, 'deferred');
    d.advance(60000);
    assert.deepEqual(window.calls, []);
    d.lock(false);
    assert.equal(window.count('move_resize_frame'), 1, 'an unlock alone needs no settle');
    assert.equal(d.state().monitor_policy.recovery_active, false);
    d.lock(false);
    d.advance(5000);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('a missing monitor is answered as displaced and the window goes to the primary one', () => {
    const d = setup({displays: [DISPLAYS[0], DISPLAYS[1]]});
    const window = d.open({monitor: 0});
    assert.equal(d.place(window, target({monitor: RIGHT})).status, 'displaced');
    assert.equal(d.workspaceOf(window), 'Study');
    assert.equal(window.monitor, 1);
    d.lock(true);
    assert.equal(d.place(d.create(), target({monitor: RIGHT})).status, 'displaced', 'before deferred');
});

test('the reconnect pass applies the target of a displaced window once', () => {
    const d = setup({displays: [DISPLAYS[0], DISPLAYS[1]]});
    const window = d.open({on: 2});
    d.place(window, target({monitor: RIGHT, state: 'maximized'}));
    window.visible(true);
    d.advance(60000);
    assert.deepEqual(plain(d.listed(window).target),
        {workspace: 'Study', monitor: RIGHT, geometry: GEOMETRY, state: 'maximized'});
    window.visible(false);
    window.calls.length = 0;
    d.displays(DISPLAYS);
    d.advance(60000);
    assert.deepEqual(sequence(window),
        ['unmaximize', 'move_to_monitor', 'change_workspace', 'move_resize_frame', 'maximize']);
    assert.equal(window.monitor, 2);
    d.displays(DISPLAYS);
    d.advance(60000);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('a target stays on record until the window has been visible for one second', () => {
    const d = setup();
    const window = d.open({on: 1});
    window.visible(false);
    d.place(window, target({monitor: RIGHT}));
    d.advance(60000);
    assert.equal(d.listed(window).target.workspace, 'Study');
    assert.equal(d.listed(window).workspace_name, 'Study');
    window.visible(true);
    d.advance(900);
    window.visible(false);
    window.visible(true);
    d.advance(999);
    assert.ok(d.listed(window).target);
    d.advance(1);
    assert.equal(d.listed(window).target, undefined);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('a size that the window has not taken yet follows a change of its focus or visibility', () => {
    const change = window => ['appears-focused', 'suspend-state'].forEach(name => window.emit(`notify::${name}`));
    for (const [end, settle] of Object.entries({
        'the window took the size': (_d, window) => {
            Object.assign(window.frame, {width: GEOMETRY.width, height: GEOMETRY.height});
            window.emit('size-changed');
        },
        'it was visible for ten seconds': d => d.advance(10000),
        'you dragged it': (d, window) => d.drag(window, () => {}),
        // A window that closes loses the focus first; GNOME aborts if it gets a size then.
        'it closed': (_d, window) => {
            change(window);
            window.close();
        },
    })) {
        const d = setup();
        const window = d.open();
        window.draws = false;
        change(window);
        d.place(window, target());
        change(window);
        assert.equal(window.count('move_resize_frame'), 1, 'not while GNOME is in the middle of the change');
        d.advance(1);
        assert.equal(window.count('move_resize_frame'), 2);
        assert.deepEqual(window.calls.at(-1), ['move_resize_frame', 100, 120, 800, 640]);
        settle(d, window);
        change(window);
        d.advance(1);
        assert.equal(window.count('move_resize_frame'), 2, end);
    }
});

test('an app that answers an older request first is asked again after each drawing', () => {
    const d = setup();
    const window = d.open();
    window.draws = false;
    d.place(window, target());
    // GNOME may keep the size of the window meanwhile.
    window.redraw();
    d.advance(1);
    assert.equal(window.count('move_resize_frame'), 2);
    for (const [width, height, asked] of [[2320, 1248, 3], [GEOMETRY.width, GEOMETRY.height, 3], [640, 480, 3]]) {
        Object.assign(window.frame, {width, height});
        window.emit('size-changed');
        window.redraw();
        d.advance(1);
        assert.equal(window.count('move_resize_frame'), asked, `${width}x${height}`);
        assert.deepEqual(window.calls.at(-1), ['move_resize_frame', 100, 120, 800, 640]);
    }
    d.advance(60000);
    window.redraw();
    d.advance(1);
    assert.equal(window.count('move_resize_frame'), 3, 'the target is gone');
    window.close();
    assert.equal(window.texture.handlers.size + window.actor.handlers.size, 0);
});

test('a busy window behind others is still asked for its size when it comes to the front', () => {
    const d = setup();
    const window = d.open();
    window.draws = false;
    window.visible(false);
    d.place(window, target());
    d.advance(60000);
    window.visible(true);
    d.advance(9000);
    const asked = window.count('move_resize_frame');
    window.redraw();
    d.advance(1);
    assert.equal(window.count('move_resize_frame'), asked + 1, 'after a drawing of an older request');
    d.advance(1000);
    assert.equal(d.listed(window).target, undefined);
});

test('a move by you drops the target; a change by the mover or the monitors does not', () => {
    for (const move of [
        (d, window) => window.change_workspace(d.slot(2)),
        (d, window) => { d.focus(window); window.relocate(2); d.advance(500); },
        (d, window) => d.drag(window, () => {}),
    ]) {
        const d = setup();
        const window = d.open();
        window.visible(false);
        d.place(window, target());
        d.advance(60000);
        assert.ok(d.listed(window).target);
        move(d, window);
        assert.equal(d.listed(window).target, undefined);
    }
    const d = setup();
    const window = d.open();
    window.visible(false);
    d.place(window, target());
    d.displays(DISPLAYS, [[window, 1]]);
    d.advance(5000);
    assert.ok(d.listed(window).target);
});

test('an app that draws an older request late does not drop the target', () => {
    const d = setup();
    const window = d.open();
    window.visible(false);
    d.place(window, target({monitor: RIGHT, state: 'maximized'}));
    window.relocate(1);
    d.advance(5000);
    assert.equal(d.listed(window).target.monitor.serial, 'R');
});

test('a newer request replaces the target', () => {
    const d = setup();
    const window = d.open();
    window.visible(false);
    d.place(window, target());
    d.place(window, {workspace: 'Games'});
    assert.deepEqual(plain(d.listed(window).target), {workspace: 'Games'});
});

test('a save keeps the monitor of a hidden window that has not moved back yet', () => {
    const d = setup();
    const window = d.open({on: 1});
    window.visible(false);
    window.move_to_monitor = () => {};
    d.displays(DISPLAYS.slice(0, 2), [[window, 0]]);
    d.advance(5000);
    assert.equal(d.listed(window).monitor, 0);
    assert.equal(d.listed(window).monitor_intent.serial, 'M');
    window.relocate(1);
    assert.equal(d.listed(window).monitor_intent, undefined);
});

test('after a reconnect each displaced window moves back once, on every workspace', () => {
    const d = setup();
    const shown = d.open({monitor: 2});
    const hidden = d.open({monitor: 2, on: 2});
    d.displays([DISPLAYS[0], DISPLAYS[1]], [[shown, 1], [hidden, 1]]);
    d.advance(5000);
    assert.equal(d.listed(hidden).monitor_intent.serial, 'R', 'a save keeps the missing monitor');
    assert.deepEqual(shown.calls, []);
    d.displays(DISPLAYS);
    d.advance(1499);
    assert.equal(d.state().monitor_policy.recovery_active, true);
    d.advance(1);
    for (const window of [shown, hidden])
        assert.deepEqual(window.calls, [['move_to_monitor', 2]]);
    assert.equal(d.listed(hidden).monitor_intent, undefined);
    // GNOME rearranges again: the windows stay until you move them.
    shown.relocate(1);
    d.advance(60000);
    assert.deepEqual(shown.calls, [['move_to_monitor', 2]]);
});

test('a window you move yourself stays there after a reconnect', () => {
    const d = setup();
    const window = d.open({monitor: 2});
    d.drag(window, () => window.relocate(0));
    d.displays([DISPLAYS[0], DISPLAYS[1]]);
    d.advance(5000);
    d.displays(DISPLAYS, [[window, 1]]);
    d.advance(5000);
    assert.deepEqual(window.calls, [['move_to_monitor', 0]]);
});

test('the reconnect pass waits for the end of a restore and for an unlocked screen', () => {
    const d = setup();
    const window = d.open({monitor: 2});
    d.lease([]);
    d.displays(DISPLAYS, [[window, 1]]);
    d.advance(60000);
    assert.deepEqual(window.calls, []);
    assert.equal(d.state().monitor_policy.recovery_active, false, 'the restore may go on');
    d.lock(true);
    d.lease([], {seconds: 0});
    assert.equal(d.listed(window).monitor_intent.serial, 'R', 'a save still names its monitor');
    d.advance(5000);
    assert.deepEqual(window.calls, []);
    d.lock(false);
    assert.deepEqual(window.calls, [['move_to_monitor', 2]]);
});

test('a restored window gets its hidden workspace at its first size', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.create();
    assert.deepEqual(window.calls, []);
    window.draw();
    assert.deepEqual(window.calls, [['change_workspace', 'Study']]);
    window.emit('position-changed');
    d.advance(5000);
    assert.equal(window.calls.length, 1);
    assert.equal(d.settings.get('focus-new-windows'), 'smart');
});

test('dialogs, transient windows and windows of other applications are never held', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const main = d.open({app: 'other'});
    for (const window of [d.create({type: DIALOG}), d.create({parent: main}), d.create({app: 'other'})]) {
        window.draw();
        d.advance(5000);
        assert.deepEqual(window.calls, []);
    }
});

test('a window activated before its first size is left alone', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.create();
    window.emit('notify::user-time');
    window.draw();
    assert.deepEqual(window.calls, []);
});

test('an X11 window is decided when it appears and counts as a restored one', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.create({client: X11, size: true});
    assert.deepEqual(window.calls, [['change_workspace', 'Study']]);
});

test('two leases announce windows at once; several workspaces prefer a hidden one', () => {
    const d = setup();
    d.lease([['main/1', 'editor', 'Main']], {token: 'one'});
    d.lease([['study/1', 'editor', 'Study'], ['games/1', 'chat', 'Games']], {token: 'two'});
    const editor = d.create();
    const chat = d.create({app: 'chat'});
    editor.draw();
    chat.draw();
    assert.equal(d.workspaceOf(editor), 'Study');
    assert.equal(d.workspaceOf(chat), 'Games');
});

test('held windows of yours go where you opened them once every expected one is placed', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study'], ['study/2', 'editor', 'Study']]);
    const [first, second, mine] = [d.create(), d.create(), d.create()];
    for (const window of [first, second, mine]) {
        window.draw();
        d.advance();
    }
    d.activate('Games');
    d.place(first, {workspace: 'Study', key: 'study/1'});
    assert.equal(d.workspaceOf(mine), 'Study');
    d.place(second, {workspace: 'Study', key: 'study/2'});
    assert.equal(d.workspaceOf(mine), 'Main');
    assert.equal(d.workspaceOf(first), 'Study');
    assert.equal(d.workspaceOf(second), 'Study');
});

test('when the lease ends first, held windows stay', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.create();
    window.draw();
    d.advance(201000);
    assert.equal(d.state().quiet_restore.active, false);
    assert.equal(d.workspaceOf(window), 'Study');
    assert.equal(window.calls.length, 1);
    assert.equal(window.handlers.size, 8, 'only the window records listen on');
});

test('the focus setting is lent while a window waits to be shown and then comes back', () => {
    for (const end of [
        (_d, window) => window.show(),
        (_d, window) => window.close(),
        (_d, window) => window.minimize(),
        d => d.lease([], {seconds: 0}),
        d => d.advance(201000),
        d => d.extension.disable(),
    ]) {
        const d = setup();
        d.lease([['main/1', 'editor', 'Main']]);
        const window = d.create();
        window.draw();
        assert.equal(d.settings.get('focus-new-windows'), 'strict');
        assert.equal(d.files.get(STATE_FILE), 'smart');
        end(d, window);
        assert.equal(d.settings.get('focus-new-windows'), 'smart');
        assert.equal(d.files.has(STATE_FILE), false);
    }
});

test('overlapping waits share one loan of your value', () => {
    const d = setup();
    d.lease([['main/1', 'editor', 'Main'], ['main/2', 'editor', 'Main']]);
    const [first, second] = [d.create(), d.create()];
    first.draw();
    second.draw();
    assert.equal(d.files.get(STATE_FILE), 'smart');
    first.show();
    assert.equal(d.settings.get('focus-new-windows'), 'strict');
    second.show();
    assert.equal(d.settings.get('focus-new-windows'), 'smart');
});

test('a held window moved to the active workspace borrows the setting, a minimized one does not', () => {
    for (const [state, lent] of [['normal', 'strict'], ['minimized', 'smart']]) {
        const d = setup();
        d.lease([['study/1', 'editor', 'Study'], ['main/1', 'editor', 'Main']]);
        const window = d.create();
        window.draw();
        d.advance();
        assert.equal(d.settings.get('focus-new-windows'), 'smart');
        d.place(window, target({workspace: 'Main', key: 'main/1', state}));
        assert.equal(d.settings.get('focus-new-windows'), lent, state);
    }
});

test('if only the primary monitor has workspaces, a window of another monitor borrows the setting', () => {
    const modes = (only, from, to) => {
        const d = setup();
        d.settings.set('workspaces-only-on-primary', only);
        d.lease([['study/1', 'editor', 'Study']]);
        const window = d.create({monitor: from});
        const values = [];
        for (const step of [() => window.draw(), () => d.place(window, target({key: 'study/1', monitor: to}))]) {
            step();
            d.advance();
            values.push(d.settings.get('focus-new-windows'));
        }
        return values;
    };
    assert.deepEqual(modes(true, 0, MID), ['strict', 'smart']);
    assert.deepEqual(modes(true, 1, LEFT), ['smart', 'strict']);
    assert.deepEqual(modes(false, 0, LEFT), ['smart', 'smart']);
});

test('a value left behind by a crash is put back at enable', () => {
    const d = desktop({files: new Map([[STATE_FILE, 'smart']])});
    d.settings.set('focus-new-windows', 'strict');
    d.enable();
    assert.equal(d.settings.get('focus-new-windows'), 'smart');
    assert.equal(d.files.has(STATE_FILE), false);
});

test('a held window that closes is forgotten', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.create();
    window.draw();
    window.close();
    const other = d.open();
    d.place(other, {workspace: 'Study', key: 'study/1'});
    d.advance(5000);
    assert.deepEqual(window.calls, [['change_workspace', 'Study']]);
});

const edit = (d, request) => plain(JSON.parse(d.extension.EditWorkspaces(
    JSON.stringify({epoch: d.state().enable_epoch, ...request}))));

test('one edit inserts by the configured order and removes empty slots', () => {
    const d = setup({workspaces: ['Main', 'Work']});
    const answer = edit(d, {insert: ['Games', 'Study'], remove: ['Work'], order: ['Main', 'Work', 'Study', 'Games']});
    assert.deepEqual(answer.refused, []);
    assert.deepEqual(answer.workspaces.map(item => item.name), ['Main', 'Study', 'Games']);
    assert.deepEqual(plain(d.names()), ['Main', 'Study', 'Games']);
    assert.equal(d.settings.get('num-workspaces'), 3);
    assert.deepEqual(edit(d, {insert: ['study'], remove: ['Work'], order: ['study']}).refused, []);
    assert.equal(d.names().length, 3);
});

test('refused slots are named with their reason and the rest is edited', () => {
    const d = setup({workspaces: ['Main', 'Work']});
    d.open({on: 1});
    assert.deepEqual(edit(d, {remove: ['Work']}).refused, [{name: 'Work', reason: 'workspace_blocked'}]);
    d.windows[0].close();
    assert.deepEqual(edit(d, {remove: ['Main', 'Work']}).refused, [{name: 'Work', reason: 'last_workspace'}]);
    d.settings.set('dynamic-workspaces', true);
    assert.deepEqual(edit(d, {insert: ['Study'], order: ['Study']}).refused,
        [{name: 'Study', reason: 'dynamic_workspaces'}]);
    assert.throws(() => edit(d, {insert: ['Study']}), /order/);
});

test('a waiting move follows its workspace by name through an edit of the slots', () => {
    const d = setup({workspaces: ['Main', 'Study']});
    const window = d.create();
    d.place(window, {workspace: 'Study'});
    edit(d, {insert: ['Work'], order: ['Main', 'Work', 'Study']});
    window.draw();
    d.advance();
    assert.equal(d.workspaceOf(window), 'Study');
});

test('a close names its workspace and nothing else', () => {
    const d = setup();
    const window = d.open({on: 1});
    const close = workspaceName => JSON.parse(d.extension.CloseWindow(JSON.stringify(
        {id: window.id, pid: window.get_pid(), epoch: d.state().enable_epoch, workspace_name: workspaceName})));
    assert.equal(close(undefined).reason, 'invalid_request');
    assert.equal(close('Nowhere').reason, 'missing_workspace');
    assert.equal(close('Games').reason, 'workspace_changed');
    d.open({on: 1, type: DIALOG, app: 'other'});
    assert.equal(close('Study').status, 'requested', 'other windows do not hold this one');
    assert.equal(window.count('delete'), 1);
});

test('your own move wins while the displays settle', () => {
    for (const [move, stays] of [
        [(d, window) => d.drag(window, () => window.relocate(0)), true],
        [(d, window) => d.overviewDrag(window, () => window.relocate(0)), true],
        [(d, window) => { d.focus(window); window.relocate(0); }, true],
        [(_d, window) => window.relocate(0), false],
    ]) {
        const d = setup();
        const window = d.open({monitor: 2});
        d.displays(DISPLAYS, [[window, 1]]);
        d.advance(100);
        move(d, window);
        d.advance(5000);
        assert.equal(window.monitor, stays ? 0 : 2);
        assert.equal(window.count('move_to_monitor'), stays ? 0 : 1);
    }
});

test('a move of the focused window late in the settle is not undone', () => {
    const d = setup();
    const window = d.open({monitor: 2});
    d.displays(DISPLAYS, [[window, 1]]);
    d.advance(1400);
    d.focus(window);
    window.relocate(0);
    d.advance(5000);
    assert.equal(window.monitor, 0);
    assert.equal(window.count('move_to_monitor'), 0);
});

test('an unlock without a display change moves nothing', () => {
    const d = setup();
    const window = d.open({monitor: 2});
    d.lock(true);
    window.relocate(1);
    d.lock(false);
    d.advance(5000);
    assert.deepEqual(window.calls, []);
});

test('a window placed before its first size borrows the focus setting at once', () => {
    const d = setup();
    d.lease([['main/1', 'editor', 'Main']]);
    d.activate('Study');
    const window = d.create({on: 0});
    d.activate('Main');
    assert.equal(d.place(window, {workspace: 'Main', key: 'main/1', state: 'minimized'}).status, 'deferred');
    assert.equal(d.settings.get('focus-new-windows'), 'strict', 'it may be shown before it is minimized');
    window.draw();
    d.advance();
    assert.equal(window.count('minimize'), 1);
    assert.equal(d.settings.get('focus-new-windows'), 'smart');
});

test('a move that follows the lease still takes no focus', () => {
    for (const drawn of [true, false]) {
        const d = setup();
        d.lease([['main/1', 'editor', 'Main']]);
        const window = d.create();
        d.place(window, target({workspace: 'Main', key: 'main/1'}));
        d.lease([], {seconds: 0});
        assert.equal(d.settings.get('focus-new-windows'), 'strict');
        if (drawn) {
            window.draw();
            d.advance();
            assert.equal(window.count('move_resize_frame'), 1);
            assert.equal(d.settings.get('focus-new-windows'), 'strict');
            window.show();
        } else {
            d.advance(5000);
        }
        assert.equal(d.settings.get('focus-new-windows'), 'smart');
        assert.equal(d.files.has(STATE_FILE), false);
    }
});

test('a save names the missing monitor also while the screen is locked or a lease runs', () => {
    for (const busy of [d => d.lock(true), d => d.lease([]), () => {}]) {
        const d = setup();
        const window = d.open({monitor: 2});
        busy(d);
        d.displays([DISPLAYS[0], DISPLAYS[1]], [[window, 1]]);
        d.advance(5000);
        assert.equal(d.listed(window).monitor_intent.serial, 'R');
    }
});

test('a displaced window you resized or minimized only returns to its monitor', () => {
    for (const change of [
        window => { window.frame = {...window.frame, width: 500}; },
        window => window.minimize(),
        window => window.maximize(),
    ]) {
        const d = setup({displays: [DISPLAYS[0], DISPLAYS[1]]});
        const window = d.open();
        d.place(window, target({workspace: 'Main', monitor: RIGHT}));
        window.visible(true);
        d.advance(2000);
        change(window);
        const state = [window.minimized, window.maximized, window.frame.width];
        window.calls.length = 0;
        d.displays(DISPLAYS);
        d.advance(5000);
        assert.deepEqual(window.calls, [['move_to_monitor', 2]]);
        assert.deepEqual([window.minimized, window.maximized, window.frame.width], state);
        assert.equal(d.listed(window).target, undefined);
    }
});

test('a displaced window you moved to another workspace keeps its monitor', () => {
    const d = setup({displays: [DISPLAYS[0], DISPLAYS[1]]});
    const window = d.open();
    d.place(window, target({workspace: 'Main', monitor: RIGHT}));
    window.change_workspace(d.slot(2));
    window.calls.length = 0;
    d.displays(DISPLAYS);
    d.advance(5000);
    assert.deepEqual(window.calls, []);
});

test('unknown identities defer a move; a missing one is never assumed', () => {
    const d = desktop();
    d.failReads = true;
    d.enable();
    const window = d.open();
    const reads = d.reads;
    assert.equal(d.place(window, target()).status, 'deferred');
    assert.equal(d.reads, reads + 1, 'needing the identities starts a read');
    d.advance(60000);
    assert.equal(d.reads, reads + 1, 'and nothing repeats it');
    assert.deepEqual(window.calls, []);
    d.failReads = false;
    d.place(window, target());
    d.advance();
    assert.equal(window.monitor, 0);
    assert.equal(window.count('move_resize_frame'), 1);
});

test('identities still unknown at the end of the lease count as a missing monitor', () => {
    const d = setup();
    d.lease([['study/1', 'editor', 'Study']]);
    const window = d.open({monitor: 0});
    d.failReads = true;
    d.displays(DISPLAYS);
    d.advance(5000);
    assert.equal(d.place(window, target({monitor: RIGHT, key: 'study/1'})).status, 'deferred');
    d.lease([], {seconds: 0});
    assert.equal(window.monitor, 1, 'on the primary monitor meanwhile');
    d.advance(5000);
    assert.equal(window.monitor, 1, 'the pass waits for identities');
    d.failReads = false;
    d.displays(DISPLAYS);
    d.advance(5000);
    assert.equal(window.monitor, 2);
});
