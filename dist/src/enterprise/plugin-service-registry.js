import semver from 'semver';
export const CMS_PLUGIN_SDK_VERSION = '1.1.0';
const SERVICE_NAME_RE = /^[a-z][a-z0-9._-]{2,95}$/;
/**
 * Lightweight, generic inter-plugin service registry.
 *
 * Allows independent plugins to expose versioned public contracts without
 * coupling to another plugin's private database tables or internal modules.
 * Core CMS never hardcodes any plugin name, table, or industry logic here.
 */
export class PluginServiceRegistry {
    services = new Map();
    register(params) {
        const name = String(params.name || '').trim().toLowerCase();
        if (!SERVICE_NAME_RE.test(name)) {
            throw new Error(`Invalid service name "${params.name}". Use lowercase namespaced format (e.g. "vendor.capability", 3-96 chars).`);
        }
        if (!semver.valid(params.version)) {
            throw new Error(`Invalid SemVer version "${params.version}" for service "${name}".`);
        }
        if (params.implementation === null || params.implementation === undefined) {
            throw new Error(`Service "${name}" implementation cannot be null or undefined.`);
        }
        const existing = this.services.get(name);
        if (existing && existing.providerPluginId !== params.ownerPluginId) {
            throw new Error(`Service "${name}" is already registered by plugin "${existing.providerPluginId}". Duplicate registration by "${params.ownerPluginId}" is rejected.`);
        }
        const entry = {
            name,
            version: params.version,
            providerPluginId: params.ownerPluginId,
            ...(params.description ? { description: params.description.slice(0, 200) } : {}),
            registeredAt: new Date().toISOString(),
            implementation: params.implementation,
        };
        this.services.set(name, entry);
        return {
            name: entry.name,
            version: entry.version,
            providerPluginId: entry.providerPluginId,
            ...(entry.description ? { description: entry.description } : {}),
            registeredAt: entry.registeredAt,
        };
    }
    has(name, requiredVersionRange) {
        const entry = this.services.get(String(name || '').trim().toLowerCase());
        if (!entry)
            return false;
        if (!requiredVersionRange)
            return true;
        return semver.satisfies(entry.version, requiredVersionRange);
    }
    get(name, requiredVersionRange) {
        const key = String(name || '').trim().toLowerCase();
        const entry = this.services.get(key);
        if (!entry)
            return null;
        if (requiredVersionRange && !semver.satisfies(entry.version, requiredVersionRange)) {
            return null;
        }
        return entry.implementation;
    }
    getMetadata(name) {
        const entry = this.services.get(String(name || '').trim().toLowerCase());
        if (!entry)
            return null;
        return {
            name: entry.name,
            version: entry.version,
            providerPluginId: entry.providerPluginId,
            ...(entry.description ? { description: entry.description } : {}),
            registeredAt: entry.registeredAt,
        };
    }
    unregisterByOwner(ownerPluginId) {
        const removed = [];
        for (const [name, entry] of this.services.entries()) {
            if (entry.providerPluginId === ownerPluginId) {
                this.services.delete(name);
                removed.push(name);
            }
        }
        return removed;
    }
    list() {
        return Array.from(this.services.values())
            .map((entry) => ({
            name: entry.name,
            version: entry.version,
            providerPluginId: entry.providerPluginId,
            ...(entry.description ? { description: entry.description } : {}),
            registeredAt: entry.registeredAt,
        }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }
    clear() {
        this.services.clear();
    }
}
export const globalPluginServiceRegistry = new PluginServiceRegistry();
