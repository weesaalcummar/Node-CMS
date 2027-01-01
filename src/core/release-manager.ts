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
  productionCommitSha?: string;
  sourceCommitSha?: string;
  previousProductionCommitSha?: string;
  previousSourceCommitSha?: string;
  metadataUnverified?: boolean;
}

export interface ReleaseMigrationSummary {
  pendingCount: number;
  additiveCount: number;
  riskyCount: number;
  migrations: Array<{
    id: string;
    description: string;
    classification: string;
    requiresApproval: boolean;
  }>;
}

export interface ReleaseRegistryEntry {
  releaseId: string;
  version: string;
  productionCommitSha: string | null;
  sourceCommitSha: string | null;
  buildTimestamp: string | null;
  downloadedAt: string;
  validationStatus: 'pending' | 'valid' | 'failed';
  validationError?: string;
  signatureVerified?: boolean;
  migrationRequirements?: ReleaseMigrationSummary;
  status: 'staged' | 'active' | 'previous' | 'failed' | 'rolled_back';
  activatedAt?: string | null;
  activatedBy?: string | null;
  releaseNotes?: string;
}

interface ReleaseRegistryPayload {
  version: 1;
  releases: ReleaseRegistryEntry[];
}

export class ReleaseManager {
  private readonly paths: AppPaths;
  private readonly requestReload?: () => Promise<void> | void;

  constructor(paths: AppPaths, requestReload?: () => Promise<void> | void) {
    this.paths = paths;
    this.requestReload = requestReload;
  }

  public getPointer(): ReleasePointer | null {
    const raw = readJsonIfExists<Record<string, unknown>>(this.paths.pointerFile);
    if (!raw) return null;
    const versionRe = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
    let activeVersion: string | null = null;
    if (typeof raw.activeVersion === 'string' && versionRe.test(raw.activeVersion)) {
      activeVersion = raw.activeVersion;
    } else if (typeof raw.releaseId === 'string' && versionRe.test(raw.releaseId)) {
      activeVersion = raw.releaseId;
    } else if (typeof raw.version === 'string' && versionRe.test(raw.version)) {
      activeVersion = raw.version;
    } else if (typeof raw.releaseDir === 'string' && raw.releaseDir.trim()) {
      const base = path.basename(raw.releaseDir.trim());
      if (versionRe.test(base)) activeVersion = base;
    }
    if (!activeVersion) return null;
    const prevRaw = raw.previousVersion ?? raw.previousReleaseId ?? null;
    const previousVersion = typeof prevRaw === 'string' && versionRe.test(prevRaw) ? prevRaw : null;
    return {
      ...(raw as unknown as ReleasePointer),
      activeVersion,
      previousVersion,
    };
  }

  public getActiveVersion(fallback = CMS_VERSION): string {
    return this.getPointer()?.activeVersion || fallback;
  }

  public getPreviousVersion(): string | null {
    return this.getPointer()?.previousVersion || null;
  }

  public getRegistryPath(): string {
    return path.join(this.paths.updateStateDir, 'releases-registry.json');
  }

  public listRegistry(): ReleaseRegistryEntry[] {
    const raw = readJsonIfExists<ReleaseRegistryPayload>(this.getRegistryPath());
    return Array.isArray(raw?.releases) ? raw.releases : [];
  }

  public getRegistryEntry(releaseId: string): ReleaseRegistryEntry | null {
    return this.listRegistry().find((r) => r.releaseId === releaseId) || null;
  }

  public upsertRegistryEntry(entry: ReleaseRegistryEntry): void {
    fs.mkdirSync(this.paths.updateStateDir, { recursive: true, mode: 0o750 });
    const releases = this.listRegistry();
    const idx = releases.findIndex((r) => r.releaseId === entry.releaseId);
    if (idx >= 0) {
      releases[idx] = entry;
    } else {
      releases.unshift(entry);
    }
    atomicWriteJson(this.getRegistryPath(), { version: 1, releases: releases.slice(0, 100) }, 0o640);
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

  public switchReleaseAtomic(
    nextVersion: string,
    actor?: string,
    rollbackReason?: string,
    meta?: { productionCommitSha?: string | null; sourceCommitSha?: string | null }
  ): ReleasePointer {
    const current = this.getPointer();
    const prev =
      current?.activeVersion && current.activeVersion !== nextVersion
        ? current.activeVersion
        : current?.previousVersion ?? CMS_VERSION;

    const switchingFromCurrent = Boolean(current?.activeVersion && current.activeVersion !== nextVersion);
    const pointer: ReleasePointer = {
      activeVersion: nextVersion,
      previousVersion: prev === nextVersion ? null : prev,
      activatedAt: new Date().toISOString(),
      ...(actor ? { updatedBy: actor } : {}),
      ...(rollbackReason ? { rolledBackAt: new Date().toISOString(), rollbackReason } : {}),
      ...(meta?.productionCommitSha ? { productionCommitSha: meta.productionCommitSha } : {}),
      ...(meta?.sourceCommitSha ? { sourceCommitSha: meta.sourceCommitSha } : {}),
      ...(switchingFromCurrent && current?.productionCommitSha
        ? { previousProductionCommitSha: current.productionCommitSha }
        : current?.previousProductionCommitSha
          ? { previousProductionCommitSha: current.previousProductionCommitSha }
          : {}),
      ...(switchingFromCurrent && current?.sourceCommitSha
        ? { previousSourceCommitSha: current.sourceCommitSha }
        : current?.previousSourceCommitSha
          ? { previousSourceCommitSha: current.previousSourceCommitSha }
          : {}),
    };
    atomicWriteJson(this.paths.pointerFile, pointer, 0o640);

    // Update registry statuses
    const releases = this.listRegistry();
    if (releases.length > 0) {
      const now = pointer.activatedAt;
      for (const r of releases) {
        if (r.releaseId === nextVersion) {
          r.status = 'active';
          r.activatedAt = now;
          r.activatedBy = actor || 'system';
        } else if (r.status === 'active') {
          r.status = rollbackReason ? 'rolled_back' : 'previous';
        }
      }
      atomicWriteJson(this.getRegistryPath(), { version: 1, releases }, 0o640);
    }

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
