import fs from 'node:fs';
import type { AppPaths } from '../core/paths.js';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';

export interface MaintenanceState {
  active: boolean;
  reason: string;
  jobId?: string;
  startedAt: string;
}

export class MaintenanceMode {
  private readonly paths: AppPaths;

  constructor(paths: AppPaths) {
    this.paths = paths;
  }

  public getState(): MaintenanceState | null {
    const state = readJsonIfExists<MaintenanceState>(this.paths.maintenanceFile);
    return state?.active ? state : null;
  }

  public isActive(): boolean {
    return this.getState() !== null;
  }

  public enable(reason: string, jobId?: string): void {
    atomicWriteJson(
      this.paths.maintenanceFile,
      {
        active: true,
        reason,
        jobId,
        startedAt: new Date().toISOString(),
      } satisfies MaintenanceState,
      0o640
    );
  }

  public disable(): void {
    try {
      if (fs.existsSync(this.paths.maintenanceFile)) {
        fs.unlinkSync(this.paths.maintenanceFile);
      }
    } catch {
      // Non-fatal
    }
  }
}
