import type { Logger } from './logger.js';

type Listener<T> = (event: T) => void;
type AnyListener = (event: never) => void;

/** Minimal typed event emitter. Listener exceptions are logged, never propagated. */
export class Emitter<M extends object> {
  // Keyed by the listener the caller passed, so `off` also removes `once` wrappers.
  private readonly listeners = new Map<keyof M, Map<AnyListener, AnyListener>>();

  constructor(private readonly log: Logger) {}

  on<E extends keyof M>(event: E, listener: Listener<M[E]>): void {
    this.add(event, listener, listener);
  }

  once<E extends keyof M>(event: E, listener: Listener<M[E]>): void {
    const wrapper: Listener<M[E]> = (payload) => {
      this.off(event, listener);
      listener(payload);
    };
    this.add(event, listener, wrapper);
  }

  off<E extends keyof M>(event: E, listener: Listener<M[E]>): void {
    this.listeners.get(event)?.delete(listener as AnyListener);
  }

  emit<E extends keyof M>(event: E, payload: M[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    // Copy: a listener may add or remove listeners while we iterate.
    for (const fn of [...set.values()]) {
      try {
        (fn as unknown as Listener<M[E]>)(payload);
      } catch (e) {
        this.log.error(`listener for "${String(event)}" threw`, e);
      }
    }
  }

  private add<E extends keyof M>(event: E, key: Listener<M[E]>, fn: Listener<M[E]>): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Map();
      this.listeners.set(event, set);
    }
    // Same listener twice is a no-op (api.ts).
    if (!set.has(key as AnyListener)) set.set(key as AnyListener, fn as AnyListener);
  }
}
