import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditService } from './audit-service.js';

export type BackgroundTaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface BackgroundTaskRecord {
  id: string;
  type: string;
  title: string;
  category: string;
  status: BackgroundTaskStatus;
  /** 0..100 when genuinely measurable; null when indeterminate (never fake percentages). */
  progress: number | null;
  stage: string;
  message: string;
  bytesDownloaded: number | null;
  totalBytes: number | null;
  tenantId: string | null;
  permission: string | null;
  actorEmail: string;
  idempotencyKey: string | null;
  retryable: boolean;
  cancellable: boolean;
  error: string | null;
  result: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface BackgroundTaskContext {
  readonly taskId: string;
  readonly signal: AbortSignal;
  updateProgress: (patch: {
    progress?: number | null;
    stage?: string;
    message?: string;
    bytesDownloaded?: number | null;
    totalBytes?: number | null;
    meta?: Record<string, unknown> | null;
  }) => void;
  isCancelled: () => boolean;
}

export interface StartBackgroundTaskInput {
  type: string;
  title: string;
  category?: string;
  tenantId?: string | null;
  permission?: string | null;
  actorEmail: string;
  idempotencyKey?: string | null;
  retryable?: boolean;
  cancellable?: boolean;
  initialStage?: string;
  initialMessage?: string;
  meta?: Record<string, unknown> | null;
  runner: (ctx: BackgroundTaskContext) => Promise<Record<string, unknown> | void>;
}

const MAX_RETAINED_TASKS = 80;

export class BackgroundTaskService {
  private readonly storePath: string;
  private readonly audit: AuditService;
  private readonly tasks = new Map<string, BackgroundTaskRecord>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly retryHandlers = new Map<string, (task: BackgroundTaskRecord) => Promise<void> | void>();
  private readonly verifyInterruptedInstall?: (task: BackgroundTaskRecord) => boolean;
  private persistTimer: NodeJS.Timeout | null = null;
  private loaded = false;

  constructor(
    stateDir: string,
    audit: AuditService,
    opts?: { verifyInterruptedInstall?: (task: BackgroundTaskRecord) => boolean }
  ) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.storePath = path.join(stateDir, 'background-tasks.json');
    this.audit = audit;
    this.verifyInterruptedInstall = opts?.verifyInterruptedInstall;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (!fs.existsSync(this.storePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.storePath, 'utf8'));
      if (!Array.isArray(raw)) return;
      const now = new Date().toISOString();
      let dirty = false;
      for (const item of raw) {
        if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') continue;
        const rec = item as BackgroundTaskRecord;
        // Restart recovery: any task left running/queued from a previous process is safely marked failed+retryable
        if (rec.status === 'running' || rec.status === 'queued') {
          const isUpdateInstall = rec.type === 'update.install' || rec.type === 'update.activate';
          const verifiedInstalled =
            isUpdateInstall && this.verifyInterruptedInstall
              ? Boolean(this.verifyInterruptedInstall(rec))
              : false;
          if (verifiedInstalled) {
            rec.stage = 'Completed';
            rec.message = 'Target version verified active after restart.';
            rec.status = 'completed';
            rec.progress = 100;
            rec.cancellable = false;
            rec.completedAt = now;
            rec.updatedAt = now;
          } else {
            rec.status = 'failed';
            rec.stage = 'Interrupted';
            rec.message = isUpdateInstall
              ? 'Update activation was interrupted before the target version was confirmed active.'
              : 'Task was interrupted by an application restart.';
            rec.error = 'INTERRUPTED_BY_RESTART';
            rec.retryable = true;
            rec.cancellable = false;
            rec.completedAt = now;
            rec.updatedAt = now;
          }
          dirty = true;
        }
        this.tasks.set(rec.id, rec);
      }
      this.pruneInMemory();
      if (dirty) this.flushToDiskSync();
    } catch {
      // Corrupt state file must never block CMS startup
    }
  }

  private pruneInMemory(): void {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    const sorted = Array.from(this.tasks.values()).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const rec of sorted) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      if (rec.status === 'running' || rec.status === 'queued') continue;
      this.tasks.delete(rec.id);
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushToDiskSync();
    }, 120);
    if (typeof this.persistTimer.unref === 'function') this.persistTimer.unref();
  }

  public flushToDiskSync(): void {
    try {
      this.pruneInMemory();
      const tmp = `${this.storePath}.${process.pid}.${Date.now()}.tmp`;
      const data = JSON.stringify(Array.from(this.tasks.values()), null, 2);
      fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.storePath);
    } catch {
      // Non-fatal persistence failure
    }
  }

  public registerRetryHandler(
    type: string,
    handler: (task: BackgroundTaskRecord) => Promise<void> | void
  ): void {
    this.retryHandlers.set(type, handler);
  }

  public startTask(input: StartBackgroundTaskInput): { task: BackgroundTaskRecord; deduplicated: boolean } {
    this.loadFromDisk();

    if (input.idempotencyKey) {
      for (const existing of this.tasks.values()) {
        if (
          existing.idempotencyKey === input.idempotencyKey &&
          (existing.status === 'queued' || existing.status === 'running')
        ) {
          return { task: { ...existing }, deduplicated: true };
        }
      }
    }

    const now = new Date().toISOString();
    const id = `task_${crypto.randomBytes(8).toString('hex')}`;
    const record: BackgroundTaskRecord = {
      id,
      type: input.type,
      title: input.title,
      category: input.category || 'system',
      status: 'queued',
      progress: null,
      stage: input.initialStage || 'Queued',
      message: input.initialMessage || 'Waiting to start…',
      bytesDownloaded: null,
      totalBytes: null,
      tenantId: input.tenantId ?? null,
      permission: input.permission ?? null,
      actorEmail: input.actorEmail || 'system',
      idempotencyKey: input.idempotencyKey ?? null,
      retryable: input.retryable ?? false,
      cancellable: input.cancellable ?? false,
      error: null,
      result: null,
      meta: input.meta ?? null,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now,
    };

    this.tasks.set(id, record);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.flushToDiskSync();

    const ctx: BackgroundTaskContext = {
      taskId: id,
      signal: controller.signal,
      isCancelled: () => controller.signal.aborted,
      updateProgress: (patch) => {
        const cur = this.tasks.get(id);
        if (!cur || cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled') return;
        if (patch.progress !== undefined) {
          cur.progress =
            patch.progress === null ? null : Math.max(0, Math.min(100, Math.round(patch.progress)));
        }
        if (patch.stage !== undefined) cur.stage = String(patch.stage);
        if (patch.message !== undefined) cur.message = String(patch.message);
        if (patch.bytesDownloaded !== undefined) cur.bytesDownloaded = patch.bytesDownloaded;
        if (patch.totalBytes !== undefined) cur.totalBytes = patch.totalBytes;
        if (patch.meta !== undefined) cur.meta = patch.meta;
        cur.updatedAt = new Date().toISOString();
        this.schedulePersist();
      },
    };

    // Execute asynchronously on the next tick so HTTP 202 acknowledgement returns immediately (<50ms)
    setImmediate(async () => {
      const cur = this.tasks.get(id);
      if (!cur || controller.signal.aborted) {
        if (cur && cur.status === 'queued') {
          cur.status = 'cancelled';
          cur.stage = 'Cancelled';
          cur.message = 'Cancelled before starting.';
          cur.completedAt = new Date().toISOString();
          cur.updatedAt = cur.completedAt;
          this.flushToDiskSync();
        }
        this.controllers.delete(id);
        return;
      }

      cur.status = 'running';
      cur.startedAt = new Date().toISOString();
      cur.updatedAt = cur.startedAt;
      this.flushToDiskSync();

      void this.audit
        .log({
          eventType: 'task.started',
          actorEmail: cur.actorEmail,
          summary: `Started background task: ${cur.title} (${cur.type})`,
          metadata: { taskId: cur.id, type: cur.type, category: cur.category },
        })
        .catch(() => {});

      try {
        const result = await input.runner(ctx);
        const doneAt = new Date().toISOString();
        const latest = this.tasks.get(id);
        if (!latest) return;
        if (controller.signal.aborted) {
          latest.status = 'cancelled';
          latest.stage = 'Cancelled';
          latest.message = 'Task cancelled.';
          latest.cancellable = false;
          latest.completedAt = doneAt;
          latest.updatedAt = doneAt;
        } else {
          latest.status = 'completed';
          latest.progress = latest.progress !== null ? 100 : null;
          if (result && typeof result.stage === 'string') latest.stage = result.stage;
          else if (latest.stage === 'Queued') latest.stage = 'Completed';
          if (result && typeof result.message === 'string') latest.message = result.message;
          latest.result = result && typeof result === 'object' ? result : { ok: true };
          latest.cancellable = false;
          latest.completedAt = doneAt;
          latest.updatedAt = doneAt;
        }
        this.flushToDiskSync();
        void this.audit
          .log({
            eventType: latest.status === 'cancelled' ? 'task.cancelled' : 'task.completed',
            actorEmail: latest.actorEmail,
            summary: `${latest.status === 'cancelled' ? 'Cancelled' : 'Completed'} background task: ${latest.title}`,
            metadata: { taskId: latest.id, type: latest.type, status: latest.status },
          })
          .catch(() => {});
      } catch (err) {
        const failAt = new Date().toISOString();
        const latest = this.tasks.get(id);
        if (!latest) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (controller.signal.aborted) {
          latest.status = 'cancelled';
          latest.stage = 'Cancelled';
          latest.message = 'Task cancelled.';
        } else {
          latest.status = 'failed';
          latest.stage = 'Failed';
          latest.message = errMsg;
          latest.error = errMsg;
        }
        latest.cancellable = false;
        latest.completedAt = failAt;
        latest.updatedAt = failAt;
        this.flushToDiskSync();
        void this.audit
          .log({
            eventType: 'task.failed',
            actorEmail: latest.actorEmail,
            summary: `Background task failed: ${latest.title} — ${errMsg.slice(0, 200)}`,
            metadata: { taskId: latest.id, type: latest.type },
          })
          .catch(() => {});
      } finally {
        this.controllers.delete(id);
      }
    });

    return { task: { ...record }, deduplicated: false };
  }

  public get(taskId: string): BackgroundTaskRecord | null {
    this.loadFromDisk();
    const rec = this.tasks.get(taskId);
    return rec ? { ...rec } : null;
  }

  public list(limit = 30): BackgroundTaskRecord[] {
    this.loadFromDisk();
    return Array.from(this.tasks.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Math.max(1, Math.min(limit, 80)))
      .map((r) => ({ ...r }));
  }

  public cancel(taskId: string): { ok: boolean; task?: BackgroundTaskRecord; error?: string } {
    const rec = this.tasks.get(taskId);
    if (!rec) return { ok: false, error: 'Task not found' };
    if (rec.status !== 'queued' && rec.status !== 'running') {
      return { ok: false, error: 'Task is no longer active' };
    }
    if (!rec.cancellable) {
      return { ok: false, error: 'This task cannot be cancelled safely' };
    }
    const ctrl = this.controllers.get(taskId);
    if (ctrl) ctrl.abort();
    rec.status = 'cancelled';
    rec.stage = 'Cancelling…';
    rec.message = 'Cancellation requested.';
    rec.cancellable = false;
    rec.updatedAt = new Date().toISOString();
    this.flushToDiskSync();
    return { ok: true, task: { ...rec } };
  }

  public async retry(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const rec = this.tasks.get(taskId);
    if (!rec) return { ok: false, error: 'Task not found' };
    if (!rec.retryable) return { ok: false, error: 'This task is not retryable' };
    const handler = this.retryHandlers.get(rec.type);
    if (!handler) return { ok: false, error: `No retry handler registered for ${rec.type}` };
    await handler({ ...rec });
    return { ok: true };
  }

  public clearCompleted(): number {
    let removed = 0;
    for (const [id, rec] of this.tasks.entries()) {
      if (rec.status === 'completed' || rec.status === 'failed' || rec.status === 'cancelled') {
        this.tasks.delete(id);
        removed++;
      }
    }
    if (removed > 0) this.flushToDiskSync();
    return removed;
  }

  public dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.flushToDiskSync();
  }
}
