/**
 * Bounded LRU-ish TTL Map to prevent unbounded memory growth in long-running
 * multi-tenant processes (ARCH-04, DB-20).
 */
export class BoundedTtlMap {
    store = new Map();
    maxEntries;
    defaultTtlMs;
    constructor(maxEntries = 500, defaultTtlMs = 10_000) {
        this.maxEntries = Math.max(1, maxEntries);
        this.defaultTtlMs = Math.max(100, defaultTtlMs);
    }
    get(key) {
        const entry = this.store.get(key);
        if (!entry)
            return undefined;
        if (entry.expiresAt <= Date.now()) {
            this.store.delete(key);
            return undefined;
        }
        // Refresh insertion order for lightweight LRU eviction
        this.store.delete(key);
        this.store.set(key, entry);
        return entry.value;
    }
    has(key) {
        const entry = this.store.get(key);
        if (!entry)
            return false;
        if (entry.expiresAt <= Date.now()) {
            this.store.delete(key);
            return false;
        }
        return true;
    }
    set(key, value, ttlMs = this.defaultTtlMs) {
        if (this.store.has(key)) {
            this.store.delete(key);
        }
        else if (this.store.size >= this.maxEntries) {
            // Evict expired entries first, then oldest inserted entry
            const now = Date.now();
            for (const [k, v] of this.store) {
                if (v.expiresAt <= now) {
                    this.store.delete(k);
                }
                if (this.store.size < this.maxEntries)
                    break;
            }
            if (this.store.size >= this.maxEntries) {
                const oldestKey = this.store.keys().next().value;
                if (oldestKey !== undefined)
                    this.store.delete(oldestKey);
            }
        }
        this.store.set(key, { value, expiresAt: Date.now() + Math.max(100, ttlMs) });
    }
    delete(key) {
        return this.store.delete(key);
    }
    deleteMatching(predicate) {
        for (const k of Array.from(this.store.keys())) {
            if (predicate(k))
                this.store.delete(k);
        }
    }
    clear() {
        this.store.clear();
    }
    get size() {
        return this.store.size;
    }
}
