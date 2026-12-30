import crypto from 'node:crypto';
export class JobsAndCacheService {
    getDb;
    handlers = new Map();
    constructor(getDb) {
        this.getDb = getDb;
    }
    registerHandler(jobType, handler) {
        this.handlers.set(jobType, handler);
    }
    async enqueue(params, executor) {
        const db = executor ?? this.getDb();
        if (params.idempotencyKey) {
            const existing = await db.query(`SELECT job_id FROM ${db.table('background_jobs')} WHERE idempotency_key = ? LIMIT 1`, [params.idempotencyKey]);
            if (existing.rows[0]) {
                return { jobId: existing.rows[0].job_id, deduplicated: true };
            }
        }
        const now = new Date().toISOString();
        const jobId = `job_${crypto.randomBytes(10).toString('hex')}`;
        try {
            await db.query(`INSERT INTO ${db.table('background_jobs')}
          (job_id, queue_name, job_type, tenant_id, app_id, idempotency_key, priority, status, attempts, max_attempts, payload_json, scheduled_for, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?)`, [
                jobId,
                params.queueName || 'default',
                params.jobType,
                params.tenantId,
                params.appId || 'central-cms',
                params.idempotencyKey || null,
                params.priority ?? 5,
                params.maxAttempts ?? 3,
                params.payload ? JSON.stringify(params.payload) : null,
                params.scheduledFor || now,
                now,
            ]);
            return { jobId, deduplicated: false };
        }
        catch (err) {
            if (params.idempotencyKey) {
                const existing = await db.query(`SELECT job_id FROM ${db.table('background_jobs')} WHERE idempotency_key = ? LIMIT 1`, [params.idempotencyKey]);
                if (existing.rows[0]) {
                    return { jobId: existing.rows[0].job_id, deduplicated: true };
                }
            }
            throw err;
        }
    }
    async renewJobLease(jobId, claimToken, leaseMs) {
        const db = this.getDb();
        const effectiveLeaseMs = Math.max(1_000, leaseMs ?? Number(process.env.BH_JOB_LEASE_MS || '300000'));
        const nextLeaseUntil = new Date(Date.now() + effectiveLeaseMs).toISOString();
        const currentClaimJson = JSON.stringify({ _claimToken: claimToken });
        const res = await db.query(`UPDATE ${db.table('background_jobs')}
          SET scheduled_for = ?
        WHERE job_id = ? AND status = 'running' AND result_json = ?`, [nextLeaseUntil, jobId, currentClaimJson]);
        return Number(res.affectedRows || 0) === 1;
    }
    async processNextBatch(limit = 5) {
        const db = this.getDb();
        const nowMs = Date.now();
        const now = new Date(nowMs).toISOString();
        const leaseMs = Math.max(1_000, Number(process.env.BH_JOB_LEASE_MS || '300000'));
        const leaseUntil = new Date(nowMs + leaseMs).toISOString();
        const safeLimit = Math.max(1, Math.min(limit, 25));
        // Safely recover abandoned 'running' claims whose lease timestamp expired (DB-02).
        // Clears previous claim token so expired workers cannot fence-overwrite newly claimed jobs.
        await db.query(`UPDATE ${db.table('background_jobs')}
          SET status = 'queued',
              result_json = NULL,
              error_message = COALESCE(error_message, 'Recovered abandoned job claim')
        WHERE status = 'running' AND scheduled_for <= ?`, [now]);
        const res = await db.query(`SELECT * FROM ${db.table('background_jobs')}
        WHERE status = 'queued' AND scheduled_for <= ?
        ORDER BY priority ASC, id ASC
        LIMIT ${safeLimit}`, [now]);
        let processed = 0;
        let failed = 0;
        let fenced = 0;
        for (const job of res.rows) {
            // Unique per-claim ownership fencing token stored in result_json while status='running' (DB-02).
            const claimToken = `clm_${process.pid}_${crypto.randomBytes(8).toString('hex')}`;
            const claimJson = JSON.stringify({ _claimToken: claimToken });
            const claim = await db.query(`UPDATE ${db.table('background_jobs')}
            SET status = 'running', attempts = attempts + 1, scheduled_for = ?, result_json = ?
          WHERE job_id = ? AND status = 'queued'`, [leaseUntil, claimJson, job.job_id]);
            if (Number(claim.affectedRows || 0) !== 1) {
                continue;
            }
            const attempts = Number(job.attempts) + 1;
            // Periodic lease renewal for long-running handlers (fenced by claimToken)
            const renewIntervalMs = Math.max(250, Math.floor(leaseMs / 2));
            const renewTimer = setInterval(() => {
                void this.renewJobLease(job.job_id, claimToken, leaseMs).catch(() => { });
            }, renewIntervalMs);
            renewTimer.unref?.();
            try {
                // Guard against prohibited local video transcoding jobs
                if (job.job_type === 'video_transcode_local') {
                    throw new Error('Local video transcoding is prohibited by policy. Use Central Media Processing.');
                }
                const handler = this.handlers.get(job.job_type);
                if (!handler && job.job_type !== 'health_ping' && job.job_type !== 'cache_warm' && job.job_type !== 'cache_warmup') {
                    throw new Error(`No registered background worker handler for job_type "${job.job_type}".`);
                }
                const handlerOutput = handler ? await handler({ ...job, attempts }) : { ping: 'ok' };
                const result = {
                    ok: true,
                    queue: job.queue_name,
                    jobType: job.job_type,
                    tenantId: job.tenant_id,
                    executedAt: new Date().toISOString(),
                    ...handlerOutput,
                };
                // Fenced completion write: fails safely (0 rows) if lease expired & another worker reclaimed the job
                const done = await db.query(`UPDATE ${db.table('background_jobs')}
              SET status = 'completed', result_json = ?, error_message = NULL, completed_at = ?
            WHERE job_id = ? AND status = 'running' AND result_json = ?`, [JSON.stringify(result), new Date().toISOString(), job.job_id, claimJson]);
                if (Number(done.affectedRows || 0) === 1) {
                    processed += 1;
                }
                else {
                    fenced += 1;
                }
            }
            catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                const exhausted = attempts >= Number(job.max_attempts);
                const baseMs = Number(process.env.BH_JOB_RETRY_BASE_MS || '15000');
                const retryAt = new Date(Date.now() + Math.min(300_000, baseMs * 2 ** attempts)).toISOString();
                // Fenced failure write: expired worker cannot overwrite a newly claimed job's state
                const upd = await db.query(`UPDATE ${db.table('background_jobs')}
              SET status = ?, result_json = NULL, error_message = ?, scheduled_for = ?
            WHERE job_id = ? AND status = 'running' AND result_json = ?`, [exhausted ? 'failed' : 'queued', msg, retryAt, job.job_id, claimJson]);
                if (Number(upd.affectedRows || 0) === 1) {
                    failed += 1;
                }
                else {
                    fenced += 1;
                }
            }
            finally {
                clearInterval(renewTimer);
            }
        }
        return { processed, failed, fenced };
    }
    async retryJob(jobId, tenantId) {
        const db = this.getDb();
        const params = [new Date().toISOString(), jobId];
        let sql = `UPDATE ${db.table('background_jobs')} SET status = 'queued', error_message = NULL, scheduled_for = ? WHERE job_id = ?`;
        if (tenantId) {
            sql += ` AND tenant_id = ?`;
            params.push(tenantId);
        }
        const res = await db.query(sql, params);
        return res.affectedRows > 0;
    }
    async cancelJob(jobId, tenantId) {
        const db = this.getDb();
        const params = [new Date().toISOString(), jobId];
        let sql = `UPDATE ${db.table('background_jobs')} SET status = 'cancelled', completed_at = ? WHERE job_id = ? AND status IN ('queued','failed')`;
        if (tenantId) {
            sql += ` AND tenant_id = ?`;
            params.push(tenantId);
        }
        const res = await db.query(sql, params);
        return res.affectedRows > 0;
    }
    // Tenant-scoped Cache API (strictly prefixes keys with tenantId)
    buildScopedKey(tenantId, namespace, rawKey) {
        return `t:${tenantId}:ns:${namespace}:${rawKey}`;
    }
    async cacheSet(tenantId, namespace, rawKey, value, ttlSeconds = 300) {
        const db = this.getDb();
        const scopedKey = this.buildScopedKey(tenantId, namespace, rawKey);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + Math.max(5, ttlSeconds) * 1000).toISOString();
        const updatedAt = now.toISOString();
        const payload = JSON.stringify(value);
        const table = db.table('cache_entries');
        if (db.driver === 'mariadb') {
            await db.query(`INSERT INTO \`${table}\` (cache_key, tenant_id, namespace, value_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           namespace = ?,
           value_json = ?,
           expires_at = ?,
           updated_at = ?`, [scopedKey, tenantId, namespace, payload, expiresAt, updatedAt, namespace, payload, expiresAt, updatedAt]);
        }
        else {
            await db.query(`INSERT INTO "${table}" (cache_key, tenant_id, namespace, value_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           namespace = excluded.namespace,
           value_json = excluded.value_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at
         WHERE "${table}".tenant_id = excluded.tenant_id`, [scopedKey, tenantId, namespace, payload, expiresAt, updatedAt]);
        }
        return scopedKey;
    }
    async cacheGet(tenantId, namespace, rawKey) {
        const db = this.getDb();
        const scopedKey = this.buildScopedKey(tenantId, namespace, rawKey);
        const res = await db.query(`SELECT value_json, expires_at, tenant_id FROM ${db.table('cache_entries')} WHERE cache_key = ? AND tenant_id = ? LIMIT 1`, [scopedKey, tenantId]);
        const row = res.rows[0];
        if (!row)
            return null;
        if (new Date(row.expires_at).getTime() <= Date.now()) {
            await db.query(`DELETE FROM ${db.table('cache_entries')} WHERE cache_key = ?`, [scopedKey]);
            return null;
        }
        return JSON.parse(row.value_json);
    }
    async invalidateTenantCache(tenantId, namespace) {
        const db = this.getDb();
        if (namespace) {
            const res = await db.query(`DELETE FROM ${db.table('cache_entries')} WHERE tenant_id = ? AND namespace = ?`, [tenantId, namespace]);
            return res.affectedRows;
        }
        const res = await db.query(`DELETE FROM ${db.table('cache_entries')} WHERE tenant_id = ?`, [tenantId]);
        return res.affectedRows;
    }
}
