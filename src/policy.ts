import type { DisconnectReason, ReconnectPolicy } from './api.js';
import { backoffDelay } from './backoff.js';

/** What a WebSocket close code asks the client to do (protocol section 6). */
export type CloseAction =
  /** The session is over; do not come back. */
  | { kind: 'final'; reason: DisconnectReason }
  /** Reconnect with `resume` and backoff. */
  | { kind: 'resume' }
  /** The node drained: join afresh, no `resume`. */
  | { kind: 'fresh' }
  /** The token was rejected: fetch a new one and join once. */
  | { kind: 'token' }
  /** Wait `retryAfter`, then reconnect with backoff. */
  | { kind: 'rateLimited' }
  /** The region is full: slower backoff. */
  | { kind: 'capacity' };

/** Classify a close code. Unknown 4xxx codes mean "do not retry"; anything else unknown is a network fault. */
export function classifyClose(code: number): CloseAction {
  switch (code) {
    case 1000:
      // A normal close the client did not ask for: the server is done with us.
      return { kind: 'final', reason: 'unknown' };
    case 4000:
      return { kind: 'final', reason: 'kicked' };
    case 4001:
      return { kind: 'final', reason: 'room_closed' };
    case 4002:
      return { kind: 'fresh' };
    case 4003:
      return { kind: 'final', reason: 'replaced' };
    case 4400:
      return { kind: 'final', reason: 'protocol_error' };
    case 4401:
      return { kind: 'token' };
    case 4403:
      return { kind: 'final', reason: 'forbidden' };
    case 4408:
      return { kind: 'resume' };
    case 4429:
      return { kind: 'rateLimited' };
    case 4503:
      return { kind: 'capacity' };
    default:
      return code >= 4000 && code <= 4999 ? { kind: 'final', reason: 'unknown' } : { kind: 'resume' };
  }
}

/**
 * The close code a `kicked` message announces by its reason (protocol,
 * `kicked`): the server is done with the participant, so a close that then
 * arrives with another code (a 1006 when the socket drops before the close
 * frame) ends the room all the same instead of rejoining. An unknown reason
 * counts as `kicked` (4000).
 */
export function closeCodeForKicked(reason: string | undefined): number {
  switch (reason) {
    case 'room_closed':
      return 4001;
    case 'replaced':
      return 4003;
    case 'account_suspended':
    case 'free_allowance_exhausted':
    case 'spending_limit':
      return 4403;
    default:
      return 4000;
  }
}

/** The reason to report when the close is retryable but reconnection is disabled or impossible. */
export function reasonWithoutRetry(action: CloseAction, code: number): DisconnectReason {
  switch (action.kind) {
    case 'final':
      return action.reason;
    case 'fresh':
      return 'server_restart';
    case 'token':
      return 'unauthorized';
    case 'rateLimited':
      return 'rate_limited';
    case 'capacity':
      return 'region_at_capacity';
    case 'resume':
      return code === 4408 ? 'idle_timeout' : 'reconnect_failed';
  }
}

/** {@link ReconnectPolicy} with every default filled in. */
export interface ResolvedPolicy {
  maxAttempts: number;
  initialDelayMs: number;
  maxDelayMs: number;
  /**
   * Keep trying past `maxAttempts` until this long after the end of the
   * server's resume window, measured from the drop. Only when the
   * application left `maxAttempts` at its default; `0` otherwise.
   */
  pastWindowMs: number;
}

/**
 * How long the default policy goes on after the resume window (60 s) has
 * ended: long enough for a join as a new session once the network is back.
 */
export const PAST_WINDOW_MS = 60_000;

/** Apply the defaults of api.ts (10 attempts, 300 ms, 5000 ms, and on until a minute after the resume window). */
export function resolvePolicy(policy: ReconnectPolicy | false | undefined): ResolvedPolicy | undefined {
  if (policy === false) return undefined;
  const valid = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const pick = (v: number | undefined, d: number): number => (valid(v) ? v : d);
  const initialDelayMs = pick(policy?.initialDelayMs, 300);
  return {
    maxAttempts: Math.floor(pick(policy?.maxAttempts, 10)),
    initialDelayMs,
    maxDelayMs: Math.max(pick(policy?.maxDelayMs, 5000), initialDelayMs),
    pastWindowMs: valid(policy?.maxAttempts) ? 0 : PAST_WINDOW_MS,
  };
}

/**
 * Whether a reconnect gives up before attempt `attempt` (1-based).
 * @param elapsedMs - Time since the connection dropped.
 * @param resumeWindowMs - The server's resume window (`joined.resumeWindowMs`).
 */
export function reconnectExhausted(policy: ResolvedPolicy, attempt: number, elapsedMs: number, resumeWindowMs: number): boolean {
  if (attempt <= policy.maxAttempts) return false;
  return policy.pastWindowMs <= 0 || elapsedMs >= resumeWindowMs + policy.pastWindowMs;
}

/** Jitter for a rejoin after a drained node closed us (`4002`): "immediately, small jitter". */
export const FRESH_JITTER_MS = 250;

/**
 * Delay before reconnect attempt `attempt` (1-based).
 * @param retryAfterMs - The server's `retryAfter`, with `rateLimited` and `capacity`.
 */
export function reconnectDelay(
  action: CloseAction,
  attempt: number,
  policy: ResolvedPolicy,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
): number {
  switch (action.kind) {
    case 'fresh':
      return Math.round(random() * FRESH_JITTER_MS);
    case 'capacity':
      // Section 6: start at 2 s, cap 30 s. Never earlier than a `retryAfter`
      // the server sent (always with `token_in_use`, section 5.3).
      return Math.max(
        retryAfterMs ?? 0,
        backoffDelay(attempt, Math.max(policy.initialDelayMs, 2000), Math.max(policy.maxDelayMs, 30_000), random),
      );
    case 'rateLimited':
      // Never earlier than the server asked (at least 1 s), then the usual backoff on top.
      return Math.max(retryAfterMs ?? 0, 1000) + backoffDelay(attempt, policy.initialDelayMs, policy.maxDelayMs, random);
    default:
      return backoffDelay(attempt, policy.initialDelayMs, policy.maxDelayMs, random);
  }
}
