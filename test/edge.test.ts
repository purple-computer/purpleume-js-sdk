/**
 * Choosing among a region's edge media nodes, its cores (a cover) and its
 * own URL (`ConnectOptions.edge`), and what the room does with the choice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../src/index.js';
import type { ConnectOptions, RegionInfo, RttResult } from '../src/index.js';
import { chooseEndpoint, edgeDeps, resetEdgeCache } from '../src/edge.js';
import { rankEdges } from '../src/placement.js';
import { parseServerLoad, parseServerTiming } from '../src/rtt.js';
import { FakeWebSocket, flush, installFakes, makeToken, type Fakes } from './fakes.js';

const HOME = 'wss://sjc.rtc.purpleume.com/rtc?v=1';
const E1 = 'wss://sjc-e1.rtc.purpleume.com/rtc?v=1';
const E2 = 'wss://sjc-e2.rtc.purpleume.com/rtc?v=1';
/** The cores of global: Fremont (the same node as HOME) and Amsterdam. */
const C1 = HOME;
const C2 = 'wss://ams.rtc.purpleume.com/rtc?v=1';

/** A node listed with a plain (unencrypted) signaling URL. */
const PLAIN = 'ws://sjc-p1.rtc.purpleume.com/rtc?v=1';

const PING: Record<string, string> = {
  [PLAIN]: 'http://sjc-p1.rtc.purpleume.com/ping',
  [HOME]: 'https://sjc.rtc.purpleume.com/ping',
  [E1]: 'https://sjc-e1.rtc.purpleume.com/ping',
  [E2]: 'https://sjc-e2.rtc.purpleume.com/ping',
  [C2]: 'https://ams.rtc.purpleume.com/ping',
};

function region(edges: string[] = [E1, E2]): RegionInfo {
  return {
    id: 'sjc',
    name: 'San Jose, US',
    status: 'available',
    pingUrl: PING[HOME]!,
    // As the server lists them: without the protocol version.
    rtcUrl: HOME.replace('?v=1', ''),
    edges: edges.map((url, i) => ({ id: `sjc-e${i + 1}`, name: `Edge ${i + 1}`, rtcUrl: url.replace('?v=1', ''), pingUrl: PING[url]! })),
    cores: [],
    moderation: { mode: 'local' },
  };
}

/** The region `global` as a server that lists it shows it: the sjc home and its edges. */
const GHOME = 'wss://global.rtc.purpleume.com/rtc?v=1';
function globalRegion(edges: string[] = [E1, E2]): RegionInfo {
  return { ...region(edges), id: 'global', name: 'Global' };
}

type CoreStatus = RegionInfo['cores'][number]['status'];

/** The global entry as described in the plan (6.1): its own URL, its cores and its edges. */
function globalWithCores(edges: string[] = [E1, E2], status: { sjc?: CoreStatus; ams?: CoreStatus } = {}): RegionInfo {
  return {
    ...globalRegion(edges),
    rtcUrl: GHOME.replace('?v=1', ''),
    cores: [
      { id: 'sjc', name: 'Fremont', status: status.sjc ?? 'available', rtcUrl: C1.replace('?v=1', ''), pingUrl: PING[C1]! },
      { id: 'ams', name: 'Amsterdam', status: status.ams ?? 'available', rtcUrl: C2.replace('?v=1', ''), pingUrl: PING[C2]! },
    ],
  };
}

type Probe = { rttMs: number; load?: number } | 'fail' | 'hang';

/** Answer measurements per signaling URL. */
function mockNetwork(probes: Record<string, Probe>, regions: RegionInfo[] | Error = [region()]) {
  const listed = vi.spyOn(edgeDeps, 'listRegions').mockImplementation(() =>
    regions instanceof Error ? Promise.reject(regions) : Promise.resolve(regions),
  );
  const measured: string[] = [];
  const measure = vi.spyOn(edgeDeps, 'measure').mockImplementation(({ pingUrl }, o) => {
    measured.push(pingUrl);
    const url = Object.keys(PING).find((k) => PING[k] === pingUrl)!;
    const p = probes[url] ?? 'fail';
    if (p === 'fail') return Promise.reject(new Error('unreachable'));
    if (p === 'hang') {
      return new Promise((_resolve, reject) => {
        o.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const r: RttResult & { loadPct?: number } = { rttMs: p.rttMs, minMs: p.rttMs, jitterMs: 0, samples: [p.rttMs] };
    return Promise.resolve(p.load !== undefined ? { ...r, loadPct: p.load } : r);
  });
  return { listed, measure, measured };
}

const choose = (exclude?: string[]) => chooseEndpoint('sjc', { homeUrl: HOME, ...(exclude ? { exclude } : {}) });
const urls = (list: { url: string }[]) => list.map((e) => e.url);

beforeEach(() => {
  resetEdgeCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Server-Timing load', () => {
  it('is read as a percentage and never counted as server time', () => {
    expect(parseServerLoad('app;dur=0.4, load;dur=37')).toBe(37);
    expect(parseServerLoad('load;dur=140')).toBe(100);
    expect(parseServerLoad('app;dur=0.4')).toBeUndefined();
    expect(parseServerTiming('app;dur=0.4, load;dur=37')).toBeCloseTo(0.4);
  });
});

describe('chooseEndpoint', () => {
  it('picks the best score: median RTT plus 0.5 ms per percent of load', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20, load: 80 }, [E2]: { rttMs: 40, load: 0 } });
    // E1 scores 60, E2 40, home 120.
    const list = await choose();
    expect(urls(list)).toEqual([E2, E1, HOME]);
    expect(list[0]).toEqual({ url: E2, via: 'edge', edgeId: 'sjc-e2', rttMs: 40 });
  });

  it('prefers any answering edge to the home, which it does not even measure', async () => {
    const net = mockNetwork({ [HOME]: { rttMs: 5 }, [E1]: { rttMs: 80 }, [E2]: { rttMs: 50 } });
    expect(urls(await choose())).toEqual([E2, E1, HOME]);
    expect(net.measured).not.toContain(PING[HOME]);
  });

  it('avoids an edge at 90 % load or more unless no other edge answers', async () => {
    mockNetwork({ [E1]: { rttMs: 5, load: 95 }, [E2]: { rttMs: 60 } });
    expect(urls(await choose())).toEqual([E2, HOME]);
    resetEdgeCache();
    mockNetwork({ [E1]: { rttMs: 5, load: 95 }, [E2]: 'fail' });
    expect(urls(await choose())).toEqual([E1, HOME]);
  });

  it('falls back to the home when every measurement or the region list fails', async () => {
    mockNetwork({});
    expect(await choose()).toEqual([{ url: HOME, via: 'home' }]);
    resetEdgeCache();
    mockNetwork({ [E1]: { rttMs: 1 } }, new Error('offline'));
    expect(await choose()).toEqual([{ url: HOME, via: 'home' }]);
  });

  it('does not measure when the region has no edges', async () => {
    const net = mockNetwork({ [HOME]: { rttMs: 10 } }, [region([])]);
    expect(urls(await choose())).toEqual([HOME]);
    expect(net.measure).not.toHaveBeenCalled();
  });

  it('never takes longer than its budget', async () => {
    vi.useFakeTimers();
    mockNetwork({ [HOME]: 'hang', [E1]: { rttMs: 10 }, [E2]: 'hang' });
    const p = choose();
    await vi.advanceTimersByTimeAsync(1500);
    expect(urls(await p)).toEqual([E1, HOME]);
  });

  it('remembers the decision for a minute per region', async () => {
    vi.useFakeTimers();
    const net = mockNetwork({ [HOME]: { rttMs: 100 }, [E1]: { rttMs: 10 }, [E2]: { rttMs: 50 } });
    await choose();
    await choose();
    expect(net.measure).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(61_000);
    await choose();
    expect(net.measure).toHaveBeenCalledTimes(4);
  });

  it('leaves out an excluded (draining) endpoint, and a draining home goes last', async () => {
    mockNetwork({ [HOME]: { rttMs: 10 }, [E1]: { rttMs: 5 }, [E2]: { rttMs: 30 } });
    expect(urls(await choose([E1]))).toEqual([E2, HOME]);
    expect(urls(await choose([HOME]))).toEqual([E1, E2, HOME]);
  });
});

describe('chooseEndpoint and the room placement inside a location', () => {
  /** E1 and E2 in one location (`pop`), the home elsewhere. */
  function oneLocation(): RegionInfo {
    const r = region();
    return { ...r, edges: r.edges.map((e) => ({ ...e, pop: 'nrt' })) };
  }
  const forRoom = (room: string) => chooseEndpoint('sjc', { homeUrl: HOME, room });
  const edgeOf = (room: string) => rankEdges([{ id: 'sjc-e1', pop: 'nrt', score: 0 }, { id: 'sjc-e2', pop: 'nrt', score: 0 }], room)[0]!.id;
  // Two rooms that the weights send to different edges.
  let roomA = '';
  let roomB = '';
  for (let i = 0; roomA === '' || roomB === ''; i++) {
    if (edgeOf(`r${i}`) === 'sjc-e1' && roomA === '') roomA = `r${i}`;
    if (edgeOf(`r${i}`) === 'sjc-e2' && roomB === '') roomB = `r${i}`;
  }

  it('sends the participants of a room to the same edge of a location, whatever the RTT', async () => {
    mockNetwork({ [E1]: { rttMs: 12 }, [E2]: { rttMs: 11 } }, [oneLocation()]);
    expect(urls(await forRoom(roomA))).toEqual([E1, E2, HOME]);
    resetEdgeCache();
    mockNetwork({ [E1]: { rttMs: 11 }, [E2]: { rttMs: 14, load: 3 } }, [oneLocation()]);
    expect(urls(await forRoom(roomA))).toEqual([E1, E2, HOME]);
    expect(urls(await forRoom(roomB))).toEqual([E2, E1, HOME]);
  });

  it('orders a remembered decision for each room', async () => {
    const net = mockNetwork({ [E1]: { rttMs: 12 }, [E2]: { rttMs: 11 } }, [oneLocation()]);
    expect(urls(await forRoom(roomA))[0]).toBe(E1);
    expect(urls(await forRoom(roomB))[0]).toBe(E2);
    expect(net.measure).toHaveBeenCalledTimes(2);
  });

  it("leaves the room's edge when it is overloaded, and keeps the score order without a room or a location", async () => {
    mockNetwork({ [E1]: { rttMs: 12, load: 95 }, [E2]: { rttMs: 11 } }, [oneLocation()]);
    expect(urls(await forRoom(roomA))).toEqual([E2, HOME]);
    resetEdgeCache();
    mockNetwork({ [E1]: { rttMs: 12 }, [E2]: { rttMs: 11 } }, [oneLocation()]);
    expect(urls(await choose())).toEqual([E2, E1, HOME]);
    resetEdgeCache();
    mockNetwork({ [E1]: { rttMs: 12 }, [E2]: { rttMs: 11 } });
    expect(urls(await forRoom(roomA))).toEqual([E2, E1, HOME]);
  });
});

describe('chooseEndpoint and plain nodes', () => {
  /** The sjc entry with every URL plain: its own, an edge listed as http://, a core. */
  function plainRegion(): RegionInfo {
    const r = region([E1]);
    return {
      ...r,
      rtcUrl: 'http://sjc-home.rtc.purpleume.com',
      edges: [...r.edges, { id: 'sjc-p1', name: 'Plain', rtcUrl: 'http://sjc-p1.rtc.purpleume.com/rtc', pingUrl: PING[PLAIN]! }],
      cores: [{ id: 'ams', name: 'Amsterdam', status: 'available', rtcUrl: 'ws://ams.rtc.purpleume.com', pingUrl: PING[C2]! }],
    };
  }

  it('a list fetched over https sends the SDK only to wss:// nodes; a plain home gives way to the token region', async () => {
    const net = mockNetwork({ [E1]: { rttMs: 50 }, [PLAIN]: { rttMs: 5 }, [C2]: { rttMs: 1 } }, [plainRegion()]);
    const list = await choose();
    // The join carries the token: never over a plain socket the list pointed at.
    expect(urls(list)).toEqual([E1, HOME]);
    expect(net.measured).not.toContain(PING[PLAIN]);
    expect(net.measured).not.toContain(PING[C2]);
  });

  it('a list fetched over plain http (a local server) may name plain nodes', async () => {
    mockNetwork({ [E1]: { rttMs: 50 }, [PLAIN]: { rttMs: 5 } }, [plainRegion()]);
    const list = await chooseEndpoint('sjc', { homeUrl: HOME, apiUrl: 'http://localhost:8080' });
    expect(urls(list)).toEqual([PLAIN, E1, 'ws://sjc-home.rtc.purpleume.com/rtc?v=1']);
  });
});

describe('chooseEndpoint for the region global', () => {
  const chooseGlobal = () => chooseEndpoint('global', { homeUrl: GHOME });

  it('an sjc token (the old name of global) uses the global entry when the list has no sjc', async () => {
    mockNetwork({ [C1]: { rttMs: 30 }, [C2]: { rttMs: 40 }, [E1]: { rttMs: 20 } }, [globalWithCores([E1])]);
    const list = await chooseEndpoint('sjc', { homeUrl: HOME });
    expect(urls(list)).toEqual([E1, C1, C2, GHOME]);
  });

  it('an sjc token keeps an sjc entry when the list still has one', async () => {
    mockNetwork({ [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } }, [globalWithCores([]), region()]);
    expect(urls(await chooseEndpoint('sjc', { homeUrl: HOME }))).toEqual([E1, E2, HOME]);
  });

  it('chooses among the edges of the global entry, its URL last', async () => {
    const net = mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } }, [region([]), globalRegion()]);
    const list = await chooseGlobal();
    expect(urls(list)).toEqual([E1, E2, HOME]);
    expect(list[0]).toEqual({ url: E1, via: 'edge', edgeId: 'sjc-e1', rttMs: 20 });
    expect(net.measure).toHaveBeenCalledTimes(2);
  });

  it('with edges and cores: the edges first even when a core is closer, then the cores by RTT, then the URL', async () => {
    const net = mockNetwork({ [C1]: { rttMs: 5 }, [C2]: { rttMs: 90 }, [E1]: { rttMs: 40, load: 50 }, [E2]: { rttMs: 50 } }, [globalWithCores()]);
    const list = await chooseGlobal();
    // E1 scores 65, E2 50.
    expect(urls(list)).toEqual([E2, E1, C1, C2, GHOME]);
    expect(list[2]).toEqual({ url: C1, via: 'core', coreId: 'sjc', rttMs: 5 });
    expect(list[4]).toEqual({ url: GHOME, via: 'home' });
    // Edges and cores are measured in the same round.
    expect(net.measure).toHaveBeenCalledTimes(4);
  });

  it('orders cores by RTT alone, ignoring their load', async () => {
    mockNetwork({ [C1]: { rttMs: 30, load: 99 }, [C2]: { rttMs: 40 } }, [globalWithCores([])]);
    expect(urls(await chooseGlobal())).toEqual([C1, C2, GHOME]);
  });

  it('connects to a core only when no edge answers, and does not remember that choice', async () => {
    const net = mockNetwork({ [C1]: { rttMs: 150 }, [C2]: { rttMs: 20 }, [E1]: 'fail', [E2]: 'fail' }, [globalWithCores()]);
    const list = await chooseGlobal();
    expect(urls(list)).toEqual([C2, C1, GHOME]);
    expect(list[0]).toEqual({ url: C2, via: 'core', coreId: 'ams', rttMs: 20 });
    // The next connect looks again, to go back to an edge as soon as one answers.
    await chooseGlobal();
    expect(net.measure).toHaveBeenCalledTimes(8);
  });

  it('chooses a core when the entry has no edges', async () => {
    mockNetwork({ [C1]: { rttMs: 20 }, [C2]: { rttMs: 10 } }, [globalWithCores([])]);
    expect(urls(await chooseGlobal())).toEqual([C2, C1, GHOME]);
  });

  it('leaves out cores that are unavailable or planned, and keeps degraded ones', async () => {
    const net = mockNetwork({ [C1]: { rttMs: 20 }, [C2]: { rttMs: 10 } }, [globalWithCores([], { sjc: 'degraded', ams: 'unavailable' })]);
    expect(urls(await chooseGlobal())).toEqual([C1, GHOME]);
    expect(net.measured).not.toContain(PING[C2]);
    resetEdgeCache();
    mockNetwork({ [C1]: { rttMs: 20 }, [C2]: { rttMs: 10 } }, [globalWithCores([], { sjc: 'planned', ams: 'unavailable' })]);
    expect(await chooseGlobal()).toEqual([{ url: GHOME, via: 'home' }]);
  });

  it('falls back to the URL of the entry when neither edges nor cores answer', async () => {
    mockNetwork({}, [globalWithCores()]);
    expect(await chooseGlobal()).toEqual([{ url: GHOME, via: 'home' }]);
  });

  it('without cores (older server) and no edge answering, goes to the URL of the entry', async () => {
    mockNetwork({ [HOME]: { rttMs: 1 }, [E1]: 'fail', [E2]: 'fail' }, [globalRegion()]);
    expect(await chooseGlobal()).toEqual([{ url: HOME, via: 'home' }]);
  });

  it('never takes longer than its budget, cores included', async () => {
    vi.useFakeTimers();
    mockNetwork({ [C1]: 'hang', [C2]: { rttMs: 70 }, [E1]: 'hang', [E2]: 'hang' }, [globalWithCores()]);
    const p = chooseGlobal();
    await vi.advanceTimersByTimeAsync(1500);
    expect(urls(await p)).toEqual([C2, GHOME]);
  });

  it('leaves out an excluded core', async () => {
    mockNetwork({ [C1]: { rttMs: 10 }, [C2]: { rttMs: 50 } }, [globalWithCores([])]);
    expect(urls(await chooseEndpoint('global', { homeUrl: GHOME, exclude: [C1] }))).toEqual([C2, GHOME]);
  });

  it('keeps the URL from the token when the global entry lists no home', async () => {
    const { rtcUrl: _rtcUrl, ...noHome } = globalRegion([]);
    mockNetwork({}, [noHome]);
    expect(await chooseGlobal()).toEqual([{ url: GHOME, via: 'home' }]);
  });

  it('connects to the URL from the token when the server does not list global (older server)', async () => {
    const net = mockNetwork({ [HOME]: { rttMs: 10 }, [E1]: { rttMs: 1 } }, [region()]);
    expect(await chooseGlobal()).toEqual([{ url: GHOME, via: 'home' }]);
    expect(net.measure).not.toHaveBeenCalled();
  });
});

// --- the room ------------------------------------------------------------------

describe('Room.connect with edges', () => {
  let f: Fakes;
  let opened: string[];
  const rooms: Room[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-17T09:00:00Z'));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    f = installFakes();
    opened = [];
    const seen = opened;
    vi.stubGlobal(
      'WebSocket',
      class extends FakeWebSocket {
        constructor(url: string) {
          super(url);
          seen.push(url);
        }
      },
    );
  });

  afterEach(async () => {
    for (const r of rooms.splice(0)) await r.disconnect();
  });

  async function connect(options: ConnectOptions = {}, token = makeToken()): Promise<Room> {
    const room = await Room.connect(token, { logLevel: 'silent', ...options });
    rooms.push(room);
    return room;
  }

  it('connects to the best edge and reports it in connectionInfo', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const room = await connect();
    expect(opened).toEqual([E1]);
    expect(room.connectionInfo).toEqual({ url: E1, via: 'edge', edgeId: 'sjc-e1', rttMs: 20 });
    expect(room.region).toBe('sjc');
  });

  it('a global token connects to wss://global.rtc.purpleume.com when the server does not list global', async () => {
    mockNetwork({ [HOME]: { rttMs: 10 }, [E1]: { rttMs: 1 } }, [region()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(opened).toEqual([GHOME]);
    expect(room.connectionInfo).toEqual({ url: GHOME, via: 'home' });
  });

  it('a global token uses the edges of the global entry', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } }, [globalRegion()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(opened).toEqual([E1]);
    expect(room.connectionInfo).toEqual({ url: E1, via: 'edge', edgeId: 'sjc-e1', rttMs: 20 });
  });

  it('a renewed token of another region (global) moves the room to the home of that region on reconnect', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const nowSec = Math.floor(Date.now() / 1000);
    const renewed = makeToken({ region: 'global', exp: nowSec + 7200, jti: 'renewed' });
    const getToken = vi.fn(() => Promise.resolve(renewed));
    const room = await connect({ getToken }, makeToken({ exp: nowSec + 60 }));
    expect(opened).toEqual([E1]);
    await vi.advanceTimersByTimeAsync(120_000);
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([E1, GHOME]);
    expect(room.connectionInfo).toEqual({ url: GHOME, via: 'home' });
    expect(f.server.conn.received[0]!['token']).toBe(renewed);
    expect(room.state).toBe('connected');
  });

  it('a renewed token of the same region (global) stays on the node in use', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } }, [globalRegion()]);
    const nowSec = Math.floor(Date.now() / 1000);
    const renewed = makeToken({ region: 'global', exp: nowSec + 7200, jti: 'renewed' });
    const getToken = vi.fn(() => Promise.resolve(renewed));
    const room = await connect({ getToken }, makeToken({ region: 'global', exp: nowSec + 60 }));
    await vi.advanceTimersByTimeAsync(120_000);
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(opened).toEqual([E1, E1]);
    expect(room.connectionInfo.url).toBe(E1);
  });

  it('an explicit rtcUrl wins and nothing is looked up', async () => {
    const net = mockNetwork({ [E1]: { rttMs: 1 } });
    const room = await connect({ rtcUrl: 'https://localhost:8443' });
    expect(net.listed).not.toHaveBeenCalled();
    expect(opened).toEqual(['wss://localhost:8443/rtc?v=1']);
    expect(room.connectionInfo).toEqual({ url: 'wss://localhost:8443/rtc?v=1', via: 'home' });
  });

  it("edge: 'off' connects to the home without measuring", async () => {
    const net = mockNetwork({ [E1]: { rttMs: 1 } });
    const room = await connect({ edge: 'off' });
    expect(net.listed).not.toHaveBeenCalled();
    expect(net.measure).not.toHaveBeenCalled();
    expect(opened).toEqual([HOME]);
    expect(room.connectionInfo.via).toBe('home');
  });

  it('tries the next endpoint when one is unreachable or unavailable before joined, ending with the home', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 40 } });
    f.server.refuse = 1; // E1: the socket never opens.
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join' && conn.ws.url === E2) {
        conn.close(1013); // E2: try again later.
        return true;
      }
      return false;
    };
    const room = await connect();
    expect(opened).toEqual([E1, E2, HOME]);
    expect(room.connectionInfo).toMatchObject({ url: HOME, via: 'home' });
    expect(room.state).toBe('connected');
  });

  it('does not move on for a refusal that another node would repeat', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 } }, [region([E1])]);
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join') {
        conn.close(4401);
        return true;
      }
      return false;
    };
    await expect(Room.connect(makeToken(), { logLevel: 'silent' })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(opened).toEqual([E1]);
  });

  it('resumes on the same edge after a network drop', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const room = await connect();
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([E1, E1]);
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.connectionInfo.url).toBe(E1);
  });

  it('moves off a draining edge on serverRestart, choosing again without it', async () => {
    const net = mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const room = await connect();
    expect(room.connectionInfo.url).toBe(E1);
    f.server.conn.send({ type: 'serverRestart', graceMs: 1000 });
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([E1, E2]);
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();
    expect(room.connectionInfo).toEqual({ url: E2, via: 'edge', edgeId: 'sjc-e2', rttMs: 60 });
    // The draining edge was not even measured the second time.
    expect(net.measured.filter((u) => u === PING[E1])).toHaveLength(1);
  });

  it('a global room with edges and cores connects to an edge', async () => {
    mockNetwork({ [C1]: { rttMs: 5 }, [C2]: { rttMs: 90 }, [E1]: { rttMs: 40 }, [E2]: { rttMs: 50 } }, [globalWithCores()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(opened).toEqual([E1]);
    expect(room.connectionInfo).toEqual({ url: E1, via: 'edge', edgeId: 'sjc-e1', rttMs: 40 });
  });

  it('on an edge, a dropped connection is resumed on the same edge: nothing is chosen again', async () => {
    const net = mockNetwork({ [C1]: { rttMs: 5 }, [C2]: { rttMs: 90 }, [E1]: { rttMs: 40 }, [E2]: { rttMs: 50 } }, [globalWithCores()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    const before = net.measured.length;
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([E1, E1]);
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(net.measured.length).toBe(before);
  });

  it('leaves an edge that cannot be reached after three attempts in a row, still asking to resume', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const room = await connect();
    const sid = room.localParticipant.sid;
    // E1's host is down: its sockets close without a close code the server chose.
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join' && conn.ws.url === E1) {
        conn.close(1006);
        return true;
      }
      return false;
    };
    const seen: string[] = [];
    room.on('disconnected', (e) => seen.push(e.reason));
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(seen).toEqual([]);
    expect(room.state).toBe('connected');
    expect(opened).toEqual([E1, E1, E1, E1, E2]);
    // Within the resume window: the session is resumed through the other edge.
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.localParticipant.sid).toBe(sid);
    expect(room.connectionInfo).toEqual({ url: E2, via: 'edge', edgeId: 'sjc-e2', rttMs: 60 });
  });

  it('does not leave the edge for failures another node would repeat', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    const room = await connect();
    let n = 0;
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join' && n < 4) {
        n++;
        conn.send({ type: 'error', replyTo: m['id'], code: 'rate_limited', message: 'slow down', fatal: true, retryAfter: 1 });
        conn.close(4429);
        return true;
      }
      return false;
    };
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    expect(room.state).toBe('connected');
    expect(new Set(opened)).toEqual(new Set([E1]));
  });

  it('token_in_use on the first connect: waits retryAfter on the same node instead of trying the next', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    let n = 0;
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join' && n < 1) {
        n++;
        conn.send({ type: 'error', replyTo: m['id'], code: 'region_at_capacity', message: 'in use', fatal: true, reason: 'token_in_use', retryAfter: 5 });
        conn.close(4503);
        return true;
      }
      return false;
    };
    const p = connect();
    await flush();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(opened).toEqual([E1]);
    await vi.advanceTimersByTimeAsync(200);
    const room = await p;
    expect(opened).toEqual([E1, E1]);
    expect(room.connectionInfo.url).toBe(E1);
  });

  it('token_in_use without reconnection: the first connect fails with the reason, on the first node only', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 }, [E2]: { rttMs: 60 } });
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join') {
        conn.send({ type: 'error', replyTo: m['id'], code: 'region_at_capacity', message: 'in use', fatal: true, reason: 'token_in_use', retryAfter: 5 });
        conn.close(4503);
        return true;
      }
      return false;
    };
    await expect(Room.connect(makeToken(), { logLevel: 'silent', reconnect: false })).rejects.toMatchObject({
      code: 'region_at_capacity',
      reason: 'token_in_use',
      retryAfterMs: 5000,
    });
    expect(opened).toEqual([E1]);
  });

  it('falls back to a core when no edge answers, and reports it', async () => {
    mockNetwork({ [C1]: { rttMs: 150 }, [C2]: { rttMs: 20 }, [E1]: 'fail', [E2]: 'fail' }, [globalWithCores()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(opened).toEqual([C2]);
    expect(room.connectionInfo).toEqual({ url: C2, via: 'core', coreId: 'ams', rttMs: 20 });
  });

  it('on a core, a dropped connection chooses again and joins as a new session (back on an edge once one answers)', async () => {
    const probes: Record<string, Probe> = { [C1]: { rttMs: 150 }, [C2]: { rttMs: 20 }, [E1]: 'fail', [E2]: 'fail' };
    mockNetwork(probes, [globalWithCores()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(room.connectionInfo.via).toBe('core');
    // The core goes silent; meanwhile the edges answer again.
    probes[C2] = 'fail';
    probes[E2] = { rttMs: 30 };
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([C2, E2]);
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();
    expect(room.connectionInfo).toEqual({ url: E2, via: 'edge', edgeId: 'sjc-e2', rttMs: 30 });
  });

  it('on a core, 4002 moves to the other core without the one that closed', async () => {
    const net = mockNetwork({ [C1]: { rttMs: 150 }, [C2]: { rttMs: 20 }, [E1]: 'fail', [E2]: 'fail' }, [globalWithCores()]);
    const room = await connect({}, makeToken({ region: 'global' }));
    expect(room.connectionInfo.url).toBe(C2);
    f.server.conn.close(4002);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([C2, C1]);
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();
    expect(room.connectionInfo).toEqual({ url: C1, via: 'core', coreId: 'sjc', rttMs: 150 });
    // The core that closed was not measured the second time.
    expect(net.measured.filter((u) => u === PING[C2])).toHaveLength(1);
  });

  it('moves off a draining node closed with 4002 as well', async () => {
    mockNetwork({ [HOME]: { rttMs: 120 }, [E1]: { rttMs: 20 } }, [region([E1])]);
    const room = await connect();
    f.server.conn.close(4002);
    await flush();
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(room.state).toBe('connected');
    expect(opened).toEqual([E1, HOME]);
    expect(room.connectionInfo.via).toBe('home');
  });
});
