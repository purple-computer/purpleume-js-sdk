/**
 * Wire shapes of the signaling protocol v1 (docs/protocol.md). Only the
 * fields the SDK reads are typed; unknown fields and message types are
 * ignored (section 8).
 */
import type { TrackKind, TrackSource } from './api.js';

export interface WireTrack {
  sid: string;
  kind: TrackKind;
  source: TrackSource;
  muted: boolean;
  moderation: string;
  moderationAction?: string;
  /** Present while `moderation` is `paused` (section 4.8 "Paused moderation"). */
  moderationPause?: { reason?: unknown; resumesAt?: unknown };
  /** Simulcast layers, lowest first (section 4.10). Absent for a single encoding. */
  layers?: { rid: string; width?: number; height?: number }[];
}

/**
 * A track of our own as a resumed `joined` lists it (`participant.tracks`,
 * section 3.3 "Own tracks on resume").
 */
export interface WireOwnTrack extends WireTrack {
  /** Who muted it, while `muted`. Unknown values count as `publisher`. */
  mutedBy?: string;
  /** Fail mode of the track's own `trackModerationStatus`; absent when the room's applies. */
  moderationFailMode?: string;
  /** Reason of that `trackModerationStatus`. Open string. */
  moderationReason?: string;
}

export interface WireParticipant {
  sid: string;
  identity: string;
  name?: string;
  metadata?: string;
  tracks?: WireTrack[];
}

export interface WireGrants {
  publish: boolean;
  subscribe: boolean;
  sources: TrackSource[];
  /** Present together with `joined.data`. */
  message?: boolean;
}

export interface WireLimits {
  maxPublishTracks: number;
  maxSubscribeTracks: number;
  maxParticipants: number;
  maxCameraBitrate: number;
  maxScreenBitrate: number;
  maxMessageBytes: number;
  /**
   * The room's maximum resolution (the token's `maxResolution`). In an
   * `audio` room both bitrates are 0 and video cannot be published.
   */
  maxResolution?: 'audio' | '720p' | '1080p' | '2160p';
}

export interface JoinedMessage {
  type: 'joined';
  replyTo?: number;
  resumed: boolean;
  participant: {
    sid: string;
    identity: string;
    name?: string;
    metadata?: string;
    grants: WireGrants;
    /** Present exactly when `resumed`; absent from a server that predates it. */
    tracks?: WireOwnTrack[];
  };
  room: { name: string; sid: string };
  region: string;
  iceServers: RTCIceServer[];
  participants: WireParticipant[];
  limits: WireLimits;
  resumeToken: string;
  resumeWindowMs: number;
  pingIntervalMs: number;
  moderation: { enabled: boolean; available: boolean; failMode: string; processedIn?: string; unmoderatedReason?: string };
  /** Offer of a message connection (docs/data.md). Absent: not available. */
  data?: { ticket: string; maxPayloadBytes: number };
}

export interface AnswerMessage {
  type: 'answer';
  replyTo: number;
  sdp: string;
  publications: { mid: string; trackSid: string }[];
  /** `limit`: which limit a `limit_exceeded` hit (section 5.3). Open string, optional. */
  rejected?: { mid: string; code: string; limit?: string }[];
}

export interface ErrorMessage {
  type: 'error';
  replyTo?: number;
  code: string;
  message: string;
  fatal: boolean;
  retryAfter?: number;
  /** Refines `code` (section 5.3), e.g. `moderation_unavailable_in_region`. */
  reason?: string;
  /** Which limit was hit (section 5.3 "Limit identifiers"). Open string, optional. */
  limit?: string;
}

/** Any message from the server, before its type has been looked at. */
export interface ServerMessage {
  type: string;
  replyTo?: number;
  [field: string]: unknown;
}

/** A message the client sends; `id` is added by the signaling layer. */
export type ClientMessage = {
  type: 'join' | 'offer' | 'candidate' | 'mute' | 'subscriptionQuality' | 'leave' | 'ping';
} & Record<string, unknown>;

/** Timers of protocol section 5.1 that the client owns. */
export const OPEN_TIMEOUT_MS = 10_000;
export const JOIN_TIMEOUT_MS = 10_000;
export const OFFER_TIMEOUT_MS = 10_000;
