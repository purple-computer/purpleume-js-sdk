/**
 * Simulcast for camera publications (protocol section 4.10).
 *
 * How many layers a camera is sent as, their rids, their sizes and their
 * bitrates are fixed by the protocol document so that a track looks the same
 * whichever SDK published it. Everything here is that rule and nothing else;
 * the Android and iOS SDKs implement the same functions.
 */
import type { TrackLayer, VideoQuality } from './api.js';

/** Rid of a simulcast layer: quarter, half and full resolution. */
export type Rid = 'q' | 'h' | 'f';

/** Shorter side (pixels) from which a camera is sent as two layers (`h`, `f`). */
export const TWO_LAYERS_MIN_SIDE = 270;
/** Shorter side (pixels) from which a camera is sent as three layers (`q`, `h`, `f`). */
export const THREE_LAYERS_MIN_SIDE = 540;

/** Frame rate cap of the lowest simulcast layer (`q` of three, `h` of two). */
export const LOWEST_LAYER_MAX_FRAMERATE = 15;

/** One layer of a plan: its rid and what the capture is divided by. */
interface PlannedLayer {
  rid: Rid;
  scale: number;
}

const THREE: readonly PlannedLayer[] = [
  { rid: 'q', scale: 4 },
  { rid: 'h', scale: 2 },
  { rid: 'f', scale: 1 },
];
const TWO: readonly PlannedLayer[] = [
  { rid: 'h', scale: 2 },
  { rid: 'f', scale: 1 },
];

/**
 * Number of encodings for a camera whose capture is `width` x `height`:
 * 1 below 270 pixels on the shorter side, 2 below 540, 3 from there on. A
 * size that is not known (0) gets 3.
 */
export function layerCount(width: number, height: number): 1 | 2 | 3 {
  const side = Math.min(width, height);
  if (!(side > 0)) return 3;
  if (side < TWO_LAYERS_MIN_SIDE) return 1;
  return side < THREE_LAYERS_MIN_SIDE ? 2 : 3;
}

/**
 * Split a total send bitrate over `count` layers, lowest first: 1 : 3 : 11
 * for three, 1 : 3 for two. The parts always add up to exactly `total`,
 * because the server's `maxCameraBitrate` applies to the sum.
 */
export function splitBitrate(total: number, count: 1 | 2 | 3 = 3): number[] {
  const sum = Math.max(count, Math.floor(total));
  if (count === 1) return [sum];
  if (count === 2) {
    const h = Math.max(1, Math.floor(sum / 4));
    return [h, sum - h];
  }
  const q = Math.max(1, Math.floor(sum / 15));
  const h = Math.max(1, Math.floor((sum * 3) / 15));
  return [q, h, sum - q - h];
}

/** Round down to an even number of pixels, at least 2. */
function even(n: number): number {
  return Math.max(2, Math.floor(n / 2) * 2);
}

/** How a camera is sent as simulcast: what to hand the browser, and what to announce. */
export interface SimulcastPlan {
  /** `sendEncodings` for `addTransceiver`, lowest resolution first. */
  encodings: RTCRtpEncodingParameters[];
  /** `publications[].layers`: the intended size of each layer, or the rid alone when the capture size is unknown. */
  layers: TrackLayer[];
}

/**
 * The simulcast layout of a camera whose capture is `width` x `height`
 * (0 when unknown) and whose layers together may use `total` bits per
 * second. `undefined` when the capture is too small for more than one
 * encoding.
 */
export function simulcastPlan(width: number, height: number, total: number): SimulcastPlan | undefined {
  const count = layerCount(width, height);
  if (count === 1) return undefined;
  const planned = count === 2 ? TWO : THREE;
  const bitrates = splitBitrate(total, count);
  const known = width > 0 && height > 0;
  const encodings = planned.map((layer, i) => {
    const encoding: RTCRtpEncodingParameters = { rid: layer.rid, maxBitrate: bitrates[i] ?? 0 };
    // The full layer carries no scale at all, as in the protocol's example.
    if (layer.scale !== 1) encoding.scaleResolutionDownBy = layer.scale;
    // The lowest layer runs at 15 fps: it is the one small viewers and
    // moderation sampling use, and half the frames halve its encoder cost.
    if (i === 0) encoding.maxFramerate = LOWEST_LAYER_MAX_FRAMERATE;
    return encoding;
  });
  const layers = planned.map((layer): TrackLayer =>
    // Intended sizes, not measured ones: capture size over the scale, rounded down to even.
    known ? { rid: layer.rid, width: even(width / layer.scale), height: even(height / layer.scale) } : { rid: layer.rid },
  );
  return { encodings, layers };
}

/** Layers from the wire (`Track.layers`): unknown rids and malformed entries are dropped. */
export function parseLayers(raw: unknown): TrackLayer[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: TrackLayer[] = [];
  for (const item of raw as unknown[]) {
    const l = item as { rid?: unknown; width?: unknown; height?: unknown } | null;
    if (!l || (l.rid !== 'q' && l.rid !== 'h' && l.rid !== 'f')) continue;
    const size = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    out.push({ rid: l.rid, ...(size(l.width) ? { width: l.width } : {}), ...(size(l.height) ? { height: l.height } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

/** Normalise a quality value; anything unknown is `auto`, as on the server. */
export function toQuality(raw: unknown): VideoQuality {
  return raw === 'low' || raw === 'medium' || raw === 'high' ? raw : 'auto';
}

const RANK: Record<VideoQuality, number> = { low: 0, medium: 1, high: 2, auto: 2 };

/** The lower of two qualities. `high` and `auto` select the same layer; the first argument wins a tie. */
export function lowerQuality(a: VideoQuality, b: VideoQuality): VideoQuality {
  return RANK[b] < RANK[a] ? b : a;
}
