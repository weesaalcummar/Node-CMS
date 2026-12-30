import fs from 'node:fs';
import type { AppPaths } from '../core/paths.js';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';

export interface MaintenanceState {
  active: boolean;
  reason: string;
  jobId?: string;
  startedAt: string;
}

const MAINTENANCE_CACHE_TTL_MS = 500;

export class MaintenanceMode {
  private readonly paths: AppPaths;
  private cachedState: MaintenanceState | null | undefined = undefined;
  private cacheExpiresAt = 0;

  constructor(paths: AppPaths) {
    this.paths = paths;
  }

  public invalidateCache(): void {
    this.cachedState = undefined;
    this.cacheExpiresAt = 0;
  }

  public getState(): MaintenanceState | null {
    const now = Date.now();
    if (this.cachedState !== undefined && now < this.cacheExpiresAt) {
      return this.cachedState;
    }
    const state = readJsonIfExists<MaintenanceState>(this.paths.maintenanceFile);
    const activeState = state?.active ? state : null;
    this.cachedState = activeState;
    this.cacheExpiresAt = now + MAINTENANCE_CACHE_TTL_MS;
    return activeState;
  }

  public isActive(): boolean {
    return this.getState() !== null;
  }

  public enable(reason: string, jobId?: string): void {
    const state: MaintenanceState = {
      active: true,
      reason,
      jobId,
      startedAt: new Date().toISOString(),
    };
    atomicWriteJson(this.paths.maintenanceFile, state, 0o640);
    this.cachedState = state;
    this.cacheExpiresAt = Date.now() + MAINTENANCE_CACHE_TTL_MS;
  }

  public disable(): void {
    try {
      if (fs.existsSync(this.paths.maintenanceFile)) {
        fs.unlinkSync(this.paths.maintenanceFile);
      }
    } catch {
      // Non-fatal
    } finally {
      this.cachedState = null;
      this.cacheExpiresAt = Date.now() + MAINTENANCE_CACHE_TTL_MS;
    }
  }
}
