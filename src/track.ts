import type {
  ModerationAction,
  ModerationFailMode,
  ModerationPause,
  TrackKind,
  TrackLayer,
  TrackModerationState,
  TrackSource,
  VideoQuality,
} from './api.js';
import type { PurpleumeErrorImpl } from './errors.js';
import { bindMedia, createTarget, paint, startPlayback, swapMedia, unbindMedia, unpaint, type Cover, type RenderTarget } from './render.js';
import { toQuality } from './simulcast.js';

export { BLUR_FILTER, PLACEHOLDER_FILTER, type Cover } from './render.js';

/** What a track tells the room about its elements. */
export interface TrackHost {
  elementAttached(track: TrackImpl, element: HTMLMediaElement): void;
  elementDetached(track: TrackImpl, element: HTMLMediaElement): void;
  /** `element.play()` was refused (autoplay policy). */
  playbackBlocked(track: TrackImpl, element: HTMLMediaElement, error: unknown): void;
}

/**
 * Which track of each kind an element renders. An element shows one video
 * (and plays one audio) track: attaching another one of the same kind takes
 * the element from the track that had it, as `detach` would.
 * Otherwise the old track would keep the element in its list, its cover
 * changes would paint over the new track (a cleared flag taking a blur off
 * the new track's video), its later `detach` would unbind the new track, and
 * adaptive stream would count the element for the old track.
 */
const renderedBy = new WeakMap<object, Partial<Record<TrackKind, TrackImpl>>>();

/** A playable track (public `Track`). */
export class TrackImpl {
  private readonly elements: HTMLMediaElement[] = [];
  // What each element looked like before the SDK covered it (render.ts).
  private readonly savedFilter = new Map<RenderTarget, string>();
  private cover: Cover = 'none';
  private media: MediaStreamTrack;

  /** @internal */
  constructor(
    readonly sid: string,
    readonly kind: TrackKind,
    readonly source: TrackSource,
    mediaStreamTrack: MediaStreamTrack,
    private readonly local: boolean,
    private readonly host?: TrackHost,
  ) {
    this.media = mediaStreamTrack;
  }

  get mediaStreamTrack(): MediaStreamTrack {
    return this.media;
  }

  get attachedElements(): readonly HTMLMediaElement[] {
    return this.elements.slice();
  }

  attach(): HTMLMediaElement;
  attach<T extends HTMLMediaElement>(element: T): T;
  attach(element?: HTMLMediaElement): HTMLMediaElement {
    const el = element ?? createTarget(this.kind === 'audio' ? 'audio' : 'video');
    if (this.elements.includes(el)) return el;
    const previous = renderedBy.get(el)?.[this.kind];
    if (previous && previous !== this) previous.detach(el);
    try {
      bindMedia(el, this.media, this.local);
      this.elements.push(el);
      this.own(el);
      this.paint(el);
      this.notify('elementAttached', el);
      this.play(el);
    } catch {
      // attach never throws (api.ts).
    }
    return el;
  }

  detach(element?: HTMLMediaElement): HTMLMediaElement[] {
    const targets = element ? this.elements.filter((e) => e === element) : this.elements.slice();
    for (const el of targets) {
      try {
        this.unpaint(el);
        unbindMedia(el, this.media);
      } catch {
        // detach never throws (api.ts).
      }
      const i = this.elements.indexOf(el);
      if (i >= 0) this.elements.splice(i, 1);
      this.disown(el);
      this.notify('elementDetached', el);
    }
    return targets;
  }

  /** @internal Blur, black out or uncover every attached element (and elements attached later). */
  _setCover(cover: Cover): void {
    if (this.cover === cover) return;
    this.cover = cover;
    for (const el of this.elements) this.paint(el);
  }

  /** @internal */
  get _cover(): Cover {
    return this.cover;
  }

  /**
   * @internal Hand the attached elements to the track that replaces this one
   * after a rejoin (same media, new sid), so a self-view keeps rendering.
   */
  _releaseElements(): HTMLMediaElement[] {
    const els = this.elements.splice(0);
    for (const el of els) {
      this.unpaint(el);
      this.disown(el);
    }
    return els;
  }

  /** @internal Counterpart of {@link _releaseElements}; `srcObject` is already in place. */
  _adoptElements(els: readonly HTMLMediaElement[]): void {
    for (const el of els) {
      if (this.elements.includes(el)) continue;
      // Attached to another track since it was released: that one has it.
      const holder = renderedBy.get(el)?.[this.kind];
      if (holder && holder !== this) continue;
      this.elements.push(el);
      this.own(el);
      this.paint(el);
    }
  }

  /**
   * @internal Capture was restarted: render the new browser track in every
   * attached element, in place of the old one.
   */
  _replaceMedia(next: MediaStreamTrack): void {
    const old = this.media;
    if (old === next) return;
    this.media = next;
    for (const el of this.elements) {
      try {
        swapMedia(el, old, next);
        // Safari pauses an element whose only track ended.
        this.play(el);
      } catch {
        // Rendering is best effort; the track itself was replaced.
      }
    }
  }

  /** Start playback and report a refusal. Autoplay may be blocked until a user gesture. */
  private play(el: HTMLMediaElement): void {
    startPlayback(el, (e: unknown) => {
      if (!this.elements.includes(el)) return;
      try {
        this.host?.playbackBlocked(this, el, e);
      } catch {
        // A reporting failure must not surface as an unhandled rejection.
      }
    });
  }

  private notify(what: 'elementAttached' | 'elementDetached', el: HTMLMediaElement): void {
    try {
      this.host?.[what](this, el);
    } catch {
      // attach and detach never throw (api.ts).
    }
  }

  private own(el: HTMLMediaElement): void {
    const byKind = renderedBy.get(el) ?? {};
    byKind[this.kind] = this;
    renderedBy.set(el, byKind);
  }

  private disown(el: HTMLMediaElement): void {
    const byKind = renderedBy.get(el);
    if (byKind?.[this.kind] === this) delete byKind[this.kind];
  }

  /** Show the current cover on `el`. */
  private paint(el: HTMLMediaElement): void {
    paint(el, this.cover, this.savedFilter);
  }

  private unpaint(el: HTMLMediaElement): void {
    unpaint(el, this.savedFilter);
  }
}

/** Common state of local and remote publications (public `TrackPublication`). */
export abstract class TrackPublicationImpl {
  /** @internal */
  _muted = false;
  /** @internal */
  _moderation: TrackModerationState = 'off';
  /** @internal Action in force while flagged. */
  _moderationAction: ModerationAction | undefined;
  /** @internal Simulcast layers, lowest first; `undefined` for a single encoding. */
  _layers: readonly TrackLayer[] | undefined;
  /**
   * @internal Fail mode a `trackModerationStatus` gave for this track while it
   * is `unavailable`; `undefined` when the room's applies.
   */
  _failMode: ModerationFailMode | undefined;
  /** @internal The reason that came with `_failMode`, when the server gave one. */
  _failReason: string | undefined;
  /** @internal Set exactly while `_moderation` is `paused`. */
  _moderationPause: ModerationPause | undefined;

  /** @internal */
  protected constructor(
    readonly sid: string,
    readonly kind: TrackKind,
    readonly source: TrackSource,
  ) {}

  get muted(): boolean {
    return this._muted;
  }

  get moderation(): TrackModerationState {
    return this._moderation;
  }

  get moderationPause(): ModerationPause | undefined {
    return this._moderationPause;
  }

  get layers(): readonly TrackLayer[] | undefined {
    return this._layers;
  }

  abstract readonly track: TrackImpl | undefined;

  /**
   * @internal What belongs over the track's elements (protocol section 4.8):
   * a blur while flagged with action `blur`; a placeholder while the server
   * withholds the track, which it does for a flag with action `block` and for
   * a track that is not analysed under fail mode `closed`.
   */
  _wantedCover(roomFailMode: ModerationFailMode): Cover {
    if (this.kind !== 'video') return 'none';
    if (this._moderation === 'flagged') {
      return this._moderationAction === 'blur' ? 'blur' : this._moderationAction === 'block' ? 'placeholder' : 'none';
    }
    if (this._moderation === 'unavailable') return (this._failMode ?? roomFailMode) === 'closed' ? 'placeholder' : 'none';
    // `paused`: nothing to conceal; with fail mode `closed` the server
    // withholds the video itself (section 4.8).
    return 'none';
  }
}

/** A track published by the local participant (public `LocalTrackPublication`). */
export class LocalTrackPublicationImpl extends TrackPublicationImpl {
  /** @internal */
  _mutedByServer = false;
  /** @internal */
  _mutedByPublisher = false;

  /** @internal */
  constructor(
    sid: string,
    kind: TrackKind,
    source: TrackSource,
    readonly track: TrackImpl,
  ) {
    super(sid, kind, source);
  }

  get mutedByServer(): boolean {
    return this._mutedByServer;
  }

  get mutedByPublisher(): boolean {
    return this._mutedByPublisher;
  }
}

/** What a remote publication needs from the room. */
export interface SubscriptionHost {
  subscribe(publication: RemoteTrackPublicationImpl): Promise<TrackImpl>;
  unsubscribe(publication: RemoteTrackPublicationImpl): Promise<void>;
  /** The wanted quality of `publication` changed. */
  qualityChanged(publication: RemoteTrackPublicationImpl): void;
  /** The priority of `publication` changed. */
  priorityChanged(publication: RemoteTrackPublicationImpl): void;
}

/** A track published by a remote participant (public `RemoteTrackPublication`). */
export class RemoteTrackPublicationImpl extends TrackPublicationImpl {
  /** @internal */
  _track: TrackImpl | undefined;
  /** @internal */
  _subscribed = false;
  /** @internal Set when the publication went away; calls on it then fail. */
  _gone: PurpleumeErrorImpl | undefined;
  /** @internal The server is not sending the track (downlink too small). */
  _paused = false;
  /** @internal What the application asked for. */
  _quality: VideoQuality = 'auto';
  /** @internal What the application asked for. */
  _priority = 0;
  /** @internal Adaptive stream: an element is on screen. `undefined` when it has no say. */
  _autoVisible: boolean | undefined;
  /** @internal Adaptive stream: quality the rendered size calls for. */
  _autoQuality: VideoQuality | undefined;

  /** @internal */
  constructor(
    sid: string,
    kind: TrackKind,
    source: TrackSource,
    private readonly host: SubscriptionHost,
  ) {
    super(sid, kind, source);
  }

  get subscribed(): boolean {
    return this._subscribed;
  }

  get track(): TrackImpl | undefined {
    return this._track;
  }

  get paused(): boolean {
    return this._paused;
  }

  get quality(): VideoQuality {
    return this._quality;
  }

  get priority(): number {
    return this._priority;
  }

  subscribe(): Promise<TrackImpl> {
    return this.host.subscribe(this);
  }

  unsubscribe(): Promise<void> {
    return this.host.unsubscribe(this);
  }

  setQuality(quality: VideoQuality): void {
    const next = toQuality(quality);
    if (next === this._quality) return;
    this._quality = next;
    try {
      this.host.qualityChanged(this);
    } catch {
      // setQuality never throws (api.ts).
    }
  }

  setPriority(priority: number): void {
    const next = typeof priority === 'number' && Number.isFinite(priority) ? priority : 0;
    if (next === this._priority) return;
    this._priority = next;
    try {
      this.host.priorityChanged(this);
    } catch {
      // setPriority never throws (api.ts).
    }
  }
}
