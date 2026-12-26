import assert from 'node:assert/strict';
import test from 'node:test';

import {MAX_LEASE_MS, QuietRestore, parseLease} from '../extension/gnome-winctl-v3@sagecat.local/quietRestore.js';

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

function desktop() {
    let now = 1000;
    const timers = new Map();
    let nextSource = 1;
    const logs = [];
    const display = new Emitter();
    let nextWindow = 100;

    const host = {
        display,
        appIds: window => window.appIds,
        now: () => now,
        timeout(ms, callback) {
            const id = nextSource++;
            timers.set(id, {at: now + ms, callback});
            return id;
        },
        removeSource(id) {
            if (!timers.delete(id))
                throw new Error(`unknown source ${id}`);
        },
        log: message => logs.push(message),
        isX11: () => false,
        saved: {read: () => null, write: () => {}, remove: () => {}},
        ended: () => {},
    };

    function window(appIds) {
        const created = new Emitter();
        created.appIds = appIds;
        created.id = nextWindow++;
        created.get_id = () => created.id;
        created.demands_attention = false;
        created.unset_demands_attention = () => {
            created.demands_attention = false;
        };
        return created;
    }

    function attention(created, signal = 'window-demands-attention') {
        created.demands_attention = true;
        display.emit(signal, created);
    }

    function advance(ms) {
        now += ms;
        for (const [id, timer] of [...timers]) {
            if (timer.at <= now && timers.has(id)) {
                timers.delete(id);
                timer.callback();
            }
        }
    }

    return {host, display, timers, logs, window, attention, advance};
}

test('lease input is validated and bounded', () => {
    assert.throws(() => parseLease(-1, {}), /non-negative/);
    assert.throws(() => parseLease('soon', {}), /non-negative/);
    assert.throws(() => parseLease(60, {app_ids: 'kitty'}), /list of strings/);
    assert.throws(() => parseLease(60, {windows: [{key: 'a', workspace: 'Study'}]}), /key, app_ids, workspace/);
    assert.throws(() => parseLease(60, {windows: [{key: 'a', app_ids: [], workspace: 2}]}), /key, app_ids, workspace/);
    assert.equal(parseLease(10 ** 6, {}).ms, MAX_LEASE_MS);
    assert.deepEqual([...parseLease(60, {app_ids: ['Kitty.desktop', ' ', 'kitty']}).appIds], ['kitty']);
    const quiet = new QuietRestore(desktop().host);
    assert.throws(() => quiet.lease('', 60), /non-empty/);
});

test('a restored window does not announce itself during the lease', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    quiet.lease('login', 60, {app_ids: ['slack']});
    const restored = d.window(['slack']);
    quiet.windowCreated(restored);
    d.attention(restored);
    assert.equal(restored.demands_attention, false);
    d.attention(restored, 'window-marked-urgent');
    assert.equal(restored.demands_attention, false);
    assert.ok(d.logs.some(line => line === `dismissed attention request from restored window ${restored.id}`));
});

test('windows of other applications or from before the lease keep their notifications', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    const running = d.window(['slack']);
    quiet.windowCreated(running);
    quiet.lease('login', 60, {app_ids: ['slack']});
    const other = d.window(['org.gnome.nautilus']);
    quiet.windowCreated(other);
    d.attention(running);
    d.attention(other);
    assert.equal(running.demands_attention, true);
    assert.equal(other.demands_attention, true);
});

test('quiet mode lasts while any lease is current and then releases everything', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    quiet.lease('one', 60, {app_ids: ['slack']});
    quiet.lease('two', 30, {app_ids: ['discord']});
    const restored = d.window(['discord']);
    quiet.windowCreated(restored);
    assert.equal(d.display.connected('window-demands-attention'), 1);
    assert.equal(restored.connected('unmanaged'), 1);
    quiet.lease('two', 0);
    assert.equal(quiet.active, true);
    d.attention(restored);
    assert.equal(restored.demands_attention, true, 'the ended lease no longer covers its applications');
    quiet.lease('one', 0);
    assert.equal(quiet.active, false);
    assert.equal(d.display.connected('window-demands-attention'), 0);
    assert.equal(d.display.connected('window-marked-urgent'), 0);
    assert.equal(restored.connected('unmanaged'), 0);
    assert.equal(d.timers.size, 0);
});

test('an expired lease ends quiet mode by itself', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    quiet.lease('login', 60, {app_ids: ['slack']});
    d.advance(59999);
    assert.equal(quiet.active, true);
    quiet.lease('login', 60, {app_ids: ['slack']});
    d.advance(59999);
    assert.equal(quiet.active, true, 'a new lease with the same token replaces extends the lease');
    d.advance(1);
    assert.equal(quiet.active, false);
    assert.equal(d.display.connected('window-demands-attention'), 0);
    assert.equal(d.timers.size, 0);
    assert.ok(d.logs.includes('quiet restore ended reason=lease expired'));
});

test('an unmanaged window is forgotten', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    quiet.lease('login', 60, {app_ids: ['slack']});
    const restored = d.window(['slack']);
    quiet.windowCreated(restored);
    restored.emit('unmanaged');
    assert.equal(restored.connected('unmanaged'), 0);
    d.attention(restored);
    assert.equal(restored.demands_attention, true);
});

test('disable stops every source and handler', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    quiet.lease('login', 60, {app_ids: ['slack']});
    const restored = d.window(['slack']);
    quiet.windowCreated(restored);
    quiet.disable();
    assert.equal(quiet.active, false);
    assert.equal(d.display.connected('window-demands-attention'), 0);
    assert.equal(restored.connected('unmanaged'), 0);
    assert.equal(d.timers.size, 0);
    quiet.disable();
});

test('windows created outside a lease are not tracked', () => {
    const d = desktop();
    const quiet = new QuietRestore(d.host);
    const created = d.window(['slack']);
    quiet.windowCreated(created);
    assert.equal(created.connected('unmanaged'), 0);
});
