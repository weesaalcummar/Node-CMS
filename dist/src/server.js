import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createCmsApp } from './core/app-factory.js';
function loadOptionalEnvFile() {
    const envPath = path.join(process.cwd(), '.env');
    if (!fs.existsSync(envPath))
        return;
    try {
        const raw = fs.readFileSync(envPath, 'utf8');
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#'))
                continue;
            const eq = trimmed.indexOf('=');
            if (eq <= 0)
                continue;
            const key = trimmed.slice(0, eq).trim();
            if (!/^[A-Z0-9_]+$/.test(key) || Object.prototype.hasOwnProperty.call(process.env, key)) {
                continue;
            }
            let value = trimmed.slice(eq + 1).trim();
            if ((value.startsWith('"') && value.endsWith('"')) ||
                (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            }
            process.env[key] = value;
        }
    }
    catch {
        // Ignore unreadable .env file
    }
}
export async function startServer(options = {}) {
    loadOptionalEnvFile();
    const { app, ctx } = await createCmsApp(options);
    const socketPath = process.env.SOCKET_PATH?.trim();
    const host = process.env.HOST || '0.0.0.0';
    const port = Number(process.env.PORT || 3000);
    if (options.supervised) {
        if (ctx.configStore.isInstalled() && (!ctx.dbManager.isConnected() || !(await ctx.dbManager.get().ping()).ok)) {
            await app.close();
            throw new Error('Database unavailable during release startup');
        }
        await app.ready();
    }
    else if (socketPath) {
        if (fs.existsSync(socketPath)) {
            fs.unlinkSync(socketPath);
        }
        await app.listen({ path: socketPath });
        ctx.logger.info('server', `BasketHunt Enterprise CMS listening on Unix socket ${socketPath}`);
    }
    else {
        await app.listen({ host, port, backlog: 2048 });
        ctx.logger.info('server', `BasketHunt Enterprise CMS v${ctx.configStore.getCurrentVersion()} listening on http://${host}:${port}`);
    }
    return {
        app,
        close: async () => {
            await app.close();
        },
    };
}
// Execute directly when invoked via `tsx src/server.ts` or `node dist/src/server.js`
const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
    let instance = null;
    startServer()
        .then((srv) => {
        instance = srv;
    })
        .catch((err) => {
        console.error('[BasketHunt CMS] Fatal startup error:', err);
        process.exit(1);
    });
    const shutdown = async (signal) => {
        console.log(`[BasketHunt CMS] Received ${signal}, shutting down cleanly...`);
        if (instance) {
            await instance.close();
        }
        process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
}
