import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/app-context.js';
import { requireAuth, requireValidCsrf } from '../middleware/auth-guard.js';
import { hasPermission } from '../enterprise/rbac-service.js';
import type { BackgroundTaskRecord } from '../services/background-task-service.js';

async function canViewTask(req: any, ctx: AppContext, task: BackgroundTaskRecord): Promise<boolean> {
  const session = req.cmsSession;
  if (!session) return false;
  if (session.role === 'super_admin') return true;
  if (task.permission) {
    return hasPermission(ctx, session.adminId, session.role, task.permission, task.tenantId || undefined);
  }
  return task.actorEmail === session.email;
}

export function registerBackgroundTaskRoutes(app: FastifyInstance, ctx: AppContext): void {
  const listHandler = async (req: any, reply: any) => {
    if (!requireAuth(req, reply, ctx)) return;
    const all = ctx.backgroundTasks.list(40);
    const visible: BackgroundTaskRecord[] = [];
    for (const t of all) {
      if (await canViewTask(req, ctx, t)) visible.push(t);
    }
    const activeCount = visible.filter((t) => t.status === 'queued' || t.status === 'running').length;
    const failedCount = visible.filter((t) => t.status === 'failed').length;
    return reply.send({
      ok: true,
      activeCount,
      failedCount,
      tasks: visible.slice(0, 20),
    });
  };

  app.get('/api/v1/tasks', listHandler);

  app.get<{ Params: { taskId: string } }>('/api/v1/tasks/:taskId', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const task = ctx.backgroundTasks.get(req.params.taskId);
    if (!task) return reply.code(404).send({ ok: false, error: 'Task not found' });
    if (!(await canViewTask(req, ctx, task))) {
      return reply.code(403).send({ ok: false, error: 'Forbidden' });
    }
    return reply.send({ ok: true, task });
  });

  app.post<{ Params: { taskId: string } }>('/api/v1/tasks/:taskId/cancel', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const task = ctx.backgroundTasks.get(req.params.taskId);
    if (!task) return reply.code(404).send({ ok: false, error: 'Task not found' });
    if (!(await canViewTask(req, ctx, task))) {
      return reply.code(403).send({ ok: false, error: 'Forbidden' });
    }
    const res = ctx.backgroundTasks.cancel(req.params.taskId);
    if (!res.ok) return reply.code(400).send(res);
    return reply.send(res);
  });

  app.post<{ Params: { taskId: string } }>('/api/v1/tasks/:taskId/retry', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const task = ctx.backgroundTasks.get(req.params.taskId);
    if (!task) return reply.code(404).send({ ok: false, error: 'Task not found' });
    if (!(await canViewTask(req, ctx, task))) {
      return reply.code(403).send({ ok: false, error: 'Forbidden' });
    }
    const res = await ctx.backgroundTasks.retry(req.params.taskId);
    if (!res.ok) return reply.code(400).send(res);
    return reply.code(202).send({ ok: true, retried: true });
  });

  app.post('/api/v1/tasks/clear-completed', async (req, reply) => {
    if (!requireAuth(req, reply, ctx)) return;
    const session = req.cmsSession!;
    requireValidCsrf(req, session.csrfToken);
    const removed = ctx.backgroundTasks.clearCompleted();
    return reply.send({ ok: true, removed });
  });
}
