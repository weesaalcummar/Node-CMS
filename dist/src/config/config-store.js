import crypto from 'node:crypto';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';
import { CMS_VERSION, PRODUCT_ID } from '../core/constants.js';
export class ConfigStore {
    paths;
    cached = null;
    constructor(paths) {
        this.paths = paths;
    }
    load() {
        const data = readJsonIfExists(this.paths.configFile);
        this.cached = data;
        return data;
    }
    get() {
        if (this.cached !== null)
            return this.cached;
        return this.load();
    }
    isInstalled() {
        const cfg = this.get();
        return Boolean(cfg && cfg.installed && cfg.product === PRODUCT_ID);
    }
    save(config) {
        atomicWriteJson(this.paths.configFile, config, 0o600);
        this.cached = config;
    }
    update(patch) {
        const current = this.get();
        if (!current) {
            throw new Error('Cannot update configuration before installation.');
        }
        const next = {
            ...current,
            ...patch,
            database: patch.database ? { ...current.database, ...patch.database } : current.database,
        };
        this.save(next);
        return next;
    }
    getSessionSecret() {
        const envSecret = process.env.BH_SESSION_SECRET?.trim();
        if (envSecret && envSecret.length >= 32)
            return envSecret;
        const cfg = this.get();
        if (cfg?.sessionSecret && cfg.sessionSecret.length >= 32)
            return cfg.sessionSecret;
        return crypto.randomBytes(32).toString('hex');
    }
    getCurrentVersion() {
        return this.get()?.version || CMS_VERSION;
    }
}
