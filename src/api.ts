/**
 * Public interface of `@purpleume/rtc`, the purpleUMe browser SDK.
 *
 * This file is declarations only. It is the contract the implementation is
 * checked against, and the only surface customer code may depend on.
 *
 * Conventions:
 * - Every asynchronous method rejects with a {@link PurpleumeError}.
 * - Every event listener receives exactly one event object. Fields may be
 *   added to event objects in minor versions.
 * - String unions (`DisconnectReason`, `PurpleumeErrorCode`, ...) may gain
 *   members in minor versions. Always keep a default branch.
 * - Durations are milliseconds, bitrates are bits per second.
 *
 * @packageDocumentation
 */

// ---------------------------------------------------------------------------
// Vocabulary (shared with the REST API)
// ---------------------------------------------------------------------------

/** Region id, normally `"global"` (purpleUme places the room). */
export type RegionId = string;

/** What a track captures. */
export type TrackSource = 'camera' | 'microphone' | 'screen';

/** Media kind of a track. */
export type TrackKind = 'audio' | 'video';

/** Category a video track was flagged for. */
export type ModerationCategory = 'sexual' | 'violence' | 'dangerous';

/**
 * Action the project configured for a moderation category.
 *
 * - `notify`: event only.
 * - `blur`: clients blur the track while it is flagged (see {@link ModerationOptions.autoBlur}).
 * - `block`: the server stops forwarding the track.
 * - `disconnect`: the server removes the participant.
 */
export type ModerationAction = 'notify' | 'blur' | 'block' | 'disconnect';

/**
 * State a `moderation` event reports.
 *
 * - `flagged` / `clear`: a verdict on the track.
 * - `paused`: the account's moderation is paused (the Free plan's monthly
 *   moderation minutes or its free allowance are used up, or the sign-up is
 *   under review). No video is analysed; with fail mode `open` it keeps
 *   flowing, with `closed` the server withholds it.
 * - `resumed`: the pause ended; the track is analysed again and its
 *   {@link TrackPublication.moderation} is `clear`.
 */
export type ModerationState = 'flagged' | 'clear' | 'paused' | 'resumed';

/**
 * Moderation state of a publication.
 *
 * - `off`: the track is not moderated (audio, moderation disabled, or the
 *   project's settings stopped moderating it: `trackModerationStatus`).
 * - `clear` / `flagged`: latest verdict.
 * - `unavailable`: the track is not being analysed: moderation is down for
 *   the room (`moderationStatus`), or this one track cannot be analysed
 *   (`trackModerationStatus`). With fail mode `closed` the server withholds
 *   the track meanwhile.
 * - `paused`: the account's moderation is paused (see
 *   {@link TrackPublication.moderationPause}). The track is not analysed:
 *   with fail mode `open` it flows, with `closed` the server withholds it.
 *   The SDK shows no blur and no placeholder.
 */
export type TrackModerationState = 'off' | 'clear' | 'flagged' | 'unavailable' | 'paused';

/**
 * Why the account's moderation is paused, and when it ends, while a
 * publication's {@link TrackPublication.moderation} is `paused`.
 */
export interface ModerationPause {
  /**
   * `"quota"`: the Free plan's moderation minutes for this billing period, or
   * the free allowance, are used up. `"review"`: the account's sign-up is
   * under review. Treat unknown values as opaque.
   */
  readonly reason: string;
  /** When moderation resumes by itself (the next billing period), when known. Usually set with `"quota"`. */
  readonly resumesAt?: Date;
}

/**
 * What happens to moderated video while moderation is unavailable.
 * `open`: video keeps flowing. `closed`: video is withheld until it recovers.
 */
export type ModerationFailMode = 'open' | 'closed';

/** How media reaches the server. `relay` means through a TURN relay. */
export type ConnectionType = 'udp' | 'tcp' | 'relay';

/** Coarse quality of a participant's connection. `lost` means no media is flowing. */
export type ConnectionQuality = 'excellent' | 'good' | 'poor' | 'lost';

/** Console verbosity of the SDK. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

/**
 * Highest quality wanted for a subscribed video track.
 *
 * A simulcast camera is published as up to three layers of the same picture
 * (quarter, half and full resolution); the server forwards one of them.
 * `low`, `medium` and `high` cap what it may forward; `auto` (the default)
 * means "the best the connection can carry". The server may always forward
 * less than asked when the downlink is short. On a track with a single
 * encoding (screen shares, older browsers) the value changes nothing.
 */
export type VideoQuality = 'low' | 'medium' | 'high' | 'auto';

/**
 * One simulcast layer of a video track, lowest resolution first in
 * {@link TrackPublication.layers}. A track has two layers (`h`, `f`) or
 * three (`q`, `h`, `f`).
 */
export interface TrackLayer {
  /** Layer id: `q` quarter, `h` half, `f` full resolution. */
  readonly rid: 'q' | 'h' | 'f';
  /**
   * Frame width in pixels, when known. A hint: what the publisher intended
   * (capture size over 4, 2 or 1) until the server has measured the layer,
   * and the publisher's encoder may scale a layer down at any time.
   */
  readonly width?: number;
  /** Frame height in pixels, when known. */
  readonly height?: number;
}

/**
 * Why the server stopped sending a subscribed track. Today always
 * `bandwidth`: the downlink cannot carry it. Values the SDK does not know
 * are reported as `bandwidth`.
 */
export type SubscriptionPauseReason = 'bandwidth';

/**
 * Why a local capture ended without you asking.
 *
 * - `device_lost`: the camera or microphone went away while the page was
 *   visible (unplugged, permission revoked, taken by the system).
 * - `restart_failed`: capture was interrupted while the page was in the
 *   background and could not be started again on return.
 */
export type TrackEndedReason = 'device_lost' | 'restart_failed';

/**
 * Lifecycle of a {@link Room}.
 *
 * `connecting` → `connected` ⇄ `reconnecting` → `disconnected`.
 * `disconnected` is final; call {@link Room.connect} again for a new room object.
 */
export type RoomState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Stable, machine-readable error codes.
 *
 * Server-originated codes match the REST API. Client-side codes:
 * - `invalid_token`: the token is malformed or carries no region.
 * - `unsupported_browser`: WebRTC or WebSocket is missing.
 * - `connection_failed`: the server could not be reached or media could not be established.
 * - `timeout`: an operation did not complete in time.
 * - `not_connected`: the call needs a connected room.
 * - `device_permission_denied` / `device_not_found` / `device_in_use`: capture failed.
 * - `aborted`: cancelled through an `AbortSignal` or by `disconnect()`.
 *
 * REST codes (`ErrorCode` of the REST API) that the media hosts do not send
 * today, listed so that every code of the platform has a name here:
 * - `not_found`: no such resource. A signaling `not_found` (the addressed
 *   track or participant is gone) is still reported as `not_connected`.
 * - `payment_method_required`: the account needs a payment method first.
 * - `webhook_disabled`: a test send or resend to a disabled webhook endpoint.
 * - `moderation_unavailable_in_region`: the region cannot provide the
 *   moderation the project requires. A refused {@link Room.connect} reports
 *   this as code `forbidden` with {@link PurpleumeError.reason}
 *   `"moderation_unavailable_in_region"`; check both.
 *
 * A server code this version does not list is passed through unchanged as
 * `code` (this union may gain members; keep a default branch). `unknown`
 * means the server sent no code at all, or the failure has no better name.
 */
export type PurpleumeErrorCode =
  | 'invalid_request'
  | 'invalid_token'
  | 'unauthorized'
  | 'forbidden'
  | 'account_suspended'
  | 'not_found'
  | 'rate_limited'
  | 'limit_exceeded'
  | 'region_unknown'
  | 'region_at_capacity'
  | 'moderation_unavailable_in_region'
  | 'payment_method_required'
  | 'webhook_disabled'
  | 'unsupported_browser'
  | 'connection_failed'
  | 'timeout'
  | 'not_connected'
  | 'device_permission_denied'
  | 'device_not_found'
  | 'device_in_use'
  | 'aborted'
  | 'internal'
  | 'unknown';

/**
 * Known values of {@link PurpleumeError.reason}. Other strings can arrive
 * from a newer server; keep a default branch.
 */
export type PurpleumeErrorReason =
  | 'moderation_unavailable_in_region'
  | 'plan_resolution_limit'
  | 'room_resolution_mismatch'
  | 'home_unreachable'
  | 'draining'
  | 'token_in_use'
  | 'kicked'
  | 'banned'
  | 'moderation'
  | 'account_suspended'
  | 'free_allowance_exhausted'
  | 'spending_limit'
  | (string & {});

/**
 * Known limit identifiers ({@link PurpleumeError.limit},
 * {@link LimitExceededEvent.limit}). Other strings can arrive from a newer
 * server; keep a default branch.
 */
export type LimitName =
  | 'publish_tracks'
  | 'subscribe_tracks'
  | 'room_participants'
  | 'project_participants'
  | 'region_capacity'
  | 'video_resolution'
  | 'video_bitrate'
  | 'free_allowance'
  | 'spending_limit'
  | 'unknown'
  | (string & {});

/**
 * The only error type the SDK throws or rejects with.
 * Branch on {@link PurpleumeError.code}; `message` is for humans and may change.
 */
export declare class PurpleumeError extends Error {
  private constructor();
  /** Always `"PurpleumeError"`. */
  readonly name: 'PurpleumeError';
  /** Stable machine-readable code. */
  readonly code: PurpleumeErrorCode;
  /** True when trying the same call again later can succeed. */
  readonly retryable: boolean;
  /** Suggested wait before retrying. Set with `rate_limited` when the server gave one. */
  readonly retryAfterMs?: number;
  /**
   * The server's finer reason, when it gave one, with code `forbidden` on a
   * refused {@link Room.connect}: `"moderation_unavailable_in_region"` (the
   * project requires moderated video and this region cannot analyse it),
   * `"plan_resolution_limit"` (the token's `maxResolution` is above the
   * project's plan: 1080p needs Business, 2160p (4K) needs Enterprise) or `"room_resolution_mismatch"` (the
   * room is open with another `maxResolution`); with code `region_at_capacity`:
   * `"home_unreachable"` (the node cannot reach the core that holds the room;
   * the SDK has already tried its other endpoints), `"draining"` or
   * `"token_in_use"` (another session holds a single-use token).
   *
   * On the error of a `disconnected` event it is the reason of the server's
   * removal notice: `"kicked"`, `"banned"` or `"moderation"` (reason
   * `kicked`, close 4000), `"account_suspended"` or
   * `"free_allowance_exhausted"` (reason `forbidden`, close 4403). Since
   * `0.1.0-beta.2`. `"spending_limit"` (reason `forbidden`, close 4403: the
   * account's spending limit was reached and its rooms were closed) from
   * servers since 2026-12. Treat unknown values as opaque.
   */
  readonly reason?: PurpleumeErrorReason;
  /**
   * Which limit was hit, when the server named it: `"publish_tracks"` /
   * `"subscribe_tracks"` (a refused publish or subscribe, code
   * `limit_exceeded`), `"video_resolution"` / `"video_bitrate"` (a published
   * video track above the room's class), `"room_participants"` /
   * `"project_participants"` (a refused {@link Room.connect}, code
   * `limit_exceeded`), `"free_allowance"` (a refused {@link Room.connect},
   * code `limit_exceeded`: the account is on the Free plan and used up its
   * free allowance for the billing period), `"spending_limit"` (the same, on
   * a paid plan that reached its monthly spending limit), `"region_capacity"`
   * (code `region_at_capacity`). Absent when the server did not say. Treat
   * unknown values as opaque.
   */
  readonly limit?: LimitName;
  /** Underlying error (for example the `DOMException` from `getUserMedia`), if any. */
  readonly cause?: unknown;
}

/**
 * Why a room ended. Aligned with the server's close reasons.
 *
 * - `client_initiated`: you called {@link Room.disconnect}.
 * - `kicked`: removed through the REST API or by a moderation `disconnect` action.
 * - `room_closed`: the room was closed through the REST API.
 * - `replaced`: the same identity joined again elsewhere.
 * - `unauthorized`: the token was rejected (bad signature, expired, wrong region).
 * - `forbidden`: the account is suspended or the identity is banned.
 * - `rate_limited`: the client sent too much, too fast.
 * - `region_at_capacity`: the region cannot take more participants right now.
 * - `protocol_error`: client and server disagreed; usually an outdated SDK.
 * - `server_restart` / `idle_timeout`: reported only when automatic reconnection is disabled.
 *   After a server restart the SDK joins afresh: the local participant gets a new `sid`
 *   and local tracks are republished (`reconnected.resumed === false`).
 * - `reconnect_failed`: the connection was lost and the reconnect policy gave up.
 * - `unknown`: anything else.
 */
export type DisconnectReason =
  | 'client_initiated'
  | 'kicked'
  | 'room_closed'
  | 'replaced'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'region_at_capacity'
  | 'protocol_error'
  | 'server_restart'
  | 'idle_timeout'
  | 'reconnect_failed'
  | 'unknown';

// ---------------------------------------------------------------------------
// Connect options
// ---------------------------------------------------------------------------

/**
 * Automatic reconnection policy. Delays grow exponentially with jitter from
 * `initialDelayMs` up to `maxDelayMs`.
 */
export interface ReconnectPolicy {
  /**
   * Attempts before giving up with `reconnect_failed`. Default `10`, and
   * when left unset the SDK goes on after the tenth attempt until a minute
   * after the server's resume window (60 s) has ended, about two minutes
   * from the drop in all: a longer outage then still comes back, as a new
   * session (`reconnected` with `resumed: false`). Set it to stop after
   * exactly that many attempts.
   */
  maxAttempts?: number;
  /** Delay before the first attempt. Default `300`. */
  initialDelayMs?: number;
  /** Upper bound for the delay between attempts. Default `5000`. */
  maxDelayMs?: number;
}

/**
 * Options for adaptive stream ({@link Room.autoPrioritizeVisible}).
 *
 * Sizes are compared in physical pixels: the element's rendered height
 * multiplied by `pixelRatio`.
 */
export interface AdaptiveStreamOptions {
  /** Request `low` for a track whose tallest visible element is at most this high. Default `240`. */
  lowMaxHeight?: number;
  /** Request `medium` up to this height, and no cap above it. Default `480`. */
  mediumMaxHeight?: number;
  /** Fraction of an element (0–1) that must be inside the viewport for it to count as visible. Default `0.1`. */
  visibleRatio?: number;
  /** Device pixel ratio used for the comparison. Default `window.devicePixelRatio`, or `1`. */
  pixelRatio?: number;
  /** Changes are collected for this long before they are sent, so scrolling does not flood the server. Default `200`. */
  debounceMs?: number;
}

/** Client-side moderation behaviour. */
export interface ModerationOptions {
  /**
   * Blur elements attached through {@link Track.attach} while their track is
   * flagged with action `blur`, and unblur them afterwards. Default `true`.
   * The blur is a CSS `filter` on the element (`blur(24px)`). Set to `false`
   * to render flagged tracks yourself from the `moderation`,
   * `moderationStatus` and `trackModerationStatus` events.
   *
   * This option controls the blur only. A track the server withholds is
   * always blacked out (`filter: brightness(0)`), so that the element does
   * not keep showing the last frame that arrived: a track flagged with action
   * `block`, and a track that is `unavailable` (not analysed) while the fail
   * mode is `closed`. This applies to remote tracks and to your own preview
   * alike. `block`, `disconnect` and fail mode `closed` are also enforced by
   * the server regardless of this option.
   */
  autoBlur?: boolean;
}

/** Options for {@link Room.connect}. */
export interface ConnectOptions {
  /**
   * Override the server URL. By default it is derived from the token's region.
   * Meant for local development and proxies; the token's region must still
   * match the server you point at.
   */
  rtcUrl?: string;
  /**
   * Choose the node to connect to among the region's edges and cores. Default `"auto"`.
   *
   * Users normally connect through an edge; the cores (Fremont, Amsterdam)
   * are a cover for when no edge can be used. Edges accept the same token
   * and speak the same protocol. With `"auto"`, before connecting the SDK
   * looks up the region ({@link listRegions}) and measures the round-trip
   * time to each edge and each core in parallel, for at most about 1.5 s. It
   * connects to the edge with the best score (median round-trip time plus
   * 0.5 ms per percent of reported load), avoiding edges at 90 % load or
   * more. Only when no edge answers does it connect to the core with the
   * lowest round-trip time; without cores (older servers) or when none
   * answers either, to the region's URL (`rtcUrl`, else the one derived
   * from the token). When an endpoint cannot be reached or is unavailable
   * before the room is joined, the next one is tried: the other edges, then
   * the cores, then the region's URL. A lookup that fails means the
   * region's URL. A choice of an edge is remembered for about a minute per
   * region.
   *
   * A room connected through an edge stays on it: when the room moves
   * between cores, the edge follows it and the connection is kept. A room
   * connected to a core directly chooses again and joins as a new session
   * when that connection is lost.
   *
   * `"off"` always connects to the region's URL. An explicit {@link ConnectOptions.rtcUrl}
   * wins over both. {@link Room.connectionInfo} says where the room went.
   */
  edge?: 'auto' | 'off';
  /** REST API base URL used to look up edges (`edge: "auto"`). Default `"https://api.purpleume.com"`. */
  apiUrl?: string;
  /**
   * Subscribe to every remote track as it is published. Default `true`.
   * With `false`, call {@link RemoteTrackPublication.subscribe} yourself.
   */
  autoSubscribe?: boolean;
  /**
   * Called when the SDK needs a fresh connection token: on reconnection after the
   * original token has expired, and after a server restart. Return a token for the
   * same room and identity (fetch it from your server). Without it, a session that
   * outlives its token cannot reconnect and ends with `unauthorized`. A token for
   * another room or identity ends the room too: `disconnected` with reason
   * `unauthorized` and error code `invalid_token`.
   */
  getToken?: () => string | Promise<string>;
  /** Reconnection policy, or `false` to disable reconnection. Default: enabled with the {@link ReconnectPolicy} defaults. */
  reconnect?: ReconnectPolicy | false;
  /** Client-side moderation behaviour. Default `{ autoBlur: true }`. */
  moderation?: ModerationOptions;
  /**
   * Turn adaptive stream on from the start: the same as calling
   * {@link Room.autoPrioritizeVisible} right after connecting. Default `false`.
   */
  adaptiveStream?: boolean | AdaptiveStreamOptions;
  /**
   * Send and receive messages ({@link Room.sendMessage}, the `message`
   * event). Opens one more WebSocket, next to the call and independent of it.
   * Default `false`: nothing is opened and no `message` event fires.
   */
  messages?: boolean;
  /**
   * Leave the room when the page is closed, reloaded or navigated away from
   * (`pagehide` with `persisted` false). Default `true`: the SDK sends `leave`
   * and closes the connection, so the others see the participant go at once.
   * Otherwise the server keeps the participant for its resume window (about 60
   * seconds) in case the connection comes back. A page kept in the
   * back/forward cache (`persisted` true) stays connected either way. Set
   * `false` only if you leave the room yourself.
   */
  leaveOnPageHide?: boolean;
  /** Console verbosity. Default `"warn"`. */
  logLevel?: LogLevel;
  /** Abort a pending connect. The promise rejects with code `aborted`. */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Publish options
// ---------------------------------------------------------------------------

/** Options for {@link LocalParticipant.publishCamera}. */
export interface CameraOptions {
  /** Capture device. Default: the browser's default camera. */
  deviceId?: string;
  /** Front (`user`) or back (`environment`) camera on mobile. Ignored when `deviceId` is set. */
  facingMode?: 'user' | 'environment';
  /** Ideal capture width in pixels. Default `1280`. */
  width?: number;
  /** Ideal capture height in pixels. Default `720`. */
  height?: number;
  /** Ideal capture frame rate. Default `30`. */
  frameRate?: number;
  /**
   * Upper bound for the encoded bitrate, bits per second. Default: chosen from the resolution.
   * With simulcast it is the bound for all layers together.
   */
  maxBitrate?: number;
  /**
   * Publish several layers of the same picture so that each subscriber can
   * receive the size its screen and connection call for. Default `true`.
   *
   * The number of layers follows the captured picture, the same way in
   * every purpleUMe SDK: three (quarter, half and full resolution) when its
   * shorter side is at least 540 pixels, two (half and full) from 270
   * pixels, and a single encoding below that or when the browser cannot
   * send simulcast. {@link TrackPublication.layers} of the returned
   * publication says which it was. The bitrate budget is split 1 : 3 : 11
   * (three layers) or 1 : 3 (two).
   */
  simulcast?: boolean;
}

/** Options for {@link LocalParticipant.publishMicrophone}. */
export interface MicrophoneOptions {
  /** Capture device. Default: the browser's default microphone. */
  deviceId?: string;
  /** Default `true`. */
  echoCancellation?: boolean;
  /** Default `true`. */
  noiseSuppression?: boolean;
  /** Default `true`. */
  autoGainControl?: boolean;
}

/** Options for {@link LocalParticipant.publishScreen}. */
export interface ScreenOptions {
  /** Ideal capture frame rate. Default `15`. */
  frameRate?: number;
  /** `detail` favours sharp text, `motion` favours smooth video. Default `"detail"`. */
  contentHint?: 'detail' | 'motion';
  /** Upper bound for the encoded bitrate, bits per second. Default: chosen from the resolution. */
  maxBitrate?: number;
}

/** Options for {@link LocalParticipant.publishTrack}. */
export interface PublishTrackOptions {
  /** What the track captures. Must be allowed by the token and match the track's kind (`microphone` is audio; `camera` and `screen` are video). */
  source: TrackSource;
  /**
   * Upper bound for the encoded bitrate of a video track (`camera` or
   * `screen`), bits per second. Default: chosen by the SDK. Ignored for a
   * `microphone` track: audio is sent at the bitrate the browser's Opus
   * encoder chooses.
   */
  maxBitrate?: number;
  /**
   * Publish a `camera` track as simulcast, like {@link CameraOptions.simulcast}.
   * Default `false`: a track you produced yourself is sent as it is. Ignored
   * for other sources; a screen share is never simulcast.
   */
  simulcast?: boolean;
}

// ---------------------------------------------------------------------------
// Tracks and publications
// ---------------------------------------------------------------------------

/**
 * A playable media track: a local track you publish, or a remote track you
 * are subscribed to.
 */
export declare class Track {
  private constructor();
  /** Server-assigned track id (`tr_...`). */
  readonly sid: string;
  /** Media kind. */
  readonly kind: TrackKind;
  /** What the track captures. */
  readonly source: TrackSource;
  /**
   * The underlying browser track, for custom rendering or processing.
   * Elements you wire up yourself are neither blurred by `autoBlur` nor
   * blacked out by the moderation placeholder.
   *
   * For a camera or microphone the SDK captured, this becomes a different
   * object when capture is restarted (`trackRestarted`); elements attached
   * through {@link Track.attach} follow by themselves.
   */
  readonly mediaStreamTrack: MediaStreamTrack;
  /** Elements this track is currently attached to. */
  readonly attachedElements: readonly HTMLMediaElement[];

  /**
   * Render the track. Without an argument, creates an `<audio>` or `<video>`
   * element that you insert into the page. With an argument, renders into
   * that element. Either way the element is set to `autoplay` and
   * `playsInline` (iOS Safari would otherwise open video fullscreen), and
   * elements of local tracks are muted to avoid echo.
   * Attaching the same element twice is a no-op. Never throws.
   *
   * When the browser refuses to start playback (autoplay policy: typically
   * remote audio before the user has interacted with the page), the room
   * emits `playbackBlocked` for the element; call {@link Room.resumePlayback}
   * from a click or tap handler.
   */
  attach(): HTMLMediaElement;
  attach<T extends HTMLMediaElement>(element: T): T;

  /**
   * Stop rendering into `element`, or into every attached element when
   * omitted, and remove any moderation blur the SDK applied. Elements are not
   * removed from the page. Returns the detached elements. Never throws.
   */
  detach(element?: HTMLMediaElement): HTMLMediaElement[];
}

/** A track a participant has announced to the room. */
export declare abstract class TrackPublication {
  protected constructor();
  /** Server-assigned track id (`tr_...`). Stable across a resumed reconnect. */
  readonly sid: string;
  /** Media kind. */
  readonly kind: TrackKind;
  /** What the track captures. */
  readonly source: TrackSource;
  /** True while the publisher (or the server, through the REST API) has muted the track. */
  readonly muted: boolean;
  /** Current moderation state of the track. */
  readonly moderation: TrackModerationState;
  /**
   * Why moderation is paused and when it resumes: set exactly while
   * {@link TrackPublication.moderation} is `paused`, `undefined` otherwise.
   */
  readonly moderationPause: ModerationPause | undefined;
  /**
   * The simulcast layers of a video track, lowest resolution first.
   * `undefined` for audio and for video sent as a single encoding.
   */
  readonly layers: readonly TrackLayer[] | undefined;
  /** The playable track, when there is one. */
  abstract readonly track: Track | undefined;
}

/** A track published by the local participant. */
export declare class LocalTrackPublication extends TrackPublication {
  private constructor();
  /** The local track. Attach it for a self-view. */
  readonly track: Track;
  /**
   * True while the server has muted the track (the REST API, for example a
   * host muting a participant). Only the server can lift it:
   * {@link LocalParticipant.setMuted | setMuted(false)} rejects with code
   * `forbidden` meanwhile. `muted` is true as well.
   */
  readonly mutedByServer: boolean;
  /**
   * True while you have muted the track yourself
   * ({@link LocalParticipant.setMuted}). Kept apart from
   * {@link LocalTrackPublication.mutedByServer}: you can mute a track the
   * server has muted, and it stays muted when the server lifts its mute.
   * `muted` is `mutedByPublisher || mutedByServer`.
   */
  readonly mutedByPublisher: boolean;
}

/** A track published by a remote participant. */
export declare class RemoteTrackPublication extends TrackPublication {
  private constructor();
  /** True when subscribed, or when a subscription is being established. */
  readonly subscribed: boolean;
  /** The remote track; defined once `trackSubscribed` has fired, until `trackUnsubscribed`. */
  readonly track: Track | undefined;
  /**
   * True while the server is not sending this subscribed track because the
   * downlink cannot carry it (`trackPaused` / `trackResumed`). The
   * subscription stays in place and audio keeps flowing; show a placeholder.
   * Always false when not subscribed.
   */
  readonly paused: boolean;
  /** The quality last asked for with {@link RemoteTrackPublication.setQuality}. Default `"auto"`. */
  readonly quality: VideoQuality;
  /** The priority last set with {@link RemoteTrackPublication.setPriority}. Default `0`. */
  readonly priority: number;

  /**
   * Cap the quality the server forwards for this track. Takes effect at the
   * layer's next keyframe, without renegotiation, and is remembered across
   * unsubscribe, subscribe and reconnection. May be called before
   * subscribing. No effect on audio or on a track without simulcast layers.
   *
   * With adaptive stream on, the lower of this value and what the element
   * size calls for is requested. Never throws; an unknown value is taken as `"auto"`.
   */
  setQuality(quality: VideoQuality): void;

  /**
   * Set how important this track is when the downlink cannot carry
   * everything: tracks with a higher number get bandwidth first, tracks
   * with the same number in the order they were subscribed. Default `0`.
   * Screen shares always come first and audio is never held back, whatever
   * the number. Remembered like the quality. Never throws.
   */
  setPriority(priority: number): void;

  /**
   * Start receiving the track. Resolves with the track once media can be
   * attached; resolves immediately when already subscribed.
   *
   * @throws {@link PurpleumeError} `forbidden` when the token does not grant
   * subscribe, `not_connected` when the room is not connected or the
   * publication is gone, `timeout`.
   */
  subscribe(): Promise<Track>;

  /**
   * Stop receiving the track and detach it from all elements. No-op when not
   * subscribed.
   *
   * @throws {@link PurpleumeError} `not_connected`.
   */
  unsubscribe(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Participants
// ---------------------------------------------------------------------------

/**
 * The limits of a session ({@link Room.limits}), as the server sent them.
 * `0` means the server set no limit (except for the bitrates in an `audio`
 * room, where video cannot be published at all).
 */
export interface RoomLimits {
  /** Tracks this participant may publish at once. */
  readonly maxPublishTracks: number;
  /** Tracks this participant may receive at once. */
  readonly maxSubscribeTracks: number;
  /** Participants the room may hold. */
  readonly maxParticipants: number;
  /** Highest bitrate of a camera track, bits per second. */
  readonly maxCameraBitrate: number;
  /** Highest bitrate of a screen share, bits per second. */
  readonly maxScreenBitrate: number;
  /**
   * The room's class (the token's `maxResolution`): `audio`, `720p`, `1080p`
   * or `2160p`. In an `audio` room publishing camera or screen video fails
   * with `forbidden`. Absent from a server that predates it.
   */
  readonly maxResolution?: 'audio' | '720p' | '1080p' | '2160p' | (string & {});
  /** Largest message the server accepts on the signaling connection, bytes. */
  readonly maxMessageBytes: number;
}

/** What the connection token allows the local participant to do. */
export interface ParticipantPermissions {
  /** May publish tracks. */
  readonly canPublish: boolean;
  /** May subscribe to remote tracks. */
  readonly canSubscribe: boolean;
  /** Sources that may be published. */
  readonly sources: readonly TrackSource[];
  /**
   * May send messages ({@link Room.sendMessage}): the server offered messages
   * for this session and the token does not forbid sending.
   */
  readonly canSendMessages: boolean;
}

/** Someone in the room. Use `isLocal` to tell {@link LocalParticipant} from {@link RemoteParticipant}. */
export declare abstract class Participant {
  protected constructor();
  /** Server-assigned id of this participant session (`pa_...`). Changes when a reconnect could not resume. */
  readonly sid: string;
  /** Your id for the participant, from the token. Unique within the room. */
  readonly identity: string;
  /** Display name from the token, if any. */
  readonly name: string | undefined;
  /** Opaque metadata string from the token, if any. */
  readonly metadata: string | undefined;
  /** Latest connection quality. `"good"` until the first measurement. */
  readonly connectionQuality: ConnectionQuality;
  /** True for the local participant. */
  abstract readonly isLocal: boolean;
  /** The participant's publications, keyed by track sid. */
  abstract readonly publications: ReadonlyMap<string, TrackPublication>;
  /** First publication with the given source, if any. */
  abstract getPublication(source: TrackSource): TrackPublication | undefined;
}

/** A participant other than you. */
export declare class RemoteParticipant extends Participant {
  private constructor();
  readonly isLocal: false;
  readonly publications: ReadonlyMap<string, RemoteTrackPublication>;
  getPublication(source: TrackSource): RemoteTrackPublication | undefined;
}

/**
 * You. Obtained from {@link Room.localParticipant}.
 *
 * All `publish*` methods reject with `forbidden` when the token does not
 * allow the source, `not_connected` when the room is not connected,
 * `limit_exceeded` when a plan limit is hit, and `timeout`.
 */
export declare class LocalParticipant extends Participant {
  private constructor();
  readonly isLocal: true;
  readonly publications: ReadonlyMap<string, LocalTrackPublication>;
  /** What the token allows. */
  readonly permissions: ParticipantPermissions;
  /**
   * True while video you publish is being analysed by moderation: it is
   * enabled for you and {@link Room.moderationStatus} says it is available.
   * A single track can still be `unavailable` on its own
   * (`trackModerationStatus`); see its {@link TrackPublication.moderation}.
   */
  readonly videoModerated: boolean;
  /**
   * Set when your project asked for your video to be moderated and it is
   * not: `"remote_not_allowed"` (frames could only be analysed in another
   * region and the project does not allow that) or `"region_none"` (the
   * region offers no moderation). {@link LocalParticipant.videoModerated} is
   * then false for the whole session. Treat unknown values as opaque.
   * `undefined` otherwise. Check it after connecting.
   */
  readonly unmoderatedReason: string | undefined;
  getPublication(source: TrackSource): LocalTrackPublication | undefined;

  /**
   * Capture the camera and publish it. Prompts for permission if needed.
   * The SDK owns the captured track and stops it on unpublish or disconnect.
   *
   * The SDK also looks after the capture: when the system interrupts it
   * while the page is in the background (iOS does), it is started again with
   * the same options on return (`trackRestarted`); when the device goes away
   * the track is unpublished and `trackEnded` fires. The same holds for
   * {@link LocalParticipant.publishMicrophone}.
   *
   * @throws {@link PurpleumeError} `device_permission_denied`,
   * `device_not_found`, `device_in_use`, plus the common publish errors.
   */
  publishCamera(options?: CameraOptions): Promise<LocalTrackPublication>;

  /**
   * Capture the microphone and publish it. Prompts for permission if needed.
   * The SDK owns the captured track and stops it on unpublish or disconnect.
   *
   * @throws {@link PurpleumeError} `device_permission_denied`,
   * `device_not_found`, `device_in_use`, plus the common publish errors.
   */
  publishMicrophone(options?: MicrophoneOptions): Promise<LocalTrackPublication>;

  /**
   * Capture a screen, window or tab (video only) and publish it. Must be
   * called from a user gesture. When the user ends sharing from the browser
   * UI, the SDK unpublishes the track and emits `trackUnpublished`.
   *
   * @throws {@link PurpleumeError} `device_permission_denied` when the user
   * cancels the picker, `unsupported_browser` where screen capture is
   * missing, plus the common publish errors.
   */
  publishScreen(options?: ScreenOptions): Promise<LocalTrackPublication>;

  /**
   * Publish a track you created yourself (canvas capture, processed camera,
   * ...). You keep ownership: the SDK never stops it.
   *
   * @throws {@link PurpleumeError} `invalid_request` when the track has ended
   * or its kind does not fit `source`, plus the common publish errors.
   */
  publishTrack(track: MediaStreamTrack, options: PublishTrackOptions): Promise<LocalTrackPublication>;

  /**
   * Stop publishing one publication, or every publication with the given
   * source. Tracks the SDK captured are stopped. No-op when nothing matches.
   * Works while `reconnecting` too: the media stops at once and the server
   * learns of it on the new connection.
   *
   * @throws {@link PurpleumeError} `not_connected` while connecting or after disconnecting.
   */
  unpublish(target: LocalTrackPublication | TrackSource): Promise<void>;

  /**
   * Mute or unmute one publication, or every publication with the given
   * source. A muted track stays published but sends no media, and the camera
   * or microphone indicator stays on. No-op when nothing matches.
   * Works while `reconnecting` too: no media leaves from then on, `trackMuted`
   * fires, and the server is told on the new connection.
   *
   * Your mute is your own ({@link LocalTrackPublication.mutedByPublisher}):
   * muting works while the server has muted the track too, and the track
   * then stays muted when the server lifts its mute, until you unmute it.
   *
   * @throws {@link PurpleumeError} `not_connected` while connecting or after disconnecting.
   * @throws {@link PurpleumeError} `forbidden` when unmuting a track the server
   *   has muted ({@link LocalTrackPublication.mutedByServer}); nothing changes.
   */
  setMuted(target: LocalTrackPublication | TrackSource, muted: boolean): Promise<void>;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** Payload of `participantJoined`. */
export interface ParticipantEvent {
  readonly participant: RemoteParticipant;
}

/**
 * Why a remote participant left (`participantLeft.reason`).
 *
 * - `left`: they disconnected themselves.
 * - `kicked` / `banned`: removed through the REST API.
 * - `moderation`: removed by a moderation `disconnect` action.
 * - `replaced`: the same identity joined again elsewhere.
 * - `timeout`: their connection was lost and not resumed in time.
 * - `account_suspended`: the project's account was suspended.
 * - `server_restart`: their node restarted.
 * - `reconnect`: set by the SDK, not the server. This client reconnected and
 *   the participant was not in the room any more: they left while the
 *   connection was down, or they are away for a moment (after a server
 *   restart everyone joins again) and a `participantJoined` for the same
 *   identity may follow.
 *
 * Other strings can arrive from a newer server; keep a default branch.
 */
export type ParticipantLeftReason =
  | 'left'
  | 'kicked'
  | 'banned'
  | 'moderation'
  | 'replaced'
  | 'timeout'
  | 'account_suspended'
  | 'server_restart'
  | 'reconnect'
  | (string & {});

/** Payload of `participantLeft`. */
export interface ParticipantLeftEvent {
  readonly participant: RemoteParticipant;
  /**
   * The server's reason, or `reconnect` when the SDK found out on a reconnect
   * that the participant had gone. Absent when the server named none. Since
   * `0.1.0-beta.2`.
   */
  readonly reason?: ParticipantLeftReason;
}

/** Payload of `trackPublished` and `trackUnpublished`. Fires for local and remote publications. */
export interface TrackPublicationEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly publication: LocalTrackPublication | RemoteTrackPublication;
}

/** Payload of `trackSubscribed` and `trackUnsubscribed`. */
export interface TrackSubscriptionEvent {
  readonly participant: RemoteParticipant;
  readonly publication: RemoteTrackPublication;
  /** The track to attach (or, on `trackUnsubscribed`, the track that was already detached). */
  readonly track: Track;
}

/**
 * Payload of `trackMuted`. Fires on mute and on unmute, for local and remote
 * publications. For your own publications it also fires when who holds the
 * mute changes ({@link LocalTrackPublication.mutedByServer},
 * {@link LocalTrackPublication.mutedByPublisher}) while `muted` stays the same.
 */
export interface TrackMutedEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly publication: LocalTrackPublication | RemoteTrackPublication;
  /** The new state. */
  readonly muted: boolean;
}

/**
 * Payload of `moderation`: a video track was flagged, or a flag cleared
 * ({@link ModerationVerdictEvent}); or the account's moderation was paused or
 * resumed ({@link ModerationPauseEvent}). Narrow on `state`.
 */
export type ModerationEvent = ModerationVerdictEvent | ModerationPauseEvent;

/**
 * A `moderation` event with `state` `flagged` or `clear`.
 *
 * - `notify`: nothing else happens.
 * - `blur`: with `autoBlur` (default) the SDK blurs every element attached
 *   to the track through {@link Track.attach} while `state` is `flagged`.
 * - `block`: the server stops forwarding the track while flagged, and the
 *   SDK blacks out the elements attached to it (whatever `autoBlur` says).
 * - `disconnect`: the server removes the participant.
 *
 * The participant may be you: your own tracks are moderated too.
 */
export interface ModerationVerdictEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly publication: LocalTrackPublication | RemoteTrackPublication;
  readonly state: 'flagged' | 'clear';
  /** Category that was flagged (on `clear`: the category that cleared). */
  readonly category: ModerationCategory;
  /** Action configured for the category. */
  readonly action: ModerationAction;
  /**
   * Id of the moderation incident, when the server recorded one: the same
   * id the REST API and webhooks use. Since `0.1.0-beta.2`.
   */
  readonly incidentId?: string;
  /** Only on `paused`. */
  readonly reason?: undefined;
  /** Only on `paused`. */
  readonly resumesAt?: undefined;
}

/**
 * A `moderation` event with `state` `paused` or `resumed`: the account's
 * moderation was paused (the Free plan's moderation minutes or free allowance
 * are used up, or the sign-up is under review), or it resumed. Raised for each
 * moderated video track of the room (not a flagged one), yours included.
 * While paused no video is analysed: with fail mode `open` it keeps flowing,
 * with `closed` the server withholds it. The SDK shows no blur and no
 * placeholder. What to do with unanalysed video (hold it back from public
 * view, show a notice, let it play) is the application's choice.
 */
export interface ModerationPauseEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly publication: LocalTrackPublication | RemoteTrackPublication;
  readonly state: 'paused' | 'resumed';
  /**
   * On `paused`: `"quota"` or `"review"` (as {@link ModerationPause.reason});
   * treat unknown values as opaque. `undefined` on `resumed`.
   */
  readonly reason?: string;
  /** On `paused`: when moderation resumes by itself, when known. */
  readonly resumesAt?: Date;
  /** Only on `flagged` / `clear`. */
  readonly category?: undefined;
  /** Only on `flagged` / `clear`. */
  readonly action?: undefined;
  /** Incident id, when the server sent one. */
  readonly incidentId?: string;
}

/**
 * Payload of `moderationStatus`: moderation went down or recovered for this
 * room, or the region that analyses its frames changed. An event with
 * `available: true` whose `processedIn` differs from before is a fail-over,
 * not a recovery: nothing was interrupted.
 */
export interface ModerationStatusEvent {
  /** False while moderation is unavailable. */
  readonly available: boolean;
  /** What happens to moderated video while unavailable. */
  readonly failMode: ModerationFailMode;
  /**
   * Region whose moderation service analyses the frames right now. It differs
   * from {@link Room.region} when the room's region has no moderation of its
   * own or has failed over to another one. Absent when the server did not
   * say, or while frames are analysed nowhere.
   */
  readonly processedIn?: RegionId;
}

/**
 * Payload of `trackModerationStatus`: one video track stopped being
 * analysed, or is analysed again, while moderation as a whole is available,
 * or a change of the project's settings made it moderated or no longer
 * moderated (`off`).
 *
 * While `moderation` is `unavailable` and `failMode` is `closed`, the server
 * does not forward the track, and the SDK blacks out the elements attached to
 * it (whatever `autoBlur` says). The participant may be you.
 */
export interface TrackModerationStatusEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly publication: LocalTrackPublication | RemoteTrackPublication;
  /**
   * The track's new {@link TrackPublication.moderation}. `off`: a change of
   * the project's settings means the track is no longer moderated; the SDK
   * lifts any blur or placeholder it had.
   */
  readonly moderation: 'unavailable' | 'clear' | 'flagged' | 'off';
  /**
   * With `unavailable`: why the track is not analysed. `"project_concurrency"`,
   * `"node_concurrency"`, `"remote_not_allowed"`, `"region_none"`,
   * `"unsupported_codec"`; treat unknown values as opaque.
   */
  readonly reason?: string;
  /** What happens to this track while it is `unavailable`. */
  readonly failMode: ModerationFailMode;
}

/** Payload of `trackPaused` and `trackResumed`. */
export interface TrackPausedEvent {
  readonly participant: RemoteParticipant;
  readonly publication: RemoteTrackPublication;
  /** Why the track was paused (on `trackResumed`: why it had been). */
  readonly reason: SubscriptionPauseReason;
}

/** Payload of `playbackBlocked`: the browser refused to start playing an attached element. */
export interface PlaybackBlockedEvent {
  /** The element that is not playing. */
  readonly element: HTMLMediaElement;
  /** The track attached to it. */
  readonly track: Track;
  /** What `element.play()` rejected with, usually a `NotAllowedError`. */
  readonly error: unknown;
}

/** Payload of `trackRestarted`: capture of a local camera or microphone was started again. */
export interface TrackRestartedEvent {
  readonly participant: LocalParticipant;
  /** The same publication as before, with the same sid. */
  readonly publication: LocalTrackPublication;
  /** The same track object; its `mediaStreamTrack` is new. */
  readonly track: Track;
}

/** Payload of `trackEnded`: a local camera or microphone stopped by itself and was unpublished. */
export interface TrackEndedEvent {
  readonly participant: LocalParticipant;
  /** The publication that ended. `trackUnpublished` fired for it just before. */
  readonly publication: LocalTrackPublication;
  readonly reason: TrackEndedReason;
  /** With `restart_failed`: why capture could not be started again. */
  readonly error?: PurpleumeError;
}

/**
 * Payload of `devicesChanged`. Carries nothing today: list the devices with
 * `navigator.mediaDevices.enumerateDevices()`.
 */
export type DevicesChangedEvent = Readonly<Record<string, never>>;

/** Payload of `reconnecting`. Fires once per attempt. */
export interface ReconnectingEvent {
  /** 1-based attempt number. */
  readonly attempt: number;
  /** Delay before this attempt started. */
  readonly delayMs: number;
}

/** Payload of `reconnected`. */
export interface ReconnectedEvent {
  /**
   * True when the session was resumed: participant and track sids are
   * unchanged. False when the SDK had to join again: sids changed, local
   * tracks were republished and subscriptions restored, and
   * `trackUnpublished` / `trackPublished` / `trackSubscribed` fired accordingly.
   */
  readonly resumed: boolean;
}

/** Payload of `disconnected`. Fires exactly once per room. */
export interface DisconnectedEvent {
  readonly reason: DisconnectReason;
  /** Details, when the room ended because of an error. */
  readonly error?: PurpleumeError;
}

/** Payload of `connectionQuality`. Fires when a participant's quality changes. */
export interface ConnectionQualityEvent {
  readonly participant: LocalParticipant | RemoteParticipant;
  readonly quality: ConnectionQuality;
}

/** Payload of `rateLimited`: the server dropped a request because the client sent too many. The room stays connected. */
export interface RateLimitedEvent {
  /** Suggested wait before sending more, when the server gave one. */
  readonly retryAfterMs?: number;
}

/** Payload of `limitExceeded`: a plan or project limit stopped an operation. The room stays connected. */
export interface LimitExceededEvent {
  /**
   * Identifier of the limit as the server named it: `"publish_tracks"` or
   * `"subscribe_tracks"` today. When the server names none: the limit the
   * refused operation is subject to, or `"unknown"`. Treat unknown values as opaque.
   */
  readonly limit: LimitName;
  /** Human-readable explanation. */
  readonly message: string;
}

/**
 * State of the messages of a room.
 *
 * - `off`: not asked for ({@link ConnectOptions.messages}), or the room ended.
 * - `connecting`: being connected, for the first time or again. Messages that
 *   others send meanwhile do not reach this participant.
 * - `open`: messages are sent and received.
 * - `unavailable`: the server offers no messages for this session.
 */
export type MessagesState = 'off' | 'connecting' | 'open' | 'unavailable';

/** Options of {@link Room.sendMessage}. */
export interface SendMessageOptions {
  /** Tells kinds of messages apart, for example `"chat"`. 1 to 64 letters, digits or `_ . : -`. */
  topic?: string;
  /** Identities to send to, up to 16. Default: everyone else in the room. */
  to?: string | readonly string[];
}

/** Result of {@link Room.sendMessage}. */
export interface SentMessage {
  /** How many participants the server queued the message for: those with messages open. It does not say that they read it. */
  readonly recipients: number;
}

/** Payload of `message`. */
export interface RoomMessageEvent {
  /** The text as it was sent. */
  readonly payload: string;
  readonly topic?: string;
  /** Who sent it, as the server knows them. Absent: your server sent it through the REST API. */
  readonly from?: { readonly sid: string; readonly identity: string };
  /** The sender, while they are in the room. */
  readonly participant?: RemoteParticipant;
  /** When the server accepted it, milliseconds since the Unix epoch. */
  readonly sentAt: number;
}

/**
 * Payload of `messagesState`. A change from `connecting` to `open` after the
 * first one means that messages may have been missed in between. The first
 * state is set before `connect` resolves: read {@link Room.messagesState} then.
 */
export interface MessagesStateEvent {
  readonly state: MessagesState;
  /**
   * `true` with `connecting` when the server let go of the connection because
   * this client did not keep up with what was sent to it: messages addressed
   * to it were dropped for certain, not only perhaps missed. Absent otherwise.
   */
  readonly lost?: true;
}

/** Event names and their payloads. */
export interface RoomEventMap {
  /** A remote participant joined. Not fired for participants already present at connect. */
  participantJoined: ParticipantEvent;
  /** A remote participant left. Their tracks were unpublished first. */
  participantLeft: ParticipantLeftEvent;
  /** A publication appeared. */
  trackPublished: TrackPublicationEvent;
  /** A publication went away. */
  trackUnpublished: TrackPublicationEvent;
  /** A remote track is ready to attach. */
  trackSubscribed: TrackSubscriptionEvent;
  /**
   * A remote track stopped being received. Its elements are still attached
   * while the listeners run (`track.detach()` returns them) and are detached
   * right after.
   */
  trackUnsubscribed: TrackSubscriptionEvent;
  /** A publication was muted or unmuted. */
  trackMuted: TrackMutedEvent;
  /** The server stopped sending a subscribed track: the downlink cannot carry it. */
  trackPaused: TrackPausedEvent;
  /** A paused track is being sent again. Not fired when the pause ends because the subscription ended. */
  trackResumed: TrackPausedEvent;
  /** Capture of a local camera or microphone was restarted, for example after the page came back from the background. */
  trackRestarted: TrackRestartedEvent;
  /** A local camera or microphone stopped by itself and was unpublished. */
  trackEnded: TrackEndedEvent;
  /** A camera, microphone or speaker was plugged in or removed. A good moment to publish again after `trackEnded`. */
  devicesChanged: DevicesChangedEvent;
  /** The browser refused to start playback of an attached element. Fires once per element. */
  playbackBlocked: PlaybackBlockedEvent;
  /** A video track was flagged or cleared, or the account's moderation was paused or resumed. */
  moderation: ModerationEvent;
  /** Moderation became unavailable or recovered, or is processed in another region. */
  moderationStatus: ModerationStatusEvent;
  /** One video track stopped being analysed, or is analysed again. */
  trackModerationStatus: TrackModerationStatusEvent;
  /** The connection was lost and a reconnect attempt is starting. */
  reconnecting: ReconnectingEvent;
  /** The connection is back. */
  reconnected: ReconnectedEvent;
  /** The room ended. Final. */
  disconnected: DisconnectedEvent;
  /** A participant's connection quality changed. */
  connectionQuality: ConnectionQualityEvent;
  /** The server throttled this client. */
  rateLimited: RateLimitedEvent;
  /** A plan or project limit was hit. */
  limitExceeded: LimitExceededEvent;
  /** A message arrived ({@link ConnectOptions.messages}). */
  message: RoomMessageEvent;
  /** The messages were connected, or lost their connection. The call is not affected. */
  messagesState: MessagesStateEvent;
}

/** Name of a room event. */
export type RoomEventName = keyof RoomEventMap;

/** Listener for the room event `E`. Exceptions thrown by a listener are logged and do not affect the room. */
export type RoomEventListener<E extends RoomEventName> = (event: RoomEventMap[E]) => void;

// ---------------------------------------------------------------------------
// Stats, regions, RTT
// ---------------------------------------------------------------------------

/** Normalized connection summary from {@link Room.getStats}. Values are `null` until measured. */
export interface RoomStats {
  /** Round-trip time to the server. */
  readonly rttMs: number | null;
  /** Fraction (0–1) of packets lost over the last few seconds, the worse of sending and receiving. */
  readonly packetLoss: number | null;
  /** Total bitrate being sent, bits per second. */
  readonly bitrateUp: number;
  /** Total bitrate being received, bits per second. */
  readonly bitrateDown: number;
  /** How media reaches the server. */
  readonly connectionType: ConnectionType | null;
  /** When the summary was taken, milliseconds since the Unix epoch. */
  readonly timestamp: number;
}

/**
 * An edge media node of a region (see {@link ConnectOptions.edge}). Edges
 * accept the region's tokens and speak the same protocol as the home.
 */
export interface EdgeInfo {
  /** Stable id of the edge, e.g. `"sjc-e1"`. */
  readonly id: string;
  /** Display name, e.g. `"Tokyo, JP"`. */
  readonly name: string;
  /** Signaling URL (`wss://...`). */
  readonly rtcUrl: string;
  /** Endpoint for {@link measureRtt}. */
  readonly pingUrl: string;
  /**
   * Location of the edge, e.g. `"nrt"`. Edges of one location share the
   * network path; the participants of a room take the same one of them.
   * Absent from older servers.
   */
  readonly pop?: string;
}

/**
 * A core of a region (see {@link ConnectOptions.edge}): a site where rooms
 * live (Fremont, Amsterdam). Users normally connect through an edge; a core
 * takes users directly only as a cover when no edge can be used.
 */
export interface RegionCore {
  /** Stable id of the core, e.g. `"sjc"`. */
  readonly id: string;
  /** Display name, e.g. `"Fremont"`. */
  readonly name: string;
  /** `available` and `degraded` cores can take users; the others cannot. */
  readonly status: 'available' | 'degraded' | 'unavailable' | 'planned';
  /** Signaling URL (`wss://...`). */
  readonly rtcUrl: string;
  /** Endpoint for {@link measureRtt}. */
  readonly pingUrl: string;
}

/** Where a room is connected, from {@link Room.connectionInfo}. */
export interface ConnectionInfo {
  /** Signaling URL of the node in use (or last tried while connecting). */
  readonly url: string;
  /**
   * `edge`: one of the region's edge nodes (the normal case). `core`: a core
   * of the region, directly (a cover while no edge can be used). `home`: the
   * region's own URL (`rtcUrl`, the URL derived from the token, or
   * {@link ConnectOptions.rtcUrl}), the last resort.
   */
  readonly via: 'home' | 'edge' | 'core';
  /** Id of the edge, when `via` is `edge`. */
  readonly edgeId?: string;
  /** Id of the core, when `via` is `core`. */
  readonly coreId?: string;
  /** Median round-trip time measured to this endpoint when it was chosen, when it was measured. */
  readonly rttMs?: number;
}

/** A region rooms can live in, from {@link listRegions}. */
export interface RegionInfo {
  readonly id: RegionId;
  /** Display name, e.g. `"Global"`. */
  readonly name: string;
  /** `planned` regions cannot be connected to yet. */
  readonly status: 'available' | 'degraded' | 'unavailable' | 'planned';
  /** Endpoint for {@link measureRtt}. */
  readonly pingUrl: string;
  /** Signaling URL of the region's home, when the server lists it. */
  readonly rtcUrl?: string;
  /** Edge media nodes of the region that are available now. Empty when there are none. Users normally connect through one of them. */
  readonly edges: readonly EdgeInfo[];
  /**
   * Cores of the region (`global`: Fremont and Amsterdam), with their status.
   * Not for normal use: the SDK connects to a core directly only when no edge
   * can be used. Measure them with {@link measureRtt} to show them next to
   * the edges. Empty when the server lists none (older servers).
   */
  readonly cores: readonly RegionCore[];
  /** Where video moderation runs for rooms in this region. */
  readonly moderation: {
    /** `local`: analysed in this region. `remote`: analysed in `processedIn` (opt-in). `none`: not offered. */
    readonly mode: 'local' | 'remote' | 'none';
    /** Region that analyses frames when `mode` is `remote`. */
    readonly processedIn?: RegionId;
  };
}

/** Options for {@link listRegions}. */
export interface ListRegionsOptions {
  /** REST API base URL. Default `"https://api.purpleume.com"`. */
  apiUrl?: string;
  /** Abort the request. The promise rejects with code `aborted`. */
  signal?: AbortSignal;
}

/** Options for {@link measureRtt}. */
export interface MeasureRttOptions {
  /** Number of round trips to time, after one warm-up. Default `5`. */
  samples?: number;
  /** Give up on a single round trip after this long. Default `3000`. */
  timeoutMs?: number;
  /** REST API base URL used to resolve a region id. Default `"https://api.purpleume.com"`. */
  apiUrl?: string;
  /** Abort the measurement. The promise rejects with code `aborted`. */
  signal?: AbortSignal;
}

/** Result of {@link measureRtt}. */
export interface RttResult {
  /** The region measured, when one was given. */
  readonly region?: RegionId;
  /** Median round-trip time of the successful samples: what a typical request sees. Use it to compare regions. */
  readonly rttMs: number;
  /** Fastest successful sample: the best estimate of the network path itself, with queueing and scheduling noise removed. */
  readonly minMs: number;
  /**
   * Spread of the successful samples: their interquartile range (75th minus
   * 25th percentile). `0` with a single sample. A large value next to a small
   * `minMs` means an unsteady path (Wi-Fi, mobile), not a distant region.
   */
  readonly jitterMs: number;
  /** Each successful sample, in order. */
  readonly samples: readonly number[];
}

// ---------------------------------------------------------------------------
// Room
// ---------------------------------------------------------------------------

/**
 * A connection to one room as one participant.
 *
 * Create with {@link Room.connect}. A room object is single-use: once
 * `disconnected`, connect again to get a new one.
 */
export declare class Room {
  private constructor();

  /**
   * Join the room named in the token. The server is chosen from the token's
   * region. Resolves once joined, with {@link Room.remoteParticipants}
   * already populated; nothing is published until you call a `publish*` method.
   *
   * @param token - Connection token minted by your server. Never an API key.
   * @throws {@link PurpleumeError} `invalid_token`, `unauthorized` (rejected
   * or expired token), `forbidden`, `account_suspended`, `region_unknown`,
   * `region_at_capacity`, `rate_limited`, `limit_exceeded`,
   * `unsupported_browser`, `connection_failed`, `timeout`, `aborted`.
   */
  static connect(token: string, options?: ConnectOptions): Promise<Room>;

  /** Room name, from the token. */
  readonly name: string;
  /** Id of this room session (`rm_...`). A room that empties and is joined again gets a new sid. */
  readonly sid: string;
  /** Region the room lives in. */
  readonly region: RegionId;
  /**
   * The node the room is connected to: normally one of the region's edges,
   * a core while no edge can be used ({@link ConnectOptions.edge}). Changes
   * only when a reconnect moves the room to another node.
   */
  readonly connectionInfo: ConnectionInfo;
  /** Current lifecycle state. */
  readonly state: RoomState;
  /** You. */
  readonly localParticipant: LocalParticipant;
  /** Everyone else, keyed by identity. */
  readonly remoteParticipants: ReadonlyMap<string, RemoteParticipant>;
  /** Latest moderation availability for this room, and where its frames are analysed. */
  readonly moderationStatus: ModerationStatusEvent;
  /** Attached elements the browser refused to play and that are still not playing. See {@link Room.resumePlayback}. */
  readonly playbackBlockedElements: readonly HTMLMediaElement[];
  /** Whether messages can be sent and received right now. */
  readonly messagesState: MessagesState;
  /**
   * The session's limits as the server sent them. `undefined` before the room
   * is joined; updated on every reconnect. Since `0.1.0-beta.2`.
   */
  readonly limits: RoomLimits | undefined;

  /** Add a listener. Adding the same listener twice for one event is a no-op. Returns the room for chaining. */
  on<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this;
  /** Remove a listener added with `on` or `once`. No-op when it was not added. */
  off<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this;
  /** Add a listener that is removed after its first call. */
  once<E extends RoomEventName>(event: E, listener: RoomEventListener<E>): this;

  /**
   * Take a normalized summary of the connection.
   *
   * @throws {@link PurpleumeError} `not_connected` unless the state is `connected`.
   */
  getStats(): Promise<RoomStats>;

  /**
   * Start playback of every element in {@link Room.playbackBlockedElements}.
   * Browsers only allow this while handling a user gesture, so call it
   * directly from a click or tap handler (not after an `await`). Elements
   * that start playing leave the list; the others stay in it. Never rejects.
   */
  resumePlayback(): Promise<void>;

  /**
   * Adaptive stream: let what is on screen decide what is received. Off by
   * default.
   *
   * The SDK watches the elements remote video tracks are attached to (with
   * `IntersectionObserver`, and `ResizeObserver` where there is one) and,
   * for every track that has attached elements,
   * - puts tracks with a visible element ahead of the others when the
   *   downlink has to be shared (within the same {@link RemoteTrackPublication.priority}), and
   * - requests `low` quality while no element is visible or the element is
   *   small, `medium` while it is medium-sized (see {@link AdaptiveStreamOptions}).
   *
   * Tracks without attached elements are left alone. Calling it again
   * replaces the options. Returns a function that turns it off and undoes
   * its requests. Does nothing in a browser without `IntersectionObserver`.
   */
  autoPrioritizeVisible(options?: AdaptiveStreamOptions): () => void;

  /**
   * Send a text message to the others in the room who have messages on
   * ({@link ConnectOptions.messages}). Messages are not stored: whoever is
   * not connected at the moment does not get them. Put JSON into `payload`
   * for anything richer than text.
   *
   * Resolves when the server has accepted the message. After `timeout` and
   * `connection_failed` it may have been delivered all the same.
   *
   * @param payload - 1 to 4096 bytes of UTF-8.
   * @throws {@link PurpleumeError} `not_connected` (see
   * {@link Room.messagesState}), `invalid_request`, `forbidden` (the token
   * does not allow it), `not_found` (none of `to` is in the room),
   * `rate_limited`, `timeout`, `connection_failed`.
   */
  sendMessage(payload: string, options?: SendMessageOptions): Promise<SentMessage>;

  /**
   * Leave the room: stops tracks the SDK captured, detaches all tracks, and
   * emits `disconnected` with reason `client_initiated`. Safe to call in any
   * state and more than once. Never rejects.
   */
  disconnect(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Standalone helpers (tree-shakeable; usable without creating a Room)
// ---------------------------------------------------------------------------

/**
 * List purpleUMe regions. Needs no token or API key.
 *
 * @throws {@link PurpleumeError} `connection_failed`, `rate_limited`, `timeout`, `aborted`.
 */
export declare function listRegions(options?: ListRegionsOptions): Promise<RegionInfo[]>;

/**
 * Measure round-trip time from this browser to a region. Needs no token
 * and is not billed. Pass a region id, or `{ pingUrl }` from
 * {@link listRegions} to skip the lookup.
 *
 * Works from a page on any origin: the ping endpoint allows every origin
 * and exposes its timing to it. Sends one warm-up request, then times
 * `samples` requests on the kept-alive connection.
 *
 * @throws {@link PurpleumeError} `region_unknown`, `connection_failed`
 * (no sample succeeded), `timeout`, `aborted`.
 */
export declare function measureRtt(target: RegionId | { pingUrl: string }, options?: MeasureRttOptions): Promise<RttResult>;
