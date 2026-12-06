import type { LoggerService, LogLevel } from '@nestjs/common';

/**
 * The process logger for the API and the worker (pre-launch pass).
 *
 * Before this, both used Nest's default ConsoleLogger, which prints every
 * level including `debug`. DomainEventsService logs each event payload at
 * debug (some carry a customer's email) and QueueService logs each enqueue,
 * so production logs held personal data (hardening-1 deferred this).
 *
 * - `LOG_LEVEL` (error | warn | log | debug | verbose) is the lowest level
 *   printed. Default `log` in production, `debug` elsewhere.
 * - `LOG_FORMAT=json` writes one JSON object per line, for a log shipper.
 *   Default `json` in production, `text` elsewhere.
 * - Every line goes through `redact`, whatever the caller passed: secrets
 *   and order-status tokens never reach stdout even if a message includes
 *   them by mistake.
 *
 * Standard library only (no pino/winston): one line of JSON per call to
 * stdout is all a container log driver needs.
 */

const LEVEL_ORDER = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'] as const;
type Level = (typeof LEVEL_ORDER)[number];

type Env = Record<string, string | undefined>;

/** The levels Nest should print for this environment. */
export function logLevels(env: Env = process.env): LogLevel[] {
  const configured = env.LOG_LEVEL?.trim().toLowerCase();
  const fallback = env.NODE_ENV === 'production' ? 'log' : 'debug';
  const lowest = (LEVEL_ORDER as readonly string[]).includes(configured ?? '')
    ? (configured as Level)
    : fallback;
  return LEVEL_ORDER.slice(0, LEVEL_ORDER.indexOf(lowest) + 1) as LogLevel[];
}

export function logFormat(env: Env = process.env): 'json' | 'text' {
  const configured = env.LOG_FORMAT?.trim().toLowerCase();
  if (configured === 'json' || configured === 'text') return configured;
  return env.NODE_ENV === 'production' ? 'json' : 'text';
}

const SECRET_PATTERNS: [RegExp, string][] = [
  // Order-status links: /order-status/:id/:token (API) and /orders/status/:id/:token (storefront).
  [/(\/order-status\/[^/\s?#]+\/)[^/\s?#"']+/g, '$1[redacted]'],
  [/(\/orders\/status\/[^/\s?#]+\/)[^/\s?#"']+/g, '$1[redacted]'],
  // Stripe secret/restricted keys and webhook secrets, Resend keys.
  [/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, '$1_$2_[redacted]'],
  [/\bwhsec_[A-Za-z0-9]+/g, 'whsec_[redacted]'],
  [/\bre_[A-Za-z0-9_]{16,}/g, 're_[redacted]'],
  // Credentials in connection strings: scheme://user:password@host.
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]*:)[^@\s/]+@/gi, '$1[redacted]@'],
  // Authorization header values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, '$1 [redacted]'],
  // Email addresses keep only their domain (enough to spot a pattern).
  [/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g, '***@$1'],
];

/** Removes secrets, tokens and personal data from a log message. */
export function redact(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * A request path fit for an access log: no query string (search terms,
 * filters) and no order-status token.
 */
export function redactPath(url: string): string {
  const path = url.split(/[?#]/, 1)[0] ?? '';
  return redact(path);
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack ?? value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export type LogSink = (line: string) => void;

const stdout: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

/**
 * Nest LoggerService. `new Logger('Context')` instances anywhere in the
 * codebase delegate to this once it is passed to NestFactory.
 */
export class AppLogger implements LoggerService {
  private readonly enabled: Set<LogLevel>;
  private readonly format: 'json' | 'text';

  constructor(
    env: Env = process.env,
    private readonly sink: LogSink = stdout,
  ) {
    this.enabled = new Set(logLevels(env));
    this.format = logFormat(env);
  }

  isEnabled(level: Level): boolean {
    return this.enabled.has(level);
  }

  log(message: unknown, ...rest: unknown[]): void {
    this.write('log', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.write('verbose', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]): void {
    this.write('fatal', message, rest);
  }
  /** Nest calls error(message, stack?, context?). */
  error(message: unknown, ...rest: unknown[]): void {
    this.write('error', message, rest);
  }

  /** A structured line (access log, job failure) with fields of its own. */
  event(level: Level, context: string, msg: string, fields: Record<string, unknown>): void {
    if (!this.enabled.has(level)) return;
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      safe[key] = typeof value === 'string' ? redact(value) : value;
    }
    this.emit(level, context, redact(msg), safe);
  }

  private write(level: Level, message: unknown, rest: unknown[]): void {
    if (!this.enabled.has(level)) return;
    // Nest passes the context as the last string argument.
    const params = [...rest];
    const context =
      params.length > 0 && typeof params[params.length - 1] === 'string'
        ? (params.pop() as string)
        : 'App';
    const detail = params.filter((p) => p !== undefined && p !== null).map(stringify);
    const fields: Record<string, unknown> = {};
    if (detail.length > 0) fields.detail = redact(detail.join('\n'));
    this.emit(level, context, redact(stringify(message)), fields);
  }

  private emit(level: Level, context: string, msg: string, fields: Record<string, unknown>): void {
    const time = new Date().toISOString();
    if (this.format === 'json') {
      this.sink(JSON.stringify({ time, level, context, msg, ...fields }));
      return;
    }
    const extra = Object.entries(fields)
      .filter(([key]) => key !== 'detail')
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
    const detail = typeof fields.detail === 'string' ? `\n${fields.detail}` : '';
    this.sink(
      `${time} ${level.toUpperCase().padEnd(7)} [${context}] ${msg}${extra ? ` ${extra}` : ''}${detail}`,
    );
  }
}

/**
 * Logs what would otherwise kill the process silently, then lets a crash
 * crash: an uncaught exception leaves the process in an unknown state, so it
 * exits and the container restarts it.
 */
export function installProcessHandlers(logger: AppLogger, name: string): void {
  process.on('unhandledRejection', (reason) => {
    logger.event('error', name, 'Unhandled promise rejection', { error: stringify(reason) });
  });
  process.on('uncaughtException', (err) => {
    logger.event('fatal', name, 'Uncaught exception; exiting', { error: stringify(err) });
    process.exit(1);
  });
}
