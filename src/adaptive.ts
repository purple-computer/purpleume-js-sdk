/**
 * Adaptive stream: derive, from the elements a track is rendered into,
 * whether anyone can see it and how large it is shown.
 *
 * This module only observes and decides; the room turns the decisions into
 * subscription order and `subscriptionQuality` messages.
 */
import type { AdaptiveStreamOptions, VideoQuality } from './api.js';

/** What the observed elements of one track call for. */
export interface AdaptiveState {
  /** At least one element is inside the viewport. */
  visible: boolean;
  /** Quality worth receiving for the size it is shown at. */
  quality: VideoQuality;
}

interface Watched<K> {
  key: K;
  /** Unknown until the observer reported once; treated as visible so nothing is held back on a guess. */
  visible: boolean;
  /** Rendered height in CSS pixels; `undefined` until measured. */
  height: number | undefined;
}

const positive = (v: number | undefined, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback);

/** Observes elements grouped by key `K` (a publication) and reports per key. */
export class AdaptiveStream<K> {
  /** True when the browser can observe visibility at all. */
  static supported(): boolean {
    return typeof IntersectionObserver === 'function';
  }

  private readonly lowMax: number;
  private readonly mediumMax: number;
  private readonly ratio: number;
  private readonly pixelRatio: number;
  private readonly debounceMs: number;
  private readonly watched = new Map<Element, Watched<K>>();
  private readonly dirty = new Set<K>();
  private readonly io: IntersectionObserver;
  private readonly ro: ResizeObserver | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  /**
   * @param report - Called (debounced) with the state of a key, or `undefined` once none of its elements is watched any more.
   */
  constructor(
    options: AdaptiveStreamOptions,
    private readonly report: (key: K, state: AdaptiveState | undefined) => void,
  ) {
    this.lowMax = positive(options.lowMaxHeight, 240);
    this.mediumMax = Math.max(positive(options.mediumMaxHeight, 480), this.lowMax);
    this.ratio = Math.min(1, positive(options.visibleRatio, 0.1));
    const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
    this.pixelRatio = positive(options.pixelRatio, positive(dpr, 1));
    this.debounceMs = typeof options.debounceMs === 'number' && options.debounceMs >= 0 ? options.debounceMs : 200;

    // Two thresholds: 0 reports leaving the viewport, `ratio` reports entering far enough.
    this.io = new IntersectionObserver((entries) => this.onIntersection(entries), { threshold: [0, this.ratio] });
    this.ro = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => this.onResize(entries)) : undefined;
  }

  /** Start watching `element` on behalf of `key`. */
  observe(key: K, element: Element): void {
    if (this.stopped || this.watched.has(element)) return;
    this.watched.set(element, { key, visible: true, height: undefined });
    this.io.observe(element);
    this.ro?.observe(element);
  }

  /** Stop watching `element`. */
  unobserve(element: Element): void {
    const w = this.watched.get(element);
    if (!w) return;
    this.watched.delete(element);
    this.io.unobserve(element);
    this.ro?.unobserve(element);
    this.touch(w.key);
  }

  /** Stop everything. Nothing is reported afterwards. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.io.disconnect();
    this.ro?.disconnect();
    this.watched.clear();
    this.dirty.clear();
  }

  private onIntersection(entries: readonly IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const w = this.watched.get(entry.target);
      if (!w) continue;
      w.visible = entry.isIntersecting === true && entry.intersectionRatio >= this.ratio;
      const height = entry.boundingClientRect?.height;
      if (typeof height === 'number' && height > 0) w.height = height;
      this.touch(w.key);
    }
  }

  private onResize(entries: readonly ResizeObserverEntry[]): void {
    for (const entry of entries) {
      const w = this.watched.get(entry.target);
      const height = entry.contentRect?.height;
      if (!w || typeof height !== 'number') continue;
      w.height = height;
      this.touch(w.key);
    }
  }

  private touch(key: K): void {
    if (this.stopped) return;
    this.dirty.add(key);
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.debounceMs);
  }

  private flush(): void {
    const keys = [...this.dirty];
    this.dirty.clear();
    for (const key of keys) this.report(key, this.stateOf(key));
  }

  private stateOf(key: K): AdaptiveState | undefined {
    let any = false;
    let visible = false;
    let tallest: number | undefined = 0;
    for (const w of this.watched.values()) {
      if (w.key !== key) continue;
      any = true;
      if (!w.visible) continue;
      visible = true;
      // One visible element of unknown size is enough to ask for everything.
      if (w.height === undefined) tallest = undefined;
      else if (tallest !== undefined) tallest = Math.max(tallest, w.height);
    }
    if (!any) return undefined;
    if (!visible) return { visible: false, quality: 'low' };
    if (tallest === undefined) return { visible: true, quality: 'auto' };
    const physical = tallest * this.pixelRatio;
    return { visible: true, quality: physical <= this.lowMax ? 'low' : physical <= this.mediumMax ? 'medium' : 'auto' };
  }
}
