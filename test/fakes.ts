/**
 * Test doubles: a scriptable signaling server behind a mock WebSocket, and
 * mock WebRTC / DOM objects. Everything is delivered through microtasks, so
 * tests run the same under fake timers.
 */
import { vi } from 'vitest';
import { resetEdgeCache } from '../src/edge.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Msg = Record<string, any>;

let current: FakeServer | undefined;

// --- WebSocket ---------------------------------------------------------------

export class FakeWebSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  conn: FakeConn | undefined;

  constructor(readonly url: string) {
    if (!current) throw new Error('no fake server installed');
    current.accept(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('socket is not open');
    this.conn?.receive(JSON.parse(data) as Msg);
  }

  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.conn) this.conn.clientClosed = code ?? 1005;
    void Promise.resolve().then(() => this.onclose?.({ code: code ?? 1005, reason: '' }));
  }
}

/** One accepted connection, seen from the server. */
export class FakeConn {
  readonly received: Msg[] = [];
  /** Code the client closed with, once it did. */
  clientClosed: number | undefined;
  participantSid = '';

  constructor(
    readonly ws: FakeWebSocket,
    private readonly server: FakeServer,
  ) {}

  receive(m: Msg): void {
    this.received.push(m);
    this.server.handle(this, m);
  }

  /** Send a message to the client. */
  send(m: Msg): void {
    const data = JSON.stringify(m);
    void Promise.resolve().then(() => {
      if (this.ws.readyState === 1) this.ws.onmessage?.({ data });
    });
  }

  /** Send a raw frame (not necessarily JSON). */
  sendRaw(data: unknown): void {
    void Promise.resolve().then(() => {
      if (this.ws.readyState === 1) this.ws.onmessage?.({ data });
    });
  }

  /** Close from the server side. */
  close(code: number, reason = ''): void {
    void Promise.resolve().then(() => {
      if (this.ws.readyState === 3) return;
      this.ws.readyState = 3;
      this.ws.onclose?.({ code, reason });
    });
  }

  of(type: string): Msg[] {
    return this.received.filter((m) => m['type'] === type);
  }

  last(type: string): Msg | undefined {
    return this.of(type).at(-1);
  }

  get open(): boolean {
    return this.ws.readyState === 1;
  }
}

export const ICE_SERVERS = [
  { urls: ['stun:turn.sjc.purpleume.com:3478'] },
  { urls: ['turn:turn.sjc.purpleume.com:3478?transport=udp'], username: '1794787200:pa_x', credential: 'turn-secret-1' },
];

/** A scriptable media node. */
export class FakeServer {
  readonly conns: FakeConn[] = [];
  /** Refuse this many upcoming connections (the socket never opens). */
  refuse = 0;
  autoJoin = true;
  autoAnswer = true;
  /** When false, a `resume` join is answered with `resumed: false`. */
  acceptResume = true;
  /** Other participants reported in `joined`. */
  participants: Msg[] = [];
  /** `participant.tracks` of a resumed `joined`. `undefined`: a server that predates the member. */
  ownTracks: Msg[] | undefined;
  grants: Msg = { publish: true, subscribe: true, sources: ['camera', 'microphone', 'screen'] };
  /** `joined.limits.maxResolution`; `undefined`: a server that does not send it. */
  maxResolution: string | undefined;
  moderation: Msg = { enabled: true, available: true, failMode: 'open' };
  iceServers: Msg[] = ICE_SERVERS;
  pingIntervalMs = 10_000;
  /** Return true to take over handling of a message. */
  intercept: ((conn: FakeConn, m: Msg) => boolean | void) | undefined;

  private sessions = 0;
  private tracks = 0;
  private resumeTokens = 0;
  private readonly sids = new Map<string, Map<string, string>>();

  accept(ws: FakeWebSocket): void {
    void Promise.resolve().then(() => {
      if (this.refuse > 0) {
        this.refuse--;
        ws.readyState = 3;
        ws.onclose?.({ code: 1006, reason: '' });
        return;
      }
      const conn = new FakeConn(ws, this);
      ws.conn = conn;
      this.conns.push(conn);
      ws.readyState = 1;
      ws.onopen?.();
    });
  }

  /** Latest connection. */
  get conn(): FakeConn {
    const c = this.conns.at(-1);
    if (!c) throw new Error('no connection yet');
    return c;
  }

  handle(conn: FakeConn, m: Msg): void {
    if (this.intercept?.(conn, m) === true) return;
    switch (m['type']) {
      case 'join':
        if (this.autoJoin) this.joined(conn, m);
        break;
      case 'offer':
        if (this.autoAnswer) this.answer(conn, m);
        break;
      case 'ping':
        conn.send({ type: 'pong', replyTo: m['id'], ts: m['ts'], serverTime: Date.now() });
        break;
      case 'leave':
        conn.close(1000);
        break;
      default:
        break;
    }
  }

  /** Reply `joined` to a `join`. */
  joined(conn: FakeConn, join: Msg, overrides: Msg = {}): void {
    const resumed = !!join['resume'] && this.acceptResume;
    conn.participantSid = resumed ? String(join['resume'].participantSid) : `pa_local_${++this.sessions}`;
    conn.send({
      type: 'joined',
      replyTo: join['id'],
      resumed,
      participant: {
        sid: conn.participantSid,
        identity: 'user-42',
        name: 'Aiko',
        grants: this.grants,
        ...(resumed && this.ownTracks ? { tracks: this.ownTracks } : {}),
      },
      room: { name: 'standup', sid: `rm_${this.sessions}` },
      region: 'sjc',
      iceServers: this.iceServers,
      participants: this.participants,
      limits: {
        maxPublishTracks: 4,
        maxSubscribeTracks: 50,
        maxParticipants: 50,
        maxCameraBitrate: 1_500_000,
        maxScreenBitrate: 2_500_000,
        maxMessageBytes: 65_536,
        ...(this.maxResolution !== undefined ? { maxResolution: this.maxResolution } : {}),
      },
      resumeToken: `rt_resume_token_${++this.resumeTokens}`,
      resumeWindowMs: 60_000,
      pingIntervalMs: this.pingIntervalMs,
      moderation: this.moderation,
      ...overrides,
    });
  }

  /** Reply `answer` to an `offer`. Track sids are stable per session and mid. */
  answer(conn: FakeConn, offer: Msg, opts: { rejected?: { mid: string; code: string; limit?: string }[] } = {}): void {
    const rejected = opts.rejected ?? [];
    let sids = this.sids.get(conn.participantSid);
    if (!sids) {
      sids = new Map();
      this.sids.set(conn.participantSid, sids);
    }
    const wanted = new Set<string>((offer['publications'] as Msg[]).map((p) => String(p['mid'])));
    for (const mid of [...sids.keys()]) if (!wanted.has(mid)) sids.delete(mid);
    const publications: Msg[] = [];
    for (const p of offer['publications'] as Msg[]) {
      const mid = String(p['mid']);
      if (rejected.some((r) => r.mid === mid)) continue;
      let sid = sids.get(mid);
      if (!sid) {
        sid = `tr_pub_${++this.tracks}`;
        sids.set(mid, sid);
      }
      publications.push({ mid, trackSid: sid });
    }
    const m: Msg = { type: 'answer', replyTo: offer['id'], sdp: `v=0\r\nfake-answer to ${offer['id']}\r\na=ice-pwd:server\r\n`, publications };
    if (rejected.length > 0) m['rejected'] = rejected;
    conn.send(m);
  }
}

// --- media -----------------------------------------------------------------

let trackIds = 0;

/** A minimal event target for `document`, `window` and `navigator.mediaDevices`. */
export class FakeEvents {
  private readonly listeners = new Map<string, Set<(ev?: unknown) => void>>();

  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev?: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  /** Fire `type`; `event` is what the listeners get (for `pagehide`: `{ persisted }`). */
  dispatch(type: string, event?: object): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  /** Listeners currently registered, over all event types. */
  get count(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }
}

export class FakeMediaStreamTrack {
  readonly id = `track-${++trackIds}`;
  enabled = true;
  /** Muted by the system (not by the application, which uses `enabled`). */
  muted = false;
  readyState: 'live' | 'ended' = 'live';
  contentHint = '';
  stopped = false;
  settings: Msg = {};
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(readonly kind: 'audio' | 'video') {}

  stop(): void {
    this.stopped = true;
    this.readyState = 'ended';
  }

  getSettings(): Msg {
    return this.settings;
  }

  addEventListener(type: string, fn: () => void): void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  /** Simulate the browser ending the track (for example "Stop sharing"). */
  end(): void {
    this.readyState = 'ended';
    for (const fn of [...(this.listeners.get('ended') ?? [])]) fn();
  }

  /** Listeners currently registered for `type`. */
  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

export class FakeMediaStream {
  private tracks: FakeMediaStreamTrack[];

  constructor(tracks: FakeMediaStreamTrack[] = []) {
    this.tracks = tracks.slice();
  }

  getTracks(): FakeMediaStreamTrack[] {
    return this.tracks.slice();
  }

  getAudioTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'audio');
  }

  getVideoTracks(): FakeMediaStreamTrack[] {
    return this.tracks.filter((t) => t.kind === 'video');
  }

  addTrack(t: FakeMediaStreamTrack): void {
    if (!this.tracks.includes(t)) this.tracks.push(t);
  }

  removeTrack(t: FakeMediaStreamTrack): void {
    this.tracks = this.tracks.filter((x) => x !== t);
  }
}

export class FakeTransceiver {
  mid: string | null = null;
  stopped = false;
  directions: string[];
  sender: {
    track: FakeMediaStreamTrack | null;
    params: Msg;
    /** Every track handed to replaceTrack, in order. */
    replaced: (FakeMediaStreamTrack | null)[];
    /** Parameters handed to setParameters, in order. */
    applied: Msg[];
    replaceTrack(t: FakeMediaStreamTrack | null): Promise<void>;
    getParameters(): Msg;
    setParameters(p: Msg): Promise<void>;
  };
  receiver: { track: FakeMediaStreamTrack };
  private dir: string;

  constructor(
    readonly kind: 'audio' | 'video',
    track: FakeMediaStreamTrack | null,
    readonly init: Msg,
  ) {
    this.dir = String(init['direction'] ?? 'sendrecv');
    this.directions = [this.dir];
    // A browser without simulcast drops `sendEncodings` and sends one stream.
    const encodings = FakeRTCPeerConnection.ignoreSendEncodings ? undefined : (init['sendEncodings'] as Msg[] | undefined);
    const sender = {
      track,
      params: { encodings: encodings?.map((e) => ({ ...e })) ?? [{}] } as Msg,
      replaced: [] as (FakeMediaStreamTrack | null)[],
      applied: [] as Msg[],
      replaceTrack: (t: FakeMediaStreamTrack | null): Promise<void> => {
        if (FakeRTCPeerConnection.failNextReplace && t !== null) {
          FakeRTCPeerConnection.failNextReplace = false;
          return Promise.reject(new Error('replaceTrack failed'));
        }
        sender.track = t;
        sender.replaced.push(t);
        return Promise.resolve();
      },
      getParameters: (): Msg => sender.params,
      setParameters: (p: Msg): Promise<void> => {
        sender.params = p;
        sender.applied.push(JSON.parse(JSON.stringify(p)) as Msg);
        return Promise.resolve();
      },
    };
    this.sender = sender;
    this.receiver = { track: new FakeMediaStreamTrack(kind) };
  }

  get direction(): string {
    return this.dir;
  }

  set direction(d: string) {
    this.dir = d;
    this.directions.push(d);
  }

  stop(): void {
    this.stopped = true;
  }
}

export class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];
  /** Make the next createOffer reject. */
  static failNextOffer = false;
  /** Behave like a browser that does not know `sendEncodings`. */
  static ignoreSendEncodings = false;
  /** Make the next replaceTrack with a track reject. */
  static failNextReplace = false;
  /** SDP of offer number `n`; by default a short fake. */
  static offerSdp: ((n: number) => string) | undefined;

  readonly transceivers: FakeTransceiver[] = [];
  readonly offerOptions: Msg[] = [];
  readonly configurations: Msg[] = [];
  readonly remoteCandidates: Msg[] = [];
  readonly localDescriptions: Msg[] = [];
  closed = false;
  signalingState = 'stable';
  iceConnectionState = 'new';
  localDescription: Msg | null = null;
  remoteDescription: Msg | null = null;
  onicecandidate: ((ev: Msg) => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  stats = new Map<string, Msg>();
  private offers = 0;

  constructor(public config: Msg) {
    FakeRTCPeerConnection.instances.push(this);
  }

  addTransceiver(trackOrKind: FakeMediaStreamTrack | string, init: Msg = {}): FakeTransceiver {
    const isKind = typeof trackOrKind === 'string';
    const kind = (isKind ? trackOrKind : trackOrKind.kind) as 'audio' | 'video';
    const t = new FakeTransceiver(kind, isKind ? null : trackOrKind, init);
    this.transceivers.push(t);
    return t;
  }

  createOffer(options: Msg = {}): Promise<Msg> {
    if (FakeRTCPeerConnection.failNextOffer) {
      FakeRTCPeerConnection.failNextOffer = false;
      return Promise.reject(new Error('createOffer failed'));
    }
    this.offerOptions.push(options);
    const n = ++this.offers;
    const sdp = FakeRTCPeerConnection.offerSdp?.(n) ?? `v=0\r\nfake-offer ${n}\r\na=ice-pwd:client-secret\r\n`;
    return Promise.resolve({ type: 'offer', sdp });
  }

  setLocalDescription(desc: Msg): Promise<void> {
    this.localDescriptions.push(desc);
    if (desc['type'] === 'rollback') {
      this.signalingState = 'stable';
      return Promise.resolve();
    }
    // Like a browser: mids are assigned in transceiver order when the offer is applied.
    this.transceivers.forEach((t, i) => {
      if (t.mid === null) t.mid = String(i);
    });
    this.localDescription = desc;
    this.signalingState = 'have-local-offer';
    return Promise.resolve();
  }

  setRemoteDescription(desc: Msg): Promise<void> {
    this.remoteDescription = desc;
    this.signalingState = 'stable';
    return Promise.resolve();
  }

  addIceCandidate(c: Msg): Promise<void> {
    this.remoteCandidates.push(c);
    return Promise.resolve();
  }

  getConfiguration(): Msg {
    return this.config;
  }

  setConfiguration(c: Msg): void {
    this.config = c;
    this.configurations.push(c);
  }

  getStats(): Promise<Map<string, Msg>> {
    return Promise.resolve(this.stats);
  }

  close(): void {
    this.closed = true;
    this.signalingState = 'closed';
  }

  /** Simulate an ICE state change. */
  ice(state: string): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }

  byMid(mid: string): FakeTransceiver {
    const t = this.transceivers.find((x) => x.mid === mid);
    if (!t) throw new Error(`no transceiver with mid ${mid}`);
    return t;
  }
}

/** A stand-in for an `<audio>` / `<video>` element. */
export class FakeElement {
  style: { filter: string } = { filter: '' };
  srcObject: unknown = null;
  autoplay = false;
  muted = false;
  playsInline = false;
  attributes: Record<string, string> = {};
  /** While set, `play()` rejects with it (the autoplay policy saying no). */
  playError: unknown;
  /** Calls to `play()`. */
  plays = 0;

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  play(): Promise<void> {
    this.plays++;
    return this.playError !== undefined ? Promise.reject(this.playError) : Promise.resolve();
  }
}

// --- observers ---------------------------------------------------------------

/** A scriptable `IntersectionObserver`. */
export class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observed = new Set<unknown>();
  disconnected = false;

  constructor(
    private readonly callback: (entries: Msg[]) => void,
    readonly options: Msg = {},
  ) {
    FakeIntersectionObserver.instances.push(this);
  }

  observe(el: unknown): void {
    this.observed.add(el);
  }

  unobserve(el: unknown): void {
    this.observed.delete(el);
  }

  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }

  /** Report `el` as on screen (`ratio` > 0) or off screen, rendered `height` CSS pixels high. */
  report(el: unknown, ratio: number, height: number): void {
    if (!this.observed.has(el)) return;
    this.callback([{ target: el, isIntersecting: ratio > 0, intersectionRatio: ratio, boundingClientRect: { height } }]);
  }
}

/** A scriptable `ResizeObserver`. */
export class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly observed = new Set<unknown>();

  constructor(private readonly callback: (entries: Msg[]) => void) {
    FakeResizeObserver.instances.push(this);
  }

  observe(el: unknown): void {
    this.observed.add(el);
  }

  unobserve(el: unknown): void {
    this.observed.delete(el);
  }

  disconnect(): void {
    this.observed.clear();
  }

  /** Report a new rendered height for `el`. */
  resize(el: unknown, height: number): void {
    if (this.observed.has(el)) this.callback([{ target: el, contentRect: { height } }]);
  }
}

/** A stand-in for `RTCRtpSender`: its prototype is what simulcast support is detected by. */
export class FakeRTCRtpSender {
  getParameters(): Msg {
    return {};
  }

  setParameters(): Promise<void> {
    return Promise.resolve();
  }
}

/** Use a fake element where the SDK expects an HTMLMediaElement. */
export function element(tag = 'video'): HTMLMediaElement & FakeElement {
  return new FakeElement(tag) as unknown as HTMLMediaElement & FakeElement;
}

export interface Fakes {
  server: FakeServer;
  /** Every getUserMedia / getDisplayMedia call, in order. */
  captures: { api: 'user' | 'display'; constraints: Msg; track: FakeMediaStreamTrack }[];
  /** Make the next capture reject with this error. */
  failCapture: (e: unknown) => void;
  /** PeerConnections created so far. */
  pcs: FakeRTCPeerConnection[];
  pc: () => FakeRTCPeerConnection;
  /** `getSettings()` of tracks captured from now on (for example a capture size). */
  captureSettings: Msg;
  /** Event targets behind `document`, `window` and `navigator.mediaDevices`. */
  doc: FakeEvents & { hidden: boolean };
  win: FakeEvents;
  devices: FakeEvents;
  /** Move the page to the background or back, as a tab switch does. */
  setHidden: (hidden: boolean) => void;
  /** Become a browser that can send simulcast (the default fake cannot, like an old browser). */
  enableSimulcast: () => void;
  /** Provide `IntersectionObserver` (and optionally `ResizeObserver`). */
  enableObservers: (resize?: boolean) => void;
  /** Change the user-agent string. */
  setUserAgent: (ua: string) => void;
}

/** Install every global the SDK touches. Undo with `vi.unstubAllGlobals()`. */
export function installFakes(): Fakes {
  const server = new FakeServer();
  current = server;
  FakeRTCPeerConnection.instances = [];
  FakeRTCPeerConnection.failNextOffer = false;
  FakeRTCPeerConnection.ignoreSendEncodings = false;
  FakeRTCPeerConnection.failNextReplace = false;
  FakeRTCPeerConnection.offerSdp = undefined;
  FakeIntersectionObserver.instances = [];
  FakeResizeObserver.instances = [];
  const captures: Fakes['captures'] = [];
  const doc = Object.assign(new FakeEvents(), { hidden: false, createElement: (tag: string) => new FakeElement(tag) });
  const win = new FakeEvents();
  const devices = new FakeEvents();
  let failure: unknown;
  const capture = (api: 'user' | 'display', constraints: Msg): Promise<FakeMediaStream> => {
    if (failure !== undefined) {
      const e = failure;
      failure = undefined;
      return Promise.reject(e);
    }
    const track = new FakeMediaStreamTrack(constraints['video'] ? 'video' : 'audio');
    track.settings = fakes.captureSettings;
    captures.push({ api, constraints, track });
    return Promise.resolve(new FakeMediaStream([track]));
  };
  const mediaDevices = Object.assign(devices, {
    getUserMedia: (c: Msg) => capture('user', c),
    getDisplayMedia: (c: Msg) => capture('display', c),
  });
  const setUserAgent = (userAgent: string): void => {
    vi.stubGlobal('navigator', { userAgent, mediaDevices });
  };
  // No network in tests: the edge lookup of `Room.connect` fails at once and the home is used.
  resetEdgeCache();
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network in tests')));
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('RTCPeerConnection', FakeRTCPeerConnection);
  vi.stubGlobal('MediaStream', FakeMediaStream);
  setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36');
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  const fakes: Fakes = {
    captureSettings: {},
    doc,
    win,
    devices,
    setHidden: (hidden) => {
      doc.hidden = hidden;
      doc.dispatch('visibilitychange');
    },
    enableSimulcast: () => {
      vi.stubGlobal('RTCRtpSender', FakeRTCRtpSender);
    },
    enableObservers: (resize = false) => {
      vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
      if (resize) vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    },
    setUserAgent,
    server,
    captures,
    failCapture: (e) => {
      failure = e;
    },
    pcs: FakeRTCPeerConnection.instances,
    pc: () => {
      const pc = FakeRTCPeerConnection.instances.at(-1);
      if (!pc) throw new Error('no PeerConnection yet');
      return pc;
    },
  };
  return fakes;
}

// --- helpers -----------------------------------------------------------------

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A connection token with the given claims (the signature is not checked by clients). */
export function makeToken(claims: Msg = {}): string {
  const header = { alg: 'EdDSA', typ: 'JWT', kid: 'key_01JCM4T8Z2Q0V7N3K5R9XB6DYE' };
  const payload = { iss: header.kid, aud: 'rtc', sub: 'user-42', room: 'standup', region: 'sjc', exp: 4_000_000_000, ...claims };
  for (const k of Object.keys(payload)) if ((payload as Msg)[k] === undefined) delete (payload as Msg)[k];
  return `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}.c2lnbmF0dXJlLW5vdC1jaGVja2Vk`;
}

/** Let every queued microtask run (the fakes use nothing else). */
export async function flush(rounds = 300): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** A wire participant. */
export function wireParticipant(n: number, tracks: Msg[] = []): Msg {
  return { sid: `pa_remote_${n}`, identity: `user-${n}`, name: `User ${n}`, joinedAt: '2026-11-15T09:00:02Z', tracks };
}

/** A wire track. */
export function wireTrack(sid: string, source: 'camera' | 'microphone' | 'screen' = 'camera', extra: Msg = {}): Msg {
  return { sid, kind: source === 'microphone' ? 'audio' : 'video', source, muted: false, moderation: source === 'microphone' ? 'off' : 'clear', ...extra };
}
