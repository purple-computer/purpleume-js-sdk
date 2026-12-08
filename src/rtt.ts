/**
 * Standalone helpers: region list and HTTP round-trip measurement.
 *
 * This module must not import anything from the room implementation: the
 * public website loads only these two functions, from a self-contained
 * `dist/rtt.js`.
 *
 * Nothing here assumes the page shares an origin with the API or with a
 * region: requests are plain CORS GETs without credentials or custom
 * headers (no preflight), and both endpoints answer
 * `Access-Control-Allow-Origin: *`. The ping endpoint also sends
 * `Timing-Allow-Origin: *` and exposes `Server-Timing`, which is what makes
 * the precise measurement possible across origins.
 */
import type { EdgeInfo, ListRegionsOptions, MeasureRttOptions, RegionCore, RegionId, RegionInfo, RttResult } from './api.js';
import { err, PurpleumeErrorImpl } from './errors.js';

export const DEFAULT_API_URL = 'https://api.purpleume.com';
const LIST_TIMEOUT_MS = 10_000;
const REGION = /^([a-z]{3}[0-9]?|global)$/;

const round2 = (n: number): number => Math.round(n * 100) / 100;

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function quantile(sorted: readonly number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return a + (b - a) * (pos - lo);
}

/**
 * Median, minimum and jitter (interquartile range) of a set of samples.
 * The median resists the occasional slow sample; the minimum is the best
 * estimate of the path itself.
 */
export function summarizeRtt(samples: readonly number[]): { rttMs: number; minMs: number; jitterMs: number } {
  if (samples.length === 0) return { rttMs: 0, minMs: 0, jitterMs: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    rttMs: round2(quantile(sorted, 0.5)),
    minMs: round2(sorted[0] ?? 0),
    jitterMs: round2(quantile(sorted, 0.75) - quantile(sorted, 0.25)),
  };
}

/**
 * Metrics of a `Server-Timing` header that are not time spent on the request.
 * `load` carries the node's load in percent (`load;dur=37`).
 */
const NOT_TIME = new Set(['load']);

function metricName(metric: string): string {
  return (metric.split(';')[0] ?? '').trim().toLowerCase();
}

/** Sum of the `dur` values of a `Server-Timing` header (`app;dur=0.4, db;dur=1`), without `load`. */
export function parseServerTiming(header: string | null | undefined): number {
  if (!header) return 0;
  let total = 0;
  for (const metric of header.split(',')) {
    if (NOT_TIME.has(metricName(metric))) continue;
    const m = /;\s*dur\s*=\s*"?([0-9]*\.?[0-9]+)"?/i.exec(metric);
    if (m && m[1] !== undefined) total += Number(m[1]);
  }
  return Number.isFinite(total) ? total : 0;
}

/** The node load in percent (0–100) from `Server-Timing: load;dur=<n>`, or `undefined`. */
export function parseServerLoad(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  for (const metric of header.split(',')) {
    if (metricName(metric) !== 'load') continue;
    const m = /;\s*dur\s*=\s*"?([0-9]*\.?[0-9]+)"?/i.exec(metric);
    if (m && m[1] !== undefined) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return Math.min(100, Math.max(0, n));
    }
  }
  return undefined;
}

/** Run `fetch` with a timeout and an optional outer abort signal. */
async function timedFetch(url: string, timeoutMs: number, outer: AbortSignal | undefined): Promise<Response> {
  if (typeof fetch !== 'function') throw err('unsupported_browser', 'fetch is not available');
  if (outer?.aborted) throw err('aborted', 'the request was aborted');
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = (): void => ctrl.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fetch(url, { method: 'GET', cache: 'no-store', credentials: 'omit', mode: 'cors', signal: ctrl.signal });
  } catch (e) {
    if (outer?.aborted) throw err('aborted', 'the request was aborted', { cause: e });
    if (timedOut) throw err('timeout', `no response within ${timeoutMs} ms`, { cause: e });
    throw err('connection_failed', 'the request failed', { cause: e });
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

function toRegion(raw: unknown): RegionInfo | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r['id'] !== 'string' || typeof r['pingUrl'] !== 'string') return undefined;
  const mod = (r['moderation'] ?? {}) as Record<string, unknown>;
  const mode = mod['mode'] === 'local' || mod['mode'] === 'remote' ? mod['mode'] : 'none';
  const status = r['status'];
  const rtcUrl = r['rtcUrl'];
  return {
    id: r['id'],
    name: typeof r['name'] === 'string' ? r['name'] : r['id'],
    // An unknown status is safest read as "cannot be used".
    status: status === 'available' || status === 'degraded' || status === 'planned' ? status : 'unavailable',
    pingUrl: r['pingUrl'],
    ...(typeof rtcUrl === 'string' && rtcUrl !== '' ? { rtcUrl } : {}),
    edges: Array.isArray(r['edges']) ? r['edges'].map(toEdge).filter((e): e is EdgeInfo => e !== undefined) : [],
    // Older servers list no cores.
    cores: Array.isArray(r['cores']) ? r['cores'].map(toCore).filter((c): c is RegionCore => c !== undefined) : [],
    moderation: typeof mod['processedIn'] === 'string' ? { mode, processedIn: mod['processedIn'] } : { mode },
  };
}

function toEdge(raw: unknown): EdgeInfo | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const e = raw as Record<string, unknown>;
  const { id, rtcUrl, pingUrl } = e;
  if (typeof id !== 'string' || id === '' || typeof rtcUrl !== 'string' || rtcUrl === '' || typeof pingUrl !== 'string' || pingUrl === '') {
    return undefined;
  }
  // The server lists available edges only; anything else it may add later is not usable.
  if (e['status'] !== undefined && e['status'] !== 'available') return undefined;
  const pop = e['pop'];
  return { id, name: typeof e['name'] === 'string' ? e['name'] : id, rtcUrl, pingUrl, ...(typeof pop === 'string' && pop !== '' ? { pop } : {}) };
}

function toCore(raw: unknown): RegionCore | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  const { id, rtcUrl, pingUrl, status } = c;
  if (typeof id !== 'string' || id === '' || typeof rtcUrl !== 'string' || rtcUrl === '' || typeof pingUrl !== 'string' || pingUrl === '') {
    return undefined;
  }
  return {
    id,
    name: typeof c['name'] === 'string' ? c['name'] : id,
    // As for edges, no status means available; as for regions, an unknown one means "cannot be used".
    status: status === undefined || status === 'available' ? 'available' : status === 'degraded' || status === 'planned' ? status : 'unavailable',
    rtcUrl,
    pingUrl,
  };
}

/** List purpleUMe regions (`GET {apiUrl}/v1/regions`). Needs no token or API key. */
export async function listRegions(options: ListRegionsOptions = {}): Promise<RegionInfo[]> {
  const base = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const res = await timedFetch(`${base}/v1/regions`, LIST_TIMEOUT_MS, options.signal);
  if (res.status === 429) {
    const after = Number(res.headers.get('Retry-After'));
    throw err('rate_limited', 'too many requests', Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {});
  }
  if (!res.ok) throw err('connection_failed', `the region list could not be loaded (HTTP ${res.status})`);
  let body: unknown;
  try {
    body = await res.json();
  } catch (e) {
    if (options.signal?.aborted) throw err('aborted', 'the request was aborted', { cause: e });
    throw err('connection_failed', 'the region list is not valid JSON', { cause: e });
  }
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw err('connection_failed', 'the region list has an unexpected shape');
  return data.map(toRegion).filter((r): r is RegionInfo => r !== undefined);
}

interface TimingEntry {
  requestStart?: number;
  responseStart?: number;
  serverTiming?: readonly { name?: string; duration?: number }[];
}

function timingEntry(url: string): TimingEntry | undefined {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByName !== 'function') return undefined;
  try {
    const list = performance.getEntriesByName(url);
    return list[list.length - 1] as TimingEntry | undefined;
  } catch {
    return undefined;
  }
}

function withNonce(pingUrl: string, n: number): string {
  // A unique URL per request: it defeats caches and lets the Resource Timing
  // entry be found by name.
  const nonce = `${Date.now().toString(36)}${n}${Math.random().toString(36).slice(2, 8)}`;
  return `${pingUrl}${pingUrl.includes('?') ? '&' : '?'}_=${nonce}`;
}

interface Ping {
  ms: number;
  load: number | undefined;
}

/** One timed round trip, in ms, with the server's own processing time removed, and the load it reported. */
async function pingOnce(pingUrl: string, n: number, timeoutMs: number, signal: AbortSignal | undefined): Promise<Ping> {
  const url = withNonce(pingUrl, n);
  const t0 = now();
  const res = await timedFetch(url, timeoutMs, signal);
  const wall = now() - t0;
  if (!res.ok) throw err('connection_failed', `ping failed (HTTP ${res.status})`);
  // Drain the body so the connection goes back to the keep-alive pool.
  try {
    await res.arrayBuffer();
  } catch {
    // A 204 has no body; nothing to drain.
  }

  let entry = timingEntry(url);
  if (!entry && typeof performance !== 'undefined' && typeof performance.getEntriesByName === 'function') {
    // Browsers queue the entry when the body completes, which can be a task later.
    await new Promise((resolve) => setTimeout(resolve, 0));
    entry = timingEntry(url);
  }
  const header = res.headers.get('Server-Timing');
  const headerMs = parseServerTiming(header);
  const timings = entry?.serverTiming ?? [];
  let load = parseServerLoad(header);
  if (load === undefined) {
    const t = timings.find((x) => (x.name ?? '').toLowerCase() === 'load');
    if (t && typeof t.duration === 'number' && Number.isFinite(t.duration)) load = Math.min(100, Math.max(0, t.duration));
  }
  const req = entry?.requestStart ?? 0;
  const resp = entry?.responseStart ?? 0;
  // The page may be on any origin. The ping endpoint sends Timing-Allow-Origin: *, so the
  // entry is normally filled in; where it is zeroed all the same (a proxy stripped the
  // header, an old browser), fall back to wall-clock time.
  if (entry && req > 0 && resp >= req) {
    const fromEntry = timings.reduce(
      (sum, t) => sum + (typeof t.duration === 'number' && !NOT_TIME.has((t.name ?? '').toLowerCase()) ? t.duration : 0),
      0,
    );
    return { ms: Math.max(0, resp - req - (fromEntry > 0 ? fromEntry : headerMs)), load };
  }
  return { ms: Math.max(0, wall - headerMs), load };
}

/**
 * Measure round-trip time to a region over HTTP: one warm-up request that
 * pays for DNS, TCP and TLS, then `samples` requests on the kept-alive
 * connection.
 */
export async function measureRtt(target: RegionId | { pingUrl: string }, options: MeasureRttOptions = {}): Promise<RttResult> {
  const { result } = await measure(target, options);
  return result;
}

/**
 * {@link measureRtt} plus the load the node last reported (`Server-Timing:
 * load;dur=<percent>`), for choosing between a region's home and its edges.
 * Internal: not part of the public contract.
 */
export async function measureRttWithLoad(
  target: { pingUrl: string },
  options: MeasureRttOptions = {},
): Promise<RttResult & { loadPct?: number }> {
  const { result, load } = await measure(target, options);
  return load !== undefined ? { ...result, loadPct: load } : result;
}

async function measure(
  target: RegionId | { pingUrl: string },
  options: MeasureRttOptions,
): Promise<{ result: RttResult; load: number | undefined }> {
  const wanted = Math.min(50, Math.max(1, Math.floor(options.samples ?? 5) || 1));
  const timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : 3000;
  const signal = options.signal;
  if (signal?.aborted) throw err('aborted', 'the measurement was aborted');

  let pingUrl: string;
  let region: RegionId | undefined;
  if (typeof target === 'string') {
    if (!REGION.test(target)) throw err('region_unknown', `"${target}" is not a region id`);
    const regions = await listRegions(options.apiUrl !== undefined ? { apiUrl: options.apiUrl, ...(signal ? { signal } : {}) } : signal ? { signal } : {});
    const found = regions.find((r) => r.id === target);
    if (!found) throw err('region_unknown', `region "${target}" does not exist`);
    pingUrl = found.pingUrl;
    region = found.id;
  } else if (target !== null && typeof target === 'object' && typeof target.pingUrl === 'string' && target.pingUrl !== '') {
    pingUrl = target.pingUrl;
  } else {
    throw err('invalid_request', 'measureRtt needs a region id or { pingUrl }');
  }

  let failure: PurpleumeErrorImpl | undefined;
  let allTimeouts = true;
  const note = (e: unknown): void => {
    const pe = e instanceof PurpleumeErrorImpl ? e : err('connection_failed', 'ping failed', { cause: e });
    if (pe.code === 'aborted') throw pe;
    if (pe.code !== 'timeout') allTimeouts = false;
    failure = pe;
  };

  let warm = true;
  let load: number | undefined;
  try {
    load = (await pingOnce(pingUrl, 0, timeoutMs, signal)).load ?? load;
  } catch (e) {
    note(e);
    warm = false;
  }
  const samples: number[] = [];
  for (let i = 1; i <= wanted; i++) {
    try {
      const p = await pingOnce(pingUrl, i, timeoutMs, signal);
      if (p.load !== undefined) load = p.load;
      samples.push(round2(p.ms));
    } catch (e) {
      note(e);
      // Unreachable from the start: do not make the caller sit through every timeout.
      if (!warm && samples.length === 0) break;
    }
  }
  if (samples.length === 0) {
    const cause = failure as PurpleumeErrorImpl | undefined;
    if (cause && allTimeouts) throw err('timeout', 'no ping was answered in time', { cause });
    throw err('connection_failed', 'no ping succeeded', { cause });
  }
  const summary = summarizeRtt(samples);
  return { result: region !== undefined ? { region, ...summary, samples } : { ...summary, samples }, load };
}
