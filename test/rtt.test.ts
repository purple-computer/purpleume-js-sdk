import { afterEach, describe, expect, it, vi } from 'vitest';
import { listRegions, measureRtt, PurpleumeError } from '../src/rtt-only.js';
import { parseServerTiming, summarizeRtt } from '../src/rtt.js';

interface Entry {
  requestStart: number;
  responseStart: number;
  serverTiming?: { name: string; duration: number }[];
}

const REGIONS = {
  data: [
    {
      id: 'sjc',
      name: 'San Jose, US',
      status: 'available',
      rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc',
      pingUrl: 'https://sjc.rtc.purpleume.com/ping',
      moderation: { mode: 'local' },
    },
    {
      id: 'ams',
      name: 'Amsterdam, NL',
      status: 'planned',
      rtcUrl: 'wss://ams.rtc.purpleume.com/rtc',
      pingUrl: 'https://ams.rtc.purpleume.com/ping',
      moderation: { mode: 'remote', processedIn: 'sjc' },
    },
  ],
};

/**
 * Mock `fetch` and Resource Timing. `timings[i]` describes request `i` to the
 * ping URL (0 is the warm-up): an entry, `null` for "no timing data", or an
 * error to throw.
 */
function mockNetwork(timings: (Entry | null | Error)[], opts: { serverTimingHeader?: string; wallMs?: number } = {}) {
  const urls: string[] = [];
  const entries = new Map<string, Entry>();
  let pings = 0;
  let clock = 1000;
  const fetchMock = vi.fn((input: string, init?: RequestInit) => {
    urls.push(input);
    if (input.includes('/v1/regions')) {
      return Promise.resolve(new Response(JSON.stringify(REGIONS), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    const t = timings[pings++];
    if (t instanceof Error) return Promise.reject(t);
    if (t === undefined) return Promise.reject(new TypeError('unexpected request'));
    if (t) entries.set(input, t);
    clock += opts.wallMs ?? 80;
    expect(init?.cache).toBe('no-store');
    expect(init?.credentials).toBe('omit');
    const headers: Record<string, string> = {};
    if (opts.serverTimingHeader) headers['Server-Timing'] = opts.serverTimingHeader;
    return Promise.resolve(new Response(null, { status: 204, headers }));
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('performance', {
    now: () => clock,
    getEntriesByName: (name: string) => {
      const e = entries.get(name);
      return e ? [e] : [];
    },
  });
  return { urls, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('summarizeRtt', () => {
  it('computes median, minimum and interquartile range', () => {
    expect(summarizeRtt([30, 10, 20, 50, 40])).toEqual({ rttMs: 30, minMs: 10, jitterMs: 20 });
    expect(summarizeRtt([10, 20, 30, 40])).toEqual({ rttMs: 25, minMs: 10, jitterMs: 15 });
    expect(summarizeRtt([42])).toEqual({ rttMs: 42, minMs: 42, jitterMs: 0 });
    // One slow outlier does not move the median.
    expect(summarizeRtt([20, 21, 22, 23, 900]).rttMs).toBe(22);
    expect(summarizeRtt([])).toEqual({ rttMs: 0, minMs: 0, jitterMs: 0 });
  });
});

describe('parseServerTiming', () => {
  it('sums the dur values', () => {
    expect(parseServerTiming('app;dur=0.5')).toBe(0.5);
    expect(parseServerTiming('cache;desc="hit";dur=1.5, app;dur=2')).toBe(3.5);
    expect(parseServerTiming('miss')).toBe(0);
    expect(parseServerTiming(null)).toBe(0);
  });
});

describe('measureRtt', () => {
  it('discards the warm-up and uses responseStart - requestStart minus Server-Timing', async () => {
    const st = (duration: number) => [{ name: 'app', duration }];
    const net = mockNetwork([
      { requestStart: 100, responseStart: 400, serverTiming: st(1) }, // warm-up: connection setup, ignored
      { requestStart: 500, responseStart: 531, serverTiming: st(1) }, // 30
      { requestStart: 600, responseStart: 621, serverTiming: st(1) }, // 20
      { requestStart: 700, responseStart: 751, serverTiming: st(1) }, // 50
      { requestStart: 800, responseStart: 811, serverTiming: st(1) }, // 10
      { requestStart: 900, responseStart: 941, serverTiming: st(1) }, // 40
    ]);
    const result = await measureRtt({ pingUrl: 'https://sjc.rtc.purpleume.com/ping' });
    expect(result).toEqual({ rttMs: 30, minMs: 10, jitterMs: 20, samples: [30, 20, 50, 10, 40] });
    expect(result.region).toBeUndefined();
    // One warm-up plus five samples, each with its own cache-busting URL.
    expect(net.urls).toHaveLength(6);
    expect(new Set(net.urls).size).toBe(6);
    expect(net.urls.every((u) => u.startsWith('https://sjc.rtc.purpleume.com/ping?_='))).toBe(true);
  });

  it('subtracts the Server-Timing header when the entry carries none', async () => {
    mockNetwork(
      [
        { requestStart: 1, responseStart: 2 },
        { requestStart: 500, responseStart: 530 },
        { requestStart: 600, responseStart: 640 },
      ],
      { serverTimingHeader: 'app;dur=4' },
    );
    const result = await measureRtt({ pingUrl: 'https://sjc.rtc.purpleume.com/ping?x=1' }, { samples: 2 });
    expect(result.samples).toEqual([26, 36]);
    expect(result.rttMs).toBe(31);
  });

  it('falls back to wall-clock time when timing data is unavailable', async () => {
    // Cross-origin without Timing-Allow-Origin: zeros, or no entry at all.
    mockNetwork([null, { requestStart: 0, responseStart: 0 }, null, null], { wallMs: 80, serverTimingHeader: 'app;dur=5' });
    const result = await measureRtt({ pingUrl: 'https://sjc.rtc.purpleume.com/ping' }, { samples: 3 });
    expect(result.samples).toEqual([75, 75, 75]);
    expect(result).toMatchObject({ rttMs: 75, minMs: 75, jitterMs: 0 });
  });

  it('works from a page on any origin: a plain CORS GET, with every timing source in turn', async () => {
    // A static site on its own domain measuring a purpleUMe region.
    vi.stubGlobal('location', { origin: 'https://www.example.org', href: 'https://www.example.org/regions.html' });
    const pingUrl = 'https://sjc.rtc.purpleume.com/ping';

    // 1. Timing-Allow-Origin: * makes the Resource Timing entry readable cross-origin.
    let net = mockNetwork([
      { requestStart: 100, responseStart: 400 },
      { requestStart: 500, responseStart: 525, serverTiming: [{ name: 'app', duration: 1 }] },
    ]);
    expect((await measureRtt({ pingUrl }, { samples: 1 })).samples).toEqual([24]);
    for (const call of net.fetchMock.mock.calls) {
      const init = call[1] as RequestInit;
      // No credentials and no custom header: no preflight, and `Access-Control-Allow-Origin: *` suffices.
      expect(init.mode).toBe('cors');
      expect(init.credentials).toBe('omit');
      expect(init.method).toBe('GET');
      expect(init.headers).toBeUndefined();
    }

    // 2. A proxy in between dropped Timing-Allow-Origin: the entry is zeroed. Wall-clock
    //    time minus the Server-Timing header (readable thanks to Access-Control-Expose-Headers).
    net = mockNetwork([{ requestStart: 0, responseStart: 0 }, { requestStart: 0, responseStart: 0 }], { serverTimingHeader: 'app;dur=2', wallMs: 50 });
    expect((await measureRtt({ pingUrl }, { samples: 1 })).samples).toEqual([48]);

    // 3. Neither is available: plain wall-clock time.
    net = mockNetwork([null, null], { wallMs: 50 });
    expect((await measureRtt({ pingUrl }, { samples: 1 })).samples).toEqual([50]);
  });

  it('never reports a negative round trip', async () => {
    mockNetwork([null, { requestStart: 10, responseStart: 11, serverTiming: [{ name: 'app', duration: 5 }] }]);
    expect((await measureRtt({ pingUrl: 'https://x.example/ping' }, { samples: 1 })).samples).toEqual([0]);
  });

  it('resolves a region id through listRegions and reports the region', async () => {
    const net = mockNetwork([null, null, null], { wallMs: 12 });
    const result = await measureRtt('sjc', { samples: 2, apiUrl: 'https://api.example.test/' });
    expect(result.region).toBe('sjc');
    expect(result.samples).toEqual([12, 12]);
    expect(net.urls[0]).toBe('https://api.example.test/v1/regions');
    expect(net.urls[1]).toContain('https://sjc.rtc.purpleume.com/ping?_=');
  });

  it('rejects unknown regions with region_unknown', async () => {
    mockNetwork([]);
    await expect(measureRtt('nrt')).rejects.toMatchObject({ code: 'region_unknown' });
    await expect(measureRtt('Not A Region')).rejects.toMatchObject({ code: 'region_unknown' });
    await expect(measureRtt('global')).rejects.toMatchObject({ code: 'region_unknown', message: 'region "global" does not exist' });
    await expect(measureRtt('globals')).rejects.toMatchObject({ code: 'region_unknown', message: '"globals" is not a region id' });
  });

  it('keeps the samples that succeeded', async () => {
    mockNetwork([null, null, new TypeError('network'), null], { wallMs: 20 });
    const result = await measureRtt({ pingUrl: 'https://x.example/ping' }, { samples: 3 });
    expect(result.samples).toEqual([20, 20]);
  });

  it('rejects with connection_failed when no sample succeeds, without trying them all', async () => {
    const net = mockNetwork([new TypeError('network'), new TypeError('network'), new TypeError('network')]);
    const e = (await measureRtt({ pingUrl: 'https://x.example/ping' }, { samples: 5 }).catch((x: unknown) => x)) as PurpleumeError;
    expect(e).toBeInstanceOf(PurpleumeError);
    expect(e.code).toBe('connection_failed');
    expect(net.fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects with timeout when every request times out', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            }),
        ),
      );
      const p = measureRtt({ pingUrl: 'https://x.example/ping' }, { samples: 3, timeoutMs: 500 }).catch((x: unknown) => x);
      await vi.advanceTimersByTimeAsync(5000);
      const e = (await p) as PurpleumeError;
      expect(e.code).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects with aborted when the signal fires', async () => {
    const ctrl = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          }),
      ),
    );
    const p = measureRtt({ pingUrl: 'https://x.example/ping' }, { signal: ctrl.signal }).catch((x: unknown) => x);
    ctrl.abort();
    expect(((await p) as PurpleumeError).code).toBe('aborted');
  });
});

describe('listRegions', () => {
  it('fetches /v1/regions from the default API and returns the contract shape', async () => {
    const net = mockNetwork([]);
    const regions = await listRegions();
    expect(net.urls).toEqual(['https://api.purpleume.com/v1/regions']);
    expect(regions).toEqual([
      {
        id: 'sjc',
        name: 'San Jose, US',
        status: 'available',
        pingUrl: 'https://sjc.rtc.purpleume.com/ping',
        rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc',
        edges: [],
        cores: [],
        moderation: { mode: 'local' },
      },
      {
        id: 'ams',
        name: 'Amsterdam, NL',
        status: 'planned',
        pingUrl: 'https://ams.rtc.purpleume.com/ping',
        rtcUrl: 'wss://ams.rtc.purpleume.com/rtc',
        edges: [],
        cores: [],
        moderation: { mode: 'remote', processedIn: 'sjc' },
      },
    ]);
  });

  it('reads the cores of the global entry, keeping their status, and drops malformed ones', async () => {
    const body = {
      data: [
        {
          id: 'global',
          name: 'Global',
          status: 'available',
          rtcUrl: 'wss://global.rtc.purpleume.com/rtc',
          pingUrl: 'https://sjc.rtc.purpleume.com/ping',
          moderation: { mode: 'local' },
          cores: [
            { id: 'sjc', name: 'Fremont', status: 'available', rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc', pingUrl: 'https://sjc.rtc.purpleume.com/ping' },
            { id: 'ams', name: 'Amsterdam', status: 'degraded', rtcUrl: 'wss://ams.rtc.purpleume.com/rtc', pingUrl: 'https://ams.rtc.purpleume.com/ping', kind: 'core' },
            { id: 'x1', status: 'retired', rtcUrl: 'wss://x1.rtc.purpleume.com/rtc', pingUrl: 'https://x1.rtc.purpleume.com/ping' },
            { id: 'bad', name: 'No URL' },
          ],
          edges: [{ id: 'nrt', name: 'Tokyo', status: 'available', rtcUrl: 'wss://nrt.rtc.purpleume.com/rtc', pingUrl: 'https://nrt.rtc.purpleume.com/ping' }],
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))),
    );
    const [g] = await listRegions();
    expect(g!.cores).toEqual([
      { id: 'sjc', name: 'Fremont', status: 'available', rtcUrl: 'wss://sjc.rtc.purpleume.com/rtc', pingUrl: 'https://sjc.rtc.purpleume.com/ping' },
      { id: 'ams', name: 'Amsterdam', status: 'degraded', rtcUrl: 'wss://ams.rtc.purpleume.com/rtc', pingUrl: 'https://ams.rtc.purpleume.com/ping' },
      { id: 'x1', name: 'x1', status: 'unavailable', rtcUrl: 'wss://x1.rtc.purpleume.com/rtc', pingUrl: 'https://x1.rtc.purpleume.com/ping' },
    ]);
    expect(g!.edges.map((e) => e.id)).toEqual(['nrt']);
  });

  it('maps HTTP 429 to rate_limited with retryAfterMs, and other failures to connection_failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': '12' } }))),
    );
    await expect(listRegions()).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 12_000 });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('oops', { status: 500 }))),
    );
    await expect(listRegions()).rejects.toMatchObject({ code: 'connection_failed' });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('offline'))),
    );
    await expect(listRegions({ apiUrl: 'http://localhost:8080' })).rejects.toMatchObject({ code: 'connection_failed' });
  });
});
