import fs from 'node:fs';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';
const MAINTENANCE_CACHE_TTL_MS = 500;
export class MaintenanceMode {
    paths;
    cachedState = undefined;
    cacheExpiresAt = 0;
    constructor(paths) {
        this.paths = paths;
    }
    invalidateCache() {
        this.cachedState = undefined;
        this.cacheExpiresAt = 0;
    }
    getState() {
        const now = Date.now();
        if (this.cachedState !== undefined && now < this.cacheExpiresAt) {
            return this.cachedState;
        }
        const state = readJsonIfExists(this.paths.maintenanceFile);
        const activeState = state?.active ? state : null;
        this.cachedState = activeState;
        this.cacheExpiresAt = now + MAINTENANCE_CACHE_TTL_MS;
        return activeState;
    }
    isActive() {
        return this.getState() !== null;
    }
    enable(reason, jobId) {
        const state = {
            active: true,
            reason,
            jobId,
            startedAt: new Date().toISOString(),
        };
        atomicWriteJson(this.paths.maintenanceFile, state, 0o640);
        this.cachedState = state;
        this.cacheExpiresAt = Date.now() + MAINTENANCE_CACHE_TTL_MS;
    }
    disable() {
        try {
            if (fs.existsSync(this.paths.maintenanceFile)) {
                fs.unlinkSync(this.paths.maintenanceFile);
            }
        }
        catch {
            // Non-fatal
        }
        finally {
            this.cachedState = null;
            this.cacheExpiresAt = Date.now() + MAINTENANCE_CACHE_TTL_MS;
        }
    }
}
