import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import * as monitorPolicy from '../extension/gnome-winctl-v3@sagecat.local/monitorPolicy.js';
import * as windowPlacement from '../extension/gnome-winctl-v3@sagecat.local/windowPlacement.js';
import * as requests from '../extension/gnome-winctl-v3@sagecat.local/placementRequests.js';
import * as quietRestore from '../extension/gnome-winctl-v3@sagecat.local/quietRestore.js';

const MONITORS = [
    {index: 0, x: 0, y: 0, width: 1000, height: 1000, scale: 1, connector: 'LEFT-1', serial: 'L'},
    {index: 1, x: 1000, y: 0, width: 2000, height: 1200, scale: 1, connector: 'MID-1', serial: 'M', primary: true},
    {index: 2, x: 3000, y: 0, width: 1000, height: 1000, scale: 1, connector: 'RIGHT-1', serial: 'R'},
];

function load() {
    const logs = [];
    const quiet = {log: line => logs.push(line), warn: line => logs.push(line), error: line => logs.push(line)};
    const GLib = {get_monotonic_time: () => 0, source_remove: () => {}, timeout_add: () => 1,
        SOURCE_REMOVE: false, SOURCE_CONTINUE: true, PRIORITY_DEFAULT: 0};
    const manager = {get_active_workspace: () => null, get_workspace_by_index: () => null};
    const source = readFileSync(new URL('../extension/gnome-winctl-v3@sagecat.local/extension.js', import.meta.url), 'utf8');
    const ExtensionClass = runInNewContext(source.replace(/^import[\s\S]*?;\n/gm, '').replace('export default class', 'class') + '\nGnomeWinCtlExtension;', {
        ...monitorPolicy, ...windowPlacement, ...requests, ...quietRestore, BUILD_REVISION: 'test-revision',
        Extension: class {}, GLib, Gio: {}, Main: {}, console: quiet, Clutter: {EventType: {}},
        Meta: {GrabOp: {}, DisplayDirection: {}, WindowType: {NORMAL: 0}, Workspace: {prototype: {}}, TabList: {}},
        global: {display: {}, workspace_manager: manager, get_window_actors: () => []},
    });
    const extension = Object.create(ExtensionClass.prototype);
    extension._monitorRecords = new Map();
    extension._monitors = () => MONITORS;
    extension._displayConfigCacheValid = true;
    extension._screenUnavailable = () => false;
    extension._recovery = {active: false, generation: 0, pass: 0, totalMoved: 0, reasons: new Set(), source: 0, wakeRequested: false};
    return {extension, logs};
}

function windowOn(monitor, stable = 7) {
    return {monitor, get_monitor() { return this.monitor; }, get_stable_sequence: () => stable};
}

function recordAnchoredTo(index, extra = {}) {
    return {anchor: monitorPolicy.captureMonitorAnchor(MONITORS[index]), explicitDepth: 0, grabActive: false,
        overviewDrag: false, pendingMove: null, placementIntent: null, deferredPlacement: null,
        restoring: false, settling: false, displaced: false, workspaceRecoveryPending: true,
        restoreTimes: [1], suspendedUntil: 5, commitSource: 0, restoreSource: 0, ...extra};
}

test('before the screen locks a stale anchor follows the window it describes', () => {
    const {extension, logs} = load();
    const window = windowOn(1);
    const record = recordAnchoredTo(2);
    extension._monitorRecords.set(window, record);

    extension._syncAnchorsBeforeLock();

    assert.equal(record.anchor.connector, 'MID-1');
    assert.equal(record.workspaceRecoveryPending, false);
    assert.equal(record.restoreTimes.length, 0);
    assert.ok(logs.some(line => line.includes('from RIGHT-1 to MID-1')));
});

test('a displaced or busy window keeps its anchor through the lock', () => {
    const busy = [
        {displaced: true}, {explicitDepth: 1}, {grabActive: true}, {overviewDrag: true},
        {pendingMove: {}}, {placementIntent: {}}, {deferredPlacement: {}}, {restoring: true}, {settling: true},
    ];
    for (const extra of busy) {
        const {extension} = load();
        const window = windowOn(1);
        const record = recordAnchoredTo(2, extra);
        extension._monitorRecords.set(window, record);
        extension._syncAnchorsBeforeLock();
        assert.equal(record.anchor.connector, 'RIGHT-1', JSON.stringify(extra));
    }
});

test('no anchor changes during a recovery, with a stale display cache, or for a missing monitor', () => {
    for (const setup of [
        f => { f._recovery.active = true; },
        f => { f._displayConfigCacheValid = false; },
        f => { f._monitors = () => MONITORS.filter(monitor => monitor.index !== 2); },
    ]) {
        const {extension} = load();
        setup(extension);
        const window = windowOn(1);
        const record = recordAnchoredTo(2);
        extension._monitorRecords.set(window, record);
        extension._syncAnchorsBeforeLock();
        assert.equal(record.anchor.connector, 'RIGHT-1');
    }
});

test('only the change into a blanked or locked screen synchronizes anchors', () => {
    const {extension} = load();
    let syncs = 0;
    let unavailable = false;
    extension._syncAnchorsBeforeLock = () => { syncs += 1; };
    extension._screenUnavailable = () => unavailable;
    extension._beginRecovery = () => {};
    extension._refreshDisplayConfig = () => true;
    extension._monitorRecords = new Map();
    extension._requests = new requests.PlacementRequests(() => 0);
    extension._screenWasUnavailable = false;

    unavailable = true;
    extension._onScreenShieldChanged('active-changed');
    extension._onScreenShieldChanged('locked-changed');
    extension._onScreenShieldChanged('wake-up-screen');
    assert.equal(syncs, 1);

    unavailable = false;
    extension._onScreenShieldChanged('locked-changed');
    unavailable = true;
    extension._onScreenShieldChanged('active-changed');
    assert.equal(syncs, 2);
});

test('a window moved behind the shield is displaced until it returns to its anchor', () => {
    const {extension} = load();
    const window = windowOn(1);
    const record = recordAnchoredTo(2, {grabFrozen: false, overviewFrozen: false, overviewCancelled: false});
    extension._monitorRecords.set(window, record);
    extension._screenUnavailable = () => true;

    extension._onWindowMonitorChanged(window, 2);
    assert.equal(record.displaced, true);
    extension._screenUnavailable = () => false;
    extension._syncAnchorsBeforeLock();
    assert.equal(record.anchor.connector, 'RIGHT-1');

    window.monitor = 2;
    extension._screenUnavailable = () => true;
    extension._onWindowMonitorChanged(window, 1);
    assert.equal(record.displaced, false);
});

test('a move whose commit a topology change cancelled stays displaced', () => {
    const {extension} = load();
    const window = windowOn(1);
    const record = recordAnchoredTo(2, {commitSource: 9});
    extension._monitorRecords.set(window, record);
    extension._beginRecovery = Object.getPrototypeOf(extension)._beginRecovery;

    extension._beginRecovery('topology-change');

    assert.equal(record.displaced, true);
    assert.equal(record.commitSource, 0);
});

test('a verified placement records the monitor it was verified on', () => {
    const {extension, logs} = load();
    const window = windowOn(1);
    const record = recordAnchoredTo(2);
    extension._monitorRecords.set(window, record);

    extension._adoptVerifiedMonitor(window, {monitor: 1}, {monitor_intent: monitorPolicy.captureMonitorAnchor(MONITORS[1])});
    assert.equal(record.anchor.connector, 'MID-1');
    assert.equal(logs.length, 0);

    extension._adoptVerifiedMonitor(window, {monitor: 0}, {monitor_intent: monitorPolicy.captureMonitorAnchor(MONITORS[2])});
    assert.equal(record.anchor.connector, 'LEFT-1');
    assert.ok(logs.some(line => line.includes('verified on LEFT-1, not its intent RIGHT-1')));
});

test('anchor labels name the connector, then the serial, then the fallback index', () => {
    assert.equal(monitorPolicy.anchorLabel(monitorPolicy.captureMonitorAnchor(MONITORS[0])), 'LEFT-1');
    assert.equal(monitorPolicy.anchorLabel({serial: 'S1'}), 'serial S1');
    assert.equal(monitorPolicy.anchorLabel({fallback: {index: 2}}), 'index 2');
    assert.equal(monitorPolicy.anchorLabel(null), 'unknown');
});
