import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { AppContext } from '../core/app-context.js';

export type SmtpSecurityMode = 'starttls' | 'tls' | 'plain';
export type LocalDeliveryEngine = 'smtp' | 'amazon_ses';
export type CentralEmailProvider = 'amazon_ses' | 'central_smtp';

export const AWS_SES_REGIONS: Array<{ code: string; label: string }> = [
  { code: 'ap-south-1', label: 'ap-south-1 — Asia Pacific (Mumbai)' },
  { code: 'ap-south-2', label: 'ap-south-2 — Asia Pacific (Hyderabad)' },
  { code: 'us-east-1', label: 'us-east-1 — US East (N. Virginia)' },
  { code: 'us-east-2', label: 'us-east-2 — US East (Ohio)' },
  { code: 'us-west-1', label: 'us-west-1 — US West (N. California)' },
  { code: 'us-west-2', label: 'us-west-2 — US West (Oregon)' },
  { code: 'eu-west-1', label: 'eu-west-1 — Europe (Ireland)' },
  { code: 'eu-west-2', label: 'eu-west-2 — Europe (London)' },
  { code: 'eu-central-1', label: 'eu-central-1 — Europe (Frankfurt)' },
  { code: 'ap-southeast-1', label: 'ap-southeast-1 — Asia Pacific (Singapore)' },
  { code: 'ap-southeast-2', label: 'ap-southeast-2 — Asia Pacific (Sydney)' },
  { code: 'ap-northeast-1', label: 'ap-northeast-1 — Asia Pacific (Tokyo)' },
  { code: 'me-south-1', label: 'me-south-1 — Middle East (Bahrain)' },
  { code: 'ca-central-1', label: 'ca-central-1 — Canada (Central)' },
  { code: 'sa-east-1', label: 'sa-east-1 — South America (São Paulo)' },
];

export interface LocalSmtpConfig {
  deliveryEngine: LocalDeliveryEngine;
  host: string;
  port: number;
  security: SmtpSecurityMode;
  username: string;
  passwordSecretId: string | null;
  sesRegion: string;
  sesAccessKeySecretId: string | null;
  sesSecretKeySecretId: string | null;
  sesConfigurationSet: string;
  sesEndpointOverride: string;
  fromName: string;
  fromEmail: string;
  replyTo: string;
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
  sesConfigurationSet: string;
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
  hasLocalSesKeys: boolean;
  hasCentralPassword: boolean;
  hasSesKeys: boolean;
}

export interface SubChannelConfig {
  providerLabel: string;
  endpointUrl: string;
  senderId: string;
  apiKeySecretId: string | null;
  centralProviderUrl: string;
  verifiedAt: string | null;
}

function defaultEmailConfig(): { local: LocalSmtpConfig; central: CentralEmailConfig } {
  return {
    local: {
      deliveryEngine: 'smtp',
      host: '',
      port: 587,
      security: 'starttls',
      username: '',
      passwordSecretId: null,
      sesRegion: 'ap-south-1',
      sesAccessKeySecretId: null,
      sesSecretKeySecretId: null,
      sesConfigurationSet: '',
      sesEndpointOverride: '',
      fromName: 'BasketHunt CMS',
      fromEmail: '',
      replyTo: '',
      verifiedAt: null,
    },
    central: {
      provider: 'amazon_ses',
      host: '',
      port: 587,
      security: 'starttls',
      username: '',
      passwordSecretId: null,
      sesRegion: 'ap-south-1',
      sesAccessKeySecretId: null,
      sesSecretKeySecretId: null,
      sesConfigurationSet: '',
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
      local: {
        ...def.local,
        ...(parsed.local || {}),
        deliveryEngine: parsed.local?.deliveryEngine === 'amazon_ses' ? 'amazon_ses' : 'smtp',
      },
      central: {
        ...def.central,
        ...(parsed.central || {}),
      },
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
    hasLocalSesKeys: Boolean(cfg.local.sesAccessKeySecretId && cfg.local.sesSecretKeySecretId),
    hasCentralPassword: Boolean(cfg.central.passwordSecretId),
    hasSesKeys: Boolean(cfg.central.sesAccessKeySecretId && cfg.central.sesSecretKeySecretId),
  };
}

function assertValidHostOrEndpoint(host: string): void {
  const h = host.trim().toLowerCase();
  if (!h) throw new Error('Host is required.');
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
  replyTo?: string;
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

    const headers = [
      `From: "${safeFromName}" <${params.fromEmail}>`,
      `To: <${params.to}>`,
      ...(params.replyTo ? [`Reply-To: <${params.replyTo.replace(/[\r\n<>]/g, '')}>`] : []),
      `Subject: ${safeSubject}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      safeBody,
      '.',
    ];

    socket.write(`${headers.join('\r\n')}\r\n`);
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

export async function signedSesFetch(params: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  endpointOverride?: string;
  method: 'GET' | 'POST';
  path: string;
  bodyObj?: Record<string, unknown>;
}): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; rawText: string; errorType: string }> {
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
    const errorType = String(res.headers.get('x-amzn-errortype') || '');
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      // ignore non-json
    }
    return { ok: res.ok, status: res.status, data, rawText, errorType };
  } finally {
    clearTimeout(timer);
  }
}

const INVALID_SIGV4_CRED_PATTERNS = [
  'InvalidSignatureException',
  'SignatureDoesNotMatch',
  'InvalidClientTokenId',
  'UnrecognizedClientException',
  'IncompleteSignature',
  'ExpiredTokenException',
  'InvalidAccessKeyId',
];

async function verifySesCredentialsOrSendTest(params: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  configurationSet?: string;
  endpointOverride?: string;
  fromName?: string;
  fromEmail?: string;
  testRecipient?: string;
}): Promise<string> {
  const probe = await signedSesFetch({
    region: params.region,
    accessKeyId: params.accessKeyId,
    secretAccessKey: params.secretAccessKey,
    endpointOverride: params.endpointOverride,
    method: 'GET',
    path: '/v2/email/account',
  });

  if (probe.ok) {
    if (params.testRecipient && params.fromEmail) {
      const testSend = await sendViaSesV2({
        region: params.region,
        accessKeyId: params.accessKeyId,
        secretAccessKey: params.secretAccessKey,
        configurationSet: params.configurationSet,
        endpointOverride: params.endpointOverride,
        fromName: params.fromName || 'BasketHunt CMS',
        fromEmail: params.fromEmail,
        to: params.testRecipient,
        subject: 'BasketHunt CMS · Amazon SES v2 Connection Test',
        body: 'This test confirms Amazon SES v2 outbound delivery is working cleanly.',
      });
      if (!testSend.ok) {
        throw new Error(testSend.error || 'Amazon SES account probe succeeded, but outbound test email failed.');
      }
      return `Amazon SES v2 (${params.region}) verified & live test sent to ${params.testRecipient} (MessageId: ${testSend.externalId || 'ok'}).`;
    }
    return `Amazon SES v2 (${params.region}) verified cleanly.`;
  }

  const combinedErr = `${probe.errorType} ${probe.rawText}`;
  if (INVALID_SIGV4_CRED_PATTERNS.some((pat) => combinedErr.includes(pat))) {
    throw new Error(`Amazon SES authentication failed: Invalid IAM Access Key ID or Secret Access Key signature.`);
  }

  // Send-only IAM policies intentionally omit `ses:GetAccount` and return HTTP 403 AccessDeniedException
  // AFTER AWS SigV4 verifies the IAM user identity (e.g. `User: arn:aws:iam::...:user/... is not authorized to perform: ses:GetAccount`).
  const isSendOnlyGetAccountDenied =
    probe.status === 403 &&
    (combinedErr.includes('ses:GetAccount') ||
      combinedErr.includes('AccessDenied') ||
      combinedErr.includes('is not authorized to perform'));

  if (!isSendOnlyGetAccountDenied) {
    throw new Error(`Amazon SES connection probe failed (HTTP ${probe.status}): ${probe.rawText.slice(0, 220)}`);
  }

  if (params.testRecipient) {
    if (!params.fromEmail) {
      throw new Error('Save a Verified Sender Email under Sender Identity before running a live test delivery.');
    }
    const testSend = await sendViaSesV2({
      region: params.region,
      accessKeyId: params.accessKeyId,
      secretAccessKey: params.secretAccessKey,
      configurationSet: params.configurationSet,
      endpointOverride: params.endpointOverride,
      fromName: params.fromName || 'BasketHunt CMS',
      fromEmail: params.fromEmail,
      to: params.testRecipient,
      subject: 'BasketHunt CMS · Amazon SES v2 Live Send Test',
      body: 'Your send-only IAM credentials signed and delivered this outbound email through Amazon SES v2.',
    });
    if (!testSend.ok) {
      throw new Error(testSend.error || 'Amazon SES send-only probe failed outbound delivery.');
    }
    return `Amazon SES v2 (${params.region}) IAM signature & ses:SendEmail verified via live test to ${params.testRecipient}.`;
  }

  return `Amazon SES v2 (${params.region}) SigV4 IAM signature verified (send-only IAM policy supported; ses:GetAccount optional).`;
}

async function sendViaSesV2(params: {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  configurationSet?: string;
  endpointOverride?: string;
  fromName: string;
  fromEmail: string;
  replyTo?: string;
  to: string;
  subject: string;
  body: string;
}): Promise<{ ok: boolean; externalId?: string; error?: string }> {
  const fromFormatted = params.fromName
    ? `${params.fromName.replace(/[<>"]/g, '')} <${params.fromEmail}>`
    : params.fromEmail;

  const bodyObj: Record<string, unknown> = {
    FromEmailAddress: fromFormatted,
    Destination: { ToAddresses: [params.to] },
    Content: {
      Simple: {
        Subject: { Data: params.subject, Charset: 'UTF-8' },
        Body: { Text: { Data: params.body, Charset: 'UTF-8' } },
      },
    },
  };
  if (params.replyTo && params.replyTo.includes('@')) {
    bodyObj.ReplyToAddresses = [params.replyTo.trim()];
  }
  if (params.configurationSet && params.configurationSet.trim()) {
    bodyObj.ConfigurationSetName = params.configurationSet.trim();
  }

  const res = await signedSesFetch({
    region: params.region,
    accessKeyId: params.accessKeyId,
    secretAccessKey: params.secretAccessKey,
    endpointOverride: params.endpointOverride,
    method: 'POST',
    path: '/v2/email/outbound-emails',
    bodyObj,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: `SES HTTP ${res.status}: ${res.rawText.slice(0, 200)}`,
    };
  }
  return {
    ok: true,
    externalId: String(res.data.MessageId || ''),
  };
}

export async function saveEmailChannelConfig(
  ctx: AppContext,
  input: {
    target: 'local' | 'central' | 'identity';
    deliveryEngine?: string;
    provider?: string;
    host?: string;
    port?: number;
    security?: string;
    username?: string;
    password?: string;
    fromName?: string;
    fromEmail?: string;
    replyTo?: string;
    sesRegion?: string;
    sesAccessKeyId?: string;
    sesSecretAccessKey?: string;
    sesConfigurationSet?: string;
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

  if (input.target === 'identity') {
    const fromEmail = String(input.fromEmail || '').trim();
    if (!fromEmail || !fromEmail.includes('@')) {
      throw new Error('Provide a valid Verified From Email address.');
    }
    const fromName = String(input.fromName || 'BasketHunt CMS').trim() || 'BasketHunt CMS';
    const replyTo = String(input.replyTo || '').trim();
    nextLocal.fromName = fromName;
    nextLocal.fromEmail = fromEmail;
    nextLocal.replyTo = replyTo;
    nextCentral.fromName = fromName;
    nextCentral.fromEmail = fromEmail;
    summaryText = `Updated Sender Identity (${fromName} <${fromEmail}>)`;
  } else if (input.target === 'local') {
    const engine: LocalDeliveryEngine = input.deliveryEngine === 'amazon_ses' ? 'amazon_ses' : 'smtp';
    nextLocal.deliveryEngine = engine;
    nextLocal.verifiedAt = null;
    if (input.fromName !== undefined && input.fromName.trim()) {
      nextLocal.fromName = input.fromName.trim();
    }
    if (input.fromEmail !== undefined && input.fromEmail.trim()) {
      if (!input.fromEmail.includes('@')) {
        throw new Error('Provide a valid From Email address.');
      }
      nextLocal.fromEmail = input.fromEmail.trim();
    }
    if (input.replyTo !== undefined) {
      nextLocal.replyTo = input.replyTo.trim();
    }

    if (engine === 'amazon_ses') {
      nextLocal.sesRegion = String(input.sesRegion || nextLocal.sesRegion || 'ap-south-1').trim() || 'ap-south-1';
      nextLocal.sesConfigurationSet = String(input.sesConfigurationSet ?? nextLocal.sesConfigurationSet ?? '').trim();
      nextLocal.sesEndpointOverride = String(input.sesEndpointOverride ?? nextLocal.sesEndpointOverride ?? '').trim();
      if (String(input.sesAccessKeyId || '').trim()) {
        nextLocal.sesAccessKeySecretId = await ctx.vault.store({
          name: 'comm_local_ses_access_key',
          value: String(input.sesAccessKeyId).trim(),
          scope: 'module:communication',
          providerTag: 'local_amazon_ses',
          actorEmail,
        });
      }
      if (String(input.sesSecretAccessKey || '').trim()) {
        nextLocal.sesSecretKeySecretId = await ctx.vault.store({
          name: 'comm_local_ses_secret_key',
          value: String(input.sesSecretAccessKey).trim(),
          scope: 'module:communication',
          providerTag: 'local_amazon_ses',
          actorEmail,
        });
      }
      if (!nextLocal.sesAccessKeySecretId || !nextLocal.sesSecretKeySecretId) {
        throw new Error('IAM Access Key ID and IAM Secret Access Key are required for Amazon SES v2.');
      }
      summaryText = `Saved Local Mailer provider Amazon SES v2 (${nextLocal.sesRegion})`;
    } else {
      const host = String(input.host || '').trim();
      assertValidHostOrEndpoint(host);
      if (String(input.password || '').trim()) {
        nextLocal.passwordSecretId = await ctx.vault.store({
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
      summaryText = `Saved Local SMTP relay ${host}:${nextLocal.port}`;
    }
  } else {
    const provider: CentralEmailProvider = input.provider === 'central_smtp' ? 'central_smtp' : 'amazon_ses';
    const fromEmail = String(input.fromEmail || nextCentral.fromEmail || nextLocal.fromEmail || '').trim();
    if (!fromEmail || !fromEmail.includes('@')) {
      throw new Error('Provide a valid From Email address for Central Email.');
    }
    nextCentral.provider = provider;
    nextCentral.fromName = String(input.fromName || nextCentral.fromName || 'BasketHunt Central Mail').trim();
    nextCentral.fromEmail = fromEmail;
    nextCentral.verifiedAt = null;

    if (provider === 'amazon_ses') {
      nextCentral.sesRegion = String(input.sesRegion || nextCentral.sesRegion || 'ap-south-1').trim() || 'ap-south-1';
      nextCentral.sesConfigurationSet = String(input.sesConfigurationSet ?? nextCentral.sesConfigurationSet ?? '').trim();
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
      `${summaryText}.`,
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
  actorEmail: string,
  testRecipient?: string
): Promise<string> {
  const state = await getEmailChannelState(ctx);
  const now = new Date().toISOString();
  const db = ctx.dbManager.get();

  let resultMessage = '';
  if (target === 'local') {
    if (state.local.deliveryEngine === 'amazon_ses') {
      if (!state.local.sesAccessKeySecretId || !state.local.sesSecretKeySecretId) {
        throw new Error('Save Amazon SES IAM Access Key ID and Secret Access Key before testing.');
      }
      const [ak, sk] = await Promise.all([
        ctx.vault.getPlaintextForService(state.local.sesAccessKeySecretId),
        ctx.vault.getPlaintextForService(state.local.sesSecretKeySecretId),
      ]);
      if (!ak || !sk) throw new Error('Amazon SES credentials missing from Secrets Vault.');
      resultMessage = await verifySesCredentialsOrSendTest({
        region: state.local.sesRegion,
        accessKeyId: ak,
        secretAccessKey: sk,
        configurationSet: state.local.sesConfigurationSet,
        endpointOverride: state.local.sesEndpointOverride,
        fromName: state.local.fromName,
        fromEmail: state.local.fromEmail,
        testRecipient: testRecipient?.trim(),
      });
      state.local.verifiedAt = now;
    } else {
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
    }
  } else if (state.central.provider === 'amazon_ses') {
    if (!state.central.sesAccessKeySecretId || !state.central.sesSecretKeySecretId) {
      throw new Error('Save Central Amazon SES credentials before testing.');
    }
    const [ak, sk] = await Promise.all([
      ctx.vault.getPlaintextForService(state.central.sesAccessKeySecretId),
      ctx.vault.getPlaintextForService(state.central.sesSecretKeySecretId),
    ]);
    if (!ak || !sk) throw new Error('Amazon SES credentials missing from Secrets Vault.');
    resultMessage = await verifySesCredentialsOrSendTest({
      region: state.central.sesRegion,
      accessKeyId: ak,
      secretAccessKey: sk,
      configurationSet: state.central.sesConfigurationSet,
      endpointOverride: state.central.sesEndpointOverride,
      fromName: state.central.fromName,
      fromEmail: state.central.fromEmail,
      testRecipient: testRecipient?.trim(),
    });
    state.central.verifiedAt = now;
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
    throw new Error('Test and verify the local email provider before activating.');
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
        const sent = await sendViaSesV2({
          region: state.central.sesRegion,
          accessKeyId: ak,
          secretAccessKey: sk,
          configurationSet: state.central.sesConfigurationSet,
          endpointOverride: state.central.sesEndpointOverride,
          fromName: state.central.fromName,
          fromEmail: state.central.fromEmail,
          to: params.to,
          subject: params.subject,
          body: params.body,
        });
        return { ...sent, providerUsed: 'central:amazon_ses' };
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

  // Local Amazon SES v2 (when selected in Mailer Settings)
  if (state.local.deliveryEngine === 'amazon_ses') {
    if (!state.local.fromEmail) {
      return {
        ok: false,
        providerUsed: 'local:amazon_ses',
        error: 'Set Verified From Email under Sender Identity before sending via Amazon SES v2.',
      };
    }
    try {
      const ak = state.local.sesAccessKeySecretId
        ? await ctx.vault.getPlaintextForService(state.local.sesAccessKeySecretId)
        : null;
      const sk = state.local.sesSecretKeySecretId
        ? await ctx.vault.getPlaintextForService(state.local.sesSecretKeySecretId)
        : null;
      if (!ak || !sk) {
        return { ok: false, providerUsed: 'local:amazon_ses', error: 'Amazon SES IAM credentials not configured.' };
      }
      const sent = await sendViaSesV2({
        region: state.local.sesRegion,
        accessKeyId: ak,
        secretAccessKey: sk,
        configurationSet: state.local.sesConfigurationSet,
        endpointOverride: state.local.sesEndpointOverride,
        fromName: state.local.fromName,
        fromEmail: state.local.fromEmail,
        replyTo: state.local.replyTo,
        to: params.to,
        subject: params.subject,
        body: params.body,
      });
      return { ...sent, providerUsed: 'local:amazon_ses' };
    } catch (err) {
      return {
        ok: false,
        providerUsed: 'local:amazon_ses',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Local SMTP
  if (!state.local.host || !state.local.fromEmail) {
    return {
      ok: false,
      providerUsed: 'local:unconfigured',
      error: 'Local SMTP is not configured. Save and test SMTP settings under Email Providers.',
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
      replyTo: state.local.replyTo,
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

export function parseSubChannelConfig(raw: string | null | undefined): SubChannelConfig {
  const def: SubChannelConfig = {
    providerLabel: '',
    endpointUrl: '',
    senderId: '',
    apiKeySecretId: null,
    centralProviderUrl: '',
    verifiedAt: null,
  };
  if (!raw) return def;
  try {
    return { ...def, ...(JSON.parse(raw) as Partial<SubChannelConfig>) };
  } catch {
    return def;
  }
}

export async function saveSubChannelConfig(
  ctx: AppContext,
  channelKey: 'sms' | 'whatsapp' | 'voice',
  input: {
    providerLabel: string;
    endpointUrl: string;
    senderId: string;
    apiKey?: string;
    centralProviderUrl?: string;
  },
  actorEmail: string
): Promise<void> {
  const db = ctx.dbManager.get();
  const rowRes = await db.query<{ config_json: string | null }>(
    `SELECT config_json FROM ${db.table('comm_channels')} WHERE channel_key = ? LIMIT 1`,
    [channelKey]
  );
  const existing = parseSubChannelConfig(rowRes.rows[0]?.config_json);
  const endpointUrl = String(input.endpointUrl || '').trim();
  if (endpointUrl) {
    const parsed = new URL(endpointUrl);
    if (parsed.protocol !== 'https:' && !(process.env.BH_ALLOW_LOCAL_COMM_TEST === 'true' && parsed.hostname === '127.0.0.1')) {
      throw new Error('Channel gateway endpoint must use https://.');
    }
    assertValidHostOrEndpoint(parsed.hostname);
  }
  const centralUrl = String(input.centralProviderUrl || '').trim();
  if (centralUrl) {
    const parsed = new URL(centralUrl);
    if (parsed.protocol !== 'https:' && !(process.env.BH_ALLOW_LOCAL_COMM_TEST === 'true' && parsed.hostname === '127.0.0.1')) {
      throw new Error('Central gateway endpoint must use https://.');
    }
    assertValidHostOrEndpoint(parsed.hostname);
  }

  let apiKeySecretId = existing.apiKeySecretId;
  if (String(input.apiKey || '').trim()) {
    apiKeySecretId = await ctx.vault.store({
      name: `comm_${channelKey}_api_key`,
      value: String(input.apiKey).trim(),
      scope: 'module:communication',
      providerTag: channelKey,
      actorEmail,
    });
  }

  const nextCfg: SubChannelConfig = {
    providerLabel: String(input.providerLabel || channelKey.toUpperCase()).trim(),
    endpointUrl,
    senderId: String(input.senderId || '').trim(),
    apiKeySecretId,
    centralProviderUrl: centralUrl,
    verifiedAt: null,
  };
  const now = new Date().toISOString();
  await db.query(
    `UPDATE ${db.table('comm_channels')}
        SET central_provider = ?,
            config_json = ?,
            status = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE channel_key = ?`,
    [
      centralUrl || null,
      JSON.stringify(nextCfg),
      centralUrl ? 'testing' : 'local_active',
      `Saved ${channelKey.toUpperCase()} channel settings.`,
      now,
      channelKey,
    ]
  );
  await ctx.audit.log({
    eventType: `module.communication.${channelKey}.configure`,
    actorEmail,
    summary: `Configured ${channelKey.toUpperCase()} channel (${nextCfg.providerLabel || 'local'})`,
  });
}

export async function testAndVerifySubChannel(
  ctx: AppContext,
  channelKey: 'sms' | 'whatsapp' | 'voice',
  actorEmail: string
): Promise<string> {
  const db = ctx.dbManager.get();
  const rowRes = await db.query<{ config_json: string | null }>(
    `SELECT config_json FROM ${db.table('comm_channels')} WHERE channel_key = ? LIMIT 1`,
    [channelKey]
  );
  const cfg = parseSubChannelConfig(rowRes.rows[0]?.config_json);
  const now = new Date().toISOString();
  const targetUrl = cfg.centralProviderUrl || cfg.endpointUrl;
  if (!targetUrl) {
    throw new Error(`Configure a ${channelKey.toUpperCase()} gateway endpoint URL before testing.`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const apiKey = cfg.apiKeySecretId ? await ctx.vault.getPlaintextForService(cfg.apiKeySecretId) : null;
    if (!apiKey) {
      await db.query(
        `UPDATE ${db.table('comm_channels')} SET status = 'authentication_failed', last_test_at = ?, last_test_result = ?, updated_at = ? WHERE channel_key = ?`,
        [now, 'Missing API key / credentials for gateway verification.', now, channelKey]
      );
      throw new Error(`Missing API key for ${channelKey.toUpperCase()} gateway verification.`);
    }
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    }).catch(() => null);
    if (!res) {
      await db.query(
        `UPDATE ${db.table('comm_channels')} SET status = 'degraded', last_test_at = ?, last_test_result = ?, updated_at = ? WHERE channel_key = ?`,
        [now, `Unable to reach ${targetUrl}.`, now, channelKey]
      );
      throw new Error(`Unable to reach ${targetUrl}.`);
    }
    if (res.status === 401 || res.status === 403) {
      await db.query(
        `UPDATE ${db.table('comm_channels')} SET status = 'authentication_failed', last_test_at = ?, last_test_result = ?, updated_at = ? WHERE channel_key = ?`,
        [now, `Gateway authentication failed (HTTP ${res.status}).`, now, channelKey]
      );
      throw new Error(`Gateway authentication failed (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      await db.query(
        `UPDATE ${db.table('comm_channels')} SET status = 'degraded', last_test_at = ?, last_test_result = ?, updated_at = ? WHERE channel_key = ?`,
        [now, `Gateway verification failed (HTTP ${res.status}).`, now, channelKey]
      );
      throw new Error(`Gateway verification failed (HTTP ${res.status}).`);
    }
  } finally {
    clearTimeout(timer);
  }
  cfg.verifiedAt = now;
  const msg = `${channelKey.toUpperCase()} gateway verified (${cfg.providerLabel || targetUrl}).`;
  await db.query(
    `UPDATE ${db.table('comm_channels')}
        SET config_json = ?,
            active_provider = ?,
            status = 'verified',
            last_test_at = ?,
            last_test_result = ?,
            updated_at = ?
      WHERE channel_key = ?`,
    [JSON.stringify(cfg), cfg.centralProviderUrl ? 'central' : 'local', now, msg, now, channelKey]
  );
  await ctx.audit.log({
    eventType: `module.communication.${channelKey}.verified`,
    actorEmail,
    summary: msg,
  });
  return msg;
}

export async function dispatchSubChannelMessage(
  ctx: AppContext,
  params: {
    tenantId: string;
    channelKey: 'sms' | 'whatsapp' | 'voice';
    recipient: string;
    body: string;
    idempotencyKey?: string;
    actorEmail?: string;
    maxAttempts?: number;
    existingMessageId?: string;
  }
): Promise<{ messageId: string; status: string; providerMessageId: string | null; deduplicated: boolean }> {
  const db = ctx.dbManager.get();
  const idempotencyKey = (params.idempotencyKey || '').trim() || `comm_${crypto.randomBytes(10).toString('hex')}`;

  // Idempotency check (stored in settings table under comm_idem:<tenantId>:<key>)
  const idemSettingKey = `comm_idem:${params.tenantId}:${idempotencyKey}`;
  const existingIdem = await db.query<{ setting_value: string }>(
    `SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`,
    [idemSettingKey]
  );
  if (existingIdem.rows[0]?.setting_value) {
    try {
      const prev = JSON.parse(existingIdem.rows[0].setting_value) as {
        messageId: string;
        status: string;
        providerMessageId: string | null;
      };
      return { ...prev, deduplicated: true };
    } catch {
      // proceed
    }
  }

  const chRes = await db.query<{ config_json: string | null }>(
    `SELECT config_json FROM ${db.table('comm_channels')} WHERE channel_key = ? LIMIT 1`,
    [params.channelKey]
  );
  const cfg = chRes.rows[0]?.config_json
    ? (JSON.parse(chRes.rows[0].config_json) as {
        centralProviderUrl?: string;
        endpointUrl?: string;
        senderId?: string;
        apiKeySecretId?: string | null;
      })
    : {};
  const targetUrl = cfg.centralProviderUrl || cfg.endpointUrl;
  if (!targetUrl) {
    throw new Error(`${params.channelKey.toUpperCase()} gateway endpoint is not configured.`);
  }
  const apiKey = cfg.apiKeySecretId ? await ctx.vault.getPlaintextForService(cfg.apiKeySecretId) : null;
  if (!apiKey) {
    throw new Error(`${params.channelKey.toUpperCase()} gateway API key is not configured.`);
  }

  const messageId = params.existingMessageId || `msg_${crypto.randomBytes(8).toString('hex')}`;
  const now = new Date().toISOString();
  if (!params.existingMessageId) {
    await db.query(
      `INSERT INTO ${db.table('comm_messages')}
        (message_id, idempotency_key, tenant_id, channel_key, recipient, subject, status, provider_used, attempts, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 1, ?, ?)`,
      [messageId, idempotencyKey, params.tenantId, params.channelKey, params.recipient, params.body.slice(0, 120), cfg.centralProviderUrl ? 'central' : 'local', null, now]
    );
  }

  const maxAttempts = Math.min(5, Math.max(1, params.maxAttempts ?? 3));
  let finalStatus = 'failed';
  let providerMessageId: string | null = null;
  let lastError: string | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          to: params.recipient,
          body: params.body,
          senderId: cfg.senderId || undefined,
          channel: params.channelKey,
          messageId,
        }),
        signal: controller.signal,
      });

      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as { messageId?: string; id?: string; status?: string };
        providerMessageId = data.messageId || data.id || null;
        finalStatus = data.status === 'delivered' ? 'delivered' : 'submitted';
        lastError = null;
        break;
      }

      lastError = `Provider returned HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500) {
        finalStatus = 'failed';
        break;
      }
      finalStatus = attempt < maxAttempts ? 'retrying' : 'failed';
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Network dispatch failure';
      finalStatus = attempt < maxAttempts ? 'retrying' : 'failed';
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 50 * attempt));
    }
  }

  await db.query(
    `UPDATE ${db.table('comm_messages')} SET status = ?, error_message = ? WHERE message_id = ? AND tenant_id = ?`,
    [finalStatus === 'retrying' ? 'failed' : finalStatus, lastError, messageId, params.tenantId]
  );

  const result = { messageId, status: finalStatus === 'retrying' ? 'failed' : finalStatus, providerMessageId };
  if (result.status === 'submitted' || result.status === 'delivered') {
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, ?, ?)`,
      [idemSettingKey, JSON.stringify(result), 'comm_idempotency', new Date().toISOString()]
    );
  }

  return { ...result, deduplicated: false };
}

export async function setCommPreference(
  ctx: AppContext,
  tenantId: string,
  recipient: string,
  opts: { optedOut: boolean; reason?: string }
): Promise<void> {
  const db = ctx.dbManager.get();
  const key = `comm_pref:${tenantId}:${recipient.trim().toLowerCase()}`;
  const val = JSON.stringify({ optedOut: opts.optedOut, reason: opts.reason || null, updatedAt: new Date().toISOString() });
  const now = new Date().toISOString();
  const ex = await db.query<{ setting_key: string }>(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
  if (ex.rows[0]) {
    await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, updated_at = ? WHERE setting_key = ?`, [val, now, key]);
  } else {
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'comm_preferences', ?)`,
      [key, val, now]
    );
  }
}

export async function isCommRecipientSuppressed(ctx: AppContext, tenantId: string, recipient: string): Promise<boolean> {
  const db = ctx.dbManager.get();
  const key = `comm_pref:${tenantId}:${recipient.trim().toLowerCase()}`;
  const res = await db.query<{ setting_value: string }>(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
  if (!res.rows[0]?.setting_value) return false;
  try {
    return Boolean((JSON.parse(res.rows[0].setting_value) as { optedOut?: boolean }).optedOut);
  } catch {
    return false;
  }
}

export async function saveCommTemplate(
  ctx: AppContext,
  template: { templateKey: string; subject: string; body: string }
): Promise<void> {
  const db = ctx.dbManager.get();
  const key = `comm_tpl:${template.templateKey.trim()}`;
  const val = JSON.stringify({ subject: template.subject, body: template.body, updatedAt: new Date().toISOString() });
  const now = new Date().toISOString();
  const ex = await db.query<{ setting_key: string }>(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [key]);
  if (ex.rows[0]) {
    await db.query(`UPDATE ${db.table('settings')} SET setting_value = ?, updated_at = ? WHERE setting_key = ?`, [val, now, key]);
  } else {
    await db.query(
      `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'comm_templates', ?)`,
      [key, val, now]
    );
  }
}

export async function renderCommTemplate(
  ctx: AppContext,
  templateKey: string,
  vars: Record<string, string | number | boolean>
): Promise<{ subject: string; body: string }> {
  const db = ctx.dbManager.get();
  const res = await db.query<{ setting_value: string }>(`SELECT setting_value FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [
    `comm_tpl:${templateKey.trim()}`,
  ]);
  if (!res.rows[0]?.setting_value) {
    throw new Error(`Communication template "${templateKey}" not found.`);
  }
  const tpl = JSON.parse(res.rows[0].setting_value) as { subject: string; body: string };
  const sub = (str: string) =>
    str.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  return { subject: sub(tpl.subject), body: sub(tpl.body) };
}

export async function enqueueCommMessage(
  ctx: AppContext,
  params: {
    tenantId: string;
    channelKey: 'email' | 'sms' | 'whatsapp' | 'push' | 'voice';
    recipient: string;
    subject?: string;
    body: string;
    idempotencyKey?: string;
    maxAttempts?: number;
  }
): Promise<{ messageId: string; status: string; jobId: string | null; deduplicated: boolean }> {
  const db = ctx.dbManager.get();
  const rawIdem = (params.idempotencyKey || crypto.randomUUID()).trim();
  const idempotencyKey = `${params.tenantId}:${rawIdem}`;
  const existing = await db.query<{ message_id: string; status: string }>(
    `SELECT message_id, status FROM ${db.table('comm_messages')} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
    [params.tenantId, idempotencyKey]
  );
  if (existing.rows[0]) {
    return { messageId: existing.rows[0].message_id, status: existing.rows[0].status, jobId: null, deduplicated: true };
  }

  if (await isCommRecipientSuppressed(ctx, params.tenantId, params.recipient)) {
    const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
    await db.query(
      `INSERT INTO ${db.table('comm_messages')}
        (message_id, idempotency_key, tenant_id, channel_key, recipient, subject, status, provider_used, attempts, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'suppressed', 'suppression_list', 0, 'Recipient opted out', ?)`,
      [messageId, idempotencyKey, params.tenantId, params.channelKey, params.recipient, (params.subject || params.body).slice(0, 120), new Date().toISOString()]
    );
    return { messageId, status: 'suppressed', jobId: null, deduplicated: false };
  }

  const quotaRes = await db.query<{ policy_mode: string; limit_value: number | null; exhaustion_action: string }>(
    `SELECT policy_mode, limit_value, exhaustion_action FROM ${db.table('quota_policies')}
      WHERE tenant_id = ? AND resource_key IN ('email_messages', 'comm_messages') LIMIT 1`,
    [params.tenantId]
  );
  const quota = quotaRes.rows[0];
  if (quota && quota.policy_mode === 'restricted' && quota.exhaustion_action === 'block' && quota.limit_value && quota.limit_value > 0) {
    const cntRes = await db.query<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM ${db.table('comm_messages')} WHERE tenant_id = ? AND status IN ('queued', 'processing', 'submitted', 'delivered')`,
      [params.tenantId]
    );
    if (Number(cntRes.rows[0]?.cnt || 0) >= Number(quota.limit_value)) {
      throw new Error(`Tenant communication quota (${quota.limit_value} messages) exceeded.`);
    }
  }

  const messageId = `msg_${crypto.randomBytes(8).toString('hex')}`;
  let job!: { jobId: string; deduplicated: boolean };
  try {
    await db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO ${tx.table('comm_messages')}
          (message_id, idempotency_key, tenant_id, channel_key, recipient, subject, status, provider_used, attempts, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?)`,
        [
          messageId,
          idempotencyKey,
          params.tenantId,
          params.channelKey,
          params.recipient,
          (params.subject || params.body).slice(0, 120),
          params.channelKey,
          null,
          new Date().toISOString(),
        ]
      );

      job = await ctx.jobsCache.enqueue(
        {
          queueName: 'communication',
          jobType: 'comm_dispatch',
          tenantId: params.tenantId,
          idempotencyKey: `comm:${idempotencyKey}`,
          maxAttempts: Math.min(5, Math.max(1, params.maxAttempts ?? 3)),
          payload: {
            messageId,
            channelKey: params.channelKey,
            recipient: params.recipient,
            subject: params.subject || '',
            body: params.body,
            idempotencyKey,
          },
        },
        tx
      );
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint|Duplicate entry|ER_DUP_ENTRY|SQLITE_CONSTRAINT/i.test(errMsg)) {
      const raceExisting = await db.query<{ message_id: string; status: string }>(
        `SELECT message_id, status FROM ${db.table('comm_messages')} WHERE tenant_id = ? AND idempotency_key = ? LIMIT 1`,
        [params.tenantId, idempotencyKey]
      );
      if (raceExisting.rows[0]) {
        return { messageId: raceExisting.rows[0].message_id, status: raceExisting.rows[0].status, jobId: null, deduplicated: true };
      }
    }
    throw err;
  }

  setImmediate(() => {
    void ctx.jobsCache.processNextBatch(5).catch(() => {});
  });

  return { messageId, status: 'queued', jobId: job.jobId, deduplicated: false };
}

export function registerCommWorkerHandler(ctx: AppContext): void {
  ctx.jobsCache.registerHandler('comm_dispatch', async (job) => {
    const db = ctx.dbManager.get();
    const payload = JSON.parse(job.payload_json || '{}') as {
      messageId: string;
      channelKey: 'email' | 'sms' | 'whatsapp' | 'push' | 'voice';
      recipient: string;
      subject?: string;
      body: string;
      idempotencyKey: string;
    };

    // Concurrent worker locking: only one worker can claim a queued/retrying row
    const claim = await db.query(
      `UPDATE ${db.table('comm_messages')}
          SET status = 'processing', attempts = attempts + 1
        WHERE message_id = ? AND tenant_id = ? AND status IN ('queued', 'retrying')`,
      [payload.messageId, job.tenant_id]
    );
    if (claim.affectedRows === 0) {
      return { skipped: true, reason: 'Already claimed or terminal' };
    }

    try {
      if (payload.channelKey === 'email') {
        const res = await dispatchRealEmail(ctx, {
          to: payload.recipient,
          subject: payload.subject || 'Notification',
          body: payload.body,
        });
        if (!res.ok) {
          throw new Error(res.error || 'Email delivery failed.');
        }
        await db.query(
          `UPDATE ${db.table('comm_messages')} SET status = 'submitted', provider_used = ?, error_message = NULL WHERE message_id = ?`,
          [res.providerUsed, payload.messageId]
        );
        return { messageId: payload.messageId, status: 'submitted', provider: res.providerUsed };
      }

      if (payload.channelKey === 'push') {
        throw new Error('Push gateway channel is not configured.');
      }

      // Sub-channel dispatch with automatic central->local failover under same idempotencyKey
      const res = await dispatchSubChannelMessage(ctx, {
        tenantId: job.tenant_id,
        channelKey: payload.channelKey,
        recipient: payload.recipient,
        body: payload.body,
        idempotencyKey: payload.idempotencyKey,
        maxAttempts: 1,
        existingMessageId: payload.messageId,
      });
      if (res.status !== 'submitted' && res.status !== 'delivered') {
        throw new Error(`Provider returned status ${res.status}`);
      }
      await db.query(
        `UPDATE ${db.table('comm_messages')} SET status = ?, error_message = NULL WHERE message_id = ?`,
        [res.status, payload.messageId]
      );
      return { messageId: payload.messageId, status: res.status };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isLastAttempt = Number(job.attempts) + 1 >= Number(job.max_attempts);
      await db.query(
        `UPDATE ${db.table('comm_messages')} SET status = ?, error_message = ? WHERE message_id = ?`,
        [isLastAttempt ? 'dead_letter' : 'retrying', msg.slice(0, 500), payload.messageId]
      );
      throw err;
    }
  });
}

export async function handleCommDeliveryWebhook(
  ctx: AppContext,
  params: {
    provider: string;
    rawBody: string;
    signatureHex: string;
    timestampSec: string;
    secret: string;
  }
): Promise<{ accepted: boolean; messageId: string; status: string }> {
  const ts = Number(params.timestampSec);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) {
    throw new Error('Webhook timestamp is outside the 5-minute replay window.');
  }
  const expectedSig = crypto
    .createHmac('sha256', params.secret)
    .update(`${params.timestampSec}.${params.rawBody}`)
    .digest('hex');
  const providedBuf = Buffer.from(params.signatureHex.trim(), 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw new Error('Invalid communication webhook signature.');
  }

  const parsed = JSON.parse(params.rawBody) as { eventId?: string; messageId?: string; status?: string; detail?: string };
  if (!parsed.eventId || !parsed.messageId || !parsed.status) {
    throw new Error('Webhook payload requires eventId, messageId, and status.');
  }

  const db = ctx.dbManager.get();
  const replayKey = `comm_wh_replay:${parsed.eventId}`;
  const seen = await db.query<{ setting_key: string }>(`SELECT setting_key FROM ${db.table('settings')} WHERE setting_key = ? LIMIT 1`, [replayKey]);
  if (seen.rows[0]) {
    throw new Error('Duplicate webhook eventId rejected (replay protection).');
  }
  await db.query(
    `INSERT INTO ${db.table('settings')} (setting_key, setting_value, setting_group, updated_at) VALUES (?, ?, 'comm_webhook_replay', ?)`,
    [replayKey, params.provider, new Date().toISOString()]
  );

  const allowedStatus = ['delivered', 'bounced', 'complained', 'failed'].includes(parsed.status) ? parsed.status : 'delivered';
  await db.query(
    `UPDATE ${db.table('comm_messages')} SET status = ?, error_message = ? WHERE message_id = ?`,
    [allowedStatus, parsed.detail || null, parsed.messageId]
  );

  return { accepted: true, messageId: parsed.messageId, status: allowedStatus };
}
