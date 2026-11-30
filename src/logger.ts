import type { LogLevel } from './api.js';

/** Where log lines go. `console` satisfies it. */
export interface LogSink {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Levelled logger. Arguments are redacted before they reach the sink. */
export interface Logger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

const ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };

export const REDACTED = '[redacted]';

// Field names whose values are secrets (connection token, resume token, TURN
// credential) or bulky and sensitive (SDP carries ICE credentials and IPs).
const SECRET_KEYS = /^(token|resumeToken|sdp|credential|password|secret|authorization)$/i;
// JWT: three base64url segments, the first two being JSON objects ("eyJ...").
const JWT = /eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const RESUME_TOKEN = /\brt_[A-Za-z0-9_-]{8,}/g;
const MAX_DEPTH = 6;

function redactString(s: string): string {
  // An SDP blob anywhere in a string: drop the whole string, it has no safe part.
  if (s.startsWith('v=0') || s.includes('a=ice-pwd:') || s.includes('a=fingerprint:')) return REDACTED;
  return s.replace(JWT, REDACTED).replace(RESUME_TOKEN, REDACTED);
}

/** Return a copy of `value` that is safe to print: no tokens, no SDP, no TURN credentials. */
export function redact(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[object]';
  seen.add(value);
  if (value instanceof Error) {
    const out: Record<string, unknown> = { name: value.name, message: redactString(value.message) };
    const code = (value as { code?: unknown }).code;
    if (code !== undefined) out['code'] = redact(code, depth + 1, seen);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.test(k) && v !== undefined && v !== null ? REDACTED : redact(v, depth + 1, seen);
  }
  return out;
}

/** Create a logger printing at `level` and above with a `[purpleume]` prefix. */
export function createLogger(level: LogLevel = 'warn', sink: LogSink = console): Logger {
  const min = ORDER[level] ?? ORDER.warn;
  const at =
    (name: Exclude<LogLevel, 'silent'>) =>
    (message: string, ...args: unknown[]): void => {
      if (ORDER[name] < min) return;
      try {
        sink[name](`[purpleume] ${redactString(message)}`, ...args.map((a) => redact(a)));
      } catch {
        // Logging must never break the room.
      }
    };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}
