import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { AppContext } from '../core/app-context.js';

export type SmtpSecurityMode = 'starttls' | 'tls' | 'plain';
export type CentralEmailProvider = 'amazon_ses' | 'central_smtp';

export interface LocalSmtpConfig {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  passwordSecretId: string | null;
  fromName: string;
  fromEmail: string;
  verifiedAt: string | null;
}

export interface CentralEmailConfig {
  provider: CentralEmailProvider;
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  passwordSecretId: string | null;
  sesRegion: string;
  sesAccessKeySecretId: string | null;
  sesSecretKeySecretId: string | null;
  sesEndpointOverride: string;
  fromName: string;
  fromEmail: string;
  verifiedAt: string | null;
}

export interface EmailChannelState {
  activeProvider: 'local' | 'central';
  status: string;
  lastTestAt: string | null;
  lastTestResult: string | null;
  local: LocalSmtpConfig;
  central: CentralEmailConfig;
  hasLocalPassword: boolean;
  hasCentralPassword: boolean;
  hasSesKeys: boolean;
}

function defaultEmailConfig(): { local: LocalSmtpConfig; central: CentralEmailConfig } {
  return {
    local: {
      host: '',
      port: 587,
      security: 'starttls',
      username: '',
      passwordSecretId: null,
      fromName: 'BasketHunt CMS',
      fromEmail: '',
      verifiedAt: null,
    },
    central: {
      provider: 'amazon_ses',
      host: '',
      port: 587,
      security: 'starttls',
      username: '',
      passwordSecretId: null,
      sesRegion: 'us-east-1',
      sesAccessKeySecretId: null,
      sesSecretKeySecretId: null,
      sesEndpointOverride: '',
      fromName: 'BasketHunt Central Mail',
      fromEmail: '',
      verifiedAt: null,
    },
  };
}

function parseEmailConfigJson(raw: string | null | undefined): { local: LocalSmtpConfig; central: CentralEmailConfig } {
  const def = defaultEmailConfig();
  if (!raw) return def;
  try {
    const parsed = JSON.parse(raw) as Partial<{ local: Partial<LocalSmtpConfig>; central: Partial<CentralEmailConfig> }>;
    return {
      local: { ...def.local, ...(parsed.local || {}) },
      central: { ...def.central, ...(parsed.central || {}) },
    };
  } catch {
    return def;
  }
}

export async function getEmailChannelState(ctx: AppContext): Promise<EmailChannelState> {
  const db = ctx.dbManager.get();
  const res = await db.query<{
    active_provider: string;
    status: string;
    config_json: string | null;
    last_test_at: string | null;
    last_test_result: string | null;
  }>(
    `SELECT active_provider, status, config_json, last_test_at, last_test_result
       FROM ${db.table('comm_channels')}
      WHERE channel_key = 'email'
      LIMIT 1`
  );
  const row = res.rows[0];
  const cfg = parseEmailConfigJson(row?.config_json);
  return {
    activeProvider: row?.active_provider === 'central' ? 'central' : 'local',
    status: row?.status || 'local_active',
    lastTestAt: row?.last_test_at || null,
    lastTestResult: row?.last_test_result || null,
    local: cfg.local,
    central: cfg.central,
    hasLocalPassword: Boolean(cfg.local.passwordSecretId),
    hasCentralPassword: Boolean(cfg.central.passwordSecretId),
    hasSesKeys: Boolean(cfg.central.sesAccessKeySecretId && cfg.central.sesSecretKeySecretId),
  };
}

function assertValidHostOrEndpoint(host: string): void {
  const h = host.trim().toLowerCase();
  if (!h) throw new Error('SMTP host is required.');
  if (h === '169.254.169.254' || h === 'metadata.google.internal') {
    throw new Error('Metadata IP/host is not permitted.');
  }
}

class SmtpLineReader {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private lines: string[] = [];
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.bindSocket(socket);
  }

  public attachSocket(newSocket: net.Socket | tls.TLSSocket): void {
    this.socket.removeAllListeners('data');
    this.socket.removeAllListeners('error');
    this.socket.removeAllListeners('close');
    this.socket = newSocket;
    this.buffer = '';
    this.bindSocket(newSocket);
  }

  private bindSocket(sock: net.Socket | tls.TLSSocket): void {
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        const w = this.waiters.shift();
        if (w) w.resolve(line);
        else this.lines.push(line);
      }
    });
    sock.on('error', (err) => {
      this.closedError = err instanceof Error ? err : new Error(String(err));
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(this.closedError);
      }
    });
    sock.on('close', () => {
      if (!this.closedError) this.closedError = new Error('SMTP connection closed unexpectedly.');
      while (this.waiters.length > 0) {
        this.waiters.shift()!.reject(this.closedError);
      }
    });
  }

  private nextLine(timeoutMs = 10_000): Promise<string> {
    if (this.lines.length > 0) return Promise.resolve(this.lines.shift()!);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.resolve === wrappedResolve);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new Error('SMTP server response timed out.'));
      }, timeoutMs);
      const wrappedResolve = (line: string) => {
        clearTimeout(timer);
        resolve(line);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      this.waiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  public async readResponse(expectedCodes: number[]): Promise<{ code: number; lines: string[] }> {
    const collected: string[] = [];
    let code = 0;
    while (true) {
      const line = await this.nextLine();
      collected.push(line);
      const m = /^(\d{3})([ -])/.exec(line);
      if (!m) {
        throw new Error(`Unexpected SMTP reply: ${line}`);
      }
      code = Number(m[1]);
      if (m[2] === ' ') break;
    }
    if (!expectedCodes.includes(code)) {
      throw new Error(`SMTP error ${code}: ${collected.join(' | ')}`);
    }
    return { code, lines: collected };
  }

  public sendLine(cmd: string): void {
    this.socket.write(`${cmd}\r\n`);
  }
}

async function openAuthenticatedSmtp(params: {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  password: string;
}): Promise<{ socket: net.Socket | tls.TLSSocket; reader: SmtpLineReader }> {
  assertValidHostOrEndpoint(params.host);
  const rejectUnauthorized = process.env.BH_ALLOW_SELF_SIGNED_SMTP !== 'true';

  const rawSock: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SMTP TCP/TLS connection timed out.')), 10_000);
    if (params.security === 'tls') {
      const s = tls.connect(
        { host: params.host, port: params.port, servername: params.host, rejectUnauthorized },
        () => {
          clearTimeout(timer);
          resolve(s);
        }
      );
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    } else {
      const s = net.connect({ host: params.host, port: params.port }, () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    }
  });

  let currentSocket: net.Socket | tls.TLSSocket = rawSock;
  const reader = new SmtpLineReader(currentSocket);

  await reader.readResponse([220]);
  reader.sendLine('EHLO baskethunt.local');
  const ehloRes = await reader.readResponse([250]);

  if (params.security === 'starttls') {
    const supportsStartTls = ehloRes.lines.some((l) => l.toUpperCase().includes('STARTTLS'));
    if (!supportsStartTls) {
      currentSocket.destroy();
      throw new Error('SMTP server does not advertise STARTTLS.');
    }
    reader.sendLine('STARTTLS');
    await reader.readResponse([220]);
    const upgraded: tls.TLSSocket = await new Promise((resolve, reject) => {
      const s = tls.connect(
        { socket: currentSocket as net.Socket, servername: params.host, rejectUnauthorized },
        () => resolve(s)
      );
      s.once('error', reject);
    });
    currentSocket = upgraded;
    reader.attachSocket(upgraded);
    reader.sendLine('EHLO baskethunt.local');
    await reader.readResponse([250]);
  }

  if (params.username) {
    const caps = ehloRes.lines.join('\n').toUpperCase();
    if (caps.includes('AUTH') && caps.includes('PLAIN')) {
      const authToken = Buffer.from(`\u0000${params.username}\u0000${params.password}`, 'utf8').toString('base64');
      reader.sendLine(`AUTH PLAIN ${authToken}`);
      await reader.readResponse([235]);
    } else {
      reader.sendLine('AUTH LOGIN');
      await reader.readResponse([334]);
      reader.sendLine(Buffer.from(params.username, 'utf8').toString('base64'));
      await reader.readResponse([334]);
      reader.sendLine(Buffer.from(params.password, 'utf8').toString('base64'));
      await reader.readResponse([235]);
    }
  }

  return { socket: currentSocket, reader };
}

export async function verifySmtpConnection(params: {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  password: string;
}): Promise<void> {
  const { socket, reader } = await openAuthenticatedSmtp(params);
  try {
    reader.sendLine('QUIT');
    await reader.readResponse([221]).catch(() => undefined);
  } finally {
    socket.destroy();
  }
}

export async function sendSmtpEmail(params: {
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  password: string;
  fromName: string;
  fromEmail: string;
  to: string;
  subject: string;
  textBody: string;
}): Promise<{ messageId: string }> {
  const { socket, reader } = await openAuthenticatedSmtp(params);
  try {
    const msgId = `<bh-${crypto.randomBytes(8).toString('hex')}@${params.fromEmail.split('@')[1] || 'baskethunt.local'}>`;
    reader.sendLine(`MAIL FROM:<${params.fromEmail}>`);
    await reader.readResponse([250]);
    reader.sendLine(`RCPT TO:<${params.to}>`);
    await reader.readResponse([250, 251]);
    reader.sendLine('DATA');
    await reader.readResponse([354]);

    const safeFromName = params.fromName.replace(/[\r\n"]/g, '');
    const safeSubject = params.subject.replace(/[\r\n]/g, ' ');
    const safeBody = params.textBody
      .replace(/\r?\n/g, '\r\n')
      .replace(/^\./gm, '..');

    const rawMime = [
      `From: "${safeFromName}" <${params.fromEmail}>`,
      `To: <${params.to}>`,
      `Subject: ${safeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      safeBody,
      '.',
    ].join('\r\n');

    socket.write(`${rawMime}\r\n`);
    await reader.readResponse([250]);
    reader.sendLine('QUIT');
    await reader.readResponse([221]).catch(() => undefined);
    return { messageId: msgId };
  } finally {
    socket.destroy();
  }
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

async function signedSesFetch(params: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpointOverride?: string;
  method: 'GET' | 'POST';
  path: string;
  bodyObj?: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; rawText: string }> {
  const endpointRaw = params.endpointOverride?.trim()
    ? params.endpointOverride.trim()
    : `https://email.${params.region}.amazonaws.com`;
  const url = new URL(endpointRaw);
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (!(process.env.BH_ALLOW_LOCAL_SES_TEST === 'true' && isLoopback)) {
    if (url.protocol !== 'https:') throw new Error('Amazon SES endpoint must use https://.');
    assertValidHostOrEndpoint(url.hostname);
  }
  url.pathname = params.path;

  const bodyStr = params.bodyObj ? JSON.stringify(params.bodyObj) : '';
  const payloadHash = crypto.createHash('sha256').update(bodyStr, 'utf8').digest('hex');
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (params.bodyObj) headers['content-type'] = 'application/json';

  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    params.method,
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${params.region}/ses/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, 'ses');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url.toString(), {
      method: params.method,
      headers: {
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        ...(params.bodyObj ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      body: params.bodyObj ? bodyStr : undefined,
      signal: controller.signal,
    });
    const rawText = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      // ignore non-json
    }
    return { ok: res.ok, status: res.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

export async function saveEmailChannelConfig(
  ctx: AppContext,
  input: {
    target: 'local' | 'central';
    provider?: string;
    host?: string;
    port?: number;
    security?: string;
    username?: string;
    password?: string;
    fromName?: string;
    fromEmail?: string;
    sesRegion?: string;
    sesAccessKeyId?: string;
    sesSecretAccessKey?: string;
    sesEndpointOverride?: string;
  },
  actorEmail: string
): Promise<EmailChannelState> {
  const existing = await getEmailChannelState(ctx);
  const now = new Date().toISOString();
  const db = ctx.dbManager.get();

  const nextLocal = { ...existing.local };
  const nextCentral = { ...existing.central };
  let summaryText = '';

  const secMode: SmtpSecurityMode =
    input.security === 'tls' || input.security === 'plain' ? input.security : 'starttls';

  if (input.target === 'local') {
    const host = String(input.host || '').trim();
    assertValidHostOrEndpoint(host);
    const fromEmail = String(input.fromEmail || '').trim();
    if (!fromEmail || !fromEmail.includes('@')) {
      throw new Error('Provide a valid From Email address for Local SMTP.');
    }
    let passwordSecretId = nextLocal.passwordSecretId;
    if (String(input.password || '').trim()) {
      passwordSecretId = await ctx.vault.store({
        name: 'comm_local_smtp_password',
        value: String(input.password).trim(),
        scope: 'module:communication',
        providerTag: 'local_smtp',
        actorEmail,
      });
    }
    nextLocal.host = host;
    nextLocal.port = Math.min(65535, Math.max(1, Number(input.port || 587)));
    nextLocal.security = secMode;
    nextLocal.username = String(input.username || '').trim();
    nextLocal.passwordSecretId = passwordSecretId;
    nextLocal.fromName = String(input.fromName || 'BasketHunt CMS').trim();
    nextLocal.fromEmail = fromEmail;
    nextLocal.verifiedAt = null;
    summaryText = `Saved Local SMTP relay ${host}:${nextLocal.port}`;
  } else {
    const provider: CentralEmailProvider = input.provider === 'central_smtp' ? 'central_smtp' : 'amazon_ses';
    const fromEmail = String(input.fromEmail || '').trim();
    if (!fromEmail || !fromEmail.includes('@')) {
      throw new Error('Provide a valid From Email address for Central Email.');
    }
    nextCentral.provider = provider;
    nextCentral.fromName = String(input.fromName || 'BasketHunt Central Mail').trim();
    nextCentral.fromEmail = fromEmail;
    nextCentral.verifiedAt = null;

    if (provider === 'amazon_ses') {
      nextCentral.sesRegion = String(input.sesRegion || 'us-east-1').trim() || 'us-east-1';
      nextCentral.sesEndpointOverride = String(input.sesEndpointOverride || '').trim();
      if (String(input.sesAccessKeyId || '').trim()) {
        nextCentral.sesAccessKeySecretId = await ctx.vault.store({
          name: 'comm_central_ses_access_key',
          value: String(input.sesAccessKeyId).trim(),
          scope: 'module:communication',
          providerTag: 'amazon_ses',
          actorEmail,
        });
      }
      if (String(input.sesSecretAccessKey || '').trim()) {
        nextCentral.sesSecretKeySecretId = await ctx.vault.store({
          name: 'comm_central_ses_secret_key',
          value: String(input.sesSecretAccessKey).trim(),
          scope: 'module:communication',
          providerTag: 'amazon_ses',
          actorEmail,
        });
      }
      if (!nextCentral.sesAccessKeySecretId || !nextCentral.sesSecretKeySecretId) {
        throw new Error('Amazon SES Access Key ID and Secret Access Key are required.');
      }
      summaryText = `Saved Central Amazon SES (${nextCentral.sesRegion})`;
    } else {
      const host = String(input.host || '').trim();
      assertValidHostOrEndpoint(host);
      nextCentral.host = host;
      nextCentral.port = Math.min(65535, Math.max(1, Number(input.port || 587)));
      nextCentral.security = secMode;
      nextCentral.username = String(input.username || '').trim();
      if (String(input.password || '').trim()) {
        nextCentral.passwordSecretId = await ctx.vault.store({
          name: 'comm_central_smtp_password',
          value: String(input.password).trim(),
          scope: 'module:communication',
          providerTag: 'central_smtp',
          actorEmail,
        });
      }
      summaryText = `Saved Central SMTP relay ${host}:${nextCentral.port}`;
    }
  }

  await db.query(
    `UPDATE ${db.table('comm_channels')}
        SET central_provider = ?,
            config_json = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE channel_key = 'email'`,
    [
      nextCentral.provider === 'amazon_ses' ? 'Amazon SES' : nextCentral.host || 'Central SMTP',
      JSON.stringify({ local: nextLocal, central: nextCentral }),
      `${summaryText}. Run Live Connection Test to verify.`,
      now,
    ]
  );

  await ctx.audit.log({
    eventType: `module.communication.email.configure_${input.target}`,
    actorEmail,
    summary: summaryText,
  });
  return getEmailChannelState(ctx);
}

export async function testEmailChannelConnection(
  ctx: AppContext,
  target: 'local' | 'central',
  actorEmail: string
): Promise<string> {
  const state = await getEmailChannelState(ctx);
  const now = new Date().toISOString();
  const db = ctx.dbManager.get();

  let resultMessage = '';
  if (target === 'local') {
    if (!state.local.host) throw new Error('Save Local SMTP host settings before testing.');
    const password = state.local.passwordSecretId
      ? (await ctx.vault.getPlaintextForService(state.local.passwordSecretId)) || ''
      : '';
    await verifySmtpConnection({
      host: state.local.host,
      port: state.local.port,
      security: state.local.security,
      username: state.local.username,
      password,
    });
    state.local.verifiedAt = now;
    resultMessage = `Local SMTP verified (${state.local.host}:${state.local.port} via ${state.local.security}).`;
  } else if (state.central.provider === 'amazon_ses') {
    if (!state.central.sesAccessKeySecretId || !state.central.sesSecretKeySecretId) {
      throw new Error('Save Amazon SES credentials before testing.');
    }
    const [ak, sk] = await Promise.all([
      ctx.vault.getPlaintextForService(state.central.sesAccessKeySecretId),
      ctx.vault.getPlaintextForService(state.central.sesSecretKeySecretId),
    ]);
    if (!ak || !sk) throw new Error('Amazon SES credentials missing from Secrets Vault.');
    const res = await signedSesFetch({
      region: state.central.sesRegion,
      accessKeyId: ak,
      secretAccessKey: sk,
      endpointOverride: state.central.sesEndpointOverride,
      method: 'GET',
      path: '/v2/email/account',
    });
    if (!res.ok) {
      throw new Error(`Amazon SES account probe failed (HTTP ${res.status}): ${res.rawText.slice(0, 200)}`);
    }
    state.central.verifiedAt = now;
    resultMessage = `Central Amazon SES (${state.central.sesRegion}) verified.`;
  } else {
    if (!state.central.host) throw new Error('Save Central SMTP settings before testing.');
    const password = state.central.passwordSecretId
      ? (await ctx.vault.getPlaintextForService(state.central.passwordSecretId)) || ''
      : '';
    await verifySmtpConnection({
      host: state.central.host,
      port: state.central.port,
      security: state.central.security,
      username: state.central.username,
      password,
    });
    state.central.verifiedAt = now;
    resultMessage = `Central SMTP verified (${state.central.host}:${state.central.port}).`;
  }

  await db.query(
    `UPDATE ${db.table('comm_channels')}
        SET config_json = ?,
            status = ?,
            last_test_at = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE channel_key = 'email'`,
    [
      JSON.stringify({ local: state.local, central: state.central }),
      target === 'central' ? 'verified' : state.status,
      now,
      resultMessage,
      now,
    ]
  );
  await ctx.audit.log({
    eventType: `module.communication.email.test_${target}`,
    actorEmail,
    summary: resultMessage,
  });

  return resultMessage;
}

export async function activateEmailChannelMode(
  ctx: AppContext,
  mode: 'local' | 'central',
  actorEmail: string
): Promise<void> {
  const state = await getEmailChannelState(ctx);
  if (mode === 'local' && !state.local.verifiedAt) {
    throw new Error('Test and verify Local SMTP before activating Local email delivery.');
  }
  if (mode === 'central' && !state.central.verifiedAt) {
    throw new Error('Test and verify Central Email (Amazon SES or Central SMTP) before activating.');
  }
  const db = ctx.dbManager.get();
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('comm_channels')}
        SET active_provider = ?,
            status = ?,
            updated_at = ?
      WHERE channel_key = 'email'`,
    [mode, mode === 'central' ? 'verified' : 'local_active', now]
  );
  await ctx.audit.log({
    eventType: 'module.communication.email.activate',
    actorEmail,
    summary: `Switched Email channel active provider to ${mode}`,
  });
}

export async function dispatchRealEmail(
  ctx: AppContext,
  params: { to: string; subject: string; body: string }
): Promise<{ ok: boolean; providerUsed: string; externalId?: string; error?: string }> {
  const state = await getEmailChannelState(ctx);
  if (state.activeProvider === 'central' && state.central.verifiedAt) {
    if (state.central.provider === 'amazon_ses') {
      try {
        const ak = state.central.sesAccessKeySecretId
          ? await ctx.vault.getPlaintextForService(state.central.sesAccessKeySecretId)
          : null;
        const sk = state.central.sesSecretKeySecretId
          ? await ctx.vault.getPlaintextForService(state.central.sesSecretKeySecretId)
          : null;
        if (!ak || !sk) {
          return { ok: false, providerUsed: 'central:amazon_ses', error: 'Amazon SES credentials missing.' };
        }
        const res = await signedSesFetch({
          region: state.central.sesRegion,
          accessKeyId: ak,
          secretAccessKey: sk,
          endpointOverride: state.central.sesEndpointOverride,
          method: 'POST',
          path: '/v2/email/outbound-emails',
          bodyObj: {
            FromEmailAddress: `${state.central.fromName} <${state.central.fromEmail}>`,
            Destination: { ToAddresses: [params.to] },
            Content: {
              Simple: {
                Subject: { Data: params.subject, Charset: 'UTF-8' },
                Body: { Text: { Data: params.body, Charset: 'UTF-8' } },
              },
            },
          },
        });
        if (!res.ok) {
          return {
            ok: false,
            providerUsed: 'central:amazon_ses',
            error: `SES HTTP ${res.status}: ${res.rawText.slice(0, 180)}`,
          };
        }
        return {
          ok: true,
          providerUsed: 'central:amazon_ses',
          externalId: String(res.data.MessageId || ''),
        };
      } catch (err) {
        return {
          ok: false,
          providerUsed: 'central:amazon_ses',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // Central SMTP
    try {
      const password = state.central.passwordSecretId
        ? (await ctx.vault.getPlaintextForService(state.central.passwordSecretId)) || ''
        : '';
      const sent = await sendSmtpEmail({
        host: state.central.host,
        port: state.central.port,
        security: state.central.security,
        username: state.central.username,
        password,
        fromName: state.central.fromName,
        fromEmail: state.central.fromEmail,
        to: params.to,
        subject: params.subject,
        textBody: params.body,
      });
      return { ok: true, providerUsed: 'central:smtp', externalId: sent.messageId };
    } catch (err) {
      return {
        ok: false,
        providerUsed: 'central:smtp',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Local SMTP
  if (!state.local.host || !state.local.fromEmail) {
    return {
      ok: false,
      providerUsed: 'local:unconfigured',
      error: 'Local SMTP is not configured. Save and test SMTP settings in the Email card above.',
    };
  }
  try {
    const password = state.local.passwordSecretId
      ? (await ctx.vault.getPlaintextForService(state.local.passwordSecretId)) || ''
      : '';
    const sent = await sendSmtpEmail({
      host: state.local.host,
      port: state.local.port,
      security: state.local.security,
      username: state.local.username,
      password,
      fromName: state.local.fromName,
      fromEmail: state.local.fromEmail,
      to: params.to,
      subject: params.subject,
      textBody: params.body,
    });
    return { ok: true, providerUsed: 'local:smtp', externalId: sent.messageId };
  } catch (err) {
    return {
      ok: false,
      providerUsed: 'local:smtp',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
