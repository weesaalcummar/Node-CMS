import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|secret|token|cookie|authorization|session|privatekey|private_key|signature|db_pass|dbpass)/i;

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.includes('BEGIN PRIVATE KEY') || value.includes('BEGIN EC PRIVATE KEY')) {
      return '[REDACTED_PRIVATE_KEY]';
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSecrets(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export interface LogEntry {
  ts: string;
  level: LogLevel;
  scope: string;
  message: string;
  meta?: Record<string, unknown>;
}

export class CmsLogger {
  private minLevel: LogLevel;
  private logFilePath: string;
  private consoleOutput: boolean;

  constructor(logsDir: string, level: LogLevel = 'info', consoleOutput = true) {
    this.minLevel = level;
    this.logFilePath = path.join(logsDir, 'cms.log');
    this.consoleOutput = consoleOutput;
    try {
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o750 });
    } catch {
      // Ignore if test dir is virtual
    }
  }

  public setLevel(level: LogLevel): void {
    this.minLevel = level;
  }

  public getLevel(): LogLevel {
    return this.minLevel;
  }

  public getLogFilePath(): string {
    return this.logFilePath;
  }

  private write(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.minLevel]) return;
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      scope,
      message,
      ...(meta ? { meta: redactSecrets(meta) as Record<string, unknown> } : {}),
    };
    const line = JSON.stringify(entry);

    if (this.consoleOutput) {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }

    try {
      fs.appendFileSync(this.logFilePath, line + '\n', { mode: 0o600 });
    } catch {
      // Never crash request handlers on logging failure
    }
  }

  public debug(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write('debug', scope, message, meta);
  }
  public info(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write('info', scope, message, meta);
  }
  public warn(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write('warn', scope, message, meta);
  }
  public error(scope: string, message: string, meta?: Record<string, unknown>): void {
    this.write('error', scope, message, meta);
  }

  public readRecent(limit = 100): LogEntry[] {
    if (!fs.existsSync(this.logFilePath)) return [];
    try {
      const content = fs.readFileSync(this.logFilePath, 'utf8');
      const lines = content.trim().split('\n').filter(Boolean);
      const slice = lines.slice(-Math.min(limit, 500)).reverse();
      return slice
        .map((line) => {
          try {
            return JSON.parse(line) as LogEntry;
          } catch {
            return { ts: '', level: 'info' as LogLevel, scope: 'raw', message: line };
          }
        });
    } catch {
      return [];
    }
  }
}
