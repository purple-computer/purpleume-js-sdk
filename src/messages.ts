/**
 * The messages of a room (docs/data.md): a WebSocket of their own next to the
 * call.
 *
 * This class knows nothing of the room, and the room only starts, pauses and
 * stops it. Nothing in here throws into the room or makes it reconnect:
 * whatever happens to the messages, the call goes on.
 */
import type { MessagesState, SendMessageOptions, SentMessage } from './api.js';
import { backoffDelay } from './backoff.js';
import { err, fromWireError, type PurpleumeErrorImpl } from './errors.js';
import type { Logger } from './logger.js';

const HELLO_TIMEOUT_MS = 10_000;
const ACK_TIMEOUT_MS = 10_000;
/** How long a send waits for a connection that is being opened (#234). */
const OPEN_WAIT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;
const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;
/** A connection that held this long starts the backoff over. */
const STABLE_MS = 10_000;
const MAX_TO = 16;
const TOPIC = /^[A-Za-z0-9_.:-]{1,64}$/;

/** `joined.data`. */
export interface DataOffer {
  ticket: string;
  maxPayloadBytes?: number;
}

/** A message as it came in. */
export interface IncomingMessage {
  payload: string;
  topic?: string;
  from?: { sid: string; identity: string };
  sentAt: number;
}

export interface MessageHandlers {
  message(message: IncomingMessage): void;
  /** `lost`: messages for this client were dropped (close `4413`, docs/data.md 6). */
  state(state: MessagesState, lost: boolean): void;
  /** Whether the page is in the background. */
  hidden(): boolean;
}

interface Pending {
  resolve(sent: SentMessage): void;
  reject(reason: PurpleumeErrorImpl): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * `/data` next to the signaling path: `/rtc` is replaced, any other path
 * keeps its prefix (`wss://host/proxy` gives `wss://host/proxy/data`), as in
 * the Go and Python SDKs. Text only: React Native's `URL` cannot be changed.
 */
export function dataUrl(rtcUrl: string): string {
  const base = rtcUrl.replace(/[?#].*$/, '').replace(/\/+$/, '');
  if (base.endsWith('/rtc')) return `${base.slice(0, -'/rtc'.length)}/data?v=1`;
  return `${base}/data?v=1`;
}

/** Whether to connect again by ourselves after this close code; otherwise the next `joined` decides (docs/data.md 6). */
function retries(code: number): boolean {
  switch (code) {
    case 4002:
    case 4404:
    case 4408:
    case 4413:
    case 4503:
      return true;
    default:
      return code < 4000 || code > 4999;
  }
}

function byteLength(s: string): number {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
}

export class MessageConnection {
  private _state: MessagesState = 'off';
  private url = '';
  private sid = '';
  private offer: DataOffer | undefined;
  private ws: WebSocket | undefined;
  private canSend = true;
  private nextId = 1;
  private attempt = 0;
  private openedAt = 0;
  private lastReceivedAt = 0;
  /** The call is away: no new attempts until it is back. */
  private paused = false;
  private stopped = false;
  private readonly pending = new Map<number, Pending>();
  /** Sends that wait for the connection being opened (#234). */
  private readonly opening = new Set<(open: boolean) => void>();
  /** The connection of this session has been open once. */
  private opened = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly log: Logger,
    private readonly handlers: MessageHandlers,
  ) {}

  get state(): MessagesState {
    return this._state;
  }

  /** The call is (again) connected: `joined` came from `rtcUrl` for the session `sid`. */
  update(rtcUrl: string, sid: string, offer: unknown): void {
    if (this.stopped) return;
    this.paused = false;
    const o = offer as Partial<DataOffer> | null | undefined;
    if (!o || typeof o.ticket !== 'string' || o.ticket === '') {
      this.offer = undefined;
      this.drop(1000);
      this.setState('unavailable');
      return;
    }
    const url = dataUrl(rtcUrl);
    const same = this.ws !== undefined && url === this.url && sid === this.sid;
    this.url = url;
    this.sid = sid;
    this.offer = { ticket: o.ticket, ...(typeof o.maxPayloadBytes === 'number' ? { maxPayloadBytes: o.maxPayloadBytes } : {}) };
    if (same) {
      // The session was resumed: the network has probably changed under us.
      this.probe();
      return;
    }
    this.drop(1000);
    this.attempt = 0;
    this.opened = false;
    this.connect();
  }

  /** The call lost its connection. An open socket is kept: it may outlive that. */
  pause(): void {
    this.paused = true;
    this.settleOpening(false);
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  /** The call has ended. */
  stop(): void {
    this.stopped = true;
    this.drop(1000);
    this._state = 'off';
    this.settleOpening(false);
  }

  /** Find out now whether the socket is still there. */
  probe(): void {
    if (!this.ws || this._state !== 'open' || this.probeTimer !== undefined) return;
    this.transmit({ type: 'ping', id: this.nextId++ });
    // Whatever arrives stops the timer (receive).
    this.probeTimer = setTimeout(() => this.lost(1006, 'no answer', true), PROBE_TIMEOUT_MS);
  }

  send(payload: string, options: SendMessageOptions = {}): Promise<SentMessage> {
    return new Promise<SentMessage>((resolve, reject) => {
      const invalid = (message: string): void => reject(err('invalid_request', message, { retryable: false }));
      const max = this.offer?.maxPayloadBytes ?? 4096;
      const { topic, to } = options ?? {};
      if (typeof payload !== 'string' || payload === '') return invalid('the payload must be a non-empty string');
      if (byteLength(payload) > max) return invalid(`the payload is longer than ${max} bytes`);
      if (topic !== undefined && (typeof topic !== 'string' || !TOPIC.test(topic))) {
        return invalid('a topic has 1 to 64 letters, digits or _ . : -');
      }
      const list = typeof to === 'string' ? [to] : to;
      if (list !== undefined && (!Array.isArray(list) || list.length < 1 || list.length > MAX_TO || !list.every((s) => typeof s === 'string'))) {
        return invalid(`"to" names 1 to ${MAX_TO} identities`);
      }
      if (this._state === 'connecting' && !this.opened && !this.stopped && !this.paused) {
        // Being opened for the first time in this session (right after
        // joined): wait for it a moment rather than fail. After a break the
        // send fails at once, as before (docs/data.md 6). Nothing was sent yet, so this cannot
        // deliver a message twice.
        const timer = setTimeout(() => done(false), OPEN_WAIT_MS);
        const done = (open: boolean): void => {
          clearTimeout(timer);
          this.opening.delete(done);
          if (open) this.send(payload, options).then(resolve, reject);
          else reject(err('not_connected', 'messages are not connected'));
        };
        this.opening.add(done);
        return;
      }
      if (!this.ws || this._state !== 'open') return reject(err('not_connected', 'messages are not connected'));
      if (!this.canSend) return reject(err('forbidden', 'the token does not allow sending messages', { retryable: false }));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(err('timeout', 'the server did not confirm the message; it may have been delivered'));
      }, ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.transmit({
        type: 'message',
        id,
        payload,
        ...(topic !== undefined ? { topic } : {}),
        ...(list !== undefined ? { to: list } : {}),
      });
    });
  }

  private connect(): void {
    const offer = this.offer;
    if (this.stopped || this.paused || !offer) return;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.setState('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      this.log.debug('messages: WebSocket constructor threw', e);
      this.retry();
      return;
    }
    this.ws = ws;
    this.nextId = 1;
    this.helloTimer = setTimeout(() => this.lost(1006, 'not ready in time', true), HELLO_TIMEOUT_MS);
    ws.onopen = () => this.transmit({ type: 'hello', participantSid: this.sid, ticket: offer.ticket });
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws === ws) this.receive(ev.data);
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws === ws) this.lost(ev.code || 1006, ev.reason ?? '', false);
    };
    ws.onerror = () => undefined; // a close follows
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    let m: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== 'object') return;
      m = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    this.lastReceivedAt = Date.now();
    if (this.probeTimer !== undefined) clearTimeout(this.probeTimer);
    this.probeTimer = undefined;
    switch (m['type']) {
      case 'ready':
        this.ready(m);
        break;
      case 'message':
        this.incoming(m);
        break;
      case 'ack':
        this.settle(m['replyTo'])?.resolve({ recipients: typeof m['recipients'] === 'number' ? m['recipients'] : 0 });
        break;
      case 'error': {
        // "Nobody addressed is in the room" keeps its name here; the
        // signaling `not_found` means something else.
        const error =
          m['code'] === 'not_found'
            ? err('not_found', typeof m['message'] === 'string' ? m['message'] : 'nobody addressed is in the room')
            : fromWireError(m);
        this.settle(m['replyTo'])?.reject(error);
        break;
      }
      default:
        break; // pong, or something newer than this SDK
    }
  }

  private ready(m: Record<string, unknown>): void {
    if (this._state === 'open') return;
    if (this.helloTimer !== undefined) clearTimeout(this.helloTimer);
    this.helloTimer = undefined;
    this.canSend = m['canSend'] !== false;
    this.openedAt = Date.now();
    this.keepalive(typeof m['pingIntervalMs'] === 'number' && m['pingIntervalMs'] > 0 ? m['pingIntervalMs'] : 25_000);
    this.setState('open');
  }

  private incoming(m: Record<string, unknown>): void {
    if (typeof m['payload'] !== 'string') return;
    const from = m['from'] as { sid?: unknown; identity?: unknown } | undefined;
    const sentAt = typeof m['sentAt'] === 'string' ? Date.parse(m['sentAt']) : NaN;
    this.handlers.message({
      payload: m['payload'],
      ...(typeof m['topic'] === 'string' ? { topic: m['topic'] } : {}),
      ...(from && typeof from.sid === 'string' && typeof from.identity === 'string'
        ? { from: { sid: from.sid, identity: from.identity } }
        : {}),
      sentAt: Number.isNaN(sentAt) ? Date.now() : sentAt,
    });
  }

  private settle(replyTo: unknown): Pending | undefined {
    if (typeof replyTo !== 'number') return undefined;
    const p = this.pending.get(replyTo);
    if (!p) return undefined;
    this.pending.delete(replyTo);
    clearTimeout(p.timer);
    return p;
  }

  /** As on the signaling connection: silence counts only while this timer runs on time. */
  private keepalive(intervalMs: number): void {
    let lastTick = Date.now();
    let countFrom = lastTick;
    this.pingTimer = setInterval(() => {
      const now = Date.now();
      if (now - lastTick > intervalMs * 1.5) countFrom = now;
      lastTick = now;
      if (now - Math.max(this.lastReceivedAt, countFrom) >= (this.handlers.hidden() ? 3 : 2) * intervalMs) {
        this.lost(1006, 'no response', true);
        return;
      }
      this.transmit({ type: 'ping', id: this.nextId++ });
    }, intervalMs);
  }

  private transmit(m: Record<string, unknown>): void {
    try {
      if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
    } catch (e) {
      this.log.debug('messages: could not send', e);
    }
  }

  /** The socket is gone, or (`close`) given up by us. */
  private lost(code: number, reason: string, close: boolean): void {
    const stable = this._state === 'open' && Date.now() - this.openedAt >= STABLE_MS;
    this.log.info(`messages: connection closed (${code})`, reason);
    this.drop(close ? 1000 : undefined);
    if (stable) this.attempt = 0;
    if (retries(code)) {
      // 4413: too much was waiting for us and the server dropped it (docs/data.md 6, 7).
      this.setState('connecting', code === 4413);
      this.retry();
    } else {
      // The next `joined` brings a new ticket, or the call is ending.
      this.offer = undefined;
      this.setState('unavailable');
    }
  }

  private retry(): void {
    if (this.stopped || this.paused || this.retryTimer !== undefined) return;
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, backoffDelay(this.attempt, FIRST_DELAY_MS, MAX_DELAY_MS));
  }

  /** Let go of the socket and of everything that waits for it. */
  private drop(closeCode: number | undefined): void {
    for (const t of [this.retryTimer, this.helloTimer, this.probeTimer]) if (t !== undefined) clearTimeout(t);
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.retryTimer = this.helloTimer = this.probeTimer = undefined;
    this.pingTimer = undefined;
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      if (closeCode !== undefined) {
        try {
          ws.close(closeCode);
        } catch {
          // Already closing or closed.
        }
      }
    }
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      clearTimeout(p.timer);
      p.reject(err('connection_failed', 'the connection for messages was lost; the message may have been delivered'));
    }
  }

  private setState(state: MessagesState, lost = false): void {
    if (this._state === state || this.stopped) return;
    this._state = state;
    this.handlers.state(state, lost);
    if (state === 'open') this.opened = true;
    if (state !== 'connecting') this.settleOpening(state === 'open');
  }

  private settleOpening(open: boolean): void {
    for (const done of [...this.opening]) done(open);
  }
}
