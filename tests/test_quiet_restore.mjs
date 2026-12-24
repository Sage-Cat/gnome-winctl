import assert from 'node:assert/strict';
import test from 'node:test';

import {
    CLAIM_LIMIT_MS,
    DEFAULT_HOLD_MS,
    MAX_WORKSPACE_REVERTS,
    WORKSPACE_REVERT_WINDOW_MS,
    QuietRestore,
    TICK_MS,
    USER_INPUT_GRACE_MS,
    parseLease,
} from '../extension/gnome-winctl-v3@sagecat.local/quietRestore.js';

class Emitter {
    constructor() {
        this.handlers = new Map();
        this.nextId = 1;
    }

    connect(name, callback) {
        const id = this.nextId++;
        this.handlers.set(id, [name, callback]);
        return id;
    }

    disconnect(id) {
        if (!this.handlers.delete(id))
            throw new Error(`unknown handler ${id}`);
    }

    emit(name, ...args) {
        for (const [signal, callback] of [...this.handlers.values()]) {
            if (signal === name)
                callback(this, ...args);
        }
    }

    connected(name) {
        return [...this.handlers.values()].filter(([signal]) => signal === name).length;
    }
}

class Actor extends Emitter {
    constructor(children = []) {
        super();
        this._opacity = 255;
        this.reactive = true;
        this.children = children;
    }

    get opacity() {
        return this._opacity;
    }

    set opacity(value) {
        this._opacity = value;
        this.emit('notify::opacity');
    }

    get_children() {
        return this.children;
    }
}

function desktop() {
    let now = 1000;
    let eventTime = 0;
    let lastUserTime = 0;
    const timers = [];
    const idles = [];
    let nextSource = 1;
    const logs = [];
    const settled = new Set();

    const manager = new Emitter();
    const workspaces = [];
    const proto = {
        activate(time) {
            manager.activate(this, null, time);
        },
        activate_with_focus(window, time) {
            manager.activate(this, window, time);
        },
    };
    for (let index = 0; index < 3; index++) {
        const workspace = Object.create(proto);
        workspace.index = () => workspaces.indexOf(workspace);
        workspaces.push(workspace);
    }
    let active = workspaces[0];
    let listed = workspaces;
    manager.get_active_workspace = () => active;
    manager.get_n_workspaces = () => listed.length;
    manager.get_workspace_by_index = index => listed[index] ?? null;

    const display = new Emitter();
    let focus = null;
    Object.defineProperty(display, 'focus_window', {
        get: () => focus,
        set: value => {
            focus = value;
            display.emit('notify::focus-window');
        },
    });
    display.get_last_user_time = () => lastUserTime;
    display.unsetCalls = 0;
    display.unset_input_focus = () => {
        display.unsetCalls += 1;
        display.focus_window = null;
    };
    manager.activate = (workspace, window, _time) => {
        active = workspace;
        manager.emit('active-workspace-changed');
        if (window)
            display.focus_window = window;
    };

    const windowManager = {
        skipped: new Set(),
        skipNextEffect(actor) {
            this.skipped.add(actor);
        },
    };
    Object.setPrototypeOf(windowManager, {_shouldAnimate: () => true});

    const stage = new Emitter();
    let nextWindow = 1;
    const windows = [];
    const makeWindow = ({appId = 'kitty', workspace = active, normal = true, children = [new Actor()]} = {}) => {
        const window = new Emitter();
        const id = nextWindow++;
        const actor = new Actor(children);
        window.appId = appId;
        window.normal = normal;
        window.workspace = workspace;
        window.lowered = 0;
        window.attention = true;
        window.unmanagedFlag = false;
        window.get_id = () => id;
        window.get_compositor_private = () => window.unmanagedFlag ? null : actor;
        window.get_workspace = () => window.unmanagedFlag ? null : window.workspace;
        window.focus = () => {
            display.focus_window = window;
        };
        window.lower = () => {
            window.lowered += 1;
        };
        window.unset_demands_attention = () => {
            window.attention = false;
        };
        window.actor = actor;
        windows.push(window);
        return window;
    };

    const host = {
        display,
        workspaceManager: manager,
        windowManager,
        stage,
        workspaceProto: proto,
        appIds: window => window.appId ? [window.appId] : [],
        isCandidate: window => window.normal,
        mostRecentWindow: predicate => windows.filter(window => !window.unmanagedFlag).reverse().find(predicate) ?? null,
        eventTime: () => eventTime,
        serverNow: () => now >>> 0,
        actionTime: () => now >>> 0,
        isUserInputEvent: event => event.type === 'button-press',
        isSettled: token => settled.has(token),
        now: () => now,
        timeout(ms, callback) {
            const id = nextSource++;
            timers.push({id, at: now + ms, ms, callback});
            return id;
        },
        idle(callback) {
            const id = nextSource++;
            idles.push({id, callback});
            return id;
        },
        removeSource(id) {
            const timer = timers.findIndex(item => item.id === id);
            if (timer >= 0)
                timers.splice(timer, 1);
            const idle = idles.findIndex(item => item.id === id);
            if (idle >= 0)
                idles.splice(idle, 1);
        },
        log: message => logs.push(message),
    };

    const runIdle = () => {
        while (idles.length)
            idles.shift().callback();
    };
    const advance = ms => {
        const end = now + ms;
        for (;;) {
            runIdle();
            timers.sort((left, right) => left.at - right.at);
            const timer = timers[0];
            if (!timer || timer.at > end)
                break;
            now = timer.at;
            if (timer.callback())
                timer.at = now + timer.ms;
            else
                timers.splice(timers.indexOf(timer), 1);
        }
        now = end;
        runIdle();
    };

    return {
        host, display, manager, workspaces, proto, windowManager, stage, logs, settled, timers, makeWindow, runIdle, advance,
        quiet: new QuietRestore(host),
        setEventTime: value => {
            eventTime = value;
        },
        setLastUserTime: value => {
            lastUserTime = value;
        },
        now: () => now,
        setActive: workspace => {
            active = workspace;
        },
        removeFirstWorkspace: () => {
            listed = workspaces.slice(1);
        },
    };
}

function veiled(window) {
    return window.actor.opacity === 0 && window.actor.get_children().every(child => child.reactive === false);
}

test('lease input is validated and bounded', () => {
    assert.deepEqual(parseLease(30, {app_ids: ['Kitty.desktop', ' '], hold_seconds: 5}),
        {ms: 30000, appIds: new Set(['kitty']), holdMs: 5000});
    assert.equal(parseLease(9999, {}).ms, 600000);
    assert.equal(parseLease(0, {}).ms, 0);
    assert.throws(() => parseLease(-1, {}), /non-negative/);
    assert.throws(() => parseLease(10, {app_ids: 'kitty'}), /list of strings/);
    const world = desktop();
    assert.throws(() => world.quiet.lease('', 10, {}), /token/);
});

test('a restored window is veiled before its first frame and revealed below the user once placed', () => {
    const world = desktop();
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    assert.equal(veiled(window), true);
    assert.equal(world.windowManager.skipped.has(window.actor), true);

    // A map effect easing the actor back must not reveal it.
    window.actor.opacity = 128;
    assert.equal(window.actor.opacity, 0);
    window.emit('shown');
    assert.equal(window.connected('notify::title'), 0, 'birth tracking ends at the first frame');

    assert.equal(world.quiet.claim(window, 'token-1'), true);
    world.advance(TICK_MS * 4);
    assert.equal(veiled(window), true, 'an unsettled placement keeps the veil');
    world.settled.add('token-1');
    world.advance(TICK_MS);
    assert.equal(window.actor.opacity, 255);
    assert.equal(window.actor.get_children()[0].reactive, true);
    assert.equal(window.lowered, 1, 'revealed on the active workspace below the user window');
    assert.equal(world.display.focus_window, user);
});

test('a window handed off to another workspace is revealed there without lowering', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.quiet.claim(window, 'token-1', {staged: true});
    window.workspace = world.workspaces[2];
    world.settled.add('token-1');
    world.advance(TICK_MS);
    assert.equal(window.actor.opacity, 255);
    assert.equal(window.lowered, 0);
});

test('windows the user opens or other applications are never veiled', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const other = world.makeWindow({appId: 'org.gnome.calculator'});
    world.quiet.windowCreated(other);
    assert.equal(other.actor.opacity, 255);

    world.setLastUserTime(world.now() - (USER_INPUT_GRACE_MS - 100));
    const typed = world.makeWindow();
    world.quiet.windowCreated(typed);
    assert.equal(typed.actor.opacity, 255, 'born right after key or button input');

    world.setLastUserTime(0);
    world.stage.emit('captured-event', {type: 'button-press'});
    const launched = world.makeWindow();
    world.quiet.windowCreated(launched);
    assert.equal(launched.actor.opacity, 255, 'launched from the Shell');

    const dialog = world.makeWindow({normal: false});
    world.advance(USER_INPUT_GRACE_MS);
    world.quiet.windowCreated(dialog);
    assert.equal(dialog.actor.opacity, 255);
});

test('an application id that arrives before the first frame still veils the window', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['com.visualstudio.codeoss']});
    const window = world.makeWindow({appId: null});
    world.quiet.windowCreated(window);
    assert.equal(window.actor.opacity, 255);
    window.appId = 'com.visualstudio.codeoss';
    window.emit('notify::wm-class');
    assert.equal(veiled(window), true);
});

test('unclaimed veils end after the hold or with the last lease; claimed ones at the claim limit', () => {
    const world = desktop();
    world.quiet.lease('login', 600, {app_ids: ['kitty'], hold_seconds: 5});
    const held = world.makeWindow();
    world.quiet.windowCreated(held);
    world.advance(4000);
    assert.equal(veiled(held), true);
    world.advance(1250);
    assert.equal(held.actor.opacity, 255);

    world.quiet.lease('login', 600, {app_ids: ['kitty']});
    const unclaimed = world.makeWindow();
    const claimed = world.makeWindow();
    world.quiet.windowCreated(unclaimed);
    world.quiet.windowCreated(claimed);
    world.quiet.claim(claimed, 'pending');
    world.quiet.lease('second', 60, {app_ids: ['nemo']});
    world.quiet.lease('login', 0);
    assert.equal(veiled(unclaimed), true, 'another lease keeps quiet mode');
    world.quiet.lease('second', 0);
    assert.equal(unclaimed.actor.opacity, 255);
    assert.equal(veiled(claimed), true, 'a claimed window waits for its placement');
    world.advance(CLAIM_LIMIT_MS);
    assert.equal(claimed.actor.opacity, 255);
    assert.equal(world.timers.length, 0, 'nothing keeps running');
    assert.ok(DEFAULT_HOLD_MS > 0);
});

test('a claimed window focused after the lease ends is revealed', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.quiet.claim(window, 'pending');
    world.quiet.lease('restore', 0);
    assert.equal(veiled(window), true);
    world.display.focus_window = window;
    world.advance(TICK_MS);
    assert.equal(window.actor.opacity, 255);
});

test('a failed start leaves nothing connected', () => {
    const world = desktop();
    world.stage.connect = () => {
        throw new Error('no stage');
    };
    assert.throws(() => world.quiet.lease('restore', 60, {}), /no stage/);
    assert.equal(world.quiet.active, false);
    assert.equal(world.display.connected('notify::focus-window'), 0);
    assert.equal(world.manager.connected('active-workspace-changed'), 0);
});

test('an expired lease ends quiet mode', () => {
    const world = desktop();
    world.quiet.lease('restore', 2, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.advance(2000 + TICK_MS);
    assert.equal(world.quiet.active, false);
    assert.equal(window.actor.opacity, 255);
    assert.equal(world.display.connected('notify::focus-window'), 0);
});

test('staged placements veil only windows the user is not using, and only in quiet mode', () => {
    const world = desktop();
    const visible = world.makeWindow({appId: 'google-chrome'});
    const focused = world.makeWindow({appId: 'google-chrome'});
    assert.equal(world.quiet.claim(visible, 'a', {staged: true}), false);
    world.display.focus_window = focused;
    world.quiet.lease('restore', 60, {});
    assert.equal(world.quiet.claim(visible, 'b', {staged: false}), false);
    assert.equal(world.quiet.claim(focused, 'c', {staged: true}), false);
    assert.equal(world.quiet.claim(visible, 'd', {staged: true}), true);
    assert.equal(veiled(visible), true);
});

test('focus taken by a restored window returns to the user window', () => {
    const world = desktop();
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.display.focus_window = window;
    assert.equal(world.display.focus_window, window);
    world.runIdle();
    assert.equal(world.display.focus_window, user);

    // Nothing else can take the keyboard: it must not stay on a veiled window.
    user.unmanagedFlag = true;
    world.display.focus_window = window;
    world.runIdle();
    assert.equal(world.display.focus_window, null);
    assert.equal(world.display.unsetCalls, 1);
});

test('a restored window born while the user types elsewhere stays visible but cannot take focus', () => {
    const world = desktop();
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('login', 600, {app_ids: ['kitty'], hold_seconds: 5});
    world.setLastUserTime(world.now());
    const stray = world.makeWindow();
    world.quiet.windowCreated(stray);
    assert.equal(stray.actor.opacity, 255, 'input elsewhere still keeps the window visible');
    world.display.focus_window = stray;
    world.runIdle();
    assert.equal(world.display.focus_window, user);
    // Focus that later returns to the user's window must not land on it again.
    const restored = world.makeWindow();
    world.setLastUserTime(0);
    world.advance(USER_INPUT_GRACE_MS);
    world.quiet.windowCreated(restored);
    world.display.focus_window = restored;
    world.runIdle();
    assert.equal(world.display.focus_window, user);
    // Once it stops being focused, a staged placement may veil it.
    assert.equal(world.quiet.claim(stray, 'token-1', {staged: true}), true);
    assert.equal(veiled(stray), true);
});

test('a window the user opens from the same application keeps its focus', () => {
    const world = desktop();
    const user = world.makeWindow();
    world.display.focus_window = user;
    world.quiet.lease('login', 600, {app_ids: ['kitty']});
    world.setLastUserTime(world.now());
    const opened = world.makeWindow();
    world.quiet.windowCreated(opened);
    world.display.focus_window = opened;
    world.runIdle();
    assert.equal(world.display.focus_window, opened);
});

test('an unadopted window is adopted by a click, after the hold, or when the lease ends', () => {
    const world = desktop();
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('login', 600, {app_ids: ['kitty'], hold_seconds: 5});
    world.setLastUserTime(world.now());
    const clicked = world.makeWindow();
    const later = world.makeWindow();
    const ended = world.makeWindow();
    for (const window of [clicked, later, ended])
        world.quiet.windowCreated(window);
    world.setEventTime(1234);
    world.display.focus_window = clicked;
    world.setEventTime(0);
    world.display.focus_window = user;
    world.display.focus_window = clicked;
    world.runIdle();
    assert.equal(world.display.focus_window, clicked, 'the user chose it');

    world.advance(5000);
    world.display.focus_window = later;
    world.runIdle();
    assert.equal(world.display.focus_window, later, 'the hold has passed');

    world.quiet.lease('login', 0, {});
    world.display.focus_window = ended;
    world.runIdle();
    assert.equal(world.display.focus_window, ended);
    assert.equal(ended.connected('unmanaged'), 0);
});

test('focus that reaches a newborn before its application is known is still returned', () => {
    const world = desktop();
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('login', 600, {app_ids: ['kitty']});
    world.setLastUserTime(world.now());
    const stray = world.makeWindow({appId: null});
    world.quiet.windowCreated(stray);
    world.display.focus_window = stray;
    stray.appId = 'kitty';
    stray.emit('notify::wm-class');
    world.runIdle();
    assert.equal(world.display.focus_window, user);
});

test('the user choosing a veiled window reveals it', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.setEventTime(1234);
    world.display.focus_window = window;
    world.setEventTime(0);
    world.runIdle();
    assert.equal(world.display.focus_window, window);
    assert.equal(window.actor.opacity, 255);
    assert.equal(window.lowered, 0);
});

test('attention requests from restored windows are dismissed', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    const other = world.makeWindow({appId: 'telegram'});
    world.quiet.windowCreated(window);
    world.display.emit('window-demands-attention', window);
    world.display.emit('window-demands-attention', other);
    assert.equal(window.attention, false);
    assert.equal(other.attention, true);
});

test('an application activation elsewhere returns to the user workspace without animation', () => {
    const world = desktop();
    const original = {...world.proto};
    const user = world.makeWindow({appId: 'org.gnome.texteditor'});
    world.display.focus_window = user;
    world.quiet.lease('restore', 60, {});
    assert.notEqual(world.proto.activate, original.activate, 'JavaScript activations are observed');

    const elsewhere = world.makeWindow({appId: 'chatgpt', workspace: world.workspaces[2]});
    // A compositor-side request bypasses JavaScript.
    original.activate_with_focus.call(world.workspaces[2], elsewhere, 0);
    assert.equal(world.manager.get_active_workspace(), world.workspaces[2]);
    assert.equal(world.windowManager._shouldAnimate(), false);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[0]);
    assert.equal(world.display.focus_window, user);
    assert.equal(world.windowManager._shouldAnimate(), true);
    assert.equal(Object.hasOwn(world.windowManager, '_shouldAnimate'), false);

    // Shell and extensions switch on purpose; so does the user.
    world.workspaces[1].activate(0);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[1]);
    world.setEventTime(99);
    original.activate.call(world.workspaces[2], 99);
    world.setEventTime(0);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[2]);

    world.quiet.lease('restore', 0);
    assert.equal(world.proto.activate, original.activate);
    assert.equal(world.proto.activate_with_focus, original.activate_with_focus);
});

test('the workspace guard pauses for the rest of a minute after repeated activations', () => {
    const world = desktop();
    const original = {...world.proto};
    world.quiet.lease('restore', 600, {});
    for (let attempt = 0; attempt < MAX_WORKSPACE_REVERTS; attempt++) {
        original.activate.call(world.workspaces[1], 0);
        world.runIdle();
        assert.equal(world.manager.get_active_workspace(), world.workspaces[0]);
        world.advance(100);
    }
    original.activate.call(world.workspaces[1], 0);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[1]);
    assert.ok(world.logs.some(line => line.includes('paused')));

    // The user works on the activated workspace; once the burst ages out of
    // the minute, the guard protects that workspace again.
    world.advance(WORKSPACE_REVERT_WINDOW_MS);
    original.activate.call(world.workspaces[2], 0);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[1]);
    assert.ok(world.logs.some(line => line.includes('resumed')));
});

test('activations spread over a long restore never exhaust the workspace guard', () => {
    const world = desktop();
    const original = {...world.proto};
    world.quiet.lease('restore', 600, {});
    for (let attempt = 0; attempt < MAX_WORKSPACE_REVERTS * 3; attempt++) {
        original.activate.call(world.workspaces[1], 0);
        world.runIdle();
        assert.equal(world.manager.get_active_workspace(), world.workspaces[0]);
        world.advance(WORKSPACE_REVERT_WINDOW_MS / MAX_WORKSPACE_REVERTS + 10);
    }
    assert.ok(!world.logs.some(line => line.includes('paused')));
});

test('a removed user workspace is not restored', () => {
    const world = desktop();
    const original = {...world.proto};
    world.quiet.lease('restore', 60, {});
    world.removeFirstWorkspace();
    original.activate.call(world.workspaces[1], 0);
    world.runIdle();
    assert.equal(world.manager.get_active_workspace(), world.workspaces[1]);
});

test('another override above ours is never dropped', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {});
    const ours = world.proto.activate;
    const theirs = function (...args) {
        return ours.apply(this, args);
    };
    world.proto.activate = theirs;
    world.quiet.lease('restore', 0);
    assert.equal(world.proto.activate, theirs);
});

test('disable reveals every window and stops all sources', () => {
    const world = desktop();
    const original = {...world.proto};
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    world.quiet.claim(window, 'pending');
    world.quiet.disable();
    assert.equal(window.actor.opacity, 255);
    assert.equal(world.timers.length, 0);
    assert.equal(world.proto.activate, original.activate);
    assert.equal(world.display.connected('notify::focus-window'), 0);
    assert.equal(world.stage.connected('captured-event'), 0);
});

test('an unmanaged veiled window is forgotten', () => {
    const world = desktop();
    world.quiet.lease('restore', 60, {app_ids: ['kitty']});
    const window = world.makeWindow();
    world.quiet.windowCreated(window);
    window.emit('unmanaged');
    window.unmanagedFlag = true;
    assert.equal(world.quiet.isVeiled(window), false);
    world.quiet.lease('restore', 0);
    assert.equal(world.quiet.status().veiled, 0);
});
