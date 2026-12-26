import fs from 'node:fs';
import path from 'node:path';
import type { AppPaths } from './paths.js';
import { atomicWriteFile, atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';
import { CMS_VERSION } from './constants.js';

export interface ReleasePointer {
  activeVersion: string;
  previousVersion: string | null;
  activatedAt: string;
  rolledBackAt?: string;
  rollbackReason?: string;
  updatedBy?: string;
}

export class ReleaseManager {
  private readonly paths: AppPaths;
  private readonly requestReload?: () => Promise<void> | void;

  constructor(paths: AppPaths, requestReload?: () => Promise<void> | void) {
    this.paths = paths;
    this.requestReload = requestReload;
  }

  public getPointer(): ReleasePointer | null {
    return readJsonIfExists<ReleasePointer>(this.paths.pointerFile);
  }

  public getActiveVersion(fallback = CMS_VERSION): string {
    return this.getPointer()?.activeVersion || fallback;
  }

  public getPreviousVersion(): string | null {
    return this.getPointer()?.previousVersion || null;
  }

  public listAvailableReleases(): string[] {
    if (!fs.existsSync(this.paths.releasesRoot)) return [];
    return fs
      .readdirSync(this.paths.releasesRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  public releaseExists(version: string): boolean {
    if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) return false;
    const dir = path.resolve(this.paths.releasesRoot, version);
    if (!dir.startsWith(this.paths.releasesRoot + path.sep)) return false;
    return fs.existsSync(dir);
  }

  public switchReleaseAtomic(nextVersion: string, actor?: string, rollbackReason?: string): ReleasePointer {
    const current = this.getPointer();
    const prev = current?.activeVersion && current.activeVersion !== nextVersion
      ? current.activeVersion
      : current?.previousVersion ?? CMS_VERSION;

    const pointer: ReleasePointer = {
      activeVersion: nextVersion,
      previousVersion: prev === nextVersion ? null : prev,
      activatedAt: new Date().toISOString(),
      ...(actor ? { updatedBy: actor } : {}),
      ...(rollbackReason ? { rolledBackAt: new Date().toISOString(), rollbackReason } : {}),
    };
    atomicWriteJson(this.paths.pointerFile, pointer, 0o640);
    return pointer;
  }

  public requestApplicationReload(reason: string): void {
    const payload = JSON.stringify({
      reason,
      requestedAt: new Date().toISOString(),
      pid: process.pid,
    });
    atomicWriteFile(this.paths.restartMarkerFile, payload + '\n', 0o640);
    if (this.requestReload) {
      // Trigger asynchronously so current HTTP response flushes first
      setTimeout(() => {
        try {
          void this.requestReload?.();
        } catch {
          // Supervisor will pick up restartMarkerFile
        }
      }, 250);
    }
  }
}
