import type {
  AdaptiveStreamOptions,
  CameraOptions,
  ConnectOptions,
  ConnectionInfo,
  ConnectionQuality,
  DisconnectReason,
  MicrophoneOptions,
  ModerationAction,
  ModerationCategory,
  ModerationFailMode,
  ModerationPause,
  ModerationStatusEvent,
  MessagesState,
  TrackModerationStatusEvent,
  ParticipantPermissions,
  RoomLimits,
  PublishTrackOptions,
  RegionId,
  RoomEventListener,
  RoomEventMap,
  RoomEventName,
  RoomState,
  RoomStats,
  ScreenOptions,
  SendMessageOptions,
  SentMessage,
  TrackEndedReason,
  TrackKind,
  TrackLayer,
  TrackModerationState,
  TrackSource,
  VideoQuality,
} from './api.js';
import { AdaptiveStream, type AdaptiveState } from './adaptive.js';
import { chooseEndpoint, connectionInfoOf, type Endpoint } from './edge.js';
import { Emitter } from './emitter.js';
import { codeForClose, err, fromWireError, limitName, publicCode, PurpleumeErrorImpl, toError } from './errors.js';
import { createLogger, type Logger } from './logger.js';
import {
  cameraBitrate,
  cameraConstraints,
  captureCamera,
  captureMicrophone,
  captureScreen,
  microphoneConstraints,
  recapture,
  screenBitrate,
  screenScaleDown,
  screenShareSize,
  trackSize,
  type CaptureRecipe,
} from './media.js';
import { MessageConnection } from './messages.js';
import { Negotiator } from './negotiator.js';
import { LocalParticipantImpl, RemoteParticipantImpl, type PublishHost } from './participant.js';
import {
  classifyClose,
  closeCodeForKicked,
  reasonWithoutRetry,
  reconnectDelay,
  reconnectExhausted,
  resolvePolicy,
  type CloseAction,
  type ResolvedPolicy,
} from './policy.js';
import {
  JOIN_TIMEOUT_MS,
  OFFER_TIMEOUT_MS,
  OPEN_TIMEOUT_MS,
  type AnswerMessage,
  type ErrorMessage,
  type JoinedMessage,
  type ServerMessage,
  type WireLimits,
  type WireOwnTrack,
  type WireParticipant,
  type WireTrack,
} from './protocol.js';
import { captureStopsInBackground, clientPlatform, newPeerConnection, pageHidden, SDK_NAME, watchPage, webrtcAvailable } from './platform.js';
import { simulcastSupported, simulcastTookEffect } from './quirks.js';
import { SignalClosedError, SignalingConnection, type CloseInfo } from './signaling.js';
import { lowerQuality, parseLayers, simulcastPlan } from './simulcast.js';
import { normalizeStats, qualityOf, type StatsSample } from './stats.js';
import { decodeToken, isExpired, regionUrl, resolveUrl, type TokenClaims } from './token.js';
import {
  LocalTrackPublicationImpl,
  RemoteTrackPublicationImpl,
  TrackImpl,
  type SubscriptionHost,
  type TrackHost,
  type TrackPublicationImpl,
} from './track.js';
import { deferred, noop, seconds, sleep, withTimeout, type Deferred } from './util.js';
import { SDK_VERSION } from './version.js';

/** How long `publish*` and `subscribe` wait for the server before rejecting with `timeout`. */
const OPERATION_TIMEOUT_MS = 15_000;
const QUALITY_INTERVAL_MS = 5_000;
/** ICE often recovers from `disconnected` by itself; restart only when it does not. */
const ICE_DISCONNECTED_GRACE_MS = 3_000;
const SOURCES: readonly TrackSource[] = ['camera', 'microphone', 'screen'];
/**
 * Back in the foreground, a capture track the system muted normally unmutes
 * by itself. One that is still muted after this long is captured again.
 */
const MUTED_GRACE_MS = 1_500;
/** A capture that ends this soon after the page became visible was taken by the system, not unplugged. */
const FOREGROUND_SETTLE_MS = 2_000;
/** Restarts of one capture are at least this far apart, and at most {@link RESTART_MAX} happen per {@link RESTART_WINDOW_MS}. */
const RESTART_MIN_INTERVAL_MS = 5_000;
const RESTART_WINDOW_MS = 60_000;
const RESTART_MAX = 3;
/** Requests without a success reply are forgotten once this many newer ones exist. */
const MAX_UNCONFIRMED = 32;
/** `trackModerationStatus` messages kept for tracks of our own whose sid the answer has not told us yet. */
const MAX_EARLY_STATUS = 16;

/** What decides how a track is sent. */
interface SendSpec {
  source: TrackSource;
  kind: TrackKind;
  mediaTrack: MediaStreamTrack;
  /** For a simulcast camera: all layers together. */
  maxBitrate: number | undefined;
  /** Simulcast was asked for. Whether it happens is decided per transceiver. */
  simulcast: boolean;
  /** Capture size in pixels (video), for the number of layers and their sizes. `[0, 0]` when unknown. */
  size: [number, number];
}

/** Something the local participant publishes, or is about to. Survives a rejoin. */
interface PubSlot extends SendSpec {
  /** The SDK captured the track and stops it when the publication ends. */
  owned: boolean;
  transceiver: RTCRtpTransceiver;
  /** Layers the current transceiver sends; `undefined` for a single encoding. */
  layers: TrackLayer[] | undefined;
  /** How to capture again: set for a camera or microphone the SDK captured. */
  recipe: CaptureRecipe | undefined;
  /** The system ended or muted the capture while the page was in the background. */
  interrupted: boolean;
  restarting: boolean;
  /** When capture was restarted lately, to keep restarts from thrashing. */
  restarts: number[];
  restartTimer: ReturnType<typeof setTimeout> | undefined;
  deferred: Deferred<LocalTrackPublicationImpl>;
  /** Set once the server assigned a track sid. */
  publication: LocalTrackPublicationImpl | undefined;
  /**
   * The user muted the track (`setMuted`). Kept apart from the server's mute:
   * a mute the server lifts leaves the user's own in force.
   */
  userMuted: boolean;
  /** The server muted the track (REST): only the server can unmute it. */
  serverMuted: boolean;
  /** The track sid the server's mute was last stated for (see `onOwnTrackMuted`). */
  serverMutedSid: string | undefined;
  /** Elements to hand to the next Track object after a rejoin. */
  carry: HTMLMediaElement[];
  onEnded: (() => void) | undefined;
  /** When an offer first carried this track (`Date.now()`), for the timeout message. */
  offeredAt: number | undefined;
}

/** A remote track the client receives, or asked to receive. */
interface SubSlot {
  publication: RemoteTrackPublicationImpl;
  participant: RemoteParticipantImpl;
  transceiver: RTCRtpTransceiver;
  deferred: Deferred<TrackImpl>;
  established: boolean;
  /**
   * The offer that bound this subscription has been answered. Only then may
   * `subscriptionQuality` address its mid (protocol section 3.2).
   */
  answered: boolean;
  /** The quality the server was last told for this binding. */
  sentQuality: VideoQuality;
}

/** What a publication keeps when it is created again after a rejoin. */
interface Kept {
  subscribed: boolean;
  quality: VideoQuality;
  priority: number;
}

/** A failed attempt to open a connection and join. */
/**
 * A join that failed this way may succeed on another node of the region:
 * the node could not be reached, or said it is unavailable (protocol
 * section 6: going away, restarting, overloaded, draining, at capacity).
 */
/**
 * The text of the error for a WebSocket that did not open. The browser gives
 * no reason (close code 1006 whatever happened), so the text names the host
 * and the usual cause: on a network that passes plain HTTPS, a proxy, a
 * firewall or a VPN can still stop WebSocket connections.
 */
function unreachableMessage(url: string): string {
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    // The short text is enough.
  }
  return (
    'the server could not be reached' +
    (host !== '' ? `: no WebSocket connection to ${host}` : '') +
    '. A proxy, a firewall or a VPN may be blocking it; test the network at https://purpleume.com/network-test/'
  );
}

function nodeUnavailable(f: JoinFailure): boolean {
  const c = f.closeCode;
  // `token_in_use` (4503): the session of this token is still connected
  // through another endpoint. Every node would say the same until it is gone.
  if (tokenInUse(f)) return false;
  return c === undefined || c === 1001 || c === 1006 || c === 1011 || c === 1012 || c === 1013 || c === 4002 || c === 4503;
}

/** `region_at_capacity` with reason `token_in_use` (protocol section 5.3): wait `retryAfter`, on the same node. */
function tokenInUse(f: JoinFailure): boolean {
  return f.closeCode === 4503 && f.error.reason === 'token_in_use';
}

/** How often a first connect waits out `token_in_use` before it gives up. */
const TOKEN_IN_USE_RETRIES = 3;
/** `retryAfter` of `token_in_use` when the server sends none (it says 5 s). */
const TOKEN_IN_USE_WAIT_MS = 5_000;

/** Consecutive unreachable or unavailable attempts on the same node before a reconnect chooses another one. */
const MOVE_AFTER_FAILURES = 3;

class JoinFailure {
  constructor(
    readonly error: PurpleumeErrorImpl,
    /** Close code that decides the retry policy; `undefined` for a plain network failure. */
    readonly closeCode: number | undefined,
    readonly retryAfterMs?: number,
  ) {}
}

/**
 * `participantLeft.reason` for a participant the SDK found gone when it
 * reconnected: it left during the gap, or is away for a moment (a server
 * restart moves everyone) and joins again.
 */
const LEFT_DURING_RECONNECT = 'reconnect';

/** Thrown inside an offer cycle whose connection was replaced underneath it. */
const STALE = err('aborted', 'negotiation was superseded');

function closeCodeForWire(code: string): number {
  switch (code) {
    case 'invalid_request':
      return 4400;
    case 'unauthorized':
    case 'token_expired':
    case 'region_mismatch':
      return 4401;
    // Only fatal errors come here; a fatal `forbidden` is a refused join.
    case 'forbidden':
    case 'account_suspended':
    case 'banned':
    case 'limit_exceeded':
      return 4403;
    case 'rate_limited':
      return 4429;
    case 'region_at_capacity':
      return 4503;
    default:
      return 1011;
  }
}

function clientInfo(): { sdk: string; version: string; platform?: string } {
  const info: { sdk: string; version: string; platform?: string } = { sdk: SDK_NAME, version: SDK_VERSION };
  const platform = clientPlatform();
  if (platform) info.platform = platform;
  return info;
}

function isJoined(m: ServerMessage): boolean {
  const j = m as unknown as Partial<JoinedMessage>;
  return (
    m.type === 'joined' &&
    typeof j.participant?.sid === 'string' &&
    typeof j.participant.identity === 'string' &&
    typeof j.room?.sid === 'string' &&
    Array.isArray(j.participants)
  );
}

function permissionsOf(j: JoinedMessage): ParticipantPermissions {
  const g = j.participant.grants ?? { publish: true, subscribe: true, sources: SOURCES };
  return {
    canPublish: g.publish !== false,
    canSubscribe: g.subscribe !== false,
    sources: Array.isArray(g.sources) ? g.sources.filter((s) => SOURCES.includes(s)) : SOURCES.slice(),
    // Only a session the server offered messages to may send them (as the Go and Python SDKs).
    canSendMessages: !!j.data && g.message !== false,
  };
}

function isWireTrack(t: unknown): t is WireTrack {
  const w = t as Partial<WireTrack> | null;
  return (
    !!w &&
    typeof w.sid === 'string' &&
    (w.kind === 'audio' || w.kind === 'video') &&
    typeof w.source === 'string' &&
    SOURCES.includes(w.source)
  );
}

function moderationAction(raw: unknown): ModerationAction {
  // An unknown action is treated as `notify` (protocol section 8).
  return raw === 'blur' || raw === 'block' || raw === 'disconnect' ? raw : 'notify';
}

function moderationState(raw: unknown): TrackModerationState {
  return raw === 'clear' || raw === 'flagged' || raw === 'unavailable' || raw === 'paused' ? raw : 'off';
}

/**
 * Why moderation is paused (section 4.8 "Paused moderation"). Any reason is
 * passed on unchanged; a `resumesAt` that is not a valid time is left out.
 */
function moderationPauseOf(reason: unknown, resumesAt: unknown): ModerationPause {
  const r = typeof reason === 'string' ? reason : '';
  if (typeof resumesAt !== 'string' || resumesAt === '') return { reason: r };
  const at = new Date(resumesAt);
  return Number.isNaN(at.getTime()) ? { reason: r } : { reason: r, resumesAt: at };
}

function failModeOf(raw: unknown): ModerationFailMode {
  // An unknown fail mode is `open` (protocol section 8).
  return raw === 'closed' ? 'closed' : 'open';
}

/**
 * What a `trackModerationStatus` said about one track, or (`paused`, kept for
 * a track of our own whose sid is not known yet) a `moderation` pause.
 */
interface TrackStatus {
  moderation: 'unavailable' | 'clear' | 'flagged' | 'off' | 'paused';
  reason: string | undefined;
  failMode: ModerationFailMode;
  /** With `paused`. */
  pause?: ModerationPause;
}

function moderationStatusOf(available: boolean, failMode: unknown, processedIn: unknown): ModerationStatusEvent {
  const mode = failModeOf(failMode);
  // Absent, not `undefined`: the server did not say, or frames are analysed nowhere.
  return typeof processedIn === 'string' && processedIn !== ''
    ? { available, failMode: mode, processedIn }
    : { available, failMode: mode };
}

/** A connection to one room as one participant (public `Room`). */
export class RoomImpl implements SubscriptionHost, PublishHost {
  /** Join the room named in the token. */
  static async connect(token: string, options: ConnectOptions = {}): Promise<RoomImpl> {
    const log = createLogger(options?.logLevel ?? 'warn');
    if (!webrtcAvailable()) {
      throw err('unsupported_browser', 'this browser lacks WebSocket or WebRTC support');
    }
    const claims = decodeToken(token);
    const endpoints = await RoomImpl.endpointsFor(claims, options ?? {}, undefined);
    if (options?.signal?.aborted) throw err('aborted', 'connect was aborted');
    const room = new RoomImpl(token, claims, endpoints, options ?? {}, log);
    await room.start();
    return room;
  }

  /**
   * Where to connect for `claims`, best first, ending with the region's URL:
   * an explicit `rtcUrl`, the region's URL alone (`edge: "off"`), or the
   * region's edges (then its cores as a cover) by measurement.
   */
  private static async endpointsFor(claims: TokenClaims, options: ConnectOptions, exclude: string | undefined): Promise<Endpoint[]> {
    if (options.rtcUrl !== undefined && options.rtcUrl !== '') return [{ url: resolveUrl(claims, options.rtcUrl), via: 'home' }];
    const homeUrl = regionUrl(claims.region);
    if (options.edge === 'off') return [{ url: homeUrl, via: 'home' }];
    return chooseEndpoint(claims.region, {
      homeUrl,
      ...(claims.room !== undefined ? { room: claims.room } : {}),
      ...(options.apiUrl !== undefined ? { apiUrl: options.apiUrl } : {}),
      ...(exclude !== undefined ? { exclude: [exclude] } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  localParticipant!: LocalParticipantImpl;

  private _name = '';
  private _sid = '';
  private _region: RegionId;
  private _state: RoomState = 'connecting';
  private _moderationStatus: ModerationStatusEvent = { available: true, failMode: 'open' };
  private moderationEnabled = false;
  private unmoderated: string | undefined;
  /** Status of tracks of our own that arrived before the answer named them. */
  private readonly earlyStatus = new Map<string, TrackStatus>();
  /**
   * `trackMuted {by: "server"}` for tracks of our own that arrived before the
   * answer named them: the server tells a new publication of a muted source
   * right after the answer, while the answer is still being applied.
   */
  private readonly earlyMute = new Map<string, boolean>();
  private readonly participants = new Map<string, RemoteParticipantImpl>();
  private readonly bySid = new Map<string, RemoteParticipantImpl>();
  private readonly emitter: Emitter<RoomEventMap>;
  /** Only with `messages: true`; see messages.ts. */
  private readonly messages: MessageConnection | undefined;

  private readonly autoSubscribe: boolean;
  private readonly autoBlur: boolean;
  private readonly policy: ResolvedPolicy | undefined;
  private readonly getToken: (() => string | Promise<string>) | undefined;
  private readonly rtcUrl: string | undefined;
  /** Where to try, best first; the home is last. */
  private endpoints: Endpoint[];
  private endpoint: Endpoint;
  private info: ConnectionInfo;
  private url: string;

  private signal: SignalingConnection | undefined;
  /** A connection that is still opening or joining, so it can be cancelled. */
  private connecting: SignalingConnection | undefined;
  private pc: RTCPeerConnection | undefined;
  private readonly negotiator: Negotiator;
  private resumeToken = '';
  private resumeWindowMs = 60_000;
  /** When the connection the reconnect loop is replacing was lost. */
  private droppedAt = 0;
  private wireLimits: WireLimits = {
    maxPublishTracks: 0,
    maxSubscribeTracks: 0,
    maxParticipants: 0,
    maxCameraBitrate: 0,
    maxScreenBitrate: 0,
    maxMessageBytes: 65_536,
  };
  /** The limits the last `joined` carried, as the public {@link RoomImpl.limits} returns them. */
  private _limits: RoomLimits | undefined;

  private readonly pubSlots: PubSlot[] = [];
  private readonly subSlots = new Map<string, SubSlot>();
  // Transceivers made inactive whose mid the server has not seen inactive yet.
  // They join the idle pool only after an offer told the server; reusing one
  // earlier would keep the old track sid alive on the server.
  private readonly releasing = new Map<RTCRtpTransceiver, { role: 'send' | 'recv'; kind: TrackKind }>();
  // Separate pools: a mid that received must never be reused for sending.
  private readonly idleSend: Record<TrackKind, RTCRtpTransceiver[]> = { audio: [], video: [] };
  private readonly idleRecv: Record<TrackKind, RTCRtpTransceiver[]> = { audio: [], video: [] };
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private readonly pendingMutes = new Map<number, { slot: PubSlot; previous: boolean }>();
  /** Rids of transceivers created with simulcast encodings, e.g. `q,h,f`. A mid never changes its set of encodings. */
  private readonly simulcastSenders = new WeakMap<RTCRtpTransceiver, string>();
  /** Ids of `subscriptionQuality` messages; an error reply to one is not news. */
  private readonly pendingQuality = new Set<number>();
  /** Order of `subscriptions` in the last offer: the server's bandwidth priority. */
  private offeredOrder = '';
  /** The step of the offer/answer exchange in progress, and since when; see `offerStageNote`. */
  private offerStage: { stage: string; since: number } = { stage: 'idle', since: 0 };
  /** Tracks that were paused when the session was resumed and that the server has not confirmed yet. */
  private readonly pauseUnconfirmed = new Set<RemoteTrackPublicationImpl>();
  private adaptive: AdaptiveStream<RemoteTrackPublicationImpl> | undefined;
  /** Elements the browser refused to play. */
  private readonly blocked = new Map<HTMLMediaElement, TrackImpl>();
  private unlisten: (() => void)[] = [];
  /** `pagehide` was seen without a `pageshow` since. */
  private pageHid = false;
  private foregroundAt = 0;
  private readonly trackHost: TrackHost = {
    elementAttached: (track, element) => {
      const pub = this.remoteVideoOf(track);
      if (pub) this.adaptive?.observe(pub, element);
    },
    elementDetached: (track, element) => {
      if (this.blocked.get(element) === track) this.blocked.delete(element);
      this.adaptive?.unobserve(element);
    },
    playbackBlocked: (track, element, error) => {
      if (this._state === 'disconnected' || this.blocked.has(element)) return;
      this.blocked.set(element, track);
      this.emitter.emit('playbackBlocked', { element, track, error });
    },
  };

  private loopId = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private iceTimer: ReturnType<typeof setTimeout> | undefined;
  private monitorTimer: ReturnType<typeof setInterval> | undefined;
  private lastSample: StatsSample | undefined;

  private constructor(
    private token: string,
    private claims: TokenClaims,
    endpoints: Endpoint[],
    private readonly options: ConnectOptions,
    private readonly log: Logger,
  ) {
    this.endpoints = endpoints.length > 0 ? endpoints : [{ url: regionUrl(claims.region), via: 'home' }];
    this.endpoint = this.endpoints[0]!;
    this.url = this.endpoint.url;
    this.info = connectionInfoOf(this.endpoint);
    this._region = claims.region;
    this._name = claims.room ?? '';
    this.autoSubscribe = options.autoSubscribe !== false;
    this.autoBlur = options.moderation?.autoBlur !== false;
    this.policy = resolvePolicy(options.reconnect);
    this.getToken = typeof options.getToken === 'function' ? options.getToken : undefined;
    this.rtcUrl = options.rtcUrl;
    this.emitter = new Emitter<RoomEventMap>(log);
    if (options.messages === true) {
      this.messages = new MessageConnection(log, {
        message: (m) => {
          const participant = m.from ? this.bySid.get(m.from.sid) : undefined;
          this.emitter.emit('message', participant ? { ...m, participant } : m);
        },
        state: (state, lost) => this.emitter.emit('messagesState', lost ? { state, lost: true } : { state }),
        hidden: () => this.pageHidden(),
      });
    }
    this.negotiator = new Negotiator(
      (iceRestart) => this.performOffer(iceRestart).finally(() => this.setOfferStage('idle')),
      () => this._state === 'connected' && !!this.pc && !!this.signal?.isOpen,
    );
  }

  // --- public surface ------------------------------------------------------

  get name(): string {
    return this._name;
  }

  get sid(): string {
    return this._sid;
  }

  get region(): RegionId {
    return this._region;
  }

  get connectionInfo(): ConnectionInfo {
    return this.info;
  }

  private setEndpoint(e: Endpoint): void {
    this.endpoint = e;
    this.url = e.url;
    this.info = connectionInfoOf(e);
  }

  get state(): RoomState {
    return this._state;
  }

  get remoteParticipants(): ReadonlyMap<string, RemoteParticipantImpl> {
    return this.participants;
  }

  get moderationStatus(): ModerationStatusEvent {
    return this._moderationStatus;
  }

  /** Whether video the local participant publishes is being analysed right now. */
  get videoModerated(): boolean {
    return this.moderationEnabled && this._moderationStatus.available;
  }

  /** Why video the project wanted moderated is not (`joined.moderation.unmoderatedReason`). */
  get unmoderatedReason(): string | undefined {
    return this.unmoderated;
  }

  get playbackBlockedElements(): readonly HTMLMediaElement[] {
    return [...this.blocked.keys()];
  }

  get messagesState(): MessagesState {
    return this.messages?.state ?? 'off';
  }

  get limits(): RoomLimits | undefined {
    return this._limits;
  }

  async sendMessage(payload: string, options?: SendMessageOptions): Promise<SentMessage> {
    if (!this.messages) throw err('not_connected', 'connect with { messages: true } to use messages', { retryable: false });
    return this.messages.send(payload, options);
  }

  async resumePlayback(): Promise<void> {
    // Every play() is called before the first await: only then does the user gesture cover it.
    const attempts = [...this.blocked.keys()].map((element) => {
      try {
        return Promise.resolve(element.play()).then(() => {
          this.blocked.delete(element);
        }, noop);
      } catch {
        return Promise.resolve();
      }
    });
    await Promise.all(attempts);
  }

  autoPrioritizeVisible(options: AdaptiveStreamOptions = {}): () => void {
    this.stopAdaptive();
    if (this._state === 'disconnected') return noop;
    if (!AdaptiveStream.supported()) {
      this.log.warn('adaptive stream needs IntersectionObserver; it stays off');
      return noop;
    }
    let adaptive: AdaptiveStream<RemoteTrackPublicationImpl>;
    try {
      adaptive = new AdaptiveStream(options ?? {}, (pub, state) => this.applyAdaptive(pub, state));
    } catch (e) {
      this.log.warn('adaptive stream could not start', e);
      return noop;
    }
    this.adaptive = adaptive;
    for (const slot of this.subSlots.values()) {
      const track = slot.publication._track;
      if (!track || track.kind !== 'video') continue;
      for (const element of track.attachedElements) adaptive.observe(slot.publication, element);
    }
    return () => {
      if (this.adaptive === adaptive) this.stopAdaptive();
    };
  }

  on<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this {
    this.emitter.on(event, listener);
    return this;
  }

  off<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this {
    this.emitter.off(event, listener);
    return this;
  }

  once<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this {
    this.emitter.once(event, listener);
    return this;
  }

  async getStats(): Promise<RoomStats> {
    const pc = this.pc;
    if (this._state !== 'connected' || !pc) throw err('not_connected', 'the room is not connected');
    return this.sampleStats(pc);
  }

  async disconnect(): Promise<void> {
    try {
      if (this._state === 'disconnected') return;
      // `leave` releases the session at once instead of holding it for the resume window.
      if (this.signal?.isOpen) this.signal.send({ type: 'leave' });
      else this.releaseHeldSession();
      this.finalize('client_initiated');
    } catch (e) {
      this.log.error('disconnect failed', e);
    }
  }

  /**
   * `disconnect()` while reconnecting, with no socket that has sent `join`:
   * nothing to say `leave` on, and the server would hold the session for the
   * rest of the resume window, a ghost to the others. Resume it on a
   * socket of its own only to leave it. Best effort: nothing waits for it.
   */
  private releaseHeldSession(): void {
    if (this._state !== 'reconnecting' || this.resumeToken === '' || !this.localParticipant) return;
    // A rejoin that has sent `join` is left by finalize.
    if (this.connecting?.joinSent) return;
    if (Date.now() - this.droppedAt >= this.resumeWindowMs) return;
    const resume = { participantSid: this.localParticipant.sid, resumeToken: this.resumeToken };
    const token = this.token;
    const signal = new SignalingConnection(this.url, this.log);
    signal.open(OPEN_TIMEOUT_MS).then(() => {
      signal.send({ type: 'join', token, resume, client: clientInfo() });
      // The server takes messages in order: the session is resumed, then left.
      signal.leave();
    }, noop);
  }

  // --- connecting ----------------------------------------------------------

  private async start(): Promise<void> {
    const abort = this.options.signal;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      if (!abort) return;
      onAbort = () => {
        this.connecting?.leave();
        reject(err('aborted', 'connect was aborted'));
      };
      abort.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(noop);
    try {
      let inUse = 0;
      for (let i = 0; ; ) {
        const endpoint = this.endpoints[i]!;
        this.setEndpoint(endpoint);
        const attempt = this.openAndJoin(this.token, undefined);
        attempt.catch(noop);
        try {
          const { signal, joined } = await Promise.race([attempt, aborted]);
          if (abort?.aborted) {
            // Aborted between `joined` and here: `connecting` was already cleared.
            signal.leave();
            throw err('aborted', 'connect was aborted');
          }
          this.adopt(signal, joined, false, true);
          return;
        } catch (e) {
          if (abort?.aborted || !(e instanceof JoinFailure)) throw e;
          // The token's earlier session is still connected: another node would
          // refuse it too. Wait as the server asks, and try the same node again.
          if (tokenInUse(e) && this.policy && inUse < TOKEN_IN_USE_RETRIES) {
            inUse++;
            const waitMs = e.retryAfterMs !== undefined && e.retryAfterMs > 0 ? e.retryAfterMs : TOKEN_IN_USE_WAIT_MS;
            this.log.info(`the token is still in use, trying again in ${waitMs} ms`);
            await Promise.race([sleep(waitMs), aborted]);
            continue;
          }
          // Before `joined`, an unreachable or unavailable node is passed over for the next one.
          if (!nodeUnavailable(e) || i + 1 >= this.endpoints.length) throw e;
          this.log.info(`${endpoint.url} is unavailable, trying the next endpoint`, e.error);
          i++;
        }
      }
    } catch (e) {
      this._state = 'disconnected';
      if (abort?.aborted) throw err('aborted', 'connect was aborted');
      throw e instanceof JoinFailure ? e.error : toError(e, 'connection_failed');
    } finally {
      if (abort && onAbort) abort.removeEventListener('abort', onAbort);
    }
  }

  /** Open a socket and join. Rejects with a {@link JoinFailure}. */
  private async openAndJoin(
    token: string,
    resume: { participantSid: string; resumeToken: string } | undefined,
  ): Promise<{ signal: SignalingConnection; joined: JoinedMessage }> {
    const signal = new SignalingConnection(this.url, this.log);
    this.connecting = signal;
    try {
      try {
        await signal.open(OPEN_TIMEOUT_MS);
      } catch (e) {
        throw this.joinFailure(e, unreachableMessage(this.url));
      }
      this.log.debug(resume ? 'joining (resume)' : 'joining', { url: this.url });
      let reply: ServerMessage;
      try {
        reply = await signal.request(
          { type: 'join', token, ...(resume ? { resume } : {}), client: clientInfo() },
          JOIN_TIMEOUT_MS,
        );
      } catch (e) {
        // No `joined` in time: the server may still take the `join` late and
        // then hold the session for the resume window, a ghost to the others
        // that also keeps the token in use. `leave` after it ends it.
        // Not for a resume: that would end the session we came back for.
        if (!resume && !(e instanceof SignalClosedError)) signal.leave();
        throw this.joinFailure(e, 'the connection closed before the room was joined');
      }
      if (reply.type === 'error') {
        const wire = reply as unknown as ErrorMessage;
        // The close code is authoritative; it follows the fatal error at once.
        const info = await signal.waitClosed(1000);
        const error = fromWireError(wire);
        throw new JoinFailure(error, info && !info.local ? info.code : closeCodeForWire(wire.code), error.retryAfterMs);
      }
      if (!isJoined(reply)) {
        throw new JoinFailure(err('internal', 'unexpected reply to join', { retryable: false }), 4400);
      }
      return { signal, joined: reply as unknown as JoinedMessage };
    } catch (e) {
      signal.close();
      throw e;
    } finally {
      if (this.connecting === signal) this.connecting = undefined;
    }
  }

  private joinFailure(e: unknown, message: string): JoinFailure {
    if (e instanceof JoinFailure) return e;
    if (e instanceof SignalClosedError) {
      const info = e.info;
      if (info.fatalError) {
        const error = fromWireError(info.fatalError);
        return new JoinFailure(error, info.local ? closeCodeForWire(info.fatalError.code) : info.code, error.retryAfterMs);
      }
      if (info.local) return new JoinFailure(err('connection_failed', message), undefined);
      return new JoinFailure(err(codeForClose(info.code), `${message} (close code ${info.code})`), info.code);
    }
    return new JoinFailure(toError(e, 'connection_failed', message), undefined);
  }

  /** Make `signal` the room's connection and apply what `joined` says. */
  private adopt(signal: SignalingConnection, joined: JoinedMessage, askedResume: boolean, initial: boolean): void {
    this.signal = signal;
    this.resumeToken = typeof joined.resumeToken === 'string' ? joined.resumeToken : '';
    if (typeof joined.resumeWindowMs === 'number') this.resumeWindowMs = joined.resumeWindowMs;
    if (joined.limits) {
      this.wireLimits = { ...this.wireLimits, ...joined.limits };
      this._limits = Object.freeze({ ...joined.limits });
    }
    this.pendingMutes.clear();
    this.pendingQuality.clear();
    signal.onClose = (info) => this.handleSignalClose(signal, info);
    signal.startKeepalive(joined.pingIntervalMs, () => this.pageHidden());

    const before = this._moderationStatus;
    const mod = joined.moderation ?? { enabled: false, available: true, failMode: 'open' };
    this.moderationEnabled = mod.enabled === true;
    // Only meaningful while moderation is off for us; any string is passed on.
    this.unmoderated =
      !this.moderationEnabled && typeof mod.unmoderatedReason === 'string' && mod.unmoderatedReason !== '' ? mod.unmoderatedReason : undefined;
    this._moderationStatus = moderationStatusOf(mod.available !== false, mod.failMode, mod.processedIn);
    this.earlyStatus.clear();
    this.earlyMute.clear();

    const resumed = askedResume && joined.resumed === true && !!this.pc && joined.participant.sid === this.localParticipant?.sid;
    this._state = 'connected';
    if (resumed) this.applyResumed(joined);
    else this.applyFresh(joined);
    // A listener of an event fired above (participantLeft, trackUnpublished,
    // ...) may have disconnected the room. Nothing more may start then: no
    // PeerConnection, no timer, no `reconnected` after `disconnected`.
    if (this.ended()) {
      this.closePeer();
      return;
    }
    this.settleAvailability('own');
    this.startMonitor();
    if (initial) {
      this.watchPage();
      const adaptive = this.options.adaptiveStream;
      if (adaptive) this.autoPrioritizeVisible(adaptive === true ? {} : adaptive);
    } else {
      const now = this._moderationStatus;
      if (before.available !== now.available || before.processedIn !== now.processedIn || before.failMode !== now.failMode) {
        this.emitter.emit('moderationStatus', now);
      }
      this.emitter.emit('reconnected', { resumed });
    }
    // Last: what the server sent right behind `joined` (it repeats which
    // subscriptions are paused) is delivered here, onto the reconciled state
    // and after `reconnected`.
    if (this.signal === signal) signal.onMessage = (m) => this.handleMessage(signal, m);
    this.updateMessages(joined);
  }

  /**
   * The room has ended. A method, not a comparison of `_state`, so that the
   * compiler does not take a state set earlier in the same function as
   * still true after an event was fired.
   */
  private ended(): boolean {
    return this._state === 'disconnected';
  }

  /** Nothing that goes wrong with the messages may reach the call. */
  private updateMessages(joined: JoinedMessage): void {
    if (!this.messages || this._state === 'disconnected') return;
    try {
      this.messages.update(this.url, joined.participant.sid, joined.data);
    } catch (e) {
      this.log.error('messages could not be connected', e);
    }
  }

  /**
   * A new session: on first connect, or when a reconnect could not resume.
   * Everything tied to the old PeerConnection is discarded; what the
   * application had published and subscribed to is set up again.
   */
  private applyFresh(joined: JoinedMessage): void {
    const lp = joined.participant;
    if (!this.localParticipant) {
      this.localParticipant = new LocalParticipantImpl(lp.sid, lp.identity, lp.name, lp.metadata, permissionsOf(joined), this);
    } else {
      this.localParticipant._sid = lp.sid;
      this.localParticipant._name = lp.name;
      this.localParticipant._metadata = lp.metadata;
      this.localParticipant._permissions = permissionsOf(joined);
    }
    this._name = joined.room.name;
    this._sid = joined.room.sid;
    if (typeof joined.region === 'string') this._region = joined.region;

    // Remember what was subscribed and how, by who and what: sids do not survive.
    const wanted = new Map<string, Kept>();
    const key = (identity: string, t: { source: string; kind: string }): string => `${identity}\n${t.source}\n${t.kind}`;
    for (const p of this.participants.values()) {
      for (const pub of p._publications.values()) {
        wanted.set(key(p.identity, pub), { subscribed: pub._subscribed, quality: pub._quality, priority: pub._priority });
      }
    }
    // A new session starts with nothing paused; the server says what is.
    this.pauseUnconfirmed.clear();
    for (const p of this.participants.values()) this.dropPublications(p, false);
    for (const slot of this.pubSlots) {
      const pub = slot.publication;
      if (pub) {
        slot.carry = pub.track._releaseElements();
        slot.publication = undefined;
        this.localParticipant._publications.delete(pub.sid);
        this.emitter.emit('trackUnpublished', { participant: this.localParticipant, publication: pub });
      }
      if (slot.deferred.settled) slot.deferred = deferred();
      // The new session's track is a new one: a mute by the server did not
      // come along (the server tells the new publication if it still holds
      // one). The user's own mute stands and is sent with the publication.
      slot.serverMuted = false;
      slot.serverMutedSid = undefined;
      slot.mediaTrack.enabled = !slot.userMuted;
    }
    const incoming = new Set(joined.participants.map((w) => w.identity));
    for (const p of [...this.participants.values()]) {
      if (!incoming.has(p.identity)) this.removeParticipant(p, false, LEFT_DURING_RECONNECT);
    }
    this.bySid.clear();
    // Disconnected by a listener of the events above: no new PeerConnection.
    if (this.ended()) return;

    this.closePeer();
    this.createPeer(joined.iceServers);
    this.negotiator.reset();
    for (const slot of this.pubSlots) {
      try {
        const sender = this.sendTransceiver(slot);
        slot.transceiver = sender.transceiver;
        slot.layers = sender.layers;
      } catch (e) {
        this.log.error('could not republish a track', e);
      }
    }

    for (const w of joined.participants) {
      if (typeof w?.sid !== 'string' || typeof w.identity !== 'string') continue;
      const existing = this.participants.get(w.identity);
      if (!existing) {
        this.addParticipant(w);
        continue;
      }
      existing._sid = w.sid;
      existing._name = w.name;
      existing._metadata = w.metadata;
      this.bySid.set(w.sid, existing);
      for (const t of w.tracks ?? []) {
        if (!isWireTrack(t)) continue;
        const kept = wanted.get(key(w.identity, t));
        this.addPublication(existing, t, kept?.subscribed ?? this.autoSubscribe, kept);
      }
    }
    if (this.pubSlots.length > 0) this.negotiator.request().catch(noop);
    this.negotiator.kick();
  }

  /**
   * The session was resumed. Events sent during the gap were not replayed,
   * so the room is reconciled against `joined.participants`, then ICE is
   * restarted with an offer that repeats the complete state.
   */
  private applyResumed(joined: JoinedMessage): void {
    const lp = joined.participant;
    this.localParticipant._name = lp.name;
    this.localParticipant._metadata = lp.metadata;
    this.localParticipant._permissions = permissionsOf(joined);

    // Our own tracks are not in `joined.participants`; what happened to them
    // during the gap is stated in `participant.tracks`. A server that predates
    // the member sends none: the local state stays as it was.
    if (Array.isArray(lp.tracks)) {
      for (const t of lp.tracks) this.reconcileOwnTrack(t);
    }

    const incoming = new Set(joined.participants.map((w) => w.sid));
    for (const p of [...this.participants.values()]) {
      if (!incoming.has(p.sid)) this.removeParticipant(p, true, LEFT_DURING_RECONNECT);
    }
    if (this.ended()) return;
    for (const w of joined.participants) {
      if (typeof w?.sid !== 'string' || typeof w.identity !== 'string') continue;
      const p = this.bySid.get(w.sid);
      if (!p) {
        this.addParticipant(w);
        continue;
      }
      p._name = w.name;
      p._metadata = w.metadata;
      const tracks = new Map((w.tracks ?? []).filter(isWireTrack).map((t) => [t.sid, t]));
      for (const pub of [...p._publications.values()]) {
        if (!tracks.has(pub.sid)) this.removePublication(p, pub, true);
      }
      for (const t of tracks.values()) {
        const pub = p._publications.get(t.sid);
        if (!pub) {
          this.addPublication(p, t, this.autoSubscribe);
          continue;
        }
        if (pub._muted !== (t.muted === true)) {
          pub._muted = t.muted === true;
          this.emitter.emit('trackMuted', { participant: p, publication: pub, muted: pub._muted });
        }
        pub._layers = parseLayers(t.layers);
        this.setWireModeration(pub, t);
      }
    }

    // Pauses and resumes during the gap were not replayed either. Nothing is
    // paused unless the server says so again, which it does right after
    // `joined`; what it leaves out is reported as resumed once the offer
    // below has been answered (see settlePauseState). The set is not emptied
    // first: what an earlier resume left unconfirmed, because its offer was
    // never answered, is still owed its `trackResumed`.
    for (const slot of this.subSlots.values()) {
      const pub = slot.publication;
      if (!pub._paused) continue;
      pub._paused = false;
      this.pauseUnconfirmed.add(pub);
    }

    const pc = this.pc;
    if (pc) this.applyIceServers(pc, joined.iceServers);
    // The offer that was in flight when the socket dropped is abandoned;
    // performOffer rolls it back before creating the ICE-restart offer.
    this.negotiator.reset();
    this.negotiator.request({ iceRestart: true }).catch(noop);
  }

  // --- PeerConnection ------------------------------------------------------

  private createPeer(iceServers: RTCIceServer[]): void {
    const pc = newPeerConnection({
      iceServers: Array.isArray(iceServers) ? iceServers : [],
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;
    pc.onicecandidate = (ev: RTCPeerConnectionIceEvent) => {
      if (this.pc !== pc || !ev.candidate) return;
      const c = ev.candidate;
      const init: RTCIceCandidateInit = typeof c.toJSON === 'function' ? c.toJSON() : (c as RTCIceCandidateInit);
      this.signal?.send({ type: 'candidate', candidate: init });
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const state = pc.iceConnectionState;
      this.log.debug(`ICE ${state}`);
      if (this.iceTimer !== undefined) clearTimeout(this.iceTimer);
      this.iceTimer = undefined;
      if (state === 'failed') {
        this.setQuality('lost');
        this.negotiator.request({ iceRestart: true }).catch(noop);
      } else if (state === 'disconnected') {
        this.iceTimer = setTimeout(() => {
          this.iceTimer = undefined;
          if (this.pc !== pc || pc.iceConnectionState !== 'disconnected') return;
          this.setQuality('lost');
          this.negotiator.request({ iceRestart: true }).catch(noop);
        }, ICE_DISCONNECTED_GRACE_MS);
      }
    };
  }

  private closePeer(): void {
    const pc = this.pc;
    this.pc = undefined;
    if (this.iceTimer !== undefined) clearTimeout(this.iceTimer);
    this.iceTimer = undefined;
    this.releasing.clear();
    this.idleSend.audio = [];
    this.idleSend.video = [];
    this.idleRecv.audio = [];
    this.idleRecv.video = [];
    this.pendingCandidates = [];
    this.lastSample = undefined;
    if (!pc) return;
    pc.onicecandidate = null;
    pc.oniceconnectionstatechange = null;
    try {
      pc.close();
    } catch {
      // Already closed.
    }
  }

  private applyIceServers(pc: RTCPeerConnection, iceServers: unknown): void {
    if (!Array.isArray(iceServers)) return;
    try {
      const base = typeof pc.getConfiguration === 'function' ? pc.getConfiguration() : {};
      pc.setConfiguration({ ...base, iceServers: iceServers as RTCIceServer[] });
    } catch (e) {
      this.log.warn('could not apply new ICE servers', e);
    }
  }

  private requirePeer(): RTCPeerConnection {
    if (!this.pc) throw err('not_connected', 'the room is not connected');
    return this.pc;
  }

  /**
   * A `sendonly` transceiver for a track: an idle one that sent before, or a
   * new one. A camera is sent as simulcast where that was asked for and the
   * browser can: two layers (`h` `f`) or three (`q` `h` `f`) by the size of
   * the capture, lowest first, set when the transceiver is created
   * (protocol section 4.10). Everything else, a small capture and a screen
   * share always, is a single encoding.
   */
  private sendTransceiver(spec: SendSpec): { transceiver: RTCRtpTransceiver; layers: TrackLayer[] | undefined } {
    const pc = this.requirePeer();
    const { mediaTrack: track, kind, maxBitrate } = spec;
    const [width, height] = spec.size;
    // The limit from `joined` applies to the sum of the layers.
    const total = maxBitrate ?? cameraBitrate(width, height);
    const plan =
      spec.simulcast && spec.source === 'camera' && kind === 'video' && simulcastSupported() ? simulcastPlan(width, height, total) : undefined;
    const rids = plan ? plan.encodings.map((e) => e.rid).join(',') : undefined;
    // The server does not forward a screen share larger than the room's class
    // allows for screens: the encoder sends it scaled down, keeping
    // its proportions. A reused single-encoding video transceiver is set back to 1.
    const scale = spec.source === 'screen' && kind === 'video' ? screenScaleDown(width, height, this.wireLimits.maxResolution) : undefined;
    const single: RTCRtpEncodingParameters[] =
      maxBitrate !== undefined || scale !== undefined
        ? [{ ...(maxBitrate !== undefined ? { maxBitrate } : {}), ...(scale !== undefined ? { scaleResolutionDownBy: scale } : {}) }]
        : [];

    // A mid keeps its set of encodings for life (another set would make it a
    // different track): reuse like for like only.
    const pool = this.idleSend[kind];
    let i = pool.length - 1;
    while (i >= 0 && this.simulcastSenders.get(pool[i] as RTCRtpTransceiver) !== rids) i--;
    const idle = i >= 0 ? pool.splice(i, 1)[0] : undefined;
    if (idle) {
      idle.direction = 'sendonly';
      idle.sender.replaceTrack(track).catch((e: unknown) => this.log.warn('replaceTrack failed', e));
      this.capEncodings(idle, plan?.encodings ?? (kind === 'video' ? [{ ...single[0], scaleResolutionDownBy: scale ?? 1 }] : single));
      return { transceiver: idle, layers: plan?.layers };
    }

    const init: RTCRtpTransceiverInit = { direction: 'sendonly' };
    if (plan) init.sendEncodings = plan.encodings;
    else if (single.length > 0) init.sendEncodings = single;
    const transceiver = pc.addTransceiver(track, init);
    if (!plan || rids === undefined) return { transceiver, layers: undefined };
    if (!simulcastTookEffect(transceiver, plan.encodings.length)) {
      this.log.info('this browser ignored the simulcast encodings; publishing a single one');
      this.capEncodings(transceiver, [{ maxBitrate: total }]);
      return { transceiver, layers: undefined };
    }
    this.simulcastSenders.set(transceiver, rids);
    return { transceiver, layers: plan.layers };
  }

  /** Set `maxBitrate` (and `scaleResolutionDownBy`) on the encodings of a sender, matched by rid where there is one, by position otherwise. */
  private capEncodings(transceiver: RTCRtpTransceiver, wanted: readonly RTCRtpEncodingParameters[]): void {
    if (wanted.length === 0) return;
    try {
      const params = transceiver.sender.getParameters();
      const current = params.encodings ?? [];
      let changed = false;
      wanted.forEach((w, n) => {
        const encoding = (w.rid !== undefined ? current.find((e) => e.rid === w.rid) : undefined) ?? current[n];
        if (!encoding) return;
        if (w.maxBitrate !== undefined) {
          encoding.maxBitrate = w.maxBitrate;
          changed = true;
        }
        if (w.scaleResolutionDownBy !== undefined && encoding.scaleResolutionDownBy !== w.scaleResolutionDownBy) {
          encoding.scaleResolutionDownBy = w.scaleResolutionDownBy;
          changed = true;
        }
      });
      if (changed) transceiver.sender.setParameters(params).catch(noop);
    } catch {
      // The cap is best effort; the server enforces its own.
    }
  }

  private recvTransceiver(kind: TrackKind): RTCRtpTransceiver {
    const pc = this.requirePeer();
    const idle = this.idleRecv[kind].pop();
    if (idle) {
      idle.direction = 'recvonly';
      return idle;
    }
    return pc.addTransceiver(kind, { direction: 'recvonly' });
  }

  private setOfferStage(stage: string): void {
    this.offerStage = { stage, since: Date.now() };
  }

  /** Where the offer/answer exchange stands, for a timeout message. */
  private offerStageNote(now: number): string {
    const { stage, since } = this.offerStage;
    if (stage === 'idle') return this.signal?.isOpen ? 'no offer in progress' : 'no offer in progress, signaling not connected';
    return `${stage} for ${seconds(now - since)}`;
  }

  private deactivate(t: RTCRtpTransceiver, role: 'send' | 'recv', kind: TrackKind): void {
    try {
      // Never stop(): a stopped section becomes port 0, which the server does not handle.
      t.direction = 'inactive';
      if (role === 'send') t.sender.replaceTrack(null).catch(noop);
    } catch {
      // The PeerConnection is closed; nothing to deactivate.
    }
    this.releasing.set(t, { role, kind });
  }

  // --- negotiation ---------------------------------------------------------

  /** One offer/answer exchange carrying the complete desired state. Driven by the {@link Negotiator}. */
  private async performOffer(iceRestart: boolean): Promise<void> {
    const pc = this.pc;
    const signal = this.signal;
    if (!pc || !signal) throw STALE;
    const live = (): boolean => this.pc === pc && this.signal === signal && this._state === 'connected';

    let pubs: PubSlot[] = [];
    let subs: SubSlot[] = [];
    let released: RTCRtpTransceiver[] = [];
    let sdp: string;
    try {
      if (pc.signalingState === 'have-local-offer') await pc.setLocalDescription({ type: 'rollback' });
      if (!live()) throw STALE;
      // The offer describes the transceivers as they are right now; the lists
      // sent with it must describe the same moment.
      pubs = this.pubSlots.slice();
      subs = [...this.subSlots.values()];
      released = [...this.releasing.keys()];
      this.setOfferStage('creating an offer');
      const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : {});
      if (!live()) throw STALE;
      await pc.setLocalDescription(offer);
      sdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    } catch (e) {
      if (!live()) throw STALE;
      const reason = err('connection_failed', 'the browser could not create an offer', { cause: e });
      this.failNew(pubs, subs, reason);
      throw reason;
    }
    if (!live()) throw STALE;

    // The SDP goes out exactly as the browser wrote it: nothing is stripped
    // or rewritten (rids, simulcast and transport-cc are the browser's to offer).
    const publications = pubs.flatMap((s) =>
      s.transceiver.mid === null ? [] : [{ mid: s.transceiver.mid, source: s.source, ...(s.layers ? { layers: s.layers } : {}) }],
    );
    // The order of the subscriptions is the server's bandwidth priority (section 4.10).
    const subscriptions = this.byPriority(subs).flatMap((s) => {
      const mid = s.transceiver.mid;
      if (mid === null) return [];
      const quality = this.wantedQuality(s.publication);
      s.sentQuality = quality;
      // Declarative like the rest: stated in every offer. An absent member means `auto`.
      return [{ mid, trackSid: s.publication.sid, ...(quality !== 'auto' ? { quality } : {}) }];
    });
    this.offeredOrder = subscriptions.map((s) => s.mid).join(',');
    this.log.debug('offer', { publications, subscriptions, iceRestart });

    const sent = Date.now();
    for (const s of pubs) if (s.transceiver.mid !== null) s.offeredAt ??= sent;
    this.setOfferStage('waiting for the answer');
    let reply: ServerMessage;
    try {
      reply = await signal.request({ type: 'offer', sdp, publications, subscriptions }, OFFER_TIMEOUT_MS);
    } catch (e) {
      // No answer in time: the signaling connection is treated as dead (section 5.1).
      if (e instanceof PurpleumeErrorImpl && e.code === 'timeout' && live()) signal.drop();
      throw e;
    }
    if (!live()) throw STALE;

    if (reply.type === 'error') {
      const wire = reply as unknown as ErrorMessage;
      const reason = fromWireError(wire);
      this.log.warn('the server refused the offer', { code: wire.code, message: wire.message });
      try {
        await pc.setLocalDescription({ type: 'rollback' });
      } catch {
        // Nothing to roll back.
      }
      if (!live()) throw STALE;
      this.noteServerPushback(wire);
      this.failNew(pubs, subs, reason);
      throw reason;
    }
    const answer = reply as unknown as AnswerMessage;
    if (reply.type !== 'answer' || typeof answer.sdp !== 'string') {
      // As for a refusal: what this offer added fails now, instead of at its time-out.
      const reason = err('internal', 'unexpected reply to offer');
      this.log.warn('unexpected reply to an offer', { type: reply.type });
      try {
        await pc.setLocalDescription({ type: 'rollback' });
      } catch {
        // Nothing to roll back.
      }
      if (!live()) throw STALE;
      this.failNew(pubs, subs, reason);
      throw reason;
    }
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    } catch (e) {
      if (!live()) throw STALE;
      const reason = err('connection_failed', 'the browser rejected the answer', { cause: e });
      this.failNew(pubs, subs, reason);
      throw reason;
    }
    if (!live()) throw STALE;
    this.setOfferStage('applying the answer');
    for (const c of this.pendingCandidates.splice(0)) this.addCandidate(pc, c);

    const accepted = new Map((answer.publications ?? []).map((p) => [p.mid, p.trackSid]));
    const rejected = new Map((answer.rejected ?? []).map((r) => [r.mid, r]));

    for (const slot of pubs) {
      const mid = slot.transceiver.mid;
      if (mid === null || !this.pubSlots.includes(slot)) continue;
      const refusal = rejected.get(mid);
      const sid = accepted.get(mid);
      if (refusal !== undefined || sid === undefined) {
        this.rejectPublication(slot, refusal?.code ?? 'internal', refusal?.limit);
      } else if (slot.publication?.sid !== sid) {
        this.establishPublication(slot, sid);
      }
    }
    for (const slot of subs) {
      const mid = slot.transceiver.mid;
      if (mid === null || this.subSlots.get(slot.publication.sid) !== slot) continue;
      const refusal = rejected.get(mid);
      if (refusal !== undefined) {
        this.rejectSubscription(slot, refusal.code, refusal.limit);
        continue;
      }
      slot.answered = true;
      if (!slot.established) this.establishSubscription(slot);
      // A quality asked for while this offer was on its way could not be sent then.
      this.syncQuality(slot.publication);
    }
    // The server has now seen these sections inactive: their mids may be reused.
    for (const t of released) {
      const meta = this.releasing.get(t);
      if (!meta) continue;
      this.releasing.delete(t);
      (meta.role === 'send' ? this.idleSend : this.idleRecv)[meta.kind].push(t);
    }
    this.settlePauseState();
  }

  /** Fail what this offer was meant to set up; what was already established is left alone. */
  private failNew(pubs: PubSlot[], subs: SubSlot[], reason: PurpleumeErrorImpl): void {
    for (const slot of pubs) {
      if (!slot.publication && this.pubSlots.includes(slot)) this.dropSlot(slot, reason);
    }
    for (const slot of subs) {
      if (!slot.established && this.subSlots.get(slot.publication.sid) === slot) this.endSubscription(slot.publication, reason);
    }
  }

  private rejectedError(code: string, what: string, limit?: string): PurpleumeErrorImpl {
    const reasons: Record<string, string> = {
      forbidden: 'the token does not allow it',
      not_found: 'the track no longer exists',
      limit_exceeded: 'a limit of this session was reached',
      invalid_request: 'the request was not valid',
    };
    return err(publicCode(code), `${what} was refused: ${reasons[code] ?? code}`, { limit });
  }

  /**
   * `limit` is `rejected[].limit`, passed on as the server wrote it. A server
   * that sends none can only have meant the one limit a publication (a
   * subscription) is subject to.
   */
  private rejectPublication(slot: PubSlot, code: string, limit?: unknown): void {
    const named = code === 'limit_exceeded' ? (limitName(limit) ?? 'publish_tracks') : undefined;
    const reason = this.rejectedError(code, `publishing the ${slot.source}`, named);
    this.log.warn(reason.message);
    if (named !== undefined) this.emitter.emit('limitExceeded', { limit: named, message: reason.message });
    this.dropSlot(slot, reason);
  }

  private rejectSubscription(slot: SubSlot, code: string, limit?: unknown): void {
    const named = code === 'limit_exceeded' ? (limitName(limit) ?? 'subscribe_tracks') : undefined;
    const reason = this.rejectedError(code, `subscribing to ${slot.publication.sid}`, named);
    this.log.warn(reason.message);
    if (named !== undefined) this.emitter.emit('limitExceeded', { limit: named, message: reason.message });
    this.endSubscription(slot.publication, reason);
  }

  private establishPublication(slot: PubSlot, sid: string): void {
    const lp = this.localParticipant;
    const old = slot.publication;
    if (old) {
      // The server gave the mid a new track id: the old publication is over.
      slot.carry = old.track._releaseElements();
      lp._publications.delete(old.sid);
      this.emitter.emit('trackUnpublished', { participant: lp, publication: old });
    }
    const track = new TrackImpl(sid, slot.kind, slot.source, slot.mediaTrack, true, this.trackHost);
    track._adoptElements(slot.carry);
    slot.carry = [];
    const pub = new LocalTrackPublicationImpl(sid, slot.kind, slot.source, track);
    pub._layers = slot.layers;
    if (slot.kind === 'video' && this.moderationEnabled) {
      pub._moderation = this._moderationStatus.available ? 'clear' : 'unavailable';
    }
    slot.publication = pub;
    lp._publications.set(sid, pub);
    // The server may have told us about this track before it told us its sid.
    const early = this.earlyStatus.get(sid);
    this.earlyStatus.delete(sid);
    if (early && slot.kind === 'video') this.applyTrackStatus(pub, early);
    const earlyMute = this.earlyMute.get(sid);
    this.earlyMute.delete(sid);
    if (earlyMute !== undefined) {
      slot.serverMuted = earlyMute;
      slot.serverMutedSid = earlyMute ? sid : undefined;
    }
    this.applyMute(slot, false);
    this.applyCover(pub);
    // A track the user muted before a rejoin stays muted: the new server session does not know.
    if (slot.userMuted) this.signal?.send({ type: 'mute', trackSid: sid, muted: true });
    this.emitter.emit('trackPublished', { participant: lp, publication: pub });
    // A pause the server announced before the answer told us the sid.
    if (early?.moderation === 'paused' && slot.kind === 'video') this.emitPause(lp, pub, 'paused', pub._moderationPause);
    slot.deferred.resolve(pub);
  }

  private establishSubscription(slot: SubSlot): void {
    const pub = slot.publication;
    slot.established = true;
    // Media is mapped by mid only: the receiver of the transceiver we bound to this track.
    const track = new TrackImpl(pub.sid, pub.kind, pub.source, slot.transceiver.receiver.track, false, this.trackHost);
    pub._track = track;
    this.applyCover(pub);
    this.emitter.emit('trackSubscribed', { participant: slot.participant, publication: pub, track });
    slot.deferred.resolve(track);
  }

  // --- publishing ----------------------------------------------------------

  private checkPublish(source: TrackSource, kind: TrackKind): void {
    if (this._state !== 'connected') throw err('not_connected', 'the room is not connected');
    const perms = this.localParticipant.permissions;
    if (!perms.canPublish || !perms.sources.includes(source)) {
      throw err('forbidden', `the token does not allow publishing the ${source}`);
    }
    // An audio room refuses every video track (the server answers `forbidden`); say so before capturing.
    if (kind === 'video' && this.wireLimits.maxResolution === 'audio') {
      throw err('forbidden', `this room is audio only: the ${source} cannot be published`, { retryable: false });
    }
    if (this.pubSlots.some((s) => s.source === source && s.kind === kind)) {
      throw err('invalid_request', `a ${source} ${kind} track is already published`);
    }
  }

  private cap(wanted: number | undefined, fallback: number | undefined, limit: number): number | undefined {
    const value = wanted !== undefined && wanted > 0 ? wanted : fallback;
    if (value === undefined) return limit > 0 ? limit : undefined;
    return limit > 0 ? Math.min(value, limit) : value;
  }

  async publishCamera(options: CameraOptions = {}): Promise<LocalTrackPublicationImpl> {
    this.checkPublish('camera', 'video');
    const track = await captureCamera(options);
    const size = trackSize(track, options.width ?? 1280, options.height ?? 720);
    return this.publishOwned(track, 'camera', {
      maxBitrate: this.cap(options.maxBitrate, cameraBitrate(size[0], size[1]), this.wireLimits.maxCameraBitrate),
      simulcast: options.simulcast !== false,
      size,
      recipe: { device: 'camera', constraints: cameraConstraints(options) },
    });
  }

  async publishMicrophone(options: MicrophoneOptions = {}): Promise<LocalTrackPublicationImpl> {
    this.checkPublish('microphone', 'audio');
    const track = await captureMicrophone(options);
    return this.publishOwned(track, 'microphone', {
      maxBitrate: undefined,
      simulcast: false,
      size: [0, 0],
      recipe: { device: 'microphone', constraints: microphoneConstraints(options) },
    });
  }

  async publishScreen(options: ScreenOptions = {}): Promise<LocalTrackPublicationImpl> {
    this.checkPublish('screen', 'video');
    const track = await captureScreen(options);
    const size = trackSize(track, 1920, 1080);
    // The encoder scales a screen larger than the room forwards (sendTransceiver); the default bitrate follows what is sent.
    const sent = screenShareSize(size[0], size[1], this.wireLimits.maxResolution) ?? size;
    // Never simulcast: the server refuses it for a screen share, and text wants every bit in one sharp layer.
    return this.publishOwned(track, 'screen', {
      maxBitrate: this.cap(options.maxBitrate, screenBitrate(sent[0], sent[1]), this.wireLimits.maxScreenBitrate),
      simulcast: false,
      size,
      recipe: undefined,
    });
  }

  async publishTrack(track: MediaStreamTrack, options: PublishTrackOptions): Promise<LocalTrackPublicationImpl> {
    const source = options?.source;
    if (!track || (track.kind !== 'audio' && track.kind !== 'video') || !SOURCES.includes(source)) {
      throw err('invalid_request', 'publishTrack needs a MediaStreamTrack and a source');
    }
    if (track.readyState === 'ended') throw err('invalid_request', 'the track has ended');
    if ((source === 'microphone') !== (track.kind === 'audio')) {
      throw err('invalid_request', `a ${track.kind} track cannot be published as ${source}`);
    }
    const limit = source === 'camera' ? this.wireLimits.maxCameraBitrate : source === 'screen' ? this.wireLimits.maxScreenBitrate : 0;
    const maxBitrate = track.kind === 'video' ? this.cap(options.maxBitrate, undefined, limit) : undefined;
    return this.startPublish(track, source, false, {
      maxBitrate,
      simulcast: source === 'camera' && options.simulcast === true,
      // A size that cannot be read stays unknown; it is not guessed.
      size: track.kind === 'video' ? trackSize(track, 0, 0) : [0, 0],
      recipe: undefined,
    });
  }

  private async publishOwned(
    track: MediaStreamTrack,
    source: TrackSource,
    how: Pick<PubSlot, 'maxBitrate' | 'simulcast' | 'size' | 'recipe'>,
  ): Promise<LocalTrackPublicationImpl> {
    try {
      return await this.startPublish(track, source, true, how);
    } catch (e) {
      // Do not leave the camera light on for a publication that never happened.
      track.stop();
      throw e;
    }
  }

  private startPublish(
    track: MediaStreamTrack,
    source: TrackSource,
    owned: boolean,
    how: Pick<PubSlot, 'maxBitrate' | 'simulcast' | 'size' | 'recipe'>,
  ): Promise<LocalTrackPublicationImpl> {
    const kind: TrackKind = track.kind === 'audio' ? 'audio' : 'video';
    // Checked again: capturing took time and the room may have changed.
    this.checkPublish(source, kind);
    const spec: SendSpec = { source, kind, mediaTrack: track, maxBitrate: how.maxBitrate, simulcast: how.simulcast, size: how.size };
    let sender: { transceiver: RTCRtpTransceiver; layers: TrackLayer[] | undefined };
    try {
      sender = this.sendTransceiver(spec);
    } catch (e) {
      throw toError(e, 'connection_failed', 'the track could not be added to the connection');
    }
    const slot: PubSlot = {
      ...spec,
      owned,
      transceiver: sender.transceiver,
      layers: sender.layers,
      recipe: how.recipe,
      interrupted: false,
      restarting: false,
      restarts: [],
      restartTimer: undefined,
      deferred: deferred(),
      publication: undefined,
      userMuted: false,
      serverMuted: false,
      serverMutedSid: undefined,
      carry: [],
      onEnded: undefined,
      offeredAt: undefined,
    };
    this.pubSlots.push(slot);
    if (owned) this.watchCapture(slot);
    this.negotiator.request().catch(noop);
    return withTimeout(slot.deferred.promise, OPERATION_TIMEOUT_MS, 'publish', () => {
      const now = Date.now();
      const offered = slot.offeredAt === undefined ? 'not in an offer yet' : `in an offer sent ${seconds(now - slot.offeredAt)} ago`;
      const detail = `${source} ${offered}; ${this.offerStageNote(now)}`;
      this.log.warn(`publish timed out: ${detail}`);
      if (!slot.publication && this.pubSlots.includes(slot)) {
        this.dropSlot(slot, err('timeout', 'publish timed out'));
        this.negotiator.request().catch(noop);
      }
      return detail;
    });
  }

  /** Remove a slot without telling anyone but its own caller. Owned media is released by the caller's catch or here. */
  private dropSlot(slot: PubSlot, reason: PurpleumeErrorImpl): void {
    const i = this.pubSlots.indexOf(slot);
    if (i < 0) return;
    this.pubSlots.splice(i, 1);
    this.deactivate(slot.transceiver, 'send', slot.kind);
    this.releaseMedia(slot);
    slot.deferred.reject(reason);
  }

  private releaseMedia(slot: PubSlot): void {
    if (slot.onEnded) slot.mediaTrack.removeEventListener('ended', slot.onEnded);
    slot.onEnded = undefined;
    if (slot.restartTimer !== undefined) clearTimeout(slot.restartTimer);
    slot.restartTimer = undefined;
    if (slot.owned) {
      try {
        slot.mediaTrack.stop();
      } catch {
        // Already stopped.
      }
    }
  }

  private matching(target: LocalTrackPublicationImpl | TrackSource): PubSlot[] {
    return this.pubSlots.filter((s) => (typeof target === 'string' ? s.source === target : s.publication === target));
  }

  private async removeSlots(slots: PubSlot[]): Promise<void> {
    let changed = false;
    for (const slot of slots) {
      const i = this.pubSlots.indexOf(slot);
      if (i < 0) continue;
      changed = true;
      this.pubSlots.splice(i, 1);
      this.deactivate(slot.transceiver, 'send', slot.kind);
      this.releaseMedia(slot);
      const pub = slot.publication;
      if (pub) {
        pub.track.detach();
        this.localParticipant._publications.delete(pub.sid);
        this.emitter.emit('trackUnpublished', { participant: this.localParticipant, publication: pub });
      } else {
        slot.deferred.reject(err('aborted', 'unpublished before the publication completed'));
      }
    }
    // While reconnecting the offer waits for the new connection: a resume
    // restarts ICE with an offer of the complete state, and a new session
    // publishes what is left. Nothing to wait for here.
    if (changed && this._state === 'connected') await this.negotiator.request();
  }

  /**
   * Local changes the user must always be able to make: stopping the camera
   * and muting. While reconnecting, media may still flow (protocol section
   * 4.6), so they take effect locally at once and reach the server with the
   * new connection.
   */
  private localChangeAllowed(): boolean {
    return this._state === 'connected' || this._state === 'reconnecting';
  }

  async unpublish(target: LocalTrackPublicationImpl | TrackSource): Promise<void> {
    if (!this.localChangeAllowed()) throw err('not_connected', 'the room is not connected');
    await this.removeSlots(this.matching(target));
  }

  async setMuted(target: LocalTrackPublicationImpl | TrackSource, muted: boolean): Promise<void> {
    if (!this.localChangeAllowed()) throw err('not_connected', 'the room is not connected');
    // Sent again after a resume by reconcileOwnTrack, and with the publication of a new session.
    const send = this._state === 'connected';
    const want = muted === true;
    const slots = this.matching(target);
    // Only the server lifts its own mute (protocol section 4.5). Refused here,
    // before anything changes: no media leaves for the round trip to the
    // server's refusal. Muting is always allowed, also while the server
    // mutes the track: the user's mute then outlasts the server's.
    if (!want && slots.some((s) => s.serverMuted)) {
      throw err('forbidden', 'the server muted this track; only the server can unmute it', { retryable: false });
    }
    for (const slot of slots) {
      if (slot.userMuted === want) continue;
      slot.userMuted = want;
      // Stop sending as well: the indicator stays on, but no media leaves.
      this.applyMute(slot, true);
      const pub = slot.publication;
      if (!pub) continue; // Sent once the publication is established.
      const id = send ? this.signal?.send({ type: 'mute', trackSid: pub.sid, muted: want }) : undefined;
      if (id !== undefined) {
        this.pendingMutes.set(id, { slot, previous: !want });
        // `mute` has no success reply; forget old entries instead of waiting forever.
        if (this.pendingMutes.size > 32) {
          const oldest = this.pendingMutes.keys().next();
          if (!oldest.done) this.pendingMutes.delete(oldest.value);
        }
      }
    }
  }

  /**
   * Make a publication of our own send, and report, what the user's and the
   * server's mutes together call for. `trackMuted` fires when `muted` or
   * who holds the mute changed (`emit`).
   */
  private applyMute(slot: PubSlot, emit: boolean): void {
    const muted = slot.userMuted || slot.serverMuted;
    slot.mediaTrack.enabled = !muted;
    const pub = slot.publication;
    if (!pub) return;
    const changed = pub._muted !== muted || pub._mutedByServer !== slot.serverMuted || pub._mutedByPublisher !== slot.userMuted;
    pub._muted = muted;
    pub._mutedByServer = slot.serverMuted;
    pub._mutedByPublisher = slot.userMuted;
    if (changed && emit) this.emitter.emit('trackMuted', { participant: this.localParticipant, publication: pub, muted });
  }

  /**
   * `trackMuted` for a track of our own. Only the server reports our own
   * tracks, and only when its mute changed (REST); `muted` is the effective
   * state (protocol section 3.3). So a message while the server's mute of
   * this very track is in force is its lift, even with `muted: true`: the
   * server then still holds the publisher's own mute (control.go Mute).
   */
  private onOwnTrackMuted(slot: PubSlot, sid: string, muted: boolean): void {
    const lift = !muted || (slot.serverMuted && slot.serverMutedSid === sid);
    if (lift) {
      slot.serverMuted = false;
      slot.serverMutedSid = undefined;
      // The server still holds a mute of ours the user has lifted since (a
      // `mute` lost with a socket and refused while the server muted the
      // track): what the user chose stands.
      if (muted && !slot.userMuted) this.signal?.send({ type: 'mute', trackSid: sid, muted: false });
    } else {
      slot.serverMuted = true;
      slot.serverMutedSid = sid;
    }
    this.applyMute(slot, true);
  }

  // --- capture lifecycle ---------------------------------------------------
  //
  // A camera or microphone the SDK captured can stop without anyone asking:
  // - the device is unplugged or the permission revoked: the track `ended`
  //   while the page is visible. It is unpublished and `trackEnded` fires.
  // - the system takes it while the page is in the background (iOS stops
  //   camera capture there): the track ends or stays muted. On return it is
  //   captured again with the original constraints and swapped into the same
  //   sender, so the publication, its mid and its track sid stay as they are.

  private pageHidden(): boolean {
    return this.pageHid || pageHidden();
  }

  /** Follow the page between foreground and background, and device changes. */
  private watchPage(): void {
    if (this.unlisten.length > 0) return;
    this.unlisten.push(
      ...watchPage({
        hidden: (unloading?: boolean) => {
          this.pageHid = true;
          // The page is closed, reloaded or left (not kept in the back/forward
          // cache): say `leave` so the others see us go at once, instead of
          // after the server's resume window (60 s).
          if (unloading === true && this.options.leaveOnPageHide !== false && this._state !== 'disconnected') {
            void this.disconnect();
            return;
          }
          // Where the system always stops these captures in the background
          // (React Native), capture again on the return without waiting for
          // the track to say so: it may not.
          for (const slot of this.pubSlots) {
            if (slot.recipe && captureStopsInBackground(slot.mediaTrack.kind)) slot.interrupted = true;
          }
        },
        shown: () => {
          this.pageHid = false;
          this.onForeground();
        },
        devicesChanged: () => {
          if (this._state !== 'disconnected') this.emitter.emit('devicesChanged', {});
        },
      }),
    );
  }

  private onForeground(): void {
    if (this._state === 'disconnected' || this.pageHidden()) return;
    this.foregroundAt = Date.now();
    // Timers were throttled or stopped meanwhile: find out now whether the socket is still there.
    this.signal?.probe();
    this.messages?.probe();
    for (const slot of this.pubSlots.slice()) this.checkCapture(slot);
  }

  private watchCapture(slot: PubSlot): void {
    const track = slot.mediaTrack;
    slot.onEnded = () => this.captureEnded(slot, track);
    track.addEventListener('ended', slot.onEnded);
  }

  private captureEnded(slot: PubSlot, track: MediaStreamTrack): void {
    if (slot.mediaTrack !== track || !this.pubSlots.includes(slot)) return;
    if (!slot.recipe) {
      // A screen share: the user ended it from the browser's own UI.
      void this.removeSlots([slot]).catch(noop);
      return;
    }
    if (this.pageHidden()) {
      // Capturing again would fail in the background; wait for the return.
      slot.interrupted = true;
      return;
    }
    if (Date.now() - this.foregroundAt < FOREGROUND_SETTLE_MS) {
      // The system reported, on return, what it did while the page was away.
      this.restartCapture(slot);
      return;
    }
    this.captureLost(slot, 'device_lost');
  }

  /** Back in the foreground: is this capture still delivering? */
  private checkCapture(slot: PubSlot): void {
    if (!slot.recipe || slot.restarting || !this.pubSlots.includes(slot)) return;
    const track = slot.mediaTrack;
    if (slot.interrupted && captureStopsInBackground(track.kind)) {
      this.restartCapture(slot, true);
      return;
    }
    if (track.readyState === 'ended') {
      this.restartCapture(slot);
      return;
    }
    // `muted` is the system's doing; the application's mute is `enabled`.
    if (track.muted !== true) {
      slot.interrupted = false;
      return;
    }
    if (slot.restartTimer !== undefined) return;
    slot.restartTimer = setTimeout(() => {
      slot.restartTimer = undefined;
      if (this.pageHidden() || slot.mediaTrack !== track || !this.pubSlots.includes(slot)) return;
      if (track.readyState === 'ended' || track.muted === true) this.restartCapture(slot);
    }, MUTED_GRACE_MS);
  }

  /**
   * Capture again and swap the new track into the sender, unless that just
   * happened. `planned`: the return from the background on a platform that
   * stops the capture there, which is not counted as an interruption.
   */
  private restartCapture(slot: PubSlot, planned = false): void {
    const recipe = slot.recipe;
    if (!recipe || slot.restarting || !this.pubSlots.includes(slot) || this._state === 'disconnected') return;
    if (slot.restartTimer !== undefined) clearTimeout(slot.restartTimer);
    slot.restartTimer = undefined;
    if (!planned) {
      const now = Date.now();
      slot.restarts = slot.restarts.filter((at) => now - at < RESTART_WINDOW_MS);
      if (slot.restarts.length >= RESTART_MAX) {
        this.captureLost(slot, 'restart_failed', err('device_in_use', `capture of the ${slot.source} keeps being interrupted`));
        return;
      }
      const last = slot.restarts.at(-1);
      if (last !== undefined && now - last < RESTART_MIN_INTERVAL_MS) {
        slot.restartTimer = setTimeout(() => {
          slot.restartTimer = undefined;
          if (!this.pageHidden()) this.checkCapture(slot);
        }, RESTART_MIN_INTERVAL_MS - (now - last));
        return;
      }
      slot.restarts.push(now);
    }
    slot.restarting = true;
    void this.performRestart(slot, recipe)
      .catch((e: unknown) => this.log.error('capture restart failed', e))
      .finally(() => {
        slot.restarting = false;
      });
  }

  private async performRestart(slot: PubSlot, recipe: CaptureRecipe): Promise<void> {
    const gone = (): boolean => !this.pubSlots.includes(slot) || this._state === 'disconnected';
    let next: MediaStreamTrack;
    try {
      next = await recapture(recipe);
    } catch (e) {
      if (gone()) return;
      if (this.pageHidden()) {
        // The page went away again before the capture started; next return.
        slot.interrupted = true;
        return;
      }
      this.captureLost(slot, 'restart_failed', toError(e, 'unknown'));
      return;
    }
    next.enabled = !(slot.userMuted || slot.serverMuted);
    for (;;) {
      if (gone()) {
        next.stop();
        return;
      }
      // Same sender, same mid, same track sid: nothing to negotiate.
      const transceiver = slot.transceiver;
      try {
        await transceiver.sender.replaceTrack(next);
        if (slot.transceiver === transceiver) break;
      } catch (e) {
        // A rejoin replaced the PeerConnection underneath: go again on the new sender.
        if (slot.transceiver !== transceiver) continue;
        next.stop();
        if (!gone()) this.captureLost(slot, 'restart_failed', toError(e, 'internal', 'the new capture could not be sent'));
        return;
      }
    }
    if (gone()) {
      next.stop();
      return;
    }
    const old = slot.mediaTrack;
    if (slot.onEnded) old.removeEventListener('ended', slot.onEnded);
    try {
      old.stop();
    } catch {
      // Already ended.
    }
    slot.mediaTrack = next;
    slot.interrupted = false;
    this.watchCapture(slot);
    const pub = slot.publication;
    if (!pub) return;
    pub.track._replaceMedia(next);
    this.log.info(`restarted capture of the ${slot.source}`);
    this.emitter.emit('trackRestarted', { participant: this.localParticipant, publication: pub, track: pub.track });
  }

  /** The capture is over for good: unpublish and say why. */
  private captureLost(slot: PubSlot, reason: TrackEndedReason, error?: PurpleumeErrorImpl): void {
    const pub = slot.publication;
    this.log.warn(`the ${slot.source} stopped (${reason})`);
    // Synchronous up to its first await: `trackUnpublished` fires before `trackEnded`.
    void this.removeSlots([slot]).catch(noop);
    if (!pub) return;
    const participant = this.localParticipant;
    this.emitter.emit('trackEnded', error ? { participant, publication: pub, reason, error } : { participant, publication: pub, reason });
  }

  // --- subscribing ---------------------------------------------------------

  subscribe(pub: RemoteTrackPublicationImpl): Promise<TrackImpl> {
    if (this._state !== 'connected') return Promise.reject(err('not_connected', 'the room is not connected'));
    if (pub._gone) return Promise.reject(pub._gone);
    if (!this.localParticipant.permissions.canSubscribe) {
      return Promise.reject(err('forbidden', 'the token does not allow subscribing'));
    }
    const participant = this.ownerOf(pub);
    if (!participant) return Promise.reject(err('not_connected', 'the publication is gone'));
    let promise: Promise<TrackImpl>;
    try {
      promise = this.startSubscription(participant, pub);
    } catch (e) {
      return Promise.reject(toError(e, 'connection_failed'));
    }
    return withTimeout(promise, OPERATION_TIMEOUT_MS, 'subscribe', () => {
      const detail = this.offerStageNote(Date.now());
      this.log.warn(`subscribe timed out: ${detail}`);
      const slot = this.subSlots.get(pub.sid);
      if (slot && !slot.established) {
        this.endSubscription(pub, err('timeout', 'subscribe timed out'));
        this.negotiator.request().catch(noop);
      }
      return detail;
    });
  }

  async unsubscribe(pub: RemoteTrackPublicationImpl): Promise<void> {
    if (this._state !== 'connected') throw err('not_connected', 'the room is not connected');
    if (!this.endSubscription(pub, err('aborted', 'unsubscribed before the subscription completed'))) return;
    await this.negotiator.request();
  }

  private ownerOf(pub: RemoteTrackPublicationImpl): RemoteParticipantImpl | undefined {
    for (const p of this.participants.values()) if (p._publications.get(pub.sid) === pub) return p;
    return undefined;
  }

  private startSubscription(participant: RemoteParticipantImpl, pub: RemoteTrackPublicationImpl): Promise<TrackImpl> {
    let slot = this.subSlots.get(pub.sid);
    if (!slot) {
      slot = {
        publication: pub,
        participant,
        transceiver: this.recvTransceiver(pub.kind),
        deferred: deferred(),
        established: false,
        answered: false,
        sentQuality: 'auto',
      };
      this.subSlots.set(pub.sid, slot);
      pub._subscribed = true;
      this.negotiator.request().catch(noop);
    }
    return slot.deferred.promise;
  }

  /** Stop receiving `pub`. Returns false when it was not subscribed. The caller requests the offer. */
  private endSubscription(pub: RemoteTrackPublicationImpl, reason: PurpleumeErrorImpl): boolean {
    const slot = this.subSlots.get(pub.sid);
    if (!slot || slot.publication !== pub) return false;
    this.subSlots.delete(pub.sid);
    pub._subscribed = false;
    // A pause ends with the subscription, without a `subscriptionResumed`.
    pub._paused = false;
    this.pauseUnconfirmed.delete(pub);
    // Its elements are detached below: adaptive stream has no say until new ones are attached.
    pub._autoVisible = undefined;
    pub._autoQuality = undefined;
    this.deactivate(slot.transceiver, 'recv', pub.kind);
    const track = pub._track;
    pub._track = undefined;
    if (slot.established && track) {
      // Listeners run first, with the elements still attached: the documented
      // handler `track.detach().forEach((el) => el.remove())` must get them
      // (it found none when the SDK had detached them already, and every
      // <video> stayed on the page). Whatever is still attached afterwards is
      // detached here, so the event still means "stopped and detached".
      this.emitter.emit('trackUnsubscribed', { participant: slot.participant, publication: pub, track });
      track.detach();
    } else {
      slot.deferred.reject(reason);
    }
    return true;
  }

  // --- quality, priority, pause --------------------------------------------

  /** The quality to ask the server for: the lower of what the application and adaptive stream want. */
  private wantedQuality(pub: RemoteTrackPublicationImpl): VideoQuality {
    if (pub.kind !== 'video') return 'auto';
    return lowerQuality(pub._quality, pub._autoQuality ?? 'auto');
  }

  /**
   * Subscriptions in the order the server should serve them: higher
   * priority first, then (adaptive stream) visible before unknown before
   * hidden, then in the order they were subscribed.
   */
  private byPriority(subs: readonly SubSlot[]): SubSlot[] {
    const seen = (s: SubSlot): number => (s.publication._autoVisible === undefined ? 1 : s.publication._autoVisible ? 2 : 0);
    return subs
      .map((slot, index) => ({ slot, index }))
      .sort((a, b) => b.slot.publication._priority - a.slot.publication._priority || seen(b.slot) - seen(a.slot) || a.index - b.index)
      .map((entry) => entry.slot);
  }

  /** Tell the server the wanted quality of a bound subscription, without renegotiating. */
  private syncQuality(pub: RemoteTrackPublicationImpl): void {
    const slot = this.subSlots.get(pub.sid);
    // Not answered yet (the message must not be sent before), or no connection:
    // the offer states it, and what changes meanwhile is sent once the answer is in.
    if (!slot || slot.publication !== pub || !slot.answered || this._state !== 'connected') return;
    const mid = slot.transceiver.mid;
    const quality = this.wantedQuality(pub);
    if (mid === null || quality === slot.sentQuality || !this.signal?.isOpen) return;
    slot.sentQuality = quality;
    const id = this.signal.send({ type: 'subscriptionQuality', mid, quality });
    this.pendingQuality.add(id);
    if (this.pendingQuality.size > MAX_UNCONFIRMED) {
      const oldest = this.pendingQuality.values().next();
      if (!oldest.done) this.pendingQuality.delete(oldest.value);
    }
  }

  /** Send an offer when the order the server should serve subscriptions in is no longer the one it has. */
  private syncOrder(): void {
    // While reconnecting, the offer that follows states the order anyway.
    if (this._state !== 'connected') return;
    const order = this.byPriority([...this.subSlots.values()])
      .flatMap((s) => (s.transceiver.mid === null ? [] : [s.transceiver.mid]))
      .join(',');
    if (order !== this.offeredOrder) this.negotiator.request().catch(noop);
  }

  qualityChanged(pub: RemoteTrackPublicationImpl): void {
    this.syncQuality(pub);
  }

  priorityChanged(_pub: RemoteTrackPublicationImpl): void {
    this.syncOrder();
  }

  private setPaused(slot: SubSlot, paused: boolean): void {
    const pub = slot.publication;
    // After a resume the server repeats what is paused. For a track that was
    // paused before, that is confirmation, not news.
    const wasPaused = this.pauseUnconfirmed.delete(pub) || pub._paused;
    pub._paused = paused;
    if (wasPaused === paused) return;
    this.emitter.emit(paused ? 'trackPaused' : 'trackResumed', { participant: slot.participant, publication: pub, reason: 'bandwidth' });
  }

  /** The resume offer was answered: what the server did not name as paused again has resumed. */
  private settlePauseState(): void {
    if (this.pauseUnconfirmed.size === 0) return;
    const pubs = [...this.pauseUnconfirmed];
    this.pauseUnconfirmed.clear();
    for (const pub of pubs) {
      const slot = this.subSlots.get(pub.sid);
      if (slot && slot.publication === pub && !pub._paused) {
        this.emitter.emit('trackResumed', { participant: slot.participant, publication: pub, reason: 'bandwidth' });
      }
    }
  }

  // --- adaptive stream -----------------------------------------------------

  private remoteVideoOf(track: TrackImpl): RemoteTrackPublicationImpl | undefined {
    const pub = this.subSlots.get(track.sid)?.publication;
    return pub && pub._track === track && track.kind === 'video' ? pub : undefined;
  }

  private applyAdaptive(pub: RemoteTrackPublicationImpl, state: AdaptiveState | undefined): void {
    pub._autoVisible = state?.visible;
    pub._autoQuality = state?.quality;
    this.syncQuality(pub);
    this.syncOrder();
  }

  private stopAdaptive(): void {
    const adaptive = this.adaptive;
    if (!adaptive) return;
    this.adaptive = undefined;
    adaptive.stop();
    for (const p of this.participants.values()) {
      for (const pub of p._publications.values()) {
        if (pub._autoVisible === undefined && pub._autoQuality === undefined) continue;
        pub._autoVisible = undefined;
        pub._autoQuality = undefined;
        this.syncQuality(pub);
      }
    }
    this.syncOrder();
  }

  // --- remote participants -------------------------------------------------

  private addParticipant(w: WireParticipant): void {
    const stale = this.participants.get(w.identity);
    // An identity is unique in a room: a leftover with another sid is gone.
    if (stale) this.removeParticipant(stale, true);
    const p = new RemoteParticipantImpl(w.sid, w.identity, w.name, w.metadata);
    this.participants.set(p.identity, p);
    this.bySid.set(p.sid, p);
    this.emitter.emit('participantJoined', { participant: p });
    for (const t of w.tracks ?? []) if (isWireTrack(t)) this.addPublication(p, t, this.autoSubscribe);
  }

  private removeParticipant(p: RemoteParticipantImpl, negotiate: boolean, reason?: string): void {
    this.dropPublications(p, negotiate);
    if (this.participants.get(p.identity) === p) this.participants.delete(p.identity);
    if (this.bySid.get(p.sid) === p) this.bySid.delete(p.sid);
    this.emitter.emit('participantLeft', reason !== undefined ? { participant: p, reason } : { participant: p });
  }

  private dropPublications(p: RemoteParticipantImpl, negotiate: boolean): void {
    for (const pub of [...p._publications.values()]) this.removePublication(p, pub, negotiate);
  }

  private addPublication(p: RemoteParticipantImpl, t: WireTrack, subscribe: boolean, kept?: Kept): void {
    if (p._publications.has(t.sid)) return;
    const pub = new RemoteTrackPublicationImpl(t.sid, t.kind, t.source, this);
    pub._muted = t.muted === true;
    pub._layers = parseLayers(t.layers);
    if (kept) {
      pub._quality = kept.quality;
      pub._priority = kept.priority;
    }
    this.setWireModeration(pub, t);
    p._publications.set(pub.sid, pub);
    this.emitter.emit('trackPublished', { participant: p, publication: pub });
    if (!subscribe || !this.localParticipant.permissions.canSubscribe || !this.pc) return;
    try {
      void this.startSubscription(p, pub);
    } catch (e) {
      this.log.warn('could not subscribe', e);
    }
  }

  private removePublication(p: RemoteParticipantImpl, pub: RemoteTrackPublicationImpl, negotiate: boolean): void {
    const gone = err('not_connected', 'the publication is gone');
    const wasSubscribed = this.endSubscription(pub, gone);
    pub._gone = gone;
    p._publications.delete(pub.sid);
    this.emitter.emit('trackUnpublished', { participant: p, publication: pub });
    // The server already stopped sending; the offer only frees the mid.
    if (wasSubscribed && negotiate) this.negotiator.request().catch(noop);
  }

  // --- moderation ----------------------------------------------------------

  private setWireModeration(pub: TrackPublicationImpl, t: WireTrack): void {
    pub._moderation = moderationState(t.moderation);
    pub._moderationAction = pub._moderation === 'flagged' ? moderationAction(t.moderationAction) : undefined;
    pub._moderationPause =
      pub._moderation === 'paused' ? moderationPauseOf(t.moderationPause?.reason, t.moderationPause?.resumesAt) : undefined;
    // A `Track` object carries no fail mode: the room's applies.
    pub._failMode = undefined;
    pub._failReason = undefined;
    this.applyCover(pub);
  }

  /**
   * Blur, black out or uncover the elements of a track, as its moderation
   * state calls for. `autoBlur: false` drops only the blur: the placeholder
   * for a withheld track is always applied (m1-decisions, "その2").
   */
  private applyCover(pub: TrackPublicationImpl): void {
    const wanted = pub._wantedCover(this._moderationStatus.failMode);
    pub.track?._setCover(wanted === 'blur' && !this.autoBlur ? 'none' : wanted);
  }

  /**
   * Bring tracks in line with the room's availability (protocol section
   * 4.8): while moderation is down a `clear` track is `unavailable`; once it
   * is back, a track the outage (not a reason of its own) made unavailable is
   * `clear`. After `joined`, remote tracks already carry the server's word,
   * so only our own are touched then.
   */
  private settleAvailability(scope: 'own' | 'all'): void {
    const available = this._moderationStatus.available;
    const pubs: TrackPublicationImpl[] = scope === 'all' ? this.allPublications() : [...this.localParticipant._publications.values()];
    for (const pub of pubs) {
      if (!available && pub._moderation === 'clear') {
        pub._moderation = 'unavailable';
        pub._failMode = undefined;
      } else if (available && pub._moderation === 'unavailable' && pub._failMode === undefined) {
        pub._moderation = 'clear';
      }
    }
    // The fail mode of the room may have changed too.
    for (const pub of this.allPublications()) this.applyCover(pub);
  }

  /** `moderationStatus {available: true}`: every unavailable track counts as analysed again. */
  private recoverAll(): void {
    for (const pub of this.allPublications()) {
      if (pub._moderation !== 'unavailable') continue;
      pub._moderation = 'clear';
      pub._failMode = undefined;
      pub._failReason = undefined;
    }
  }

  private applyTrackStatus(pub: TrackPublicationImpl, status: TrackStatus): void {
    pub._moderation = status.moderation;
    // The action of a flag comes with `moderation`; a status never changes it.
    if (status.moderation !== 'flagged') pub._moderationAction = undefined;
    pub._failMode = status.moderation === 'unavailable' ? status.failMode : undefined;
    pub._failReason = status.moderation === 'unavailable' ? status.reason : undefined;
    pub._moderationPause = status.moderation === 'paused' ? (status.pause ?? { reason: '' }) : undefined;
  }

  /**
   * Bring one of our own publications in line with its entry in
   * `joined.participant.tracks` after a resume (protocol section 4.6), and
   * tell the application what the messages missed during the gap would have.
   * An entry for a sid we do not know is ignored.
   */
  private reconcileOwnTrack(t: WireOwnTrack): void {
    if (!t || typeof t.sid !== 'string') return;
    const slot = this.pubSlots.find((s) => s.publication?.sid === t.sid);
    const pub = slot?.publication;
    if (!slot || !pub) return;
    const lp = this.localParticipant;

    // Mute. A mute made by the server is the server's to lift; our own is ours
    // to state, and is kept apart from the server's.
    const listed = t.muted === true;
    if (listed && t.mutedBy === 'server') {
      // As on `trackMuted {muted: true, by: "server"}`.
      slot.serverMuted = true;
      slot.serverMutedSid = pub.sid;
      // The server takes the publisher's own mute while it mutes the track
      // too; ours may have been lost with the socket. (An unmute cannot be
      // said now: it is said when the server lifts its mute.)
      if (slot.userMuted) this.signal?.send({ type: 'mute', trackSid: pub.sid, muted: true });
    } else {
      // An unknown `mutedBy` counts as `publisher` (section 8). A server mute
      // from before the drop was lifted during it.
      slot.serverMuted = false;
      slot.serverMutedSid = undefined;
      if (slot.userMuted !== listed) {
        // Our last `mute` was lost with the socket. What the user chose stands
        // (a reconnect never unmutes): say it again.
        this.signal?.send({ type: 'mute', trackSid: pub.sid, muted: slot.userMuted });
      }
    }
    this.applyMute(slot, true);

    // Moderation: video only, and only a state this SDK knows.
    const state = t.moderation;
    if (
      pub.kind !== 'video' ||
      (state !== 'off' && state !== 'clear' && state !== 'flagged' && state !== 'unavailable' && state !== 'paused')
    ) {
      return;
    }
    const action = state === 'flagged' ? moderationAction(t.moderationAction) : undefined;
    // The track's own status: present only while it is unavailable for a reason of its own.
    const own = state === 'unavailable' && typeof t.moderationFailMode === 'string';
    const failMode = own ? failModeOf(t.moderationFailMode) : undefined;
    const reason = own && typeof t.moderationReason === 'string' && t.moderationReason !== '' ? t.moderationReason : undefined;
    const pause = state === 'paused' ? moderationPauseOf(t.moderationPause?.reason, t.moderationPause?.resumesAt) : undefined;
    const hadOwn = pub._moderation === 'unavailable' && pub._failMode !== undefined;
    const wasPaused = pub._moderation === 'paused';
    const pauseChanged =
      (pause === undefined) !== (pub._moderationPause === undefined) ||
      (pause !== undefined &&
        (pause.reason !== pub._moderationPause?.reason || pause.resumesAt?.getTime() !== pub._moderationPause?.resumesAt?.getTime()));
    const changed = pub._moderation !== state || pub._failMode !== failMode || pub._failReason !== reason;
    pub._moderation = state;
    pub._moderationAction = action;
    pub._failMode = failMode;
    pub._failReason = reason;
    pub._moderationPause = pause;
    this.applyCover(pub);
    // What the missed `moderation` pause or resume would have said.
    if (pause !== undefined && (!wasPaused || pauseChanged)) {
      this.emitPause(lp, pub, 'paused', pause);
    } else if (wasPaused && state !== 'paused') {
      this.emitPause(lp, pub, 'resumed', undefined);
    }
    if (!changed) return;
    // What the missed `trackModerationStatus` would have said. A flag raised
    // or cleared during the gap is on the publication, like for a remote
    // track reconciled from `joined.participants`: the `moderation` message
    // that was missed (its category) is not available.
    if (failMode !== undefined) {
      this.emitter.emit('trackModerationStatus', {
        participant: lp,
        publication: pub,
        moderation: 'unavailable',
        failMode,
        ...(reason !== undefined ? { reason } : {}),
      });
    } else if (hadOwn && state === 'clear') {
      this.emitter.emit('trackModerationStatus', {
        participant: lp,
        publication: pub,
        moderation: 'clear',
        failMode: this._moderationStatus.failMode,
      });
    }
  }

  /** Raise `moderation` with `state` `paused` or `resumed`. */
  private emitPause(
    participant: LocalParticipantImpl | RemoteParticipantImpl,
    publication: LocalTrackPublicationImpl | RemoteTrackPublicationImpl,
    state: 'paused' | 'resumed',
    pause: ModerationPause | undefined,
    incidentId?: string,
  ): void {
    this.emitter.emit('moderation', {
      participant,
      publication,
      state,
      ...(pause !== undefined ? { reason: pause.reason } : {}),
      ...(pause?.resumesAt !== undefined ? { resumesAt: pause.resumesAt } : {}),
      ...(incidentId !== undefined ? { incidentId } : {}),
    });
  }

  private allPublications(): TrackPublicationImpl[] {
    const out: TrackPublicationImpl[] = [...this.localParticipant._publications.values()];
    for (const p of this.participants.values()) out.push(...p._publications.values());
    return out;
  }

  private findPublication(
    participantSid: unknown,
    trackSid: unknown,
  ):
    | { participant: LocalParticipantImpl; publication: LocalTrackPublicationImpl }
    | { participant: RemoteParticipantImpl; publication: RemoteTrackPublicationImpl }
    | undefined {
    if (typeof trackSid !== 'string') return undefined;
    const local = this.localParticipant._publications.get(trackSid);
    if (local) return { participant: this.localParticipant, publication: local };
    const hinted = typeof participantSid === 'string' ? this.bySid.get(participantSid) : undefined;
    for (const p of hinted ? [hinted] : this.participants.values()) {
      const pub = p._publications.get(trackSid);
      if (pub) return { participant: p, publication: pub };
    }
    return undefined;
  }

  // --- server messages -----------------------------------------------------

  private handleMessage(signal: SignalingConnection, m: ServerMessage): void {
    if (signal !== this.signal || this._state === 'disconnected') return;
    try {
      this.dispatch(m);
    } catch (e) {
      this.log.error(`could not handle "${m.type}"`, e);
    }
  }

  private dispatch(m: ServerMessage): void {
    switch (m.type) {
      case 'candidate': {
        const c = m['candidate'] as RTCIceCandidateInit | undefined;
        if (!c || typeof c.candidate !== 'string' || !this.pc) return;
        // Candidates can overtake the answer they belong to.
        if (!this.pc.remoteDescription) this.pendingCandidates.push(c);
        else this.addCandidate(this.pc, c);
        return;
      }
      case 'negotiate': {
        if (this.pc && Array.isArray(m['iceServers'])) this.applyIceServers(this.pc, m['iceServers']);
        this.log.debug('server asked for an offer', { reason: m['reason'], iceRestart: m['iceRestart'] });
        this.negotiator.request({ iceRestart: m['iceRestart'] === true }).catch(noop);
        return;
      }
      case 'participantJoined': {
        const w = m['participant'] as WireParticipant | undefined;
        if (!w || typeof w.sid !== 'string' || typeof w.identity !== 'string') return;
        if (w.sid === this.localParticipant.sid || this.bySid.has(w.sid)) return;
        this.addParticipant(w);
        return;
      }
      case 'participantLeft': {
        const p = typeof m['participantSid'] === 'string' ? this.bySid.get(m['participantSid']) : undefined;
        const reason = typeof m['reason'] === 'string' && m['reason'] !== '' ? m['reason'] : undefined;
        if (p) this.removeParticipant(p, true, reason);
        return;
      }
      case 'trackPublished': {
        const p = typeof m['participantSid'] === 'string' ? this.bySid.get(m['participantSid']) : undefined;
        const t = m['track'];
        if (p && isWireTrack(t)) this.addPublication(p, t, this.autoSubscribe);
        return;
      }
      case 'trackUnpublished': {
        const found = this.findPublication(m['participantSid'], m['trackSid']);
        if (found && found.participant instanceof RemoteParticipantImpl && found.publication instanceof RemoteTrackPublicationImpl) {
          this.removePublication(found.participant, found.publication, true);
        }
        return;
      }
      case 'trackMuted': {
        const found = this.findPublication(m['participantSid'], m['trackSid']);
        const muted = m['muted'] === true;
        if (!found) {
          // Perhaps a new publication of ours whose answer is still being applied.
          const sid = m['trackSid'];
          if (typeof sid === 'string' && m['participantSid'] === this.localParticipant?.sid) {
            this.earlyMute.set(sid, muted);
            if (this.earlyMute.size > MAX_EARLY_STATUS) {
              const oldest = this.earlyMute.keys().next();
              if (!oldest.done) this.earlyMute.delete(oldest.value);
            }
          }
          return;
        }
        if (found.participant.isLocal) {
          // Only the server reports our own tracks: it muted or unmuted us (REST).
          const slot = this.pubSlots.find((s) => s.publication === found.publication);
          if (slot) {
            this.onOwnTrackMuted(slot, found.publication.sid, muted);
            return;
          }
        }
        if (found.publication._muted === muted) return;
        found.publication._muted = muted;
        this.emitter.emit('trackMuted', { participant: found.participant, publication: found.publication, muted });
        return;
      }
      case 'moderation': {
        const state = m['state'];
        const incidentId = typeof m['incidentId'] === 'string' && m['incidentId'] !== '' ? m['incidentId'] : undefined;
        if (state === 'paused' || state === 'resumed') {
          const sid = m['trackSid'];
          const pause = state === 'paused' ? moderationPauseOf(m['reason'], m['resumesAt']) : undefined;
          const found = this.findPublication(m['participantSid'], sid);
          if (!found) {
            // A pause of a track of our own whose sid the answer has not told us
            // yet (section 4.8): kept like an early `trackModerationStatus`.
            if (typeof sid === 'string' && m['participantSid'] === this.localParticipant.sid) {
              this.earlyStatus.set(sid, {
                moderation: state === 'paused' ? 'paused' : 'clear',
                reason: undefined,
                failMode: this._moderationStatus.failMode,
                ...(pause !== undefined ? { pause } : {}),
              });
              if (this.earlyStatus.size > MAX_EARLY_STATUS) {
                const oldest = this.earlyStatus.keys().next();
                if (!oldest.done) this.earlyStatus.delete(oldest.value);
              }
            }
            return;
          }
          const pub = found.publication;
          if (pub.kind !== 'video') return;
          if (state === 'resumed' && pub._moderation === 'flagged') {
            // A flag in force stays until a verdict clears it (section 4.8).
            pub._moderationPause = undefined;
            this.emitPause(found.participant, pub, state, undefined, incidentId);
            return;
          }
          pub._moderation = state === 'paused' ? 'paused' : 'clear';
          pub._moderationAction = undefined;
          pub._failMode = undefined;
          pub._failReason = undefined;
          pub._moderationPause = pause;
          // No blur and no placeholder for a paused track: the video flows.
          this.applyCover(pub);
          this.emitPause(found.participant, pub, state, pause, incidentId);
          return;
        }
        const found = this.findPublication(m['participantSid'], m['trackSid']);
        if (!found || (state !== 'flagged' && state !== 'clear')) return;
        const action = moderationAction(m['action']);
        const pub = found.publication;
        pub._moderation = state;
        pub._moderationAction = state === 'flagged' ? action : undefined;
        pub._failMode = undefined;
        pub._failReason = undefined;
        pub._moderationPause = undefined;
        this.applyCover(pub);
        this.emitter.emit('moderation', {
          participant: found.participant,
          publication: pub,
          state,
          category: m['category'] as ModerationCategory,
          action,
          ...(incidentId !== undefined ? { incidentId } : {}),
        });
        return;
      }
      case 'subscriptionPaused':
      case 'subscriptionResumed': {
        const sid = m['trackSid'];
        const slot = typeof sid === 'string' ? this.subSlots.get(sid) : undefined;
        // About a binding that has ended in the meantime: nothing to do.
        if (!slot || (typeof m['mid'] === 'string' && slot.transceiver.mid !== m['mid'])) return;
        // Any reason, known or not, is a pause for lack of bandwidth (section 3.3).
        this.setPaused(slot, m.type === 'subscriptionPaused');
        return;
      }
      case 'moderationStatus': {
        const available = m['available'] !== false;
        // The server leaves `processedIn` out when frames are analysed nowhere (moderation is
        // down, or the project keeps its frames in a region that cannot analyse them): an
        // absent member is that statement, not "unchanged".
        this._moderationStatus = moderationStatusOf(available, m['failMode'], m['processedIn']);
        // Recovery covers every track; the ones still not analysed for a reason
        // of their own are named again right behind this message.
        if (available) this.recoverAll();
        this.settleAvailability('all');
        this.emitter.emit('moderationStatus', this._moderationStatus);
        return;
      }
      case 'trackModerationStatus': {
        const moderation = m['moderation'];
        const sid = m['trackSid'];
        // A state this SDK does not know changes nothing (section 8). `off`: the
        // project's settings no longer moderate the track; any cover is lifted.
        if (
          typeof sid !== 'string' ||
          (moderation !== 'unavailable' && moderation !== 'clear' && moderation !== 'flagged' && moderation !== 'off')
        ) {
          return;
        }
        const reason = m['reason'];
        const status: TrackStatus = {
          moderation,
          // Any string is passed on: new reasons appear without a new SDK.
          reason: moderation === 'unavailable' && typeof reason === 'string' && reason !== '' ? reason : undefined,
          failMode: failModeOf(m['failMode']),
        };
        const found = this.findPublication(m['participantSid'], sid);
        if (!found) {
          // About a track of our own whose sid the answer has not told us yet.
          if (m['participantSid'] === this.localParticipant.sid) {
            this.earlyStatus.set(sid, status);
            if (this.earlyStatus.size > MAX_EARLY_STATUS) {
              const oldest = this.earlyStatus.keys().next();
              if (!oldest.done) this.earlyStatus.delete(oldest.value);
            }
          }
          return;
        }
        if (found.publication.kind !== 'video') return;
        this.applyTrackStatus(found.publication, status);
        this.applyCover(found.publication);
        const event: TrackModerationStatusEvent = {
          participant: found.participant,
          publication: found.publication,
          moderation,
          failMode: status.failMode,
          ...(status.reason !== undefined ? { reason: status.reason } : {}),
        };
        this.emitter.emit('trackModerationStatus', event);
        return;
      }
      case 'serverRestart': {
        this.scheduleDrainRejoin(typeof m['graceMs'] === 'number' ? m['graceMs'] : 0);
        return;
      }
      case 'error': {
        const wire = m as unknown as ErrorMessage;
        if (typeof wire.replyTo === 'number' && this.pendingQuality.delete(wire.replyTo) && wire.code === 'not_found') {
          // The subscription ended while the message was on its way; every offer restates the quality.
          this.log.debug('subscriptionQuality arrived after its subscription ended');
          return;
        }
        const mute = typeof wire.replyTo === 'number' ? this.pendingMutes.get(wire.replyTo) : undefined;
        if (mute && typeof wire.replyTo === 'number') {
          this.pendingMutes.delete(wire.replyTo);
          this.revertMute(mute.slot, mute.previous, wire);
          return;
        }
        if (!this.noteServerPushback(wire)) this.log.warn('server error', { code: wire.code, message: wire.message, fatal: wire.fatal });
        return;
      }
      case 'kicked':
        // Advisory; the close code that follows is authoritative.
        return;
      default:
        // Unknown message types are not errors (section 8).
        this.log.debug(`ignored message "${m.type}"`);
    }
  }

  /** Surface `rate_limited` / `limit_exceeded` as events. Returns false for other codes. */
  private noteServerPushback(wire: ErrorMessage): boolean {
    if (wire.code === 'rate_limited') {
      const ms = typeof wire.retryAfter === 'number' && wire.retryAfter > 0 ? wire.retryAfter * 1000 : undefined;
      this.emitter.emit('rateLimited', ms !== undefined ? { retryAfterMs: ms } : {});
      return true;
    }
    if (wire.code === 'limit_exceeded') {
      this.emitter.emit('limitExceeded', {
        limit: limitName(wire.limit) ?? 'unknown',
        message: typeof wire.message === 'string' ? wire.message : 'a limit was exceeded',
      });
      return true;
    }
    return false;
  }

  private revertMute(slot: PubSlot, previous: boolean, wire: ErrorMessage): void {
    this.log.warn('the server refused the mute change', { code: wire.code, message: wire.message });
    if (!slot.publication || !this.pubSlots.includes(slot) || slot.userMuted === previous) return;
    slot.userMuted = previous;
    this.applyMute(slot, true);
  }

  private addCandidate(pc: RTCPeerConnection, c: RTCIceCandidateInit): void {
    pc.addIceCandidate(c).catch((e: unknown) => this.log.debug('addIceCandidate failed', e));
  }

  // --- reconnection --------------------------------------------------------

  private handleSignalClose(signal: SignalingConnection, info: CloseInfo): void {
    if (signal !== this.signal || this._state === 'disconnected') return;
    this.signal = undefined;
    this.log.info(`signaling closed (${info.code})`);
    let action = classifyClose(info.code);
    // After a `kicked` notice the server is done with us, whatever code the
    // close then carries: the notice's reason says which one it meant.
    if (info.kicked && action.kind !== 'final') action = classifyClose(closeCodeForKicked(info.kicked.reason));
    if (action.kind === 'final') {
      this.finalize(action.reason, this.closeError(action.reason, info));
      return;
    }
    // A rejected token can only be replaced through getToken.
    if (!this.policy || (action.kind === 'token' && !this.getToken)) {
      const reason = reasonWithoutRetry(action, info.code);
      this.finalize(reason, this.closeError(reason, info));
      return;
    }
    const retryAfter = info.fatalError?.retryAfter;
    this.enterReconnecting(action, typeof retryAfter === 'number' ? retryAfter * 1000 : undefined, false);
  }

  private closeError(reason: DisconnectReason, info: CloseInfo): PurpleumeErrorImpl | undefined {
    if (info.fatalError) return fromWireError(info.fatalError);
    const text = info.kicked?.message || undefined;
    // The reason of the server's `kicked` notice: banned, moderation, free_allowance_exhausted, ...
    const kicked = info.kicked?.reason || undefined;
    switch (reason) {
      case 'kicked':
        // Close 4000 is kicked, banned or moderation: only the notice tells them apart.
        if (!info.kicked) return undefined;
        return err('forbidden', text ?? 'the server removed this participant', { retryable: false, reason: kicked });
      case 'room_closed':
      case 'replaced':
        // With the server's notice, say why as Android and iOS do; without it the reason says enough.
        if (!info.kicked) return undefined;
        return err('not_connected', text ?? 'the server ended this session', { retryable: false, reason: kicked });
      case 'server_restart':
      case 'idle_timeout':
        return undefined;
      case 'unauthorized':
        return err('unauthorized', 'the connection token was rejected', { retryable: false });
      case 'forbidden':
        return err('forbidden', text ?? 'the server refused this participant', { retryable: false, reason: kicked });
      case 'rate_limited':
        return err('rate_limited', 'the client was rate limited');
      case 'region_at_capacity':
        return err('region_at_capacity', 'the region is at capacity');
      case 'protocol_error':
        return err('invalid_request', 'the server rejected a message from this SDK; it may be outdated', { retryable: false });
      default:
        return err('connection_failed', `the connection was lost (close code ${info.code})`);
    }
  }

  private enterReconnecting(action: CloseAction, retryAfterMs: number | undefined, immediate: boolean): void {
    this._state = 'reconnecting';
    this.messages?.pause();
    this.stopMonitor();
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.negotiator.reset();
    const id = ++this.loopId;
    void this.reconnectLoop(id, action, retryAfterMs, immediate).catch((e: unknown) => {
      this.log.error('reconnect loop failed', e);
      this.finalize('reconnect_failed', toError(e, 'internal'));
    });
  }

  private async reconnectLoop(id: number, first: CloseAction, firstRetryAfterMs: number | undefined, immediate: boolean): Promise<void> {
    const policy = this.policy;
    if (!policy) return;
    const stale = (): boolean => id !== this.loopId || this._state !== 'reconnecting';
    const droppedAt = Date.now();
    this.droppedAt = droppedAt;
    let action = first;
    let retryAfterMs = firstRetryAfterMs;
    // A drained node holds the session state: nothing to resume, ever.
    let fresh = first.kind === 'fresh';
    // A core taken directly is only a cover for when no edge can be used.
    // When that connection is lost the core may have gone silent and the room
    // moved to the other core (a resume holds only on the node that issued
    // it), and the edges may answer again: choose again and join as a new
    // session. A room on an edge is left alone: when the room moves between
    // cores the edge follows it and keeps the connection, and after a plain
    // network drop the session is resumed on the same edge.
    const coreDirect = this.endpoint.via === 'core';
    let fetchedForRestart = false;
    /** After a drain: where to go instead of the draining node, and how far down that list we are. */
    let reselected = false;
    let nextEndpoint = 0;
    let tokenRetried = false;
    let lastError: PurpleumeErrorImpl | undefined;
    // A node that cannot be reached (an edge whose host is down sends no
    // close code) is left for another one after a few attempts in a row, and
    // once when the resume window has passed. A resume is still asked for
    // while the window lasts: the node that holds the session is behind every
    // endpoint of the region, and a node that cannot resume joins afresh.
    const canMove = (this.rtcUrl === undefined || this.rtcUrl === '') && this.options.edge !== 'off';
    let unavailableRun = 0;
    let movedPastWindow = false;

    for (let attempt = 1; ; attempt++) {
      if (reconnectExhausted(policy, attempt, Date.now() - droppedAt, this.resumeWindowMs)) {
        this.finalize('reconnect_failed', lastError ?? err('connection_failed', 'the connection could not be re-established'));
        return;
      }
      if (action.kind === 'fresh' || (coreDirect && action.kind === 'resume')) fresh = true;
      const delayMs = attempt === 1 && immediate ? 0 : reconnectDelay(action, attempt, policy, retryAfterMs);
      this.emitter.emit('reconnecting', { attempt, delayMs });
      if (delayMs > 0) await sleep(delayMs);
      if (stale()) return;

      // A new token is needed when the server rejected this one, when it has
      // expired, and (api.ts) once after a server restart.
      const rejected = action.kind === 'token';
      if (rejected && (tokenRetried || !this.getToken)) {
        this.finalize('unauthorized', lastError ?? err('unauthorized', 'the connection token was rejected', { retryable: false }));
        return;
      }
      if (this.getToken && (rejected || isExpired(this.claims) || (fresh && !fetchedForRestart))) {
        if (rejected) tokenRetried = true;
        try {
          const token = await this.getToken();
          if (stale()) return;
          const claims = decodeToken(token);
          // A token for another room or identity would join that room as a
          // new session and publish our tracks there: an error of the
          // application, which another attempt does not mend.
          if (claims.room !== this.claims.room || claims.subject !== this.claims.subject) {
            const mismatch = err('invalid_token', 'getToken returned a token for another room or identity', { retryable: false });
            this.log.error(mismatch.message);
            this.finalize('unauthorized', mismatch);
            return;
          }
          // The node in use accepts any token of its region; only another region moves the room.
          if ((this.rtcUrl !== undefined && this.rtcUrl !== '') || claims.region !== this.claims.region) {
            const home: Endpoint = { url: resolveUrl(claims, this.rtcUrl), via: 'home' };
            this.endpoints = [home];
            this.setEndpoint(home);
          }
          this.token = token;
          this.claims = claims;
          fetchedForRestart = true;
        } catch (e) {
          if (stale()) return;
          lastError = toError(e, 'unauthorized', 'getToken failed');
          this.log.warn('getToken failed', e);
          if (rejected) {
            this.finalize('unauthorized', lastError);
            return;
          }
          action = { kind: 'resume' };
          continue;
        }
      }

      // A drained node (or a lost core) is left for another one of the region (a resume goes back to the same node).
      if (fresh && !reselected) {
        reselected = true;
        const draining = this.url;
        const { signal: _connectSignal, ...options } = this.options;
        const list = await RoomImpl.endpointsFor(this.claims, options, draining);
        if (stale()) return;
        this.endpoints = list;
        nextEndpoint = 0;
        this.setEndpoint(list[0]!);
        this.log.info(`moving off ${draining} to ${this.url}`);
      } else if (!fresh && canMove) {
        const pastWindow = Date.now() - droppedAt >= this.resumeWindowMs;
        if (unavailableRun >= MOVE_AFTER_FAILURES || (pastWindow && !movedPastWindow && unavailableRun > 0)) {
          if (pastWindow) movedPastWindow = true;
          unavailableRun = 0;
          const unreachable = this.url;
          const { signal: _connectSignal, ...options } = this.options;
          const list = await RoomImpl.endpointsFor(this.claims, options, unreachable);
          if (stale()) return;
          this.endpoints = list;
          this.setEndpoint(list[0]!);
          this.log.info(`${unreachable} cannot be reached, trying ${this.url}`);
        }
      }

      const resume =
        !fresh && this.resumeToken !== '' && Date.now() - droppedAt < this.resumeWindowMs
          ? { participantSid: this.localParticipant.sid, resumeToken: this.resumeToken }
          : undefined;
      try {
        const { signal, joined } = await this.openAndJoin(this.token, resume);
        if (stale()) {
          signal.leave();
          return;
        }
        this.adopt(signal, joined, resume !== undefined, false);
        return;
      } catch (e) {
        if (stale()) return;
        if (!(e instanceof JoinFailure)) throw e;
        lastError = e.error;
        this.log.info(`reconnect attempt ${attempt} failed`, e.error);
        unavailableRun = nodeUnavailable(e) ? unavailableRun + 1 : 0;
        if (reselected && nodeUnavailable(e) && nextEndpoint + 1 < this.endpoints.length) {
          nextEndpoint++;
          this.setEndpoint(this.endpoints[nextEndpoint]!);
        }
        const next: CloseAction = e.closeCode !== undefined ? classifyClose(e.closeCode) : { kind: 'resume' };
        if (next.kind === 'final') {
          this.finalize(next.reason, e.error);
          return;
        }
        action = next;
        retryAfterMs = e.retryAfterMs;
      }
    }
  }

  /** `serverRestart`: move off the draining node at a random moment in the first half of the grace period. */
  private scheduleDrainRejoin(graceMs: number): void {
    // Without reconnection the server's `4002` close ends the room.
    if (!this.policy || this.restartTimer !== undefined) return;
    const delay = Math.round(Math.random() * (Math.max(0, graceMs) / 2));
    this.log.info(`server is restarting, rejoining in ${delay} ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this._state !== 'connected') return;
      const signal = this.signal;
      this.signal = undefined;
      // End the old session cleanly so it does not linger for the resume window.
      if (signal?.isOpen) signal.send({ type: 'leave' });
      signal?.close();
      this.enterReconnecting({ kind: 'fresh' }, undefined, true);
    }, delay);
  }

  private finalize(reason: DisconnectReason, error?: PurpleumeErrorImpl): void {
    if (this._state === 'disconnected') return;
    this._state = 'disconnected';
    this.messages?.stop();
    this.loopId++;
    this.stopMonitor();
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    for (const off of this.unlisten.splice(0)) off();
    this.adaptive?.stop();
    this.adaptive = undefined;
    this.blocked.clear();
    this.pauseUnconfirmed.clear();
    this.pendingQuality.clear();

    const pending =
      reason === 'client_initiated' ? err('aborted', 'the room was disconnected') : err('not_connected', 'the room is disconnected');
    this.negotiator.stop(pending);
    const signal = this.signal;
    this.signal = undefined;
    signal?.close();
    // A rejoin in flight: the session it opens or resumes is not wanted any more.
    this.connecting?.leave();

    for (const slot of this.pubSlots.splice(0)) {
      this.releaseMedia(slot);
      if (slot.publication) slot.publication.track.detach();
      else slot.deferred.reject(pending);
    }
    for (const slot of this.subSlots.values()) {
      if (!slot.established) slot.deferred.reject(pending);
    }
    this.subSlots.clear();
    for (const p of this.participants.values()) {
      for (const pub of p._publications.values()) {
        pub._track?.detach();
        pub._track = undefined;
        pub._subscribed = false;
        pub._paused = false;
        pub._gone = pending;
      }
    }
    this.closePeer();
    this.log.info(`disconnected (${reason})`);
    this.emitter.emit('disconnected', error ? { reason, error } : { reason });
  }

  // --- stats and quality ---------------------------------------------------

  private async sampleStats(pc: RTCPeerConnection): Promise<RoomStats> {
    let report: RTCStatsReport;
    try {
      report = await pc.getStats();
    } catch (e) {
      throw err('internal', 'statistics are not available', { cause: e });
    }
    const { stats, sample } = normalizeStats(report, this.lastSample);
    // Keep a baseline at least a second old so rates are not computed over a blink.
    if (this.pc === pc && (!this.lastSample || sample.timestamp - this.lastSample.timestamp >= 1000)) this.lastSample = sample;
    return stats;
  }

  private startMonitor(): void {
    this.stopMonitor();
    this.monitorTimer = setInterval(() => {
      const pc = this.pc;
      if (this._state !== 'connected' || !pc) return;
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
        this.setQuality('lost');
        return;
      }
      this.sampleStats(pc).then((s) => {
        if (this.pc === pc && (s.rttMs !== null || s.packetLoss !== null)) this.setQuality(qualityOf(s));
      }, noop);
    }, QUALITY_INTERVAL_MS);
  }

  private stopMonitor(): void {
    if (this.monitorTimer !== undefined) clearInterval(this.monitorTimer);
    this.monitorTimer = undefined;
  }

  private setQuality(quality: ConnectionQuality): void {
    const lp = this.localParticipant;
    if (!lp || lp._quality === quality || this._state === 'disconnected') return;
    lp._quality = quality;
    this.emitter.emit('connectionQuality', { participant: lp, quality });
  }
}
