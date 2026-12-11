import { err, type PurpleumeErrorImpl } from './errors.js';

/** A promise with its settle functions exposed. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: PurpleumeErrorImpl): void;
  settled: boolean;
}

/** Create a deferred whose rejection never counts as "unhandled". */
export function deferred<T>(): Deferred<T> {
  let res!: (v: T) => void;
  let rej!: (e: PurpleumeErrorImpl) => void;
  const promise = new Promise<T>((resolve, reject) => {
    res = resolve;
    rej = reject;
  });
  // Callers may or may not await it (auto-subscribe has no caller at all).
  promise.catch(() => undefined);
  const d: Deferred<T> = {
    promise,
    settled: false,
    resolve(value) {
      d.settled = true;
      res(value);
    },
    reject(reason) {
      d.settled = true;
      rej(reason);
    },
  };
  return d;
}

/** Resolve after `ms`. Uses the global timer so tests can drive it. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reject with `timeout` when `promise` has not settled after `ms`. A string
 * `onTimeout` returns is added to the message, to say where things stood.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string, onTimeout?: () => string | void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const detail = onTimeout?.();
      reject(err('timeout', `${what} timed out after ${ms} ms${detail ? ` (${detail})` : ''}`));
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export const noop = (): void => undefined;

/** A duration for a message: `12.3 s`. */
export function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}
