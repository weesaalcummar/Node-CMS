import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson, readJsonIfExists } from '../utilities/fs-safe.js';
import { acquireExclusiveLock, releaseExclusiveLock } from '../database/schema-helpers.js';
// The single PM2 worker owns execution. Persist the exact staged build, never "latest".
export function activationQueue(app, ctx) {
    const file = path.join(ctx.paths.updateStateDir, 'activation.json');
    const read = () => readJsonIfExists(file);
    const save = (plan) => atomicWriteJson(file, plan, 0o600);
    function validate(release) {
        const entry = ctx.releaseManager.getRegistryEntry(release);
        if (!entry?.productionCommitSha || entry.status !== 'staged' || entry.validationStatus !== 'valid' ||
            !ctx.releaseManager.releaseExists(release) ||
            !fs.existsSync(path.join(ctx.paths.releasesRoot, release, 'dist/src/server.js'))) {
            throw new Error('Select a validated staged release.');
        }
        ctx.gitReleaseService.validateReleaseCompatibilityOrThrow(release, entry.version);
        return entry.productionCommitSha;
    }
    function submit(release, admin, actor, at, approveRisky, cancel = false) {
        const prev = read();
        if (prev?.status === 'running' || prev?.status === 'restarting' || ctx.maintenance.isActive()) {
            throw new Error('An update is already running.');
        }
        if (cancel) {
            if (prev?.status !== 'queued' || prev.id !== release)
                throw new Error('Schedule changed. Refresh and try again.');
            save({ ...prev, status: 'cancelled' });
            return;
        }
        if (prev?.status === 'queued' && prev.release !== release) {
            throw new Error('Cancel the existing schedule before choosing a different build.');
        }
        if (at && (!Number.isFinite(Date.parse(at)) || Date.parse(at) <= Date.now())) {
            throw new Error('Choose a future date and time.');
        }
        if (at && approveRisky)
            throw new Error('Migration approval requires an immediate update.');
        const plan = {
            id: 'git-' + randomUUID(), release, admin, actor, approveRisky,
            at: at ? new Date(at).toISOString() : new Date().toISOString(),
            commit: validate(release), baseline: ctx.releaseManager.getActiveVersion(), status: 'queued'
        };
        save(plan);
        return plan;
    }
    function recentlyLocked(filePath) {
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        // The deployment lock helper reclaims abandoned locks after ten minutes.
        return stat && Date.now() - stat.mtimeMs < 600000;
    }
    async function run() {
        const plan = read();
        if (!plan || plan.status !== 'queued' || Date.parse(plan.at) > Date.now() ||
            !ctx.dbManager.isConnected() || ctx.maintenance.isActive() || recentlyLocked(ctx.paths.updateLockFile) ||
            recentlyLocked(ctx.gitReleaseService.getLockPath()))
            return;
        acquireExclusiveLock(ctx.paths.updateLockFile, { jobId: plan.id }, 'Another update is running.');
        try {
            save({ ...plan, status: 'running' });
            const db = ctx.dbManager.get();
            const { rows } = await db.query(`SELECT email FROM ${db.table('administrators')} WHERE id = ? AND role = 'super_admin' AND status = 'active'`, [plan.admin]);
            if (rows[0]?.email !== plan.actor || validate(plan.release) !== plan.commit ||
                ctx.releaseManager.getActiveVersion() !== plan.baseline) {
                throw new Error('Authorization or build changed since scheduling.');
            }
            ctx.maintenance.enable('Server maintenance', plan.id);
            await ctx.gitReleaseService.activateRelease({
                releaseId: plan.release, actor: plan.actor, approveRiskyMigrations: plan.approveRisky, skipRestart: true
            });
            save({ ...plan, status: 'restarting' });
            ctx.releaseManager.requestApplicationReload('Approved CMS update');
        }
        catch (error) {
            if (ctx.maintenance.getState()?.jobId === plan.id)
                ctx.maintenance.disable();
            save({ ...plan, status: 'failed' });
            ctx.logger.error('activation', String(error));
            await ctx.audit.log({ eventType: 'release.failed', actorEmail: plan.actor, summary: 'Activation failed for ' + plan.release });
        }
        finally {
            releaseExclusiveLock(ctx.paths.updateLockFile);
        }
    }
    let timer;
    let pending;
    function tick() {
        if (!pending)
            pending = run().catch(e => { ctx.logger.error('activation', String(e)); })
                .finally(() => { pending = undefined; });
    }
    app.addHook('onReady', async () => {
        const plan = read();
        if (plan && (plan.status === 'restarting' || plan.status === 'running')) {
            const ok = ctx.paths.releaseDir === path.join(ctx.paths.releasesRoot, plan.release) &&
                ctx.dbManager.isConnected() && (await ctx.dbManager.get().ping()).ok;
            if (!ok && ctx.releaseManager.getActiveVersion() !== plan.release) {
                const entry = ctx.releaseManager.getRegistryEntry(plan.release);
                if (entry)
                    ctx.releaseManager.upsertRegistryEntry({ ...entry, status: 'failed' });
            }
            save({ ...plan, status: ok ? 'completed' : 'failed' });
            if (ctx.maintenance.getState()?.jobId === plan.id)
                ctx.maintenance.disable();
        }
        timer = setInterval(tick, 2000);
        timer.unref();
    });
    app.addHook('onClose', async () => { clearInterval(timer); await pending; });
    return { read, submit };
}
