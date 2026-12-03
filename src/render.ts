/**
 * Rendering a track into what the application shows it in: in a browser, an
 * `<audio>` or `<video>` element.
 *
 * This file is the browser implementation. A build for another runtime (the
 * React Native SDK, docs/internal/plans/react-native-sdk.md) replaces this
 * module as a whole with its own file exporting the same names, where a
 * target is that runtime's view. `track.ts` keeps the list of targets and the
 * cover; this module only touches the targets themselves.
 */

import { isPlaybackBlocked } from './quirks.js';

/** What a track is rendered into. */
export type RenderTarget = HTMLMediaElement;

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

/** A new element for a track of `kind`. */
export function createTarget(kind: 'audio' | 'video'): RenderTarget {
  return document.createElement(kind);
}

/** Render `media` in `el` (replacing a previous track of the same kind); throws on a broken element. */
export function bindMedia(el: RenderTarget, media: MediaStreamTrack, local: boolean): void {
  el.autoplay = true;
  // iOS Safari goes fullscreen for video without playsinline. The
  // attribute as well as the property: older iOS only reads the attribute.
  (el as Partial<HTMLVideoElement>).playsInline = true;
  el.setAttribute?.('playsinline', '');
  // A self-view must not play the local microphone back, and a muted
  // video is what every autoplay policy lets start without a gesture.
  if (local) el.muted = true;
  // Reuse the element's stream so audio and video of one participant can
  // share a single <video>; replace a previous track of the same kind.
  const current = el.srcObject;
  if (typeof MediaStream !== 'undefined' && current instanceof MediaStream) {
    for (const t of current.getTracks()) {
      if (t.kind === media.kind && t !== media) current.removeTrack(t);
    }
    if (!current.getTracks().includes(media)) current.addTrack(media);
  } else {
    el.srcObject = new MediaStream([media]);
  }
}

/** Stop rendering `media` in `el`; throws on a broken element. */
export function unbindMedia(el: RenderTarget, media: MediaStreamTrack): void {
  const stream = el.srcObject;
  if (typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
    stream.removeTrack(media);
    if (stream.getTracks().length === 0) el.srcObject = null;
  } else {
    el.srcObject = null;
  }
}

/** Render `next` in `el` in place of `old`; throws on a broken element. */
export function swapMedia(el: RenderTarget, old: MediaStreamTrack, next: MediaStreamTrack): void {
  const stream = el.srcObject;
  if (typeof MediaStream !== 'undefined' && stream instanceof MediaStream) {
    stream.removeTrack(old);
    stream.addTrack(next);
  } else {
    el.srcObject = new MediaStream([next]);
  }
}

/**
 * Start playback. Calls `blocked` when the autoplay policy refused it (until
 * a user gesture); never throws.
 */
export function startPlayback(el: RenderTarget, blocked: (error: unknown) => void): void {
  let playing: Promise<void> | undefined;
  try {
    playing = el.play?.();
  } catch (e) {
    playing = Promise.reject(e);
  }
  if (!playing || typeof playing.catch !== 'function') return;
  playing.catch((e: unknown) => {
    if (isPlaybackBlocked(e)) blocked(e);
  });
}

/**
 * Give `el` the filter of `cover`, remembering in `saved` (one map per track)
 * what the page had set.
 */
export function paint(el: RenderTarget, cover: Cover, saved: Map<RenderTarget, string>): void {
  if (cover === 'none') {
    unpaint(el, saved);
    return;
  }
  if (!el.style) return;
  const ours = el.style.filter === BLUR_FILTER || el.style.filter === PLACEHOLDER_FILTER;
  if (!saved.has(el)) saved.set(el, el.style.filter ?? '');
  // A filter the page set while the element was covered is the page's: leave it.
  else if (!ours) return;
  el.style.filter = FILTERS[cover];
}

/** Take the SDK's filter off `el` again. */
export function unpaint(el: RenderTarget, saved: Map<RenderTarget, string>): void {
  const before = saved.get(el);
  if (before === undefined) return;
  saved.delete(el);
  // Leave a filter the page set in the meantime alone.
  if (el.style && (el.style.filter === BLUR_FILTER || el.style.filter === PLACEHOLDER_FILTER)) el.style.filter = before;
}
