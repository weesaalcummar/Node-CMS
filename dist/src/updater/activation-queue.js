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
        if (!stat)
            return false;
        // Detect dead-PID lock files immediately instead of stalling for 10 minutes (UPD-10).
        try {
            const meta = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            if (typeof meta.pid === 'number' && meta.pid > 0 && meta.pid !== process.pid) {
                try {
                    process.kill(meta.pid, 0);
                }
                catch (err) {
                    if (err.code === 'ESRCH') {
                        return false;
                    }
                }
            }
        }
        catch {
            // Fall back to mtime check if unreadable
        }
        return Date.now() - stat.mtimeMs < 600000;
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
                releaseId: plan.release,
                actor: plan.actor,
                approveRiskyMigrations: plan.approveRisky,
                skipRestart: true,
            });
            // Unified recovery marker shared by direct, queued, and scheduled activations (UPD-01).
            atomicWriteJson(path.join(ctx.paths.updateStateDir, 'pending-maintenance-clear.json'), {
                jobId: plan.id,
                planId: plan.id,
                targetId: plan.release,
                action: 'activate',
                activatedAt: new Date().toISOString(),
            }, 0o640);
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
        const dbHealthy = ctx.dbManager.isConnected() && (await ctx.dbManager.get().ping().catch(() => ({ ok: false }))).ok;
        const activePointerVer = ctx.releaseManager.getActiveVersion();
        const plan = read();
        if (plan && (plan.status === 'restarting' || plan.status === 'running')) {
            // Strict queued activation verification: BOTH running releaseDir AND active pointer must match plan.release,
            // DB must be healthy, AND maintenance must be absent or owned by this plan before marking completed.
            const expectedDir = path.resolve(ctx.paths.releasesRoot, plan.release);
            const dirMatches = path.resolve(ctx.paths.releaseDir) === expectedDir;
            const pointerMatches = activePointerVer === plan.release;
            const currentMaint = ctx.maintenance.getState();
            const maintOwned = !currentMaint || currentMaint.jobId === plan.id;
            const ok = dirMatches && pointerMatches && dbHealthy;
            if (ok && !maintOwned) {
                ctx.logger.warn('activation', `Release ${plan.release} is healthy, but maintenance is held by a conflicting owner (${currentMaint?.jobId || 'manual'}). Deferring completion.`);
            }
            else {
                if (!ok && activePointerVer !== plan.release) {
                    const entry = ctx.releaseManager.getRegistryEntry(plan.release);
                    if (entry)
                        ctx.releaseManager.upsertRegistryEntry({ ...entry, status: 'failed' });
                }
                else if (!ok && Date.now() - (Date.parse(plan.at) || Date.now()) > 300000 && !recentlyLocked(ctx.paths.updateLockFile)) {
                    ctx.logger.warn('activation', `Activation plan ${plan.id} for release ${plan.release} appears stalled (active=${activePointerVer}, runningDir=${ctx.paths.releaseDir}).`);
                }
                save({ ...plan, status: ok ? 'completed' : 'failed' });
                if (ok && currentMaint?.jobId === plan.id) {
                    ctx.maintenance.disable();
                }
            }
        }
        // Single authoritative recovery for direct, queued, scheduled, and auto-rolled-back reloads (UPD-01).
        // Requires BOTH running releaseDir AND active release pointer to match expectedRelease.
        // Preserves manually enabled maintenance (mismatched/missing jobId) and leaves marker intact on mismatch/unhealthy boot.
        const pendingClearFile = path.join(ctx.paths.updateStateDir, 'pending-maintenance-clear.json');
        if (fs.existsSync(pendingClearFile)) {
            try {
                const pendingMeta = JSON.parse(fs.readFileSync(pendingClearFile, 'utf8'));
                const expectedRelease = pendingMeta.targetId || pendingMeta.jobId;
                const dirMatches = Boolean(expectedRelease) && path.resolve(ctx.paths.releaseDir) === path.resolve(ctx.paths.releasesRoot, expectedRelease);
                const pointerMatches = Boolean(expectedRelease) && activePointerVer === expectedRelease;
                const releaseMatches = dirMatches && pointerMatches;
                const currentMaint = ctx.maintenance.getState();
                if (dbHealthy && releaseMatches) {
                    // On automatic startup rollback recovery, synchronize configStore & installations.version too.
                    if (pendingMeta.action === 'auto-rollback' && expectedRelease) {
                        const regEntry = ctx.releaseManager.getRegistryEntry(expectedRelease);
                        const recoveredVer = pendingMeta.recoveredVersion || regEntry?.version || expectedRelease;
                        try {
                            ctx.configStore.update({ version: recoveredVer });
                            const db = ctx.dbManager.get();
                            await db.query(`UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`, [
                                recoveredVer,
                                new Date().toISOString(),
                            ]);
                        }
                        catch (syncErr) {
                            ctx.logger.error('activation', `Auto-rollback version sync failed: ${String(syncErr)}`);
                            // Keep maintenance enabled when version synchronization fails
                            return;
                        }
                    }
                    if (currentMaint && pendingMeta.jobId && currentMaint.jobId === pendingMeta.jobId) {
                        ctx.maintenance.disable();
                        fs.unlinkSync(pendingClearFile);
                    }
                    else if (!currentMaint) {
                        // Maintenance already absent (e.g., stale marker after confirmed healthy boot on expected release)
                        fs.unlinkSync(pendingClearFile);
                    }
                    // If currentMaint exists with a different jobId (manual or unrelated maintenance), leave both untouched.
                }
            }
            catch {
                // Leave unreadable marker in place for operator inspection
            }
        }
        else if (dbHealthy && plan && plan.status === 'failed' && activePointerVer && activePointerVer !== plan.release) {
            // Fallback recovery when a queued activation auto-rolled back without a pre-existing marker:
            // clear ONLY if maintenance is explicitly owned by this failed plan AND running releaseDir matches active pointer.
            const dirMatchesRecovered = ctx.paths.releaseDir === path.join(ctx.paths.releasesRoot, activePointerVer);
            const currentMaint = ctx.maintenance.getState();
            if (dirMatchesRecovered && currentMaint && currentMaint.jobId === plan.id) {
                const regEntry = ctx.releaseManager.getRegistryEntry(activePointerVer);
                const recoveredVer = regEntry?.version || activePointerVer;
                try {
                    ctx.configStore.update({ version: recoveredVer });
                    const db = ctx.dbManager.get();
                    await db.query(`UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`, [
                        recoveredVer,
                        new Date().toISOString(),
                    ]);
                    ctx.maintenance.disable();
                }
                catch (syncErr) {
                    ctx.logger.error('activation', `Fallback auto-rollback version sync failed: ${String(syncErr)}`);
                }
            }
        }
        timer = setInterval(tick, 2000);
        timer.unref();
    });
    app.addHook('onClose', async () => { clearInterval(timer); await pending; });
    return { read, submit };
}
