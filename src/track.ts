import type {
  ModerationAction,
  ModerationFailMode,
  TrackKind,
  TrackLayer,
  TrackModerationState,
  TrackSource,
  VideoQuality,
} from './api.js';
import type { PurpleumeErrorImpl } from './errors.js';
import { isPlaybackBlocked } from './quirks.js';
import { toQuality } from './simulcast.js';

/** CSS filter the SDK puts on elements of a track flagged with action `blur`. */
export const BLUR_FILTER = 'blur(24px)';
/**
 * CSS filter that turns an element into a black placeholder: for a track the
 * server withholds (flagged with action `block`, or not analysed while the
 * fail mode is `closed`). Without it the element would keep showing the last
 * frame that arrived.
 */
export const PLACEHOLDER_FILTER = 'brightness(0)';

/** What the SDK puts over the elements of a track. */
export type Cover = 'none' | 'blur' | 'placeholder';

const FILTERS: Record<Exclude<Cover, 'none'>, string> = { blur: BLUR_FILTER, placeholder: PLACEHOLDER_FILTER };

/** What a track tells the room about its elements. */
export interface TrackHost {
  elementAttached(track: TrackImpl, element: HTMLMediaElement): void;
  elementDetached(track: TrackImpl, element: HTMLMediaElement): void;
  /** `element.play()` was refused (autoplay policy). */
  playbackBlocked(track: TrackImpl, element: HTMLMediaElement, error: unknown): void;
}

/** A playable track (public `Track`). */
export class TrackImpl {
  private readonly elements: HTMLMediaElement[] = [];
  // The inline filter each element had before the SDK covered it.
  private readonly savedFilter = new Map<HTMLMediaElement, string>();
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
    const el = element ?? document.createElement(this.kind === 'audio' ? 'audio' : 'video');
    if (this.elements.includes(el)) return el;
    try {
      el.autoplay = true;
      // iOS Safari goes fullscreen for video without playsinline. The
      // attribute as well as the property: older iOS only reads the attribute.
      (el as Partial<HTMLVideoElement>).playsInline = true;
      el.setAttribute?.('playsinline', '');
      // A self-view must not play the local microphone back, and a muted
      // video is what every autoplay policy lets start without a gesture.
      if (this.local) el.muted = true;
      // Reuse the element's stream so audio and video of one participant can
      // share a single <video>; replace a previous track of the same kind.
      const current = el.srcObject;
      if (typeof MediaStream !== 'undefined' && current instanceof MediaStream) {
        for (const t of current.getTracks()) {
          if (t.kind === this.media.kind && t !== this.media) current.removeTrack(t);
        }
        if (!current.getTracks().includes(this.media)) current.addTrack(this.media);
      } else {
        el.srcObject = new MediaStream([this.media]);
      }
      this.elements.push(el);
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
        const stream = el.srcObject;
        if (typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
          stream.removeTrack(this.media);
          if (stream.getTracks().length === 0) el.srcObject = null;
        } else {
          el.srcObject = null;
        }
      } catch {
        // detach never throws (api.ts).
      }
      const i = this.elements.indexOf(el);
      if (i >= 0) this.elements.splice(i, 1);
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
    for (const el of els) this.unpaint(el);
    return els;
  }

  /** @internal Counterpart of {@link _releaseElements}; `srcObject` is already in place. */
  _adoptElements(els: readonly HTMLMediaElement[]): void {
    for (const el of els) {
      if (this.elements.includes(el)) continue;
      this.elements.push(el);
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
        const stream = el.srcObject;
        if (typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
          stream.removeTrack(old);
          stream.addTrack(next);
        } else {
          el.srcObject = new MediaStream([next]);
        }
        // Safari pauses an element whose only track ended.
        this.play(el);
      } catch {
        // Rendering is best effort; the track itself was replaced.
      }
    }
  }

  /** Start playback and report a refusal. Autoplay may be blocked until a user gesture. */
  private play(el: HTMLMediaElement): void {
    let playing: Promise<void> | undefined;
    try {
      playing = el.play?.();
    } catch (e) {
      playing = Promise.reject(e);
    }
    if (!playing || typeof playing.catch !== 'function') return;
    playing.catch((e: unknown) => {
      if (!this.elements.includes(el) || !isPlaybackBlocked(e)) return;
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

  /** Give `el` the filter of the current cover, remembering what the page had set. */
  private paint(el: HTMLMediaElement): void {
    if (this.cover === 'none') {
      this.unpaint(el);
      return;
    }
    if (!el.style) return;
    const ours = el.style.filter === BLUR_FILTER || el.style.filter === PLACEHOLDER_FILTER;
    if (!this.savedFilter.has(el)) this.savedFilter.set(el, el.style.filter ?? '');
    // A filter the page set while the element was covered is the page's: leave it.
    else if (!ours) return;
    el.style.filter = FILTERS[this.cover];
  }

  private unpaint(el: HTMLMediaElement): void {
    const saved = this.savedFilter.get(el);
    if (saved === undefined) return;
    this.savedFilter.delete(el);
    // Leave a filter the page set in the meantime alone.
    if (el.style && (el.style.filter === BLUR_FILTER || el.style.filter === PLACEHOLDER_FILTER)) el.style.filter = saved;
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
    return 'none';
  }
}

/** A track published by the local participant (public `LocalTrackPublication`). */
export class LocalTrackPublicationImpl extends TrackPublicationImpl {
  /** @internal */
  constructor(
    sid: string,
    kind: TrackKind,
    source: TrackSource,
    readonly track: TrackImpl,
  ) {
    super(sid, kind, source);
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
