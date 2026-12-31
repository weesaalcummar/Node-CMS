import fs from 'node:fs';
import { CMS_VERSION, PRODUCT_ID } from './constants.js';
function checkDirectoryWritable(dirPath) {
    try {
        fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.W_OK);
        return true;
    }
    catch {
        return false;
    }
}
export function probeLiveness(ctx) {
    return {
        status: 'alive',
        live: true,
        product: PRODUCT_ID,
        version: CMS_VERSION,
        uptimeSeconds: Math.floor((Date.now() - ctx.bootTime) / 1000),
        bootInstanceId: String(ctx.bootTime),
        nodeVersion: process.version,
        timestamp: new Date().toISOString(),
    };
}
export async function probeDatabaseConnectivity(ctx) {
    const installed = ctx.configStore.isInstalled();
    const configuredDriver = ctx.configStore.get()?.database?.driver || null;
    if (!installed) {
        return {
            status: 'not_configured',
            connected: false,
            driver: configuredDriver,
            version: null,
            latencyMs: null,
            error: 'Application installation has not completed.',
        };
    }
    if (!ctx.dbManager.isConnected()) {
        return {
            status: 'disconnected',
            connected: false,
            driver: configuredDriver,
            version: null,
            latencyMs: null,
            error: 'Database adapter is not connected.',
        };
    }
    try {
        const db = ctx.dbManager.get();
        const ping = await db.ping();
        if (!ping.ok) {
            return {
                status: 'disconnected',
                connected: false,
                driver: db.driver,
                version: ping.version || null,
                latencyMs: Number.isFinite(ping.latencyMs) ? ping.latencyMs : null,
                error: 'Database ping probe returned unsuccessful status.',
            };
        }
        return {
            status: 'connected',
            connected: true,
            driver: db.driver,
            version: ping.version,
            latencyMs: ping.latencyMs,
        };
    }
    catch (err) {
        return {
            status: 'disconnected',
            connected: false,
            driver: configuredDriver,
            version: null,
            latencyMs: null,
            error: err instanceof Error ? err.message : 'Database connectivity probe failed.',
        };
    }
}
export async function probeFullHealth(ctx) {
    const liveness = probeLiveness(ctx);
    const installed = ctx.configStore.isInstalled();
    const maintenance = ctx.maintenance.isActive();
    const database = await probeDatabaseConnectivity(ctx);
    const storageWritable = checkDirectoryWritable(ctx.paths.configDir) && checkDirectoryWritable(ctx.paths.storageDir);
    let operatingMode = 'unknown';
    if (installed && database.connected && ctx.dbManager.isConnected()) {
        try {
            const db = ctx.dbManager.get();
            const modeRes = await db.query(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = 'operating_mode' LIMIT 1`);
            operatingMode = modeRes.rows[0]?.setting_value === 'multi_tenant' ? 'multi_tenant' : 'single_tenant';
        }
        catch {
            operatingMode = 'unknown';
        }
    }
    let readinessStatus = 'healthy';
    let ready = true;
    let reason = 'Application process, database connection, and runtime storage are healthy.';
    if (!installed) {
        readinessStatus = 'not_installed';
        ready = false;
        reason = 'Application setup has not completed.';
    }
    else if (maintenance) {
        readinessStatus = 'maintenance';
        ready = false;
        reason = 'Application is in maintenance mode.';
    }
    else if (!database.connected) {
        readinessStatus = 'unavailable';
        ready = false;
        reason = database.error || 'Database connectivity is unavailable.';
    }
    else if (!storageWritable) {
        readinessStatus = 'unavailable';
        ready = false;
        reason = 'Required runtime configuration or storage directory is not writable.';
    }
    const httpStatus = ready ? 200 : 503;
    return {
        ok: ready,
        status: ready ? 'ok' : 'unavailable',
        httpStatus,
        product: liveness.product,
        version: liveness.version,
        installed,
        maintenance,
        operatingMode,
        uptimeSeconds: liveness.uptimeSeconds,
        nodeVersion: liveness.nodeVersion,
        timestamp: liveness.timestamp,
        databaseStatus: database.status,
        readinessStatus,
        dbLatencyMs: database.latencyMs,
        liveness,
        database,
        readiness: {
            status: readinessStatus,
            ready,
            installed,
            maintenance,
            storageWritable,
            reason,
        },
    };
}
