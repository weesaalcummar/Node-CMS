import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { MigrationEngine } from '../database/migrations.js';
import { ALL_CMS_MIGRATIONS } from '../database/all-migrations.js';
import { acquireExclusiveLock, releaseExclusiveLock } from '../database/schema-helpers.js';
import { atomicWriteJson, readJsonIfExists, removeDirectorySafe, resolveConfinedPath } from '../utilities/fs-safe.js';
import { loadTrustedPublicKeys, verifyManifestSignature } from './crypto.js';
import { extractTarGzSecure } from './tar-extract.js';
import { ConflictError, UpdateError, ValidationError } from '../core/errors.js';
import { CMS_VERSION } from '../core/constants.js';
export const AUTO_CHECK_PRESET_HOURS = [1, 2, 4, 6, 8, 10, 12, 24, 48, 72, 168];
export const DEFAULT_AUTO_CHECK_INTERVAL_HOURS = 24;
export const MIN_AUTO_CHECK_INTERVAL_HOURS = 1;
export const MAX_AUTO_CHECK_INTERVAL_HOURS = 720; // 30 days
export function validateAutoCheckIntervalHours(raw) {
    const num = Number(raw);
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
        throw new ValidationError('Update check interval must be a whole number of hours.');
    }
    if (num < MIN_AUTO_CHECK_INTERVAL_HOURS || num > MAX_AUTO_CHECK_INTERVAL_HOURS) {
        throw new ValidationError(`Update check interval must be between ${MIN_AUTO_CHECK_INTERVAL_HOURS} and ${MAX_AUTO_CHECK_INTERVAL_HOURS} hours.`);
    }
    return num;
}
/**
 * Selects the exact signed core update ZIP from multiple GitHub Release assets.
 * Excludes fresh-install bundles, checksum files, signatures, source archives, and unrelated assets.
 */
export function selectSignedUpdateZipAsset(assets, targetVersion) {
    if (!Array.isArray(assets) || assets.length === 0)
        return null;
    const ver = String(targetVersion || '').replace(/^v/i, '').trim();
    const isZip = (a) => typeof a.name === 'string' && a.name.toLowerCase().endsWith('.zip');
    const isExcluded = (a) => /fresh|linux-x64|checksum|sha256|\.sig$|\.asc$|source|debug|symbols/i.test(a.name);
    if (ver) {
        const exact = assets.find((a) => isZip(a) &&
            !isExcluded(a) &&
            a.name.toLowerCase() === `baskethunt-cms-v${ver.toLowerCase()}-update.zip`);
        if (exact)
            return exact;
    }
    return (assets.find((a) => isZip(a) && !isExcluded(a) && /update\.zip$/i.test(a.name) && /baskethunt/i.test(a.name)) || null);
}
function getGitHubApiBase() {
    return (process.env.BH_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
}
function resolveNpmCommand() {
    const nodeDir = path.dirname(process.execPath);
    const env = {
        ...process.env,
        PATH: `${nodeDir}${path.delimiter}${process.env.PATH || ''}`,
    };
    const npmCliCandidates = [
        path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.resolve(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const cliPath of npmCliCandidates) {
        if (fs.existsSync(cliPath)) {
            return { cmd: process.execPath, prefixArgs: [cliPath], env };
        }
    }
    const siblingNpm = path.join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    if (fs.existsSync(siblingNpm)) {
        return { cmd: siblingNpm, prefixArgs: [], env };
    }
    return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefixArgs: [], env };
}
function execFileAsync(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, {
            cwd: opts.cwd,
            env: opts.env,
            timeout: opts.timeoutMs ?? 120_000,
            maxBuffer: 10 * 1024 * 1024,
        }, (err, stdout, stderr) => {
            if (err) {
                const msg = (stderr || stdout || err.message || String(err)).trim();
                reject(new Error(msg));
                return;
            }
            resolve({ stdout: stdout || '', stderr: stderr || '' });
        });
    });
}
async function withNetworkRetry(fn, attempts = 3) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await fn();
        }
        catch (err) {
            lastErr = err;
            if (i < attempts) {
                await new Promise((r) => setTimeout(r, i * 1500));
            }
        }
    }
    throw lastErr;
}
export class GitReleaseService {
    opts;
    cachedOriginRemoteUrl = null;
    constructor(opts) {
        this.opts = opts;
    }
    getStatePath() {
        return path.join(this.opts.paths.updateStateDir, 'git-update-state.json');
    }
    getAuthConfigPath() {
        return path.join(this.opts.paths.configDir, 'github-update-auth.json');
    }
    getPolicyPath() {
        return path.join(this.opts.paths.updateStateDir, 'auto-update-policy.json');
    }
    getDeployLogPath() {
        return path.join(this.opts.paths.logsDir, 'deployments.log');
    }
    getLockPath() {
        return path.join(this.opts.paths.updateStateDir, 'git-release.lock');
    }
    deriveAuthKey() {
        return crypto.createHash('sha256').update(this.opts.configStore.getSessionSecret()).digest();
    }
    encryptToken(plaintext) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.deriveAuthKey(), iv);
        const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
    }
    decryptToken(payload) {
        try {
            const [ivHex, tagHex, encHex] = payload.split(':');
            if (!ivHex || !tagHex || !encHex)
                return null;
            const decipher = crypto.createDecipheriv('aes-256-gcm', this.deriveAuthKey(), Buffer.from(ivHex, 'hex'));
            decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
            return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
        }
        catch {
            return null;
        }
    }
    getAuthConfig() {
        const saved = readJsonIfExists(this.getAuthConfigPath());
        return {
            repository: saved?.repository || 'weesaalcummar/Node-CMS',
            branch: saved?.branch || (process.env.BH_GIT_PRODUCTION_BRANCH || 'production').trim(),
            authMethod: saved?.authMethod || 'pat',
            hasToken: Boolean(saved?.encryptedToken),
            deployKeyPath: saved?.deployKeyPath,
            deployPublicKey: saved?.deployPublicKey,
            configuredBy: saved?.configuredBy,
            updatedAt: saved?.updatedAt,
        };
    }
    isGitHubAuthorized() {
        if (process.env.BH_GIT_REMOTE_URL || process.env.BH_DEPLOY_KEY_PATH)
            return true;
        const auth = readJsonIfExists(this.getAuthConfigPath());
        if (!auth)
            return false;
        if (auth.authMethod === 'pat')
            return Boolean(auth.encryptedToken);
        if (auth.authMethod === 'deploy_key')
            return Boolean(auth.deployKeyPath && fs.existsSync(auth.deployKeyPath));
        return true;
    }
    saveAuthConfig(input) {
        const repo = String(input.repository || '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '');
        if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(repo)) {
            throw new ValidationError('GitHub repository must be in "owner/repo" format (e.g. weesaalcummar/Node-CMS).');
        }
        const branch = String(input.branch || 'production').trim() || 'production';
        const existing = readJsonIfExists(this.getAuthConfigPath());
        const next = {
            repository: repo,
            branch,
            authMethod: input.authMethod,
            encryptedToken: existing?.encryptedToken,
            deployKeyPath: existing?.deployKeyPath,
            deployPublicKey: existing?.deployPublicKey,
            configuredBy: input.actor,
            updatedAt: new Date().toISOString(),
        };
        if (input.authMethod === 'pat' && input.token && input.token.trim()) {
            next.encryptedToken = this.encryptToken(input.token.trim());
        }
        if (input.authMethod === 'deploy_key' && (input.generateDeployKey || !next.deployKeyPath || !fs.existsSync(next.deployKeyPath))) {
            fs.mkdirSync(this.opts.paths.configDir, { recursive: true, mode: 0o750 });
            const keyPath = path.join(this.opts.paths.configDir, 'github-deploy.key');
            const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
                publicKeyEncoding: { type: 'spki', format: 'pem' },
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            });
            // Generate OpenSSH format using ssh-keygen when available so GitHub Deploy Keys accepts it directly
            try {
                if (fs.existsSync(keyPath))
                    fs.unlinkSync(keyPath);
                if (fs.existsSync(`${keyPath}.pub`))
                    fs.unlinkSync(`${keyPath}.pub`);
                execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'baskethunt-cms-deploy', '-f', keyPath], {
                    stdio: 'ignore',
                });
                fs.chmodSync(keyPath, 0o600);
                next.deployKeyPath = keyPath;
                next.deployPublicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();
            }
            catch {
                fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
                next.deployKeyPath = keyPath;
                next.deployPublicKey = publicKey.trim();
            }
        }
        fs.mkdirSync(this.opts.paths.configDir, { recursive: true, mode: 0o750 });
        atomicWriteJson(this.getAuthConfigPath(), next, 0o600);
        return this.getAuthConfig();
    }
    getPolicy() {
        const saved = readJsonIfExists(this.getPolicyPath());
        let intervalHours = DEFAULT_AUTO_CHECK_INTERVAL_HOURS;
        if (saved?.autoCheckIntervalHours !== undefined) {
            try {
                intervalHours = validateAutoCheckIntervalHours(saved.autoCheckIntervalHours);
            }
            catch {
                intervalHours = DEFAULT_AUTO_CHECK_INTERVAL_HOURS;
            }
        }
        return {
            autoCheckEnabled: saved?.autoCheckEnabled !== false,
            autoCheckIntervalHours: intervalHours,
            autoDownloadEnabled: saved?.autoDownloadEnabled !== false,
            autoInstallEnabled: Boolean(saved?.autoInstallEnabled),
            lastAutoAttemptAt: saved?.lastAutoAttemptAt || null,
            lastAutoSuccessAt: saved?.lastAutoSuccessAt || null,
            nextAutoCheckAt: saved?.nextAutoCheckAt || null,
            lastManualCheckAt: saved?.lastManualCheckAt || null,
            lastCheckResult: saved?.lastCheckResult || null,
            consecutiveFailures: Number.isFinite(Number(saved?.consecutiveFailures)) ? Math.max(0, Number(saved?.consecutiveFailures)) : 0,
            retryAfterAt: saved?.retryAfterAt || null,
            scheduledAt: saved?.scheduledAt || null,
            scheduledReleaseId: saved?.scheduledReleaseId || null,
            scheduledBy: saved?.scheduledBy || null,
            scheduledApproveRisky: Boolean(saved?.scheduledApproveRisky),
        };
    }
    updatePolicy(patch) {
        fs.mkdirSync(this.opts.paths.updateStateDir, { recursive: true, mode: 0o750 });
        const current = this.getPolicy();
        const nextInterval = patch.autoCheckIntervalHours !== undefined
            ? validateAutoCheckIntervalHours(patch.autoCheckIntervalHours)
            : current.autoCheckIntervalHours;
        const next = {
            ...current,
            ...patch,
            autoCheckIntervalHours: nextInterval,
        };
        atomicWriteJson(this.getPolicyPath(), next, 0o640);
        return next;
    }
    scheduleUpdate(params) {
        const ts = Date.parse(params.scheduledAt);
        if (Number.isNaN(ts)) {
            throw new ValidationError('Invalid scheduled date/time.');
        }
        const targetId = params.releaseId || this.getState().pendingReleaseId;
        if (!targetId) {
            throw new ValidationError('No staged release is available to schedule.');
        }
        this.validateReleaseCompatibilityOrThrow(targetId);
        const next = this.updatePolicy({
            scheduledAt: new Date(ts).toISOString(),
            scheduledReleaseId: targetId,
            scheduledBy: params.actor,
            scheduledApproveRisky: Boolean(params.approveRisky),
        });
        this.appendDeployLog('info', `Scheduled release ${targetId} for ${next.scheduledAt}`, { actor: params.actor });
        return next;
    }
    cancelSchedule(actor) {
        const prev = this.getPolicy();
        const next = this.updatePolicy({
            scheduledAt: null,
            scheduledReleaseId: null,
            scheduledBy: null,
            scheduledApproveRisky: false,
        });
        if (prev.scheduledAt) {
            this.appendDeployLog('info', `Cancelled scheduled release ${prev.scheduledReleaseId || ''}`, { actor });
        }
        return next;
    }
    appendDeployLog(level, message, meta) {
        const line = JSON.stringify({
            ts: new Date().toISOString(),
            level,
            message,
            ...(meta ? { meta } : {}),
        });
        try {
            fs.mkdirSync(this.opts.paths.logsDir, { recursive: true, mode: 0o750 });
            fs.appendFileSync(this.getDeployLogPath(), line + '\n', { mode: 0o640 });
        }
        catch {
            // Non-fatal
        }
    }
    readDeployLogs(limit = 80) {
        const file = this.getDeployLogPath();
        if (!fs.existsSync(file))
            return [];
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
        return lines.slice(-limit);
    }
    clearFailedStaging() {
        this.saveState({
            downloadStage: null,
            downloadProgress: 0,
            downloadError: null,
            downloadErrorCode: null,
            downloadErrorDetail: null,
            failedStage: null,
            lastSuccessfulStage: null,
            lastError: null,
        });
    }
    resolveRemoteConfig() {
        const authSaved = readJsonIfExists(this.getAuthConfigPath());
        const repository = authSaved?.repository || 'weesaalcummar/Node-CMS';
        const branch = (process.env.BH_GIT_PRODUCTION_BRANCH || authSaved?.branch || 'production').trim();
        let remoteUrl = (process.env.BH_GIT_REMOTE_URL || '').trim();
        const patToken = authSaved?.authMethod === 'pat' && authSaved.encryptedToken && !remoteUrl
            ? this.decryptToken(authSaved.encryptedToken)
            : null;
        const hasCustomRemoteEnv = Boolean(process.env.BH_GIT_REMOTE_URL?.trim());
        const useDeployKey = authSaved?.authMethod === 'deploy_key';
        const useLocalGitRemote = authSaved?.authMethod === 'git_remote' && fs.existsSync(path.join(this.opts.paths.appRoot, '.git'));
        const useGitHubHttpsApi = !hasCustomRemoteEnv && !useDeployKey && !useLocalGitRemote;
        if (!remoteUrl) {
            if (useGitHubHttpsApi || authSaved?.authMethod === 'pat') {
                remoteUrl = `https://github.com/${repository}.git`;
            }
            else if (useDeployKey) {
                remoteUrl = `git@github.com:${repository}.git`;
            }
            else {
                const nowMs = Date.now();
                if (this.cachedOriginRemoteUrl &&
                    this.cachedOriginRemoteUrl.cwd === this.opts.paths.appRoot &&
                    nowMs < this.cachedOriginRemoteUrl.expiresAt) {
                    remoteUrl = this.cachedOriginRemoteUrl.url;
                }
                else {
                    try {
                        remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
                            cwd: this.opts.paths.appRoot,
                            encoding: 'utf8',
                            stdio: ['ignore', 'pipe', 'ignore'],
                        }).trim();
                    }
                    catch {
                        remoteUrl = `https://github.com/${repository}.git`;
                    }
                    this.cachedOriginRemoteUrl = {
                        cwd: this.opts.paths.appRoot,
                        url: remoteUrl,
                        expiresAt: nowMs + 60_000,
                    };
                }
            }
        }
        const gitEnv = {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
        };
        const deployKey = (process.env.BH_DEPLOY_KEY_PATH || authSaved?.deployKeyPath || '').trim();
        if (deployKey && fs.existsSync(deployKey)) {
            gitEnv.GIT_SSH_COMMAND = `ssh -i "${deployKey}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
        }
        return {
            remoteUrl,
            branch,
            gitEnv,
            patToken,
            repository,
            useGitHubHttpsApi,
        };
    }
    getCurrentBuildInfo() {
        const pointer = this.opts.releaseManager.getPointer();
        const resolvedReleaseDir = this.opts.paths.releaseDir ? path.resolve(this.opts.paths.releaseDir) : '';
        const resolvedAppRoot = path.resolve(this.opts.paths.appRoot);
        const isVersionedRelease = Boolean(resolvedReleaseDir && resolvedReleaseDir !== resolvedAppRoot);
        const candidateDirs = isVersionedRelease ? [resolvedReleaseDir] : [resolvedAppRoot];
        let sawCorrupted = false;
        let corruptedPath = null;
        for (const dir of candidateDirs) {
            const biPath = path.join(dir, 'BUILD-INFO.json');
            if (!fs.existsSync(biPath))
                continue;
            try {
                const bi = JSON.parse(fs.readFileSync(biPath, 'utf8'));
                const versionStr = typeof bi?.version === 'string' ? bi.version.trim() : '';
                const sourceShaStr = typeof bi?.commitSha === 'string' ? bi.commitSha.trim() : '';
                const tsStr = typeof bi?.buildTimestampUtc === 'string' ? bi.buildTimestampUtc.trim() : null;
                if (!versionStr || !sourceShaStr) {
                    sawCorrupted = true;
                    corruptedPath = biPath;
                    return {
                        version: versionStr || this.opts.configStore.getCurrentVersion(),
                        commitSha: pointer?.productionCommitSha || null,
                        sourceCommitSha: sourceShaStr || pointer?.sourceCommitSha || null,
                        buildInfoSourceCommitSha: sourceShaStr || null,
                        pointerSourceCommitSha: pointer?.sourceCommitSha || null,
                        buildTimestamp: tsStr,
                        buildInfoValid: false,
                        buildInfoStatus: 'corrupted',
                        provenance: 'fallback_config',
                        buildInfoPath: biPath,
                    };
                }
                return {
                    version: versionStr,
                    commitSha: pointer?.productionCommitSha || null,
                    sourceCommitSha: sourceShaStr,
                    buildInfoSourceCommitSha: sourceShaStr,
                    pointerSourceCommitSha: pointer?.sourceCommitSha || null,
                    buildTimestamp: tsStr,
                    buildInfoValid: true,
                    buildInfoStatus: 'valid',
                    provenance: 'build_info',
                    buildInfoPath: biPath,
                };
            }
            catch {
                sawCorrupted = true;
                corruptedPath = biPath;
            }
        }
        return {
            version: this.opts.configStore.getCurrentVersion(),
            commitSha: pointer?.productionCommitSha || null,
            sourceCommitSha: pointer?.sourceCommitSha || null,
            buildInfoSourceCommitSha: null,
            pointerSourceCommitSha: pointer?.sourceCommitSha || null,
            buildTimestamp: null,
            buildInfoValid: false,
            buildInfoStatus: sawCorrupted ? 'corrupted' : 'missing',
            provenance: 'fallback_config',
            buildInfoPath: corruptedPath,
        };
    }
    getState() {
        const { remoteUrl, branch } = this.resolveRemoteConfig();
        const current = this.getCurrentBuildInfo();
        const saved = readJsonIfExists(this.getStatePath());
        return {
            remoteUrl: saved?.remoteUrl || remoteUrl,
            branch: saved?.branch || branch,
            lastCheckAt: saved?.lastCheckAt || null,
            lastCheckStatus: saved?.lastCheckStatus || 'never',
            lastError: saved?.lastError || null,
            downloadError: saved?.downloadError || null,
            downloadErrorCode: saved?.downloadErrorCode || null,
            downloadErrorDetail: saved?.downloadErrorDetail || null,
            lastSuccessfulStage: saved?.lastSuccessfulStage || null,
            failedStage: saved?.failedStage || null,
            lastFailedCommitSha: saved?.lastFailedCommitSha || null,
            incoming: saved?.incoming || [],
            currentCommitSha: current.commitSha || saved?.currentCommitSha || null,
            availableCommitSha: saved?.availableCommitSha || null,
            availableVersion: saved?.availableVersion || null,
            availableSourceCommitSha: saved?.availableSourceCommitSha || null,
            availableBuildTimestamp: saved?.availableBuildTimestamp || null,
            pendingReleaseId: saved?.pendingReleaseId || null,
            downloadProgress: saved?.downloadProgress ?? 0,
            downloadStage: saved?.downloadStage || null,
        };
    }
    saveState(patch) {
        fs.mkdirSync(this.opts.paths.updateStateDir, { recursive: true, mode: 0o750 });
        const next = { ...this.getState(), ...patch };
        atomicWriteJson(this.getStatePath(), next, 0o640);
        return next;
    }
    async fetchGitHubApi(url, opts) {
        const baseHeaders = {
            Accept: opts.accept || 'application/vnd.github+json',
            'User-Agent': 'BasketHunt-Enterprise-CMS-Updater',
        };
        const isOfficialPublicRepo = opts.repository.toLowerCase() === 'weesaalcummar/node-cms';
        const signal = opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
        if (opts.patToken) {
            const authed = await fetch(url, {
                headers: { ...baseHeaders, Authorization: `Bearer ${opts.patToken}` },
                signal,
            });
            if ((authed.status === 401 || authed.status === 403) && isOfficialPublicRepo) {
                this.appendDeployLog('warn', 'Configured GitHub token was unauthorized; retrying anonymously against official public repository.');
                return fetch(url, { headers: baseHeaders, signal });
            }
            return authed;
        }
        return fetch(url, { headers: baseHeaders, signal });
    }
    async checkForUpdates() {
        const { remoteUrl, branch, gitEnv, patToken, repository, useGitHubHttpsApi } = this.resolveRemoteConfig();
        const now = new Date().toISOString();
        try {
            let remoteSha = '';
            if (useGitHubHttpsApi) {
                const res = await withNetworkRetry(async () => {
                    const r = await this.fetchGitHubApi(`${getGitHubApiBase()}/repos/${repository}/branches/${encodeURIComponent(branch)}`, { patToken, repository, timeoutMs: 15_000 });
                    if (!r.ok) {
                        if (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0') {
                            throw new Error('GitHub API rate limit reached. Please try again later or configure an optional read-only token.');
                        }
                        throw new Error(`Unable to reach update repository (${repository}@${branch}, HTTP ${r.status}).`);
                    }
                    return (await r.json());
                });
                remoteSha = res.commit?.sha || '';
            }
            else {
                const res = await withNetworkRetry(() => execFileAsync('git', ['ls-remote', '--heads', remoteUrl, branch], {
                    cwd: this.opts.paths.appRoot,
                    env: gitEnv,
                    timeoutMs: 30_000,
                }));
                const firstLine = res.stdout.trim().split('\n')[0] || '';
                remoteSha = firstLine.split(/\s+/)[0] || '';
            }
            if (!/^[a-f0-9]{40}$/i.test(remoteSha)) {
                throw new Error(`Remote branch "${branch}" not found at ${remoteUrl}`);
            }
            const currentState = this.getState();
            const pointer = this.opts.releaseManager.getPointer();
            const activeSha = pointer?.productionCommitSha || currentState.currentCommitSha;
            const registryMatch = this.opts.releaseManager
                .listRegistry()
                .find((r) => r.productionCommitSha === remoteSha && r.status === 'active');
            // Production commits are cumulative. Never infer ordering from semver alone.
            const currentSource = this.getCurrentBuildInfo().sourceCommitSha;
            const incoming = [];
            let isUpToDate = Boolean(activeSha === remoteSha || registryMatch);
            if (!isUpToDate && useGitHubHttpsApi) {
                try {
                    const response = await this.fetchGitHubApi(`${getGitHubApiBase()}/repos/${repository}/commits?sha=${remoteSha}&per_page=50`, { patToken, repository, timeoutMs: 10_000 });
                    if (!response.ok)
                        throw new Error('History unavailable');
                    const list = await response.json();
                    if (list[0]?.sha !== remoteSha)
                        throw new Error('Mismatched branch history');
                    let knownBase = false;
                    for (const entry of list) {
                        if (entry.sha === activeSha) {
                            knownBase = true;
                            break;
                        }
                        const match = /^chore\(production\): publish v([^ ]+) from ([a-f0-9]{40})/i.exec(entry.commit.message);
                        if (!match || !semver.valid(match[1]) || !/^[a-f0-9]{40}$/i.test(entry.sha))
                            break;
                        if (!activeSha && currentSource === match[2]) {
                            knownBase = true;
                            isUpToDate = entry.sha === remoteSha;
                            break;
                        }
                        incoming.push({ sha: entry.sha, version: match[1], source: match[2],
                            date: entry.commit.committer.date, summary: entry.commit.message.split('\n')[0].slice(0, 160) });
                    }
                    if (!knownBase)
                        incoming.splice(1);
                }
                catch {
                    incoming.length = 0;
                    this.appendDeployLog('warn', 'Release history unavailable. Showing branch head only.');
                }
            }
            // Read release notes from the exact published commit, before downloading the archive.
            if (useGitHubHttpsApi && incoming.length) {
                const signal = AbortSignal.timeout(8000);
                const pending = incoming.slice();
                await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
                    while (pending.length && !signal.aborted) {
                        const item = pending.shift();
                        const cached = currentState.incoming?.find(r => r.sha === item.sha)?.metadata;
                        if (cached) {
                            item.metadata = cached;
                            continue;
                        }
                        try {
                            const response = await this.fetchGitHubApi(`${getGitHubApiBase()}/repos/${repository}/contents/release-metadata.json?ref=${item.sha}`, { patToken, repository, accept: 'application/vnd.github.raw+json', timeoutMs: 8_000 });
                            if (!response.ok)
                                continue;
                            const raw = await response.text();
                            if (raw.length > 65536)
                                continue;
                            const meta = JSON.parse(raw);
                            if (meta?.version === item.version && semver.valid(meta.minCompatibleVersion)
                                && typeof meta.cumulativeUpgradeSupported === 'boolean')
                                item.metadata = meta;
                        }
                        catch { /* Notes are optional here. Staging enforces the on-disk manifest. */ }
                    }
                }));
            }
            const changed = remoteSha !== currentState.availableCommitSha;
            const latest = incoming[0];
            this.appendDeployLog('info', 'Checked remote production branch', {
                remoteSha: remoteSha.slice(0, 12),
                isUpToDate,
            });
            return this.saveState({
                remoteUrl,
                branch,
                lastCheckAt: now,
                lastCheckStatus: isUpToDate ? 'up_to_date' : 'update_available',
                lastError: null,
                availableCommitSha: isUpToDate ? null : remoteSha,
                incoming: isUpToDate ? [] : incoming,
                availableVersion: latest?.version || (changed ? null : currentState.availableVersion),
                availableBuildTimestamp: latest?.date || (changed ? null : currentState.availableBuildTimestamp),
                availableSourceCommitSha: latest?.source || (changed ? null : currentState.availableSourceCommitSha),
                ...(changed || isUpToDate ? { downloadError: null, pendingReleaseId: null,
                    downloadStage: null, downloadProgress: 0 } : {}),
            });
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.appendDeployLog('error', 'Update check failed', { error: msg });
            return this.saveState({
                remoteUrl,
                branch,
                lastCheckAt: now,
                lastCheckStatus: 'error',
                lastError: msg,
            });
        }
    }
    /**
     * Queries GitHub Releases API (`/releases/latest`) with Bearer auth when configured
     * and selects the exact signed core update ZIP from multiple release assets.
     */
    async checkLatestReleaseAssets() {
        const authSaved = readJsonIfExists(this.getAuthConfigPath());
        const auth = this.getAuthConfig();
        const repository = auth.repository;
        if (!repository) {
            throw new Error('GitHub repository is not configured.');
        }
        const headers = {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'BasketHunt-Enterprise-CMS-Updater',
        };
        const patToken = authSaved?.authMethod === 'pat' && authSaved.encryptedToken
            ? this.decryptToken(authSaved.encryptedToken)
            : null;
        if (patToken) {
            headers.Authorization = `Bearer ${patToken}`;
        }
        const res = await fetch(`${getGitHubApiBase()}/repos/${repository}/releases/latest`, {
            headers,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            throw new Error(`GitHub Releases API returned HTTP ${res.status} for ${repository}`);
        }
        const release = (await res.json());
        if (release.draft || release.prerelease) {
            throw new Error(`Latest GitHub release ${release.tag_name} is draft or prerelease.`);
        }
        const version = String(release.tag_name || '').replace(/^v/i, '').trim();
        const selectedAsset = selectSignedUpdateZipAsset(release.assets || [], version);
        if (!selectedAsset) {
            throw new Error(`No signed core update ZIP asset found for release ${release.tag_name}.`);
        }
        return {
            tagName: release.tag_name,
            version,
            selectedAsset,
            totalAssets: Array.isArray(release.assets) ? release.assets.length : 0,
        };
    }
    /**
     * Downloads the exact signed core update ZIP selected from GitHub Releases API
     * (`/releases/latest`) into a confined temp file using Bearer auth when configured.
     */
    async downloadLatestReleaseAsset(destDir) {
        const info = await this.checkLatestReleaseAssets();
        const authSaved = readJsonIfExists(this.getAuthConfigPath());
        const headers = {
            Accept: 'application/octet-stream',
            'User-Agent': 'BasketHunt-Enterprise-CMS-Updater',
        };
        const patToken = authSaved?.authMethod === 'pat' && authSaved.encryptedToken
            ? this.decryptToken(authSaved.encryptedToken)
            : null;
        if (patToken) {
            headers.Authorization = `Bearer ${patToken}`;
        }
        const res = await fetch(info.selectedAsset.browser_download_url, {
            headers,
            signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
            throw new Error(`Failed to download release asset ${info.selectedAsset.name} (HTTP ${res.status})`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length === 0) {
            throw new Error(`Downloaded release asset ${info.selectedAsset.name} was empty.`);
        }
        fs.mkdirSync(destDir, { recursive: true, mode: 0o750 });
        const safeName = path.basename(info.selectedAsset.name).replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = resolveConfinedPath(destDir, `gh_asset_${Date.now()}_${safeName}`);
        fs.writeFileSync(filePath, buf, { mode: 0o600 });
        this.appendDeployLog('info', `Downloaded signed release asset ${info.selectedAsset.name}`, {
            tagName: info.tagName,
            version: info.version,
            totalAssets: info.totalAssets,
            sizeBytes: buf.length,
        });
        return { ...info, filePath, sizeBytes: buf.length };
    }
    async inspectPendingMigrationsReadOnly() {
        const db = this.opts.getDb();
        if (!db) {
            return { pendingCount: 0, additiveCount: 0, riskyCount: 0, migrations: [] };
        }
        const engine = new MigrationEngine(db, this.opts.paths.updateStateDir);
        const pending = await engine.inspectPending(ALL_CMS_MIGRATIONS);
        return {
            pendingCount: pending.length,
            additiveCount: pending.filter((p) => !p.requiresApproval).length,
            riskyCount: pending.filter((p) => p.requiresApproval).length,
            migrations: pending.map((p) => ({
                id: p.id,
                description: p.description,
                classification: p.classification,
                requiresApproval: p.requiresApproval,
            })),
        };
    }
    validateReleaseCompatibilityOrThrow(releaseIdOrDir, explicitVersion) {
        const staging = path.isAbsolute(releaseIdOrDir);
        const entry = staging ? null : this.opts.releaseManager.getRegistryEntry(releaseIdOrDir);
        const target = semver.valid(explicitVersion || entry?.version || '');
        if (!target || semver.lt(target, CMS_VERSION)) {
            throw new UpdateError('Invalid or older target version. Use Rollback for an older release.', 'compatibility');
        }
        // Preserve the existing same-version repair path for legacy packages.
        if (semver.eq(target, CMS_VERSION))
            return;
        const dir = staging ? releaseIdOrDir : resolveConfinedPath(this.opts.paths.releasesRoot, releaseIdOrDir);
        let meta;
        try {
            meta = JSON.parse(fs.readFileSync(path.join(dir, 'release-metadata.json'), 'utf8'));
        }
        catch {
            throw new UpdateError('Missing or unreadable release compatibility metadata.', 'compatibility');
        }
        const minimum = semver.valid(meta?.minCompatibleVersion);
        if (!minimum || semver.valid(meta?.version) !== target || typeof meta.cumulativeUpgradeSupported !== 'boolean'
            || semver.lt(CMS_VERSION, minimum)) {
            throw new UpdateError('Release metadata does not confirm compatibility with this installation.', 'compatibility');
        }
        const sources = meta.requiresSequentialFrom;
        if (sources !== undefined && (!Array.isArray(sources) || sources.some(v => !semver.valid(v)))) {
            throw new UpdateError('Invalid sequential release metadata.', 'compatibility');
        }
        if (sources?.length ? !sources.includes(CMS_VERSION) : !meta.cumulativeUpgradeSupported && !semver.eq(CMS_VERSION, minimum)) {
            throw new UpdateError('Sequential upgrade required. Install the prerequisite release first.', 'compatibility');
        }
    }
    async downloadAndStageUpdate(options) {
        acquireExclusiveLock(this.getLockPath(), { scope: 'git-download' }, 'Another update download or activation is currently in progress.');
        const { remoteUrl, branch, gitEnv, patToken, repository, useGitHubHttpsApi } = this.resolveRemoteConfig();
        const tempCloneDir = resolveConfinedPath(this.opts.paths.tempDir, `git_stage_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
        let createdTargetReleaseDir = null;
        try {
            this.saveState({ downloadError: null, downloadProgress: 10, downloadStage: 'fetching_remote_commit' });
            fs.mkdirSync(this.opts.paths.tempDir, { recursive: true, mode: 0o750 });
            let commitSha = options?.targetSha && /^[a-f0-9]{40}$/i.test(options.targetSha) ? options.targetSha : '';
            if (useGitHubHttpsApi) {
                if (!commitSha) {
                    const branchMeta = await withNetworkRetry(async () => {
                        const r = await this.fetchGitHubApi(`${getGitHubApiBase()}/repos/${repository}/branches/${encodeURIComponent(branch)}`, { patToken, repository, timeoutMs: 15_000 });
                        if (!r.ok)
                            throw new Error(`GitHub API returned HTTP ${r.status}`);
                        return (await r.json());
                    });
                    commitSha = branchMeta.commit?.sha || '';
                }
                if (!/^[a-f0-9]{40}$/i.test(commitSha)) {
                    throw new UpdateError(`Unable to resolve commit SHA for ${repository}@${branch}.`, 'git-stage');
                }
                this.saveState({ downloadProgress: 15, downloadStage: 'downloading_archive' });
                const tarPath = `${tempCloneDir}.tar.gz`;
                await withNetworkRetry(async () => {
                    const r = await this.fetchGitHubApi(`${getGitHubApiBase()}/repos/${repository}/tarball/${commitSha}`, { patToken, repository, timeoutMs: 120_000 });
                    if (!r.ok)
                        throw new Error(`Failed to download tarball (HTTP ${r.status})`);
                    const totalBytes = Number(r.headers.get('content-length') || 0);
                    if (r.body) {
                        const chunks = [];
                        let received = 0;
                        let lastPct = 15;
                        for await (const chunk of r.body) {
                            const buf = Buffer.from(chunk);
                            chunks.push(buf);
                            received += buf.length;
                            if (totalBytes > 0) {
                                const pct = Math.min(28, 15 + Math.floor((received / totalBytes) * 13));
                                if (pct >= lastPct + 3) {
                                    lastPct = pct;
                                    this.saveState({ downloadProgress: pct, downloadStage: 'downloading_archive' });
                                }
                            }
                        }
                        fs.writeFileSync(tarPath, Buffer.concat(chunks));
                    }
                    else {
                        const buf = Buffer.from(await r.arrayBuffer());
                        fs.writeFileSync(tarPath, buf);
                    }
                    this.saveState({ downloadProgress: 28, downloadStage: 'downloading_archive' });
                });
                fs.mkdirSync(tempCloneDir, { recursive: true });
                this.saveState({ downloadProgress: 30, downloadStage: 'extracting_archive' });
                await extractTarGzSecure(tarPath, tempCloneDir, { stripComponents: 1 });
                fs.rmSync(tarPath, { force: true });
            }
            else {
                const cloneArgs = commitSha
                    ? ['clone', '--branch', branch, '--single-branch', remoteUrl, tempCloneDir]
                    : ['clone', '--depth', '1', '--branch', branch, '--single-branch', remoteUrl, tempCloneDir];
                await withNetworkRetry(() => execFileAsync('git', cloneArgs, { env: gitEnv, timeoutMs: 120_000 }));
                if (commitSha) {
                    await execFileAsync('git', ['checkout', commitSha], { cwd: tempCloneDir });
                }
                const { stdout: shaOut } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: tempCloneDir });
                commitSha = shaOut.trim();
            }
            if (commitSha === this.getCurrentBuildInfo().commitSha) {
                throw new ConflictError('This build is already installed.');
            }
            const shortSha = commitSha.slice(0, 8);
            const staged = this.opts.releaseManager.listRegistry().find(r => r.productionCommitSha === commitSha && r.status === 'staged' && r.validationStatus === 'valid' &&
                this.opts.releaseManager.releaseExists(r.releaseId));
            if (staged) {
                this.validateReleaseCompatibilityOrThrow(staged.releaseId, staged.version);
                this.saveState({ pendingReleaseId: staged.releaseId, downloadProgress: 100, downloadStage: 'staged' });
                return staged;
            }
            this.saveState({ downloadProgress: 30, downloadStage: 'validating_metadata' });
            const pkgPath = path.join(tempCloneDir, 'package.json');
            const lockPath = path.join(tempCloneDir, 'package-lock.json');
            if (!fs.existsSync(pkgPath) || !fs.existsSync(lockPath)) {
                throw new UpdateError('Remote production build is missing package.json or package-lock.json.', 'git-stage');
            }
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const appVersion = semver.valid(pkg.version);
            const expected = this.getState().incoming?.find(r => r.sha === commitSha)?.version;
            if (!appVersion || (expected && semver.valid(expected) !== appVersion)) {
                throw new UpdateError('Downloaded package does not match the selected version.', 'compatibility');
            }
            if (pkg.engines?.node && !semver.satisfies(process.version, pkg.engines.node)) {
                throw new UpdateError(`Node.js ${process.version} does not satisfy required engine range "${pkg.engines.node}".`, 'node-compatibility');
            }
            this.validateReleaseCompatibilityOrThrow(tempCloneDir, appVersion);
            // Check required compiled runtime files
            const requiredFiles = [
                'app.cjs',
                'bootstrap/supervisor.mjs',
                'ecosystem.config.cjs',
                'dist/src/server.js',
                'dist/migrations/0001_initial_schema.js',
            ];
            for (const rel of requiredFiles) {
                if (!fs.existsSync(path.join(tempCloneDir, rel))) {
                    throw new UpdateError(`Staged production release is missing required runtime file: ${rel}`, 'runtime-files');
                }
            }
            let sourceCommitSha = null;
            let buildTimestamp = null;
            const biPath = path.join(tempCloneDir, 'BUILD-INFO.json');
            if (fs.existsSync(biPath)) {
                const bi = JSON.parse(fs.readFileSync(biPath, 'utf8'));
                sourceCommitSha = bi.commitSha || null;
                buildTimestamp = bi.buildTimestampUtc || null;
            }
            // Verify release signature AND full-tree signed checksum manifest (Phase 6.6A / AUD-01)
            let signatureVerified = false;
            const sigFile = path.join(tempCloneDir, 'RELEASE-SIGNATURE.sig');
            const sigManifest = path.join(tempCloneDir, 'BUILD-INFO.json');
            const csFile = path.join(tempCloneDir, 'RELEASE-CHECKSUMS.sha256');
            const csSigFile = path.join(tempCloneDir, 'RELEASE-CHECKSUMS.sig');
            const requireSig = process.env.BH_REQUIRE_GIT_SIGNATURES === 'true';
            if (fs.existsSync(sigFile) && fs.existsSync(sigManifest)) {
                const trustedKeys = loadTrustedPublicKeys(this.opts.paths.appRoot, [], this.opts.paths.configDir);
                const sigRes = verifyManifestSignature(fs.readFileSync(sigManifest), fs.readFileSync(sigFile, 'utf8'), trustedKeys);
                if (!sigRes.valid) {
                    throw new UpdateError(sigRes.reason || 'Release signature verification failed.', 'signature-validation');
                }
                // When RELEASE-CHECKSUMS.sig is present (or strict mode enabled), cryptographically bind ALL files
                if (fs.existsSync(csSigFile) || requireSig) {
                    if (!fs.existsSync(csFile) || !fs.existsSync(csSigFile)) {
                        throw new UpdateError('Missing RELEASE-CHECKSUMS.sha256 or RELEASE-CHECKSUMS.sig; unsigned checksum manifest rejected.', 'signature-validation');
                    }
                    const csBytes = fs.readFileSync(csFile);
                    const csSigRes = verifyManifestSignature(csBytes, fs.readFileSync(csSigFile, 'utf8'), trustedKeys);
                    if (!csSigRes.valid) {
                        throw new UpdateError(csSigRes.reason || 'RELEASE-CHECKSUMS.sig verification failed.', 'signature-validation');
                    }
                    const expectedFiles = new Map();
                    for (const line of csBytes.toString('utf8').trim().split('\n')) {
                        if (!line)
                            continue;
                        const m = /^([a-f0-9]{64})\s\s(.+)$/.exec(line);
                        if (!m) {
                            throw new UpdateError(`Malformed entry in signed RELEASE-CHECKSUMS.sha256: ${line}`, 'signature-validation');
                        }
                        const rel = m[2];
                        const diskPath = path.join(tempCloneDir, rel);
                        if (!fs.existsSync(diskPath) || fs.lstatSync(diskPath).isSymbolicLink()) {
                            throw new UpdateError(`Missing or symlinked file referenced in signed manifest: ${rel}`, 'signature-validation');
                        }
                        const actualHash = crypto.createHash('sha256').update(fs.readFileSync(diskPath)).digest('hex');
                        if (actualHash !== m[1]) {
                            throw new UpdateError(`SHA-256 checksum mismatch for signed release file: ${rel}`, 'signature-validation');
                        }
                        expectedFiles.set(rel, m[1]);
                    }
                    // Reject any unexpected file not listed in the signed checksum manifest
                    const walkCheck = (dir, relPrefix) => {
                        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                            if (rel === '.git' || rel.startsWith('.git/'))
                                continue;
                            if (entry.isSymbolicLink()) {
                                throw new UpdateError(`Unexpected symlink in signed release tree: ${rel}`, 'signature-validation');
                            }
                            const full = path.join(dir, entry.name);
                            if (entry.isDirectory()) {
                                walkCheck(full, rel);
                            }
                            else if (entry.isFile()) {
                                if (rel === 'RELEASE-CHECKSUMS.sha256' || rel === 'RELEASE-CHECKSUMS.sig' || rel === 'RELEASE-SIGNATURE.sig')
                                    continue;
                                if (!expectedFiles.has(rel)) {
                                    throw new UpdateError(`Unexpected unsigned file in release tree: ${rel}`, 'signature-validation');
                                }
                            }
                        }
                    };
                    walkCheck(tempCloneDir, '');
                }
                signatureVerified = true;
            }
            else if (requireSig) {
                throw new UpdateError('Missing RELEASE-SIGNATURE.sig or BUILD-INFO.json; unsigned Git releases are rejected when signature enforcement is enabled.', 'signature-validation');
            }
            // Build unique release ID compatible with bootstrap/supervisor.mjs
            const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
            const releaseId = `${appVersion}-b${stamp}.${shortSha}`;
            const targetReleaseDir = resolveConfinedPath(this.opts.paths.releasesRoot, releaseId);
            if (fs.existsSync(targetReleaseDir)) {
                throw new ConflictError(`Release directory ${releaseId} already exists. Refusing to overwrite.`);
            }
            fs.mkdirSync(this.opts.paths.releasesRoot, { recursive: true, mode: 0o750 });
            fs.rmSync(path.join(tempCloneDir, '.git'), { recursive: true, force: true });
            createdTargetReleaseDir = targetReleaseDir;
            fs.cpSync(tempCloneDir, targetReleaseDir, { recursive: true });
            // Install production dependencies strictly inside the isolated release directory unless pre-bundled
            if (!options?.skipNpmInstall) {
                if (!fs.existsSync(path.join(targetReleaseDir, 'node_modules'))) {
                    this.saveState({ downloadProgress: 60, downloadStage: 'installing_prod_dependencies' });
                    const npmCmd = resolveNpmCommand();
                    await execFileAsync(npmCmd.cmd, [...npmCmd.prefixArgs, 'ci', '--omit=dev', '--no-audit', '--no-fund'], {
                        cwd: targetReleaseDir,
                        env: npmCmd.env,
                        timeoutMs: 180_000,
                    });
                }
                // Isolated startup preflight check
                this.saveState({ downloadProgress: 85, downloadStage: 'running_startup_preflight' });
                await execFileAsync(process.execPath, [
                    '-e',
                    `process.env.BH_APP_CJS_NO_AUTOBOOT='true'; const app = require('./app.cjs'); const r = app.startupPreflight(process.cwd()); if (!r.ok) { console.error(r.error); process.exit(1); }`,
                ], { cwd: targetReleaseDir, timeoutMs: 30_000 });
            }
            const migrationRequirements = await this.inspectPendingMigrationsReadOnly();
            const releaseNotesPath = path.join(targetReleaseDir, 'DEPLOYMENT.md');
            const releaseNotes = fs.existsSync(releaseNotesPath)
                ? fs.readFileSync(releaseNotesPath, 'utf8').slice(0, 4000)
                : `Production release ${releaseId} (commit ${shortSha})`;
            const entry = {
                releaseId,
                version: appVersion,
                productionCommitSha: commitSha,
                sourceCommitSha,
                buildTimestamp,
                downloadedAt: new Date().toISOString(),
                validationStatus: 'valid',
                signatureVerified,
                migrationRequirements,
                status: 'staged',
                releaseNotes,
            };
            this.opts.releaseManager.upsertRegistryEntry(entry);
            createdTargetReleaseDir = null;
            this.saveState({
                lastCheckAt: new Date().toISOString(),
                lastCheckStatus: 'update_available',
                lastError: null,
                downloadError: null,
                downloadErrorCode: null,
                downloadErrorDetail: null,
                failedStage: null,
                lastSuccessfulStage: 'ready_for_activation',
                lastFailedCommitSha: null,
                availableCommitSha: commitSha,
                availableVersion: appVersion,
                availableSourceCommitSha: sourceCommitSha,
                availableBuildTimestamp: buildTimestamp,
                pendingReleaseId: releaseId,
                downloadProgress: 100,
                downloadStage: 'ready_for_activation',
            });
            this.appendDeployLog('info', `Staged release ${releaseId} cleanly`, {
                commitSha,
                actor: options?.actor || 'system',
                pendingMigrations: migrationRequirements.pendingCount,
            });
            if (options?.actor) {
                await this.opts.audit.log({
                    eventType: 'release.staged',
                    actorEmail: options.actor,
                    ipAddress: 'cli-or-dashboard',
                    summary: `Downloaded and staged production release ${releaseId} (${shortSha})`,
                });
            }
            return entry;
        }
        catch (err) {
            if (createdTargetReleaseDir) {
                removeDirectorySafe(createdTargetReleaseDir, this.opts.paths.releasesRoot);
            }
            const msg = err instanceof Error ? err.message : String(err);
            const prevState = this.getState();
            const phase = prevState.downloadStage || 'download';
            const retainedProgress = typeof prevState.downloadProgress === 'number' && prevState.downloadProgress > 0 ? prevState.downloadProgress : 10;
            const stageOrder = [
                'fetching_remote_commit',
                'downloading_archive',
                'extracting_archive',
                'validating_metadata',
                'installing_prod_dependencies',
                'running_startup_preflight',
            ];
            const idx = stageOrder.indexOf(phase);
            const lastSuccessfulStage = idx > 0 ? stageOrder[idx - 1] : null;
            let errorCode = 'UPDATE_STAGING_FAILED';
            let summary = phase.replaceAll('_', ' ') + ' failed. Your current installation remains active.';
            if (/EUSAGE|lock file|package-lock\.json.*in sync/i.test(msg)) {
                errorCode = 'UPDATE_DEPENDENCY_LOCK_MISMATCH';
                summary = 'The release contains an inconsistent dependency lockfile. Your current installation remains active.';
            }
            else if (err instanceof UpdateError && err.stage === 'archive-extraction') {
                errorCode = 'UPDATE_ARCHIVE_EXTRACTION_FAILED';
                summary = `Archive extraction failed: ${msg}`;
            }
            else if (/HTTP 401|HTTP 403|Authentication|Bad credentials/i.test(msg)) {
                errorCode = 'UPDATE_GITHUB_AUTH_FAILED';
                summary = 'GitHub authentication failed. Verify your repository authorization in Update Center.';
            }
            else if (phase === 'installing_prod_dependencies') {
                errorCode = 'UPDATE_DEPENDENCY_INSTALL_FAILED';
                summary = 'Production dependency installation failed. Your current installation remains active.';
            }
            const sanitizedDetail = msg
                .replace(/(ghp|github_pat|gho|Bearer)\s*[A-Za-z0-9_=-]{8,}/gi, '[REDACTED_TOKEN]')
                .replace(/https:\/\/[^@\s]+@/gi, 'https://[REDACTED]@')
                .slice(0, 4000);
            this.saveState({
                downloadProgress: retainedProgress,
                downloadStage: 'failed',
                failedStage: phase,
                lastSuccessfulStage,
                downloadError: summary,
                downloadErrorCode: errorCode,
                downloadErrorDetail: sanitizedDetail,
                lastError: summary,
            });
            this.appendDeployLog('error', `Failed to download/stage release (${errorCode})`, { error: sanitizedDetail });
            throw err;
        }
        finally {
            fs.rmSync(tempCloneDir + '.tar.gz', { force: true });
            removeDirectorySafe(tempCloneDir, this.opts.paths.tempDir);
            releaseExclusiveLock(this.getLockPath());
        }
    }
    async activateRelease(options) {
        acquireExclusiveLock(this.getLockPath(), { scope: 'git-activate' }, 'Another deployment operation is currently active.');
        let maintenanceEnabled = false;
        let backupRecoveryFailed = false;
        try {
            const state = this.getState();
            const targetId = options.releaseId || state.pendingReleaseId;
            if (!targetId) {
                throw new UpdateError('No staged release is ready for activation. Run check/download first.', 'activate');
            }
            if (!this.opts.releaseManager.releaseExists(targetId)) {
                throw new UpdateError(`Staged release directory "${targetId}" does not exist.`, 'activate');
            }
            const regEntry = this.opts.releaseManager.getRegistryEntry(targetId);
            if (regEntry && regEntry.validationStatus !== 'valid') {
                throw new UpdateError(`Release ${targetId} failed validation and cannot be activated.`, 'activate');
            }
            this.validateReleaseCompatibilityOrThrow(targetId, regEntry?.version);
            const cfg = this.opts.configStore.get();
            if (!cfg?.installed) {
                throw new UpdateError('Cannot activate release: existing installation configuration (config/app.json) not found.', 'activate');
            }
            if (!this.opts.maintenance?.isActive()) {
                this.opts.maintenance?.enable(`Activating BasketHunt CMS release ${targetId}`, targetId);
                maintenanceEnabled = true;
            }
            const db = this.opts.getDb();
            let backupId = null;
            let migrationsAttempted = false;
            const prevConfigVersion = cfg.version;
            const prevPointer = this.opts.releaseManager.getPointer();
            let switchedPointer = false;
            let configUpdated = false;
            const recoverActivation = async (cause) => {
                const errors = [cause instanceof Error ? cause.message : String(cause)];
                if (switchedPointer && prevPointer?.activeVersion) {
                    try {
                        this.opts.releaseManager.switchReleaseAtomic(prevPointer.activeVersion, options.actor, 'Automatic recovery after activation failure', {
                            productionCommitSha: prevPointer.productionCommitSha,
                            sourceCommitSha: prevPointer.sourceCommitSha,
                        });
                    }
                    catch (ptrErr) {
                        const msg = `Release pointer recovery failed: ${ptrErr instanceof Error ? ptrErr.message : String(ptrErr)}`;
                        errors.push(msg);
                        this.appendDeployLog('error', msg, { targetId, prevVersion: prevPointer.activeVersion });
                    }
                }
                if (configUpdated) {
                    try {
                        this.opts.configStore.update({ version: prevConfigVersion });
                    }
                    catch (cfgErr) {
                        const msg = `Config version recovery failed: ${cfgErr instanceof Error ? cfgErr.message : String(cfgErr)}`;
                        errors.push(msg);
                        this.appendDeployLog('error', msg, { targetId, prevConfigVersion });
                    }
                }
                if (migrationsAttempted && backupId) {
                    try {
                        await this.opts.backupService.restoreBackup(backupId, {
                            restoreConfig: true,
                            preserveSessions: true,
                        });
                        this.opts.configStore.load();
                    }
                    catch (restoreErr) {
                        backupRecoveryFailed = true;
                        const msg = `Automatic DB backup recovery FAILED (backupId=${backupId}): ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
                        errors.push(msg);
                        this.appendDeployLog('error', msg, { backupId, targetId });
                        // Keep CMS safely blocked in maintenance mode when DB recovery fails.
                        this.opts.maintenance?.enable(`CRITICAL: Automatic database backup recovery failed (backupId=${backupId}). Manual intervention required.`, `recovery-failed-${targetId}`);
                    }
                }
                throw new UpdateError(errors.join(' | '), 'activate-recovery');
            };
            if (db) {
                const ping = await db.ping();
                if (!ping.ok) {
                    throw new UpdateError('Database connectivity check failed before activation.', 'activate');
                }
                const backup = await this.opts.backupService.createBackup({
                    version: cfg.version,
                    triggerType: 'pre-update',
                    createdBy: options.actor,
                });
                backupId = backup.backup_id;
                const migEngine = new MigrationEngine(db, this.opts.paths.updateStateDir);
                const pending = await migEngine.inspectPending(ALL_CMS_MIGRATIONS);
                const risky = pending.filter((p) => p.requiresApproval);
                if (risky.length > 0 && !options.approveRiskyMigrations) {
                    throw new UpdateError(`Activation blocked: ${risky.length} risky migration(s) require explicit administrative approval (${risky.map((r) => r.id).join(', ')}).`, 'migration-approval');
                }
                if (pending.length > 0) {
                    migrationsAttempted = true;
                    try {
                        await migEngine.runUp(ALL_CMS_MIGRATIONS, { allowRisky: Boolean(options.approveRiskyMigrations) });
                    }
                    catch (migErr) {
                        await recoverActivation(migErr);
                    }
                }
            }
            let pointer;
            try {
                pointer = this.opts.releaseManager.switchReleaseAtomic(targetId, options.actor, undefined, {
                    productionCommitSha: regEntry?.productionCommitSha,
                    sourceCommitSha: regEntry?.sourceCommitSha,
                });
                switchedPointer = true;
                // Keep configStore and installations version synchronized with activated release (UPD-04).
                // Do NOT silently swallow synchronization errors.
                const targetVersion = regEntry?.version || targetId;
                this.opts.configStore.update({ version: targetVersion });
                configUpdated = true;
                if (db) {
                    await db.query(`UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`, [
                        targetVersion,
                        new Date().toISOString(),
                    ]);
                }
            }
            catch (err) {
                await recoverActivation(err);
            }
            // Sync standalone maintenance template to root dist/ so existing root supervisors serve the updated branded 503 page
            try {
                const relMaint = path.join(this.opts.paths.releasesRoot, targetId, 'dist', 'views', 'errors', 'maintenance.njk');
                const rootMaint = path.join(this.opts.paths.appRoot, 'dist', 'views', 'errors', 'maintenance.njk');
                if (fs.existsSync(relMaint) && path.resolve(relMaint) !== path.resolve(rootMaint)) {
                    fs.mkdirSync(path.dirname(rootMaint), { recursive: true });
                    fs.copyFileSync(relMaint, rootMaint);
                }
            }
            catch {
                // Non-fatal: active release still serves its own maintenance.njk
            }
            this.saveState({
                currentCommitSha: regEntry?.productionCommitSha || state.currentCommitSha,
                pendingReleaseId: null,
                lastCheckStatus: 'up_to_date',
                incoming: [], availableCommitSha: null, availableVersion: null, downloadError: null,
                downloadStage: 'activated',
            });
            this.cancelSchedule(options.actor);
            this.appendDeployLog('info', `Activated release ${targetId}`, {
                actor: options.actor,
                backupId,
            });
            await this.opts.audit.log({
                eventType: 'release.activated',
                actorEmail: options.actor,
                ipAddress: 'cli-or-dashboard',
                summary: `Activated production release ${targetId} (backup=${backupId || 'none'})`,
            });
            if (maintenanceEnabled && options.skipRestart) {
                this.opts.maintenance?.disable();
            }
            else if (!options.skipRestart) {
                // Persist maintenance-clear intent so the newly booted process exits maintenance once healthy (UPD-01).
                try {
                    atomicWriteJson(path.join(this.opts.paths.updateStateDir, 'pending-maintenance-clear.json'), { jobId: targetId, targetId, action: 'activate', activatedAt: new Date().toISOString() }, 0o640);
                }
                catch {
                    // Non-fatal fallback
                }
                this.opts.releaseManager.requestApplicationReload(`Activated release ${targetId}`);
            }
            return { pointer, backupId };
        }
        catch (err) {
            if (maintenanceEnabled && !backupRecoveryFailed) {
                this.opts.maintenance?.disable();
            }
            throw err;
        }
        finally {
            releaseExclusiveLock(this.getLockPath());
        }
    }
    async rollbackRelease(options) {
        acquireExclusiveLock(this.getLockPath(), { scope: 'git-rollback' }, 'Another deployment operation is currently active.');
        let maintenanceEnabled = false;
        let backupRecoveryFailed = false;
        try {
            const targetId = options.targetReleaseId || this.opts.releaseManager.getPreviousVersion();
            if (!targetId) {
                throw new UpdateError('No previous release is available for rollback.', 'rollback');
            }
            if (!this.opts.releaseManager.releaseExists(targetId)) {
                throw new UpdateError(`Target rollback release "${targetId}" is missing from releases/.`, 'rollback');
            }
            const prevPointer = this.opts.releaseManager.getPointer();
            const prevConfigVersion = this.opts.configStore.get()?.version || null;
            this.opts.maintenance?.enable(`Rolling back BasketHunt CMS to ${targetId}`, targetId);
            maintenanceEnabled = true;
            const regEntry = this.opts.releaseManager.getRegistryEntry(targetId);
            const targetVersion = regEntry?.version || targetId;
            let pointer;
            let switched = false;
            let configUpdated = false;
            try {
                pointer = this.opts.releaseManager.switchReleaseAtomic(targetId, options.actor, options.reason || `Manual rollback to ${targetId}`, {
                    productionCommitSha: regEntry?.productionCommitSha,
                    sourceCommitSha: regEntry?.sourceCommitSha,
                });
                switched = true;
                // Synchronize configStore & installations.version with rolled-back release (preserve migration history & user data)
                this.opts.configStore.update({ version: targetVersion });
                configUpdated = true;
                const db = this.opts.getDb();
                if (db) {
                    await db.query(`UPDATE ${db.table('installations')} SET version = ?, updated_at = ?`, [
                        targetVersion,
                        new Date().toISOString(),
                    ]);
                }
            }
            catch (syncErr) {
                if (switched && prevPointer?.activeVersion) {
                    this.opts.releaseManager.switchReleaseAtomic(prevPointer.activeVersion, options.actor, 'Automatic recovery after rollback version sync failure', {
                        productionCommitSha: prevPointer.productionCommitSha,
                        sourceCommitSha: prevPointer.sourceCommitSha,
                    });
                }
                if (configUpdated && prevConfigVersion) {
                    this.opts.configStore.update({ version: prevConfigVersion });
                }
                throw syncErr;
            }
            this.saveState({
                currentCommitSha: regEntry?.productionCommitSha || null,
                downloadStage: 'rolled_back',
            });
            this.appendDeployLog('warn', `Rolled back active release to ${targetId}`, {
                actor: options.actor,
                reason: options.reason || 'manual',
            });
            await this.opts.audit.log({
                eventType: 'release.rolled_back',
                actorEmail: options.actor,
                ipAddress: 'cli-or-dashboard',
                summary: `Rolled back active release to ${targetId} (Note: database schema migrations are preserved)`,
            });
            if (options.skipRestart) {
                this.opts.maintenance?.disable();
            }
            else {
                // Persist maintenance-clear intent so the rolled-back process exits maintenance once healthy (UPD-01).
                try {
                    atomicWriteJson(path.join(this.opts.paths.updateStateDir, 'pending-maintenance-clear.json'), { jobId: targetId, targetId, action: 'rollback', activatedAt: new Date().toISOString() }, 0o640);
                }
                catch {
                    // Non-fatal fallback
                }
                this.opts.releaseManager.requestApplicationReload(`Rollback to ${targetId}`);
            }
            return pointer;
        }
        catch (err) {
            if (maintenanceEnabled) {
                this.opts.maintenance?.disable();
            }
            throw err;
        }
        finally {
            releaseExclusiveLock(this.getLockPath());
        }
    }
}
