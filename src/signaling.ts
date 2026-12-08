import { err, type PurpleumeErrorImpl } from './errors.js';
import type { Logger } from './logger.js';
import type { ClientMessage, ErrorMessage, ServerMessage } from './protocol.js';
import { pageHidden } from './platform.js';

/**
 * A keepalive tick that comes this much later than scheduled was not delayed
 * by the event loop: the browser throttled the timers of a background tab
 * (Chromium: down to one tick a minute) or froze the page (mobile, laptop lid).
 */
const LATE_TICK_FACTOR = 1.5;
/** Messages that arrive before anyone listens (between `joined` and the room taking over) are kept, up to this many. */
const MAX_BACKLOG = 64;

/** How a signaling connection ended. */
export interface CloseInfo {
  /** WebSocket close code; `1006` when the socket never opened or was dropped locally. */
  code: number;
  reason: string;
  /** The fatal `error` message that preceded the close, if one arrived. */
  fatalError?: ErrorMessage;
  /** The advisory `kicked` message that preceded the close, if one arrived. */
  kicked?: { reason: string; message?: string };
  /** True when the client gave up on the socket itself (liveness timeout, offer timeout). */
  local?: boolean;
}

/** Rejection of anything pending on a connection that closed. */
export class SignalClosedError extends Error {
  constructor(readonly info: CloseInfo) {
    super(`signaling connection closed (${info.code})`);
    this.name = 'SignalClosedError';
  }
}

interface Pending {
  resolve(message: ServerMessage): void;
  reject(reason: SignalClosedError | PurpleumeErrorImpl): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One WebSocket to a media node: frames JSON, numbers requests, matches
 * `replyTo`, and keeps the connection alive with `ping`.
 *
 * The token is only ever sent inside `join`; the URL carries nothing secret.
 */
export class SignalingConnection {

  /** The connection ended without the client asking for it. Fires at most once. */
  onClose: ((info: CloseInfo) => void) | undefined;
  /** Latest signaling round trip measured from `ping`/`pong`. */
  rttMs: number | null = null;

  private ws: WebSocket | undefined;
  private nextId = 1;
  private opened = false;
  private done = false;
  private readonly pending = new Map<number, Pending>();
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private lastReceivedAt = 0;
  private fatalError: ErrorMessage | undefined;
  private kicked: { reason: string; message?: string } | undefined;
  private failOpen: ((e: SignalClosedError | PurpleumeErrorImpl) => void) | undefined;
  private closeInfo: CloseInfo | undefined;
  private readonly closeWaiters: ((info: CloseInfo) => void)[] = [];
  private listener: ((message: ServerMessage) => void) | undefined;
  private backlog: ServerMessage[] = [];

  constructor(
    private readonly url: string,
    private readonly log: Logger,
  ) {}

  /**
   * Messages that are not a reply to a pending request. Messages that came
   * in before a listener was set are delivered when it is.
   */
  get onMessage(): ((message: ServerMessage) => void) | undefined {
    return this.listener;
  }

  set onMessage(listener: ((message: ServerMessage) => void) | undefined) {
    this.listener = listener;
    if (!listener) return;
    for (const m of this.backlog.splice(0)) listener(m);
  }

  /** `join` (always the first message) was sent on this connection. */
  get joinSent(): boolean {
    return this.nextId > 1;
  }

  /** True between a successful `open` and the close. */
  get isOpen(): boolean {
    return this.opened && !this.done;
  }

  /** Open the socket. Rejects with {@link SignalClosedError} or a `timeout` error. */
  open(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (e) {
        this.done = true;
        this.log.debug('WebSocket constructor threw', e);
        reject(new SignalClosedError({ code: 1006, reason: 'cannot open', local: true }));
        return;
      }
      this.ws = ws;
      const timer = setTimeout(() => {
        this.failOpen = undefined;
        this.close();
        reject(err('timeout', `the server did not accept the connection within ${timeoutMs} ms`));
      }, timeoutMs);
      this.failOpen = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      ws.onopen = () => {
        clearTimeout(timer);
        this.failOpen = undefined;
        this.opened = true;
        this.lastReceivedAt = Date.now();
        resolve();
      };
      ws.onmessage = (ev: MessageEvent) => this.handleFrame(ev.data);
      ws.onclose = (ev: CloseEvent) => this.finish({ code: ev.code || 1006, reason: ev.reason ?? '' }, true);
      // An error is always followed by a close, which carries the code.
      ws.onerror = () => undefined;
    });
  }

  /** Send a message. Returns the id it was given (ids increase per connection). */
  send(message: ClientMessage): number {
    const id = this.nextId++;
    if (!this.ws || !this.isOpen) return id;
    try {
      this.ws.send(JSON.stringify({ ...message, id }));
    } catch (e) {
      this.log.debug(`could not send ${message.type}`, e);
    }
    return id;
  }

  /**
   * Send a message and wait for the server message that carries its id in
   * `replyTo` (`joined`, `answer`, or an `error`). Rejects with
   * {@link SignalClosedError} when the connection ends first, or a `timeout` error.
   */
  request(message: ClientMessage, timeoutMs: number): Promise<ServerMessage> {
    return new Promise<ServerMessage>((resolve, reject) => {
      if (!this.isOpen) {
        reject(new SignalClosedError(this.closeInfo ?? { code: 1006, reason: 'not open', local: true }));
        return;
      }
      const id = this.send(message);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(err('timeout', `no reply to ${message.type} within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  /**
   * Send `ping` every `intervalMs` and give up on the socket when nothing at
   * all arrived for twice that long (protocol section 5.1).
   *
   * "Nothing arrived" is only evidence while this timer runs on time. In a
   * background tab the browser throttles timers, and a frozen page runs none
   * at all: the clock then shows a long silence in which no ping was sent
   * and no pong could have been processed. So:
   *
   * - A tick that comes late never condemns the socket by the clock. It
   *   sends a ping as a probe; the socket is dead only if a later tick finds
   *   that probe unanswered after two intervals. The 2 x interval countdown
   *   for on-time ticks starts again from the late tick.
   * - While the page is hidden, on-time ticks allow three intervals instead
   *   of two (the server's own idle timeout), since timers there are
   *   aligned and budgeted by the browser.
   *
   * @param hidden - Whether the page is in the background; injectable for tests.
   */
  startKeepalive(intervalMs: number, hidden: () => boolean = pageHidden): void {
    this.stopKeepalive();
    if (!(intervalMs > 0)) return;
    const started = Date.now();
    this.lastReceivedAt = started;
    let lastTickAt = started;
    let countFrom = started;
    let probeAt: number | undefined;
    this.pingTimer = setInterval(() => {
      const now = Date.now();
      const late = now - lastTickAt > intervalMs * LATE_TICK_FACTOR;
      lastTickAt = now;
      let dead: boolean;
      if (late) {
        const unanswered = probeAt !== undefined && this.lastReceivedAt < probeAt;
        dead = unanswered && probeAt !== undefined && now - probeAt >= 2 * intervalMs;
        if (!unanswered) probeAt = now;
        countFrom = now;
      } else {
        probeAt = undefined;
        dead = now - Math.max(this.lastReceivedAt, countFrom) >= (hidden() ? 3 : 2) * intervalMs;
      }
      if (dead) {
        this.log.warn('signaling connection is silent, reconnecting');
        this.drop();
        return;
      }
      this.send({ type: 'ping', ts: now });
    }, intervalMs);
  }

  /**
   * Send a `ping` right away, outside the schedule: when the page returns to
   * the foreground, so a socket that died meanwhile is noticed (and a live
   * one confirmed) without waiting for the next tick.
   */
  probe(): void {
    if (this.isOpen) this.send({ type: 'ping', ts: Date.now() });
  }

  /** Resolve with the close details once the connection has ended, or `undefined` after `ms`. */
  waitClosed(ms: number): Promise<CloseInfo | undefined> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), ms);
      this.closeWaiters.push((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  /** Close on purpose. `onClose` is not called; pending requests are rejected. */
  close(code = 1000): void {
    const ws = this.ws;
    this.finish({ code: 1006, reason: 'closed by client', local: true }, false);
    try {
      ws?.close(code);
    } catch {
      // Already closing or closed.
    }
  }

  /**
   * Close and give the session up. `leave` goes out even while `joined` is
   * still on its way: the server handles messages in order, and without it
   * would hold the session for the resume window, visible to the others.
   */
  leave(): void {
    // `join` must be the first message; before it there is no session to leave.
    if (this.joinSent) this.send({ type: 'leave' });
    this.close();
  }

  /** Treat the connection as dead (it may still look open) and report it through `onClose`. */
  drop(): void {
    const ws = this.ws;
    this.finish({ code: 1006, reason: 'no response', local: true }, true);
    try {
      ws?.close();
    } catch {
      // Already closing or closed.
    }
  }

  private stopKeepalive(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }

  private handleFrame(data: unknown): void {
    if (this.done || typeof data !== 'string') return;
    let message: ServerMessage;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== 'object' || typeof (parsed as ServerMessage).type !== 'string') return;
      message = parsed as ServerMessage;
    } catch {
      this.log.debug('ignored a frame that is not JSON');
      return;
    }
    this.lastReceivedAt = Date.now();

    if (message.type === 'pong') {
      const ts = message['ts'];
      if (typeof ts === 'number') this.rttMs = Math.max(0, Date.now() - ts);
      return;
    }
    if (message.type === 'error' && message['fatal'] === true) this.fatalError = message as unknown as ErrorMessage;
    if (message.type === 'kicked' && typeof message['reason'] === 'string') {
      const text = message['message'];
      this.kicked = typeof text === 'string' ? { reason: message['reason'], message: text } : { reason: message['reason'] };
    }

    const replyTo = message.replyTo;
    if (typeof replyTo === 'number') {
      const pending = this.pending.get(replyTo);
      if (pending) {
        this.pending.delete(replyTo);
        clearTimeout(pending.timer);
        pending.resolve(message);
        return;
      }
    }
    if (this.listener) this.listener(message);
    else if (this.backlog.length < MAX_BACKLOG) this.backlog.push(message);
  }

  private finish(base: CloseInfo, notify: boolean): void {
    if (this.done) return;
    this.done = true;
    this.stopKeepalive();
    const info: CloseInfo = { ...base };
    if (this.fatalError) info.fatalError = this.fatalError;
    if (this.kicked) info.kicked = this.kicked;
    this.closeInfo = info;

    const ws = this.ws;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
    }
    const closed = new SignalClosedError(info);
    this.failOpen?.(closed);
    this.failOpen = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(closed);
    }
    this.pending.clear();
    for (const w of this.closeWaiters.splice(0)) w(info);
    if (notify) this.onClose?.(info);
  }
}
