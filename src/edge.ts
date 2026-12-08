/**
 * Choosing where to connect inside a region: one of its edge media nodes
 * normally, one of its cores (Fremont, Amsterdam) only as a cover when no
 * edge can be used, and the region's own URL as the last resort. Edges and
 * cores accept the same token and speak the same protocol, so the choice is
 * only about the network path and how busy each node is.
 *
 * Nothing here may hold up a connect for long or make it fail: whatever goes
 * wrong (the region list, a measurement) ends at the region's URL.
 */
import type { ConnectionInfo, MeasureRttOptions, RegionInfo, RttResult } from './api.js';
import { DEFAULT_API_URL, listRegions, measureRttWithLoad } from './rtt.js';
import { rankEdges } from './placement.js';
import { overrideUrl } from './token.js';

/** Where the SDK may connect, best first. */
export interface Endpoint {
  url: string;
  /** `edge`: an edge (normal). `core`: a core directly (cover). `home`: the region's URL (last resort). */
  via: 'home' | 'edge' | 'core';
  edgeId?: string;
  coreId?: string;
  rttMs?: number;
}

export interface ChooseOptions {
  /** URL of the home derived from the token, used when the region list has none. */
  homeUrl: string;
  /**
   * The room (the token's `room` claim). The participants of a room take the
   * same edge of a location; empty or absent: the best scored one.
   */
  room?: string;
  apiUrl?: string;
  /** Total time for the lookup and the measurements. Default 1500 ms. */
  budgetMs?: number;
  /** Signaling URLs to avoid (a draining node). */
  exclude?: readonly string[];
  signal?: AbortSignal;
}

export const DEFAULT_BUDGET_MS = 1500;
const SAMPLES = 3;
/** Score penalty per percent of load. */
const LOAD_WEIGHT_MS = 0.5;
/** A node at or above this load is avoided unless nothing else answers. */
const OVERLOADED_PCT = 90;
const REGIONS_TTL_MS = 30_000;
const DECISION_TTL_MS = 60_000;

/** Seams for tests. */
export const edgeDeps: {
  listRegions: (o: { apiUrl?: string; signal?: AbortSignal }) => Promise<RegionInfo[]>;
  measure: (target: { pingUrl: string }, o: MeasureRttOptions) => Promise<RttResult & { loadPct?: number }>;
  now: () => number;
} = {
  listRegions: (o) => listRegions(o),
  measure: (t, o) => measureRttWithLoad(t, o),
  now: () => Date.now(),
};

const regionsCache = new Map<string, { at: number; regions: RegionInfo[] }>();
/** What was measured, kept per region; the room's order is applied on each call. */
interface Decision {
  edges: Measured[];
  cores: Endpoint[];
  home: Endpoint;
}
const decisions = new Map<string, { at: number; decision: Decision }>();

/** Forget cached region lists and decisions (tests). */
export function resetEdgeCache(): void {
  regionsCache.clear();
  decisions.clear();
}

/** Normalised form of a URL for comparisons, or the input when it does not parse. */
export function sameUrl(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

function norm(u: string): string {
  return wsUrl(u) ?? u;
}

/**
 * A listed signaling URL in the form the SDK connects to (`wss://.../rtc?v=1`),
 * or `undefined` when unusable. With `secureOnly`, a plain `ws://` / `http://`
 * one is unusable too: the join carries the token.
 */
function wsUrl(u: string | undefined, secureOnly = false): string | undefined {
  if (u === undefined || u === '') return undefined;
  try {
    const url = overrideUrl(u);
    return !secureOnly || url.startsWith('wss://') ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the region list fetched from `apiUrl` may only send the SDK to
 * `wss://` nodes: always, unless the list itself came over plain HTTP (a
 * local development server).
 */
function listWantsSecure(apiUrl: string): boolean {
  return !apiUrl.trim().toLowerCase().startsWith('http://');
}

export function connectionInfoOf(e: Endpoint): ConnectionInfo {
  return {
    url: e.url,
    via: e.via,
    ...(e.edgeId !== undefined ? { edgeId: e.edgeId } : {}),
    ...(e.coreId !== undefined ? { coreId: e.coreId } : {}),
    ...(e.rttMs !== undefined ? { rttMs: e.rttMs } : {}),
  };
}

async function regionsFor(apiUrl: string, signal: AbortSignal): Promise<RegionInfo[]> {
  const hit = regionsCache.get(apiUrl);
  if (hit && edgeDeps.now() - hit.at < REGIONS_TTL_MS) return hit.regions;
  const regions = await edgeDeps.listRegions({ apiUrl, signal });
  regionsCache.set(apiUrl, { at: edgeDeps.now(), regions });
  return regions;
}

/** Resolves when `signal` aborts; never rejects. */
function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

interface Candidate {
  endpoint: Endpoint;
  pingUrl: string | undefined;
  pop?: string | undefined;
}

interface Measured {
  endpoint: Endpoint;
  score: number;
  load: number;
  /** Edges: the id and the location, for the room's placement. */
  id: string;
  pop?: string | undefined;
}

/** The endpoints of a decision for `room`, best first, ending with the home. */
function endpointsOf(d: Decision, room: string): Endpoint[] {
  return [...rankEdges(d.edges, room).map((m) => m.endpoint), ...d.cores, d.home];
}

/** A listed core that can take users. */
function coreUsable(status: string): boolean {
  return status === 'available' || status === 'degraded';
}

/**
 * Pick where to connect in `region`. Resolves with the endpoints to try, best
 * first:
 *
 * 1. the edges that answered, by score (RTT plus load; edges at 90 % load or
 *    more only when no other edge answered);
 * 2. the cores that answered, by RTT — a cover, first only when no edge
 *    answered (or the region has none);
 * 3. the region's URL (`rtcUrl`, else `homeUrl`), always, as the last resort.
 *
 * A response without `cores` (an older server) leaves out step 2. Only an
 * abort of `options.signal` interrupts it (the result is then the region's URL).
 */
/**
 * The entry of `region` in the region list. `sjc` is the old name of `global`
 * (a room joined with either is the same room): a list without an `sjc` entry
 * gives the one of `global`.
 */
function findRegion(regions: RegionInfo[], region: string): RegionInfo | undefined {
  return regions.find((r) => r.id === region) ?? (region === 'sjc' ? regions.find((r) => r.id === 'global') : undefined);
}

export async function chooseEndpoint(region: string, options: ChooseOptions): Promise<Endpoint[]> {
  const apiUrl = (options.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const exclude = options.exclude ?? [];
  const room = options.room ?? '';
  const key = `${apiUrl} ${region}`;
  const fallback: Endpoint[] = [{ url: options.homeUrl, via: 'home' }];
  if (options.signal?.aborted) return fallback;

  if (exclude.length === 0) {
    const hit = decisions.get(key);
    if (hit && edgeDeps.now() - hit.at < DECISION_TTL_MS) return endpointsOf(hit.decision, room);
  }

  const budgetMs = options.budgetMs !== undefined && options.budgetMs > 0 ? options.budgetMs : DEFAULT_BUDGET_MS;
  const ctrl = new AbortController();
  const outer = options.signal;
  const onAbort = (): void => ctrl.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), budgetMs);
  const done = whenAborted(ctrl.signal);
  try {
    let regions: RegionInfo[];
    try {
      const got = await Promise.race([regionsFor(apiUrl, ctrl.signal), done.then(() => undefined)]);
      if (!got) return fallback;
      regions = got;
    } catch {
      return fallback;
    }
    const info = findRegion(regions, region);
    if (!info) return fallback;

    // A plain node named by a list fetched over https is left out; a plain
    // URL of the region itself gives way to the one derived from the token.
    const secure = listWantsSecure(apiUrl);
    const home: Endpoint = { url: wsUrl(info.rtcUrl, secure) ?? options.homeUrl, via: 'home' };
    const excluded = (url: string): boolean => exclude.some((x) => sameUrl(x, url));
    const seen = new Set<string>([norm(home.url)]);
    const cores: Candidate[] = [];
    for (const c of info.cores ?? []) {
      const url = wsUrl(c.rtcUrl, secure);
      if (url === undefined || !coreUsable(c.status) || excluded(url) || seen.has(norm(url))) continue;
      seen.add(norm(url));
      cores.push({ endpoint: { url, via: 'core', coreId: c.id }, pingUrl: c.pingUrl });
    }
    const edges: Candidate[] = [];
    for (const e of info.edges) {
      const url = wsUrl(e.rtcUrl, secure);
      if (url === undefined || excluded(url) || seen.has(norm(url))) continue;
      seen.add(norm(url));
      edges.push({ endpoint: { url, via: 'edge', edgeId: e.id }, pingUrl: e.pingUrl, pop: e.pop });
    }
    // Nothing to choose between: no need to measure.
    if (edges.length === 0 && cores.length === 0) return [home];

    // Edges and cores are measured together, so that falling back to a core
    // costs no second round of measurements.
    const candidates = [...edges, ...cores];
    const results: (Measured | undefined)[] = candidates.map(() => undefined);
    const runs = candidates.map(async (c, i) => {
      if (!c.pingUrl) return;
      try {
        const r = await edgeDeps.measure({ pingUrl: c.pingUrl }, { samples: SAMPLES, timeoutMs: budgetMs, signal: ctrl.signal });
        const load = typeof r.loadPct === 'number' && Number.isFinite(r.loadPct) ? r.loadPct : 0;
        results[i] = {
          endpoint: { ...c.endpoint, rttMs: r.rttMs },
          score: r.rttMs + LOAD_WEIGHT_MS * load,
          load,
          id: c.endpoint.edgeId ?? c.endpoint.coreId ?? '',
          pop: c.pop,
        };
      } catch {
        // A failure excludes the candidate.
      }
    });
    await Promise.race([Promise.all(runs), done]);
    if (outer?.aborted) return fallback;
    ctrl.abort();

    const ok = results.filter((r): r is Measured => r !== undefined);
    const okEdges = ok.filter((r) => r.endpoint.via === 'edge');
    const usableEdges = okEdges.some((r) => r.load < OVERLOADED_PCT) ? okEdges.filter((r) => r.load < OVERLOADED_PCT) : okEdges;
    // A core is a cover: ordered by RTT alone, and after every usable edge.
    const okCores = ok.filter((r) => r.endpoint.via === 'core').sort((a, b) => (a.endpoint.rttMs ?? 0) - (b.endpoint.rttMs ?? 0));
    // Edges by location, and inside a location the room's edge first; the
    // region's URL is always the last resort, measured or not.
    const decision: Decision = { edges: usableEdges, cores: okCores.map((r) => r.endpoint), home };
    // Only a choice of an edge is remembered: a fall-back to a core or to the
    // region's URL is looked at again on the next connect, so that users go
    // back to the edges as soon as they answer.
    if (usableEdges.length > 0) decisions.set(key, { at: edgeDeps.now(), decision });
    return endpointsOf(decision, room);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
    ctrl.abort();
  }
}
