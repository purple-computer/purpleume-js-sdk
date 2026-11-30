/**
 * Exponential backoff with full jitter: a uniform random delay in
 * `[0, min(maxDelayMs, initialDelayMs * 2^(attempt-1))]`.
 *
 * Full jitter (rather than "delay plus a little noise") spreads a crowd of
 * clients that lost the same node over the whole window.
 */
export function backoffDelay(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const exp = Math.min(Math.max(attempt, 1) - 1, 30);
  const ceiling = Math.min(maxDelayMs, initialDelayMs * 2 ** exp);
  return Math.round(random() * ceiling);
}
