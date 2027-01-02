import semver from 'semver';

export const CMS_PLUGIN_SDK_VERSION = '1.2.0';
const SERVICE_NAME_RE = /^[a-z][a-z0-9._-]{2,95}$/;

export interface RegisteredPluginService<T = unknown> {
  readonly name: string;
  readonly version: string;
  readonly providerPluginId: string;
  readonly description?: string;
  readonly registeredAt: string;
  readonly implementation: T;
}

export interface PluginServiceMetadata {
  name: string;
  version: string;
  providerPluginId: string;
  description?: string;
  registeredAt: string;
}

/**
 * Lightweight, generic inter-plugin service registry.
 *
 * Allows independent plugins to expose versioned public contracts without
 * coupling to another plugin's private database tables or internal modules.
 * Core CMS never hardcodes any plugin name, table, or industry logic here.
 */
export class PluginServiceRegistry {
  private readonly services = new Map<string, RegisteredPluginService>();

  public register<T>(params: {
    ownerPluginId: string;
    name: string;
    version: string;
    implementation: T;
    description?: string;
  }): PluginServiceMetadata {
    const name = String(params.name || '').trim().toLowerCase();
    if (!SERVICE_NAME_RE.test(name)) {
      throw new Error(
        `Invalid service name "${params.name}". Use lowercase namespaced format (e.g. "vendor.capability", 3-96 chars).`
      );
    }
    if (!semver.valid(params.version)) {
      throw new Error(`Invalid SemVer version "${params.version}" for service "${name}".`);
    }
    if (params.implementation === null || params.implementation === undefined) {
      throw new Error(`Service "${name}" implementation cannot be null or undefined.`);
    }

    const existing = this.services.get(name);
    if (existing && existing.providerPluginId !== params.ownerPluginId) {
      throw new Error(
        `Service "${name}" is already registered by plugin "${existing.providerPluginId}". Duplicate registration by "${params.ownerPluginId}" is rejected.`
      );
    }

    const entry: RegisteredPluginService<T> = {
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

  public has(name: string, requiredVersionRange?: string): boolean {
    const entry = this.services.get(String(name || '').trim().toLowerCase());
    if (!entry) return false;
    if (!requiredVersionRange) return true;
    return semver.satisfies(entry.version, requiredVersionRange);
  }

  public get<T = unknown>(name: string, requiredVersionRange?: string): T | null {
    const key = String(name || '').trim().toLowerCase();
    const entry = this.services.get(key);
    if (!entry) return null;
    if (requiredVersionRange && !semver.satisfies(entry.version, requiredVersionRange)) {
      return null;
    }
    return entry.implementation as T;
  }

  public getMetadata(name: string): PluginServiceMetadata | null {
    const entry = this.services.get(String(name || '').trim().toLowerCase());
    if (!entry) return null;
    return {
      name: entry.name,
      version: entry.version,
      providerPluginId: entry.providerPluginId,
      ...(entry.description ? { description: entry.description } : {}),
      registeredAt: entry.registeredAt,
    };
  }

  public unregisterByOwner(ownerPluginId: string): string[] {
    const removed: string[] = [];
    for (const [name, entry] of this.services.entries()) {
      if (entry.providerPluginId === ownerPluginId) {
        this.services.delete(name);
        removed.push(name);
      }
    }
    return removed;
  }

  public list(): PluginServiceMetadata[] {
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

  public clear(): void {
    this.services.clear();
  }
}

export const globalPluginServiceRegistry = new PluginServiceRegistry();
