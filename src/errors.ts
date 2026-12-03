import type { PurpleumeErrorCode } from './api.js';

/** Optional details of a {@link PurpleumeErrorImpl}. */
export interface ErrorDetails {
  retryable?: boolean | undefined;
  retryAfterMs?: number | undefined;
  reason?: string | undefined;
  limit?: string | undefined;
  cause?: unknown;
}

const RETRYABLE: ReadonlySet<PurpleumeErrorCode> = new Set<PurpleumeErrorCode>([
  'rate_limited',
  'region_at_capacity',
  'connection_failed',
  'timeout',
  'device_in_use',
  'internal',
]);

/**
 * Marks every PurpleumeError, whichever copy of the class made it. The two
 * entry points (`@purpleume/rtc` and `@purpleume/rtc/rtt`) are built as
 * self-contained files, so a page that loads both has two copies of the
 * class; `instanceof` goes by this mark, not by the prototype chain.
 */
const BRAND = Symbol.for('@purpleume/rtc:error');

/** The one error class of the SDK (exported publicly as `PurpleumeError`). */
export class PurpleumeErrorImpl extends Error {
  static override [Symbol.hasInstance](value: unknown): boolean {
    // The prototype check first: compilers that turn classes into functions
    // (Babel, as in React Native's Metro) test `this instanceof Class` at the
    // top of the constructor, before the brand is set. The brand recognises
    // errors of another copy of the SDK.
    if (Function.prototype[Symbol.hasInstance].call(this, value)) return true;
    return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[BRAND] === true;
  }

  override readonly name = 'PurpleumeError' as const;
  readonly code: PurpleumeErrorCode;
  readonly retryable: boolean;
  // `declare`: an absent optional must not exist as an own `undefined` property.
  declare readonly retryAfterMs?: number;
  declare readonly reason?: string;
  declare readonly limit?: string;
  declare readonly cause?: unknown;

  constructor(code: PurpleumeErrorCode, message: string, details: ErrorDetails = {}) {
    super(message);
    // Keep `instanceof` working when a consumer's toolchain down-levels classes.
    Object.setPrototypeOf(this, new.target.prototype);
    // Not enumerable: it is not part of what an error looks like.
    Object.defineProperty(this, BRAND, { value: true });
    this.code = code;
    this.retryable = details.retryable ?? RETRYABLE.has(code);
    if (details.retryAfterMs !== undefined) this.retryAfterMs = details.retryAfterMs;
    if (details.reason !== undefined) this.reason = details.reason;
    if (details.limit !== undefined) this.limit = details.limit;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/** Shorthand constructor. */
export function err(code: PurpleumeErrorCode, message: string, details?: ErrorDetails): PurpleumeErrorImpl {
  return new PurpleumeErrorImpl(code, message, details);
}

/** Wrap anything thrown into a PurpleumeError, keeping existing ones as they are. */
export function toError(e: unknown, fallback: PurpleumeErrorCode = 'unknown', message?: string): PurpleumeErrorImpl {
  if (e instanceof PurpleumeErrorImpl) return e;
  const text = message ?? (e instanceof Error ? e.message : 'unexpected error');
  return new PurpleumeErrorImpl(fallback, text, { cause: e });
}

/** A string shaped like a server error code (lowercase snake case). */
const CODE_SHAPE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Map a signaling error code (protocol section 5.3) to the public code.
 * Wire-only codes are folded into the closest public one. A code this
 * version does not know is passed through unchanged (api.ts: the union may
 * gain members), so a newer server's code is not lost; `unknown` is only for
 * a missing or malformed code.
 */
export function publicCode(wire: string | undefined): PurpleumeErrorCode {
  switch (wire) {
    case 'invalid_request':
    case 'unauthorized':
    case 'forbidden':
    case 'account_suspended':
    case 'rate_limited':
    case 'limit_exceeded':
    case 'region_unknown':
    case 'region_at_capacity':
    case 'moderation_unavailable_in_region':
    case 'payment_method_required':
    case 'webhook_disabled':
    case 'internal':
      return wire;
    case 'token_expired':
    case 'region_mismatch':
      return 'unauthorized';
    case 'banned':
      return 'forbidden';
    // The thing addressed is gone; api.ts documents that as `not_connected`.
    case 'not_found':
      return 'not_connected';
    case 'negotiation_failed':
      return 'connection_failed';
    case undefined:
      return 'unknown';
    default:
      // Unknown to this version: passed through as the server wrote it.
      return CODE_SHAPE.test(wire) ? (wire as PurpleumeErrorCode) : 'unknown';
  }
}

/**
 * The limit identifier the server sent (`error.limit`, `rejected[].limit`),
 * unchanged: unknown values are passed on. `undefined` when it sent none.
 */
export function limitName(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

/** Build the error for a signaling `error` message. */
export function fromWireError(e: {
  code?: unknown;
  message?: unknown;
  retryAfter?: unknown;
  reason?: unknown;
  limit?: unknown;
}): PurpleumeErrorImpl {
  const wire = typeof e.code === 'string' ? e.code : undefined;
  const code = publicCode(wire);
  const message = typeof e.message === 'string' && e.message !== '' ? e.message : `server error: ${wire ?? 'unknown'}`;
  const retryAfterMs = typeof e.retryAfter === 'number' && e.retryAfter > 0 ? e.retryAfter * 1000 : undefined;
  // A rejected token never becomes valid by itself; a new one is needed.
  const retryable = code === 'unauthorized' ? false : undefined;
  // Passed on as the server wrote it: new reasons appear without a new SDK.
  const reason = typeof e.reason === 'string' && e.reason !== '' ? e.reason : undefined;
  return new PurpleumeErrorImpl(code, message, { retryAfterMs, retryable, reason, limit: limitName(e.limit) });
}

/** Public code implied by a WebSocket close code when no `error` message was seen. */
export function codeForClose(closeCode: number): PurpleumeErrorCode {
  switch (closeCode) {
    case 4400:
      return 'invalid_request';
    case 4401:
      return 'unauthorized';
    case 4000:
    case 4403:
      return 'forbidden';
    case 4429:
      return 'rate_limited';
    case 4503:
      return 'region_at_capacity';
    default:
      return 'connection_failed';
  }
}
