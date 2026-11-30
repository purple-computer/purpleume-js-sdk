import type { PurpleumeErrorImpl } from './errors.js';
import { toError } from './errors.js';
import { deferred, type Deferred } from './util.js';

/**
 * Serialises offers: the protocol allows one outstanding offer, and every
 * offer carries the complete desired state, so any number of changes made
 * while an offer is in flight collapse into exactly one follow-up offer.
 */
export class Negotiator {
  private dirty = false;
  private iceRestart = false;
  private running = false;
  private stopped: PurpleumeErrorImpl | undefined;
  private waiters: Deferred<void>[] = [];
  // Requests the running cycle is serving, and whether it restarts ICE.
  private current: Deferred<void>[] = [];
  private currentIceRestart = false;
  // Bumped whenever the signaling connection (or the PeerConnection) under a
  // running cycle goes away; that cycle's outcome is then ignored.
  private epoch = 0;

  /**
   * @param run - Performs one offer/answer exchange. It reads the desired state itself.
   * @param ready - False while there is no usable signaling connection.
   */
  constructor(
    private readonly run: (iceRestart: boolean) => Promise<void>,
    private readonly ready: () => boolean,
  ) {}

  /**
   * Ask for an offer that reflects the state as of now. Resolves when such an
   * offer has been answered; a signaling drop in between does not reject it,
   * the request is carried over to the next connection.
   */
  request(options: { iceRestart?: boolean } = {}): Promise<void> {
    if (this.stopped) return Promise.reject(this.stopped);
    this.dirty = true;
    if (options.iceRestart) this.iceRestart = true;
    const waiter = deferred<void>();
    this.waiters.push(waiter);
    this.kick();
    return waiter.promise;
  }

  /** Start the loop if there is work and nothing is running. */
  kick(): void {
    if (this.running || !this.dirty || this.stopped || !this.ready()) return;
    this.running = true;
    const epoch = this.epoch;
    // A microtask, so changes made in the same tick share one offer.
    void Promise.resolve().then(() => this.loop(epoch));
  }

  /**
   * The connection under the current cycle is gone. Abandon the cycle and
   * keep what was asked for; call `kick()` (or `request`) once reconnected.
   */
  reset(): void {
    this.epoch++;
    this.running = false;
    this.waiters.unshift(...this.current.splice(0));
    if (this.currentIceRestart) this.iceRestart = true;
    this.currentIceRestart = false;
    if (this.waiters.length > 0) this.dirty = true;
  }

  /** The room ended: reject everything, now and later. */
  stop(reason: PurpleumeErrorImpl): void {
    this.stopped = reason;
    this.epoch++;
    this.running = false;
    for (const w of this.current.splice(0)) w.reject(reason);
    for (const w of this.waiters.splice(0)) w.reject(reason);
  }

  private async loop(epoch: number): Promise<void> {
    while (this.epoch === epoch && this.dirty && this.ready()) {
      this.dirty = false;
      const iceRestart = this.iceRestart;
      this.iceRestart = false;
      this.current = this.waiters;
      this.currentIceRestart = iceRestart;
      this.waiters = [];
      let failure: PurpleumeErrorImpl | undefined;
      try {
        await this.run(iceRestart);
      } catch (e) {
        failure = toError(e, 'connection_failed');
      }
      // reset() or stop() already dealt with the requests of this cycle.
      if (this.epoch !== epoch) return;
      const batch = this.current;
      this.current = [];
      this.currentIceRestart = false;
      for (const w of batch) {
        if (failure) w.reject(failure);
        else w.resolve();
      }
    }
    if (this.epoch === epoch) this.running = false;
  }
}
