// Quiet restoration: while a session manager holds a lease, windows that the
// listed applications open do not announce themselves with "is ready"
// notifications. Nothing else changes: windows stay visible and clickable, and
// GNOME keeps deciding focus and the active workspace. Every compositor
// dependency is injected so the policy runs without GNOME Shell.

export const MAX_LEASE_MS = 600 * 1000;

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
    return {
        ms: Math.min(Math.round(lease * 1000), MAX_LEASE_MS),
        appIds: new Set(appIds.map(normalizeAppId).filter(Boolean)),
    };
}

export class QuietRestore {
    // host: {display, appIds(window), now() (ms), timeout(ms, fn),
    //   removeSource(id), log(message)}
    constructor(host) {
        this._host = host;
        this._leases = new Map();
        // Windows created during the lease, with their 'unmanaged' handlers.
        this._born = new Map();
        this._signals = [];
        this._expiry = 0;
    }

    get active() {
        return this._leases.size > 0;
    }

    status() {
        return {active: this.active, leases: this._leases.size};
    }

    // Begin or renew one lease; seconds 0 ends it. Quiet mode lasts while any
    // lease is current.
    lease(token, seconds, options = {}) {
        if (typeof token !== 'string' || !token || token.length > 128)
            throw new Error('lease token must be a non-empty string');
        const lease = parseLease(seconds, options);
        const wasActive = this.active;
        if (lease.ms === 0)
            this._leases.delete(token);
        else
            this._leases.set(token, {appIds: lease.appIds, expires: this._host.now() + lease.ms});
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
        this._scheduleExpiry();
    }

    windowCreated(window) {
        if (!this.active || this._born.has(window))
            return;
        this._born.set(window, window.connect('unmanaged', () => this._forget(window)));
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
        this._host.log(`quiet restore ended reason=${reason}`);
    }

    _forget(window) {
        const id = this._born.get(window);
        if (id === undefined)
            return;
        this._born.delete(window);
        try {
            window.disconnect(id);
        } catch {
            // An unmanaged window may already have dropped its handlers.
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
                    this._leases.delete(token);
            }
            if (!this.active)
                this._finish('lease expired');
            this._scheduleExpiry();
            return false;
        });
    }
}
