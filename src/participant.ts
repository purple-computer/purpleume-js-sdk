import type {
  CameraOptions,
  ConnectionQuality,
  MicrophoneOptions,
  ParticipantPermissions,
  PublishTrackOptions,
  ScreenOptions,
  TrackSource,
} from './api.js';
import type { LocalTrackPublicationImpl, RemoteTrackPublicationImpl, TrackPublicationImpl } from './track.js';

/** Someone in the room (public `Participant`). */
export abstract class ParticipantImpl {
  /** @internal */
  _sid: string;
  /** @internal */
  _name: string | undefined;
  /** @internal */
  _metadata: string | undefined;
  /** @internal */
  _quality: ConnectionQuality = 'good';

  /** @internal */
  protected constructor(
    sid: string,
    readonly identity: string,
    name: string | undefined,
    metadata: string | undefined,
  ) {
    this._sid = sid;
    this._name = name;
    this._metadata = metadata;
  }

  get sid(): string {
    return this._sid;
  }

  get name(): string | undefined {
    return this._name;
  }

  get metadata(): string | undefined {
    return this._metadata;
  }

  get connectionQuality(): ConnectionQuality {
    return this._quality;
  }

  abstract readonly isLocal: boolean;
  abstract readonly publications: ReadonlyMap<string, TrackPublicationImpl>;
  abstract getPublication(source: TrackSource): TrackPublicationImpl | undefined;
}

function firstWithSource<P extends TrackPublicationImpl>(pubs: ReadonlyMap<string, P>, source: TrackSource): P | undefined {
  for (const p of pubs.values()) if (p.source === source) return p;
  return undefined;
}

/** A participant other than you (public `RemoteParticipant`). */
export class RemoteParticipantImpl extends ParticipantImpl {
  readonly isLocal = false as const;
  /** @internal */
  readonly _publications = new Map<string, RemoteTrackPublicationImpl>();

  /** @internal */
  constructor(sid: string, identity: string, name: string | undefined, metadata: string | undefined) {
    super(sid, identity, name, metadata);
  }

  get publications(): ReadonlyMap<string, RemoteTrackPublicationImpl> {
    return this._publications;
  }

  getPublication(source: TrackSource): RemoteTrackPublicationImpl | undefined {
    return firstWithSource(this._publications, source);
  }
}

/** What the local participant needs from the room. */
export interface PublishHost {
  publishCamera(options?: CameraOptions): Promise<LocalTrackPublicationImpl>;
  publishMicrophone(options?: MicrophoneOptions): Promise<LocalTrackPublicationImpl>;
  publishScreen(options?: ScreenOptions): Promise<LocalTrackPublicationImpl>;
  publishTrack(track: MediaStreamTrack, options: PublishTrackOptions): Promise<LocalTrackPublicationImpl>;
  unpublish(target: LocalTrackPublicationImpl | TrackSource): Promise<void>;
  setMuted(target: LocalTrackPublicationImpl | TrackSource, muted: boolean): Promise<void>;
  /** Video published by the local participant is being analysed right now. */
  readonly videoModerated: boolean;
  /** Why video the project wanted moderated is not, when that is the case. */
  readonly unmoderatedReason: string | undefined;
}

/** You (public `LocalParticipant`). */
export class LocalParticipantImpl extends ParticipantImpl {
  readonly isLocal = true as const;
  /** @internal */
  readonly _publications = new Map<string, LocalTrackPublicationImpl>();
  /** @internal */
  _permissions: ParticipantPermissions;

  /** @internal */
  constructor(
    sid: string,
    identity: string,
    name: string | undefined,
    metadata: string | undefined,
    permissions: ParticipantPermissions,
    private readonly host: PublishHost,
  ) {
    super(sid, identity, name, metadata);
    this._permissions = permissions;
  }

  get publications(): ReadonlyMap<string, LocalTrackPublicationImpl> {
    return this._publications;
  }

  get permissions(): ParticipantPermissions {
    return this._permissions;
  }

  get videoModerated(): boolean {
    return this.host.videoModerated;
  }

  get unmoderatedReason(): string | undefined {
    return this.host.unmoderatedReason;
  }

  getPublication(source: TrackSource): LocalTrackPublicationImpl | undefined {
    return firstWithSource(this._publications, source);
  }

  publishCamera(options?: CameraOptions): Promise<LocalTrackPublicationImpl> {
    return this.host.publishCamera(options);
  }

  publishMicrophone(options?: MicrophoneOptions): Promise<LocalTrackPublicationImpl> {
    return this.host.publishMicrophone(options);
  }

  publishScreen(options?: ScreenOptions): Promise<LocalTrackPublicationImpl> {
    return this.host.publishScreen(options);
  }

  publishTrack(track: MediaStreamTrack, options: PublishTrackOptions): Promise<LocalTrackPublicationImpl> {
    return this.host.publishTrack(track, options);
  }

  unpublish(target: LocalTrackPublicationImpl | TrackSource): Promise<void> {
    return this.host.unpublish(target);
  }

  setMuted(target: LocalTrackPublicationImpl | TrackSource, muted: boolean): Promise<void> {
    return this.host.setMuted(target, muted);
  }
}
