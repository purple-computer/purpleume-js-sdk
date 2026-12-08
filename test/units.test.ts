import { describe, expect, it, vi } from 'vitest';
import { backoffDelay } from '../src/backoff.js';
import { fromWireError, PurpleumeErrorImpl } from '../src/errors.js';
import { createLogger, redact, REDACTED, type LogSink } from '../src/logger.js';
import { cameraBitrate, screenBitrate } from '../src/media.js';
import { Negotiator } from '../src/negotiator.js';
import { classifyClose, reasonWithoutRetry, reconnectDelay, reconnectExhausted, resolvePolicy } from '../src/policy.js';
import { normalizeStats, qualityOf } from '../src/stats.js';
import { decodeToken, isExpired, overrideUrl, regionUrl, resolveUrl } from '../src/token.js';
import { PurpleumeError } from '../src/index.js';
import { flush, makeToken } from './fakes.js';

function sink(): LogSink & { lines: { level: string; args: unknown[] }[] } {
  const lines: { level: string; args: unknown[] }[] = [];
  const at =
    (level: string) =>
    (...args: unknown[]): void =>
      void lines.push({ level, args });
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

describe('logger', () => {
  const token = makeToken();
  const sdp = 'v=0\r\no=- 46117 3 IN IP4 127.0.0.1\r\na=ice-ufrag:4ZcD\r\na=ice-pwd:supersecretpassword\r\n';

  it('filters by level', () => {
    const s = sink();
    const log = createLogger('warn', s);
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(s.lines.map((l) => l.level)).toEqual(['warn', 'error']);
    expect(s.lines[0]!.args[0]).toBe('[purpleume] w');

    const quiet = sink();
    const silent = createLogger('silent', quiet);
    silent.error('nothing');
    expect(quiet.lines).toHaveLength(0);

    const all = sink();
    createLogger('debug', all).debug('x');
    expect(all.lines).toHaveLength(1);
  });

  it('redacts secrets by field name', () => {
    const out = redact({
      type: 'join',
      token,
      resume: { participantSid: 'pa_1', resumeToken: 'rt_9f3c1e0a7b5d4c2e' },
      sdp,
      iceServers: [{ urls: ['turn:t'], username: 'u', credential: 'p4ss' }],
      nothing: null,
    }) as Record<string, unknown>;
    expect(out).toEqual({
      type: 'join',
      token: REDACTED,
      resume: { participantSid: 'pa_1', resumeToken: REDACTED },
      sdp: REDACTED,
      iceServers: [{ urls: ['turn:t'], username: 'u', credential: REDACTED }],
      nothing: null,
    });
  });

  it('redacts tokens and SDP wherever they appear in strings, errors and messages', () => {
    const s = sink();
    const log = createLogger('debug', s);
    log.warn(`join failed for ${token}`, `resume rt_9f3c1e0a7b5d4c2e8a6f`, sdp, new Error(`bad ${token}`), [token], { nested: { deep: token } });
    const text = JSON.stringify(s.lines);
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.split('.')[1]);
    expect(text).not.toContain('rt_9f3c1e0a7b5d4c2e8a6f');
    expect(text).not.toContain('supersecretpassword');
    expect(text).not.toContain('ice-ufrag');
    expect(text).toContain(REDACTED);
    expect(text).toContain('join failed for');
  });

  it('keeps ordinary values and survives cycles and a broken sink', () => {
    const cyclic: Record<string, unknown> = { a: 1, room: 'standup', trackSid: 'tr_01JCM4TC6E9H2M5P8S1V4X7Z0A' };
    cyclic['self'] = cyclic;
    expect(redact(cyclic)).toEqual({ a: 1, room: 'standup', trackSid: 'tr_01JCM4TC6E9H2M5P8S1V4X7Z0A', self: '[circular]' });
    const e = new PurpleumeErrorImpl('forbidden', 'nope');
    expect(redact(e)).toEqual({ name: 'PurpleumeError', message: 'nope', code: 'forbidden' });
    const broken = createLogger('debug', {
      debug: () => {
        throw new Error('console is gone');
      },
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    });
    expect(() => broken.debug('x')).not.toThrow();
  });
});

describe('token', () => {
  it('decodes the region and derives the URL', () => {
    const claims = decodeToken(makeToken({ region: 'ams', room: 'lobby', exp: 1_794_704_400 }));
    expect(claims).toEqual({ region: 'ams', room: 'lobby', subject: 'user-42', expiresAtMs: 1_794_704_400_000 });
    expect(regionUrl(claims.region)).toBe('wss://ams.rtc.purpleume.com/rtc?v=1');
    expect(resolveUrl(claims, undefined)).toBe('wss://ams.rtc.purpleume.com/rtc?v=1');
    expect(decodeToken(makeToken({ region: 'sjc2' })).region).toBe('sjc2');
  });

  it('accepts the region global and derives its URL', () => {
    const claims = decodeToken(makeToken({ region: 'global' }));
    expect(claims.region).toBe('global');
    expect(regionUrl('global')).toBe('wss://global.rtc.purpleume.com/rtc?v=1');
    expect(resolveUrl(claims, undefined)).toBe('wss://global.rtc.purpleume.com/rtc?v=1');
    for (const region of ['glob', 'globals', 'Global', 'global\n', ' global']) {
      expect(() => decodeToken(makeToken({ region })), region).toThrowError(PurpleumeError);
    }
  });

  it('decodes base64url payloads with non-ASCII claims', () => {
    const payload = JSON.stringify({ region: 'sjc', room: 'standup', name: '愛子 ☕', metadata: '>>>???~~~' });
    const bytes = new TextEncoder().encode(payload);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    const b64url = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(decodeToken(`aGVhZGVy.${b64url}.c2ln`).region).toBe('sjc');
  });

  it('rejects anything that is not a token with a region', () => {
    const bad = ['', 'abc', 'a.b', 'a.!!!.c', `a.${btoa('"just a string"')}.c`, `a.${btoa('{"room":"x"}')}.c`, makeToken({ region: 'toolong' }), makeToken({ region: 42 })];
    for (const t of bad) {
      expect(() => decodeToken(t), t).toThrowError(PurpleumeError);
      try {
        decodeToken(t);
      } catch (e) {
        expect((e as PurpleumeError).code).toBe('invalid_token');
        // The error never echoes the token.
        if (t.length > 8) expect((e as Error).message).not.toContain(t);
      }
    }
    expect(() => decodeToken(undefined)).toThrowError(PurpleumeError);
  });

  it('normalises the rtcUrl override', () => {
    expect(overrideUrl('ws://localhost:8081')).toBe('ws://localhost:8081/rtc?v=1');
    expect(overrideUrl('https://rtc.example.com/')).toBe('wss://rtc.example.com/rtc?v=1');
    expect(overrideUrl('wss://rtc.example.com/edge/rtc?v=9#frag')).toBe('wss://rtc.example.com/edge/rtc?v=1');
    expect(() => overrideUrl('ftp://example.com')).toThrowError(PurpleumeError);
    expect(() => overrideUrl('not a url')).toThrowError(PurpleumeError);
  });

  it('knows when a token has expired', () => {
    const claims = decodeToken(makeToken({ exp: 1000 }));
    expect(isExpired(claims, 999_999)).toBe(false);
    expect(isExpired(claims, 1_000_000)).toBe(true);
    expect(isExpired(decodeToken(makeToken({ exp: undefined })), Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});

describe('backoff', () => {
  it('is exponential with full jitter and a cap', () => {
    const top = (): number => 1;
    expect([1, 2, 3, 4, 5, 6, 7].map((a) => backoffDelay(a, 300, 5000, top))).toEqual([300, 600, 1200, 2400, 4800, 5000, 5000]);
    expect(backoffDelay(4, 300, 5000, () => 0)).toBe(0);
    expect(backoffDelay(4, 300, 5000, () => 0.25)).toBe(600);
    expect(backoffDelay(1000, 300, 5000, top)).toBe(5000);
    for (let i = 0; i < 200; i++) {
      const d = backoffDelay(3, 300, 5000);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1200);
    }
  });
});

describe('retry policy', () => {
  it('classifies close codes per protocol section 6', () => {
    const kinds = (codes: number[]): string[] => codes.map((c) => classifyClose(c).kind);
    expect(kinds([1001, 1006, 1011, 1012, 1013, 4408, 1005, 3999, 5000])).toEqual(Array(9).fill('resume'));
    expect(kinds([1000, 4000, 4001, 4003, 4400, 4403, 4004, 4500, 4999])).toEqual(Array(9).fill('final'));
    expect(classifyClose(4002)).toEqual({ kind: 'fresh' });
    expect(classifyClose(4401)).toEqual({ kind: 'token' });
    expect(classifyClose(4429)).toEqual({ kind: 'rateLimited' });
    expect(classifyClose(4503)).toEqual({ kind: 'capacity' });
    expect(classifyClose(4000)).toEqual({ kind: 'final', reason: 'kicked' });
    expect(classifyClose(4001)).toEqual({ kind: 'final', reason: 'room_closed' });
    expect(classifyClose(4003)).toEqual({ kind: 'final', reason: 'replaced' });
    expect(classifyClose(4400)).toEqual({ kind: 'final', reason: 'protocol_error' });
    expect(classifyClose(4403)).toEqual({ kind: 'final', reason: 'forbidden' });
  });

  it('names the reason when a retryable close cannot be retried', () => {
    expect(reasonWithoutRetry(classifyClose(4002), 4002)).toBe('server_restart');
    expect(reasonWithoutRetry(classifyClose(4408), 4408)).toBe('idle_timeout');
    expect(reasonWithoutRetry(classifyClose(1006), 1006)).toBe('reconnect_failed');
    expect(reasonWithoutRetry(classifyClose(4401), 4401)).toBe('unauthorized');
  });

  it('applies the contract defaults and computes delays', () => {
    expect(resolvePolicy(undefined)).toEqual({ maxAttempts: 10, initialDelayMs: 300, maxDelayMs: 5000, pastWindowMs: 60_000 });
    // An explicit maxAttempts means exactly that many attempts.
    expect(resolvePolicy({ maxAttempts: 20 })).toEqual({ maxAttempts: 20, initialDelayMs: 300, maxDelayMs: 5000, pastWindowMs: 0 });
    expect(resolvePolicy({ maxDelayMs: 3000 })).toMatchObject({ maxAttempts: 10, pastWindowMs: 60_000 });
    expect(resolvePolicy(false)).toBeUndefined();
    const policy = resolvePolicy(undefined)!;
    const top = (): number => 1;
    expect(reconnectDelay({ kind: 'resume' }, 2, policy, undefined, top)).toBe(600);
    expect(reconnectDelay({ kind: 'fresh' }, 1, policy, undefined, top)).toBe(250);
    expect(reconnectDelay({ kind: 'capacity' }, 1, policy, undefined, top)).toBe(2000);
    expect(reconnectDelay({ kind: 'capacity' }, 9, policy, undefined, top)).toBe(30_000);
    // token_in_use: never earlier than retryAfter (5 s), even on the first attempt.
    expect(reconnectDelay({ kind: 'capacity' }, 1, policy, 5000, top)).toBe(5000);
    expect(reconnectDelay({ kind: 'capacity' }, 1, policy, 5000, () => 0)).toBe(5000);
    expect(reconnectDelay({ kind: 'rateLimited' }, 1, policy, 4000, () => 0)).toBe(4000);
    expect(reconnectDelay({ kind: 'rateLimited' }, 1, policy, undefined, () => 0)).toBe(1000);
  });

  it('follows the schedule of protocol section 4.6: 300 ms, factor 2, 5 s cap, full jitter, 10 attempts', () => {
    const policy = resolvePolicy(undefined)!;
    expect(policy).toMatchObject({ maxAttempts: 10, initialDelayMs: 300, maxDelayMs: 5000 });
    const attempts = Array.from({ length: policy.maxAttempts }, (_, i) => i + 1);
    // The ceiling of each attempt; the same list is asserted in the Android SDK's tests.
    expect(attempts.map((n) => reconnectDelay({ kind: 'resume' }, n, policy, undefined, () => 1))).toEqual([
      300, 600, 1200, 2400, 4800, 5000, 5000, 5000, 5000, 5000,
    ]);
    // Full jitter: uniform from zero up to the ceiling.
    expect(attempts.map((n) => reconnectDelay({ kind: 'resume' }, n, policy, undefined, () => 0))).toEqual(Array(10).fill(0));
    expect(reconnectDelay({ kind: 'resume' }, 3, policy, undefined, () => 0.5)).toBe(600);
  });

  it('by default goes on after 10 attempts until a minute past the resume window; an explicit maxAttempts stops at it', () => {
    const byDefault = resolvePolicy(undefined)!;
    expect(reconnectExhausted(byDefault, 10, 50_000, 60_000)).toBe(false);
    expect(reconnectExhausted(byDefault, 11, 35_000, 60_000)).toBe(false);
    expect(reconnectExhausted(byDefault, 30, 119_999, 60_000)).toBe(false);
    expect(reconnectExhausted(byDefault, 30, 120_000, 60_000)).toBe(true);
    // The minimum stays: a fast failure of all ten attempts does not end it early, nor do the ten end it late.
    expect(reconnectExhausted(byDefault, 5, 500_000, 60_000)).toBe(false);
    const ten = resolvePolicy({ maxAttempts: 10 })!;
    expect(reconnectExhausted(ten, 10, 35_000, 60_000)).toBe(false);
    expect(reconnectExhausted(ten, 11, 35_000, 60_000)).toBe(true);
  });

  it('treats rate limiting the same wherever it shows: close 4429 or a fatal rate_limited', () => {
    expect(classifyClose(4429)).toEqual({ kind: 'rateLimited' });
    const policy = resolvePolicy(undefined)!;
    // Never earlier than the server asked, at least one second, plus the usual backoff.
    expect(reconnectDelay({ kind: 'rateLimited' }, 2, policy, 7000, () => 1)).toBe(7600);
    expect(reconnectDelay({ kind: 'rateLimited' }, 1, policy, 200, () => 1)).toBe(1300);
    // An HTTP 429 on the upgrade (the per-IP limit, shared with WHIP) cannot be read by a
    // browser: it is a socket that never opened, code 1006, and gets the plain backoff.
    expect(classifyClose(1006)).toEqual({ kind: 'resume' });
    const wire = fromWireError({ code: 'rate_limited', message: 'slow down', retryAfter: 3 });
    expect(wire).toMatchObject({ code: 'rate_limited', retryable: true, retryAfterMs: 3000 });
    expect('reason' in wire).toBe(false);
  });

  it('keeps error.reason as the server wrote it', () => {
    expect(fromWireError({ code: 'forbidden', message: 'no', reason: 'moderation_unavailable_in_region' })).toMatchObject({
      code: 'forbidden',
      reason: 'moderation_unavailable_in_region',
      retryable: false,
    });
    expect(fromWireError({ code: 'forbidden', message: 'no', reason: 'new_reason' }).reason).toBe('new_reason');
    expect('reason' in fromWireError({ code: 'forbidden', message: 'no', reason: 7 })).toBe(false);
    expect('reason' in fromWireError({ code: 'forbidden', message: 'no', reason: '' })).toBe(false);
  });
});

describe('negotiator', () => {
  it('runs one cycle at a time and collapses requests made meanwhile', async () => {
    const release: (() => void)[] = [];
    const runs: boolean[] = [];
    const n = new Negotiator(
      (iceRestart) => {
        runs.push(iceRestart);
        return new Promise<void>((resolve) => release.push(resolve));
      },
      () => true,
    );
    const done: string[] = [];
    void n.request().then(() => done.push('a'));
    await flush();
    void n.request().then(() => done.push('b'));
    void n.request({ iceRestart: true }).then(() => done.push('c'));
    void n.request().then(() => done.push('d'));
    await flush();
    expect(runs).toEqual([false]);
    release[0]!();
    await flush();
    expect(done).toEqual(['a']);
    expect(runs).toEqual([false, true]);
    release[1]!();
    await flush();
    expect(done).toEqual(['a', 'b', 'c', 'd']);
    expect(runs).toHaveLength(2);
  });

  it('carries requests over a reset and rejects them on stop', async () => {
    let ready = true;
    const release: ((e?: Error) => void)[] = [];
    const runs: boolean[] = [];
    const n = new Negotiator(
      (iceRestart) => {
        runs.push(iceRestart);
        return new Promise<void>((resolve, reject) => release.push((e) => (e ? reject(e) : resolve())));
      },
      () => ready,
    );
    let settled = '';
    void n.request({ iceRestart: true }).then(
      () => (settled = 'resolved'),
      () => (settled = 'rejected'),
    );
    await flush();
    // The connection drops under the running cycle.
    ready = false;
    n.reset();
    release[0]!(new Error('socket closed'));
    await flush();
    expect(settled).toBe('');
    ready = true;
    n.kick();
    await flush();
    expect(runs).toEqual([true, true]);
    release[1]!();
    await flush();
    expect(settled).toBe('resolved');

    const late = n.request();
    await flush();
    n.stop(new PurpleumeErrorImpl('aborted', 'bye'));
    await expect(late).rejects.toMatchObject({ code: 'aborted' });
    await expect(n.request()).rejects.toMatchObject({ code: 'aborted' });
  });

  it('rejects the waiters of a failed cycle and keeps going', async () => {
    const run = vi.fn<(iceRestart: boolean) => Promise<void>>();
    run.mockRejectedValueOnce(new Error('createOffer failed')).mockResolvedValue(undefined);
    const n = new Negotiator(run, () => true);
    await expect(n.request()).rejects.toMatchObject({ code: 'connection_failed' });
    await expect(n.request()).resolves.toBeUndefined();
  });
});

describe('stats', () => {
  const report = (items: Record<string, unknown>[]): RTCStatsReport => new Map(items.map((s) => [String(s['id']), s])) as unknown as RTCStatsReport;

  it('derives the connection type from the selected pair', () => {
    const type = (local: Record<string, unknown>): unknown =>
      normalizeStats(
        report([
          { id: 'T', type: 'transport', selectedCandidatePairId: 'P2' },
          { id: 'P1', type: 'candidate-pair', localCandidateId: 'X', nominated: true, state: 'succeeded' },
          { id: 'P2', type: 'candidate-pair', localCandidateId: 'L', currentRoundTripTime: 0.02 },
          { id: 'X', type: 'local-candidate', candidateType: 'relay', protocol: 'udp' },
          { id: 'L', type: 'local-candidate', ...local },
        ]),
        undefined,
        1000,
      ).stats.connectionType;
    expect(type({ candidateType: 'host', protocol: 'udp' })).toBe('udp');
    expect(type({ candidateType: 'srflx', protocol: 'udp' })).toBe('udp');
    expect(type({ candidateType: 'host', protocol: 'TCP' })).toBe('tcp');
    expect(type({ candidateType: 'relay', protocol: 'udp' })).toBe('relay');
    expect(normalizeStats(report([]), undefined, 1000).stats).toEqual({
      rttMs: null,
      packetLoss: null,
      bitrateUp: 0,
      bitrateDown: 0,
      connectionType: null,
      timestamp: 1000,
    });
  });

  it('takes the worse of send and receive loss and falls back to remote-inbound RTT', () => {
    const a = normalizeStats(
      report([
        { id: 'O', type: 'outbound-rtp', bytesSent: 0, packetsSent: 0 },
        { id: 'I', type: 'inbound-rtp', bytesReceived: 0, packetsReceived: 0, packetsLost: 0 },
      ]),
      undefined,
      0,
    );
    const b = normalizeStats(
      report([
        { id: 'O', type: 'outbound-rtp', bytesSent: 125_000, packetsSent: 1000 },
        { id: 'I', type: 'inbound-rtp', bytesReceived: 62_500, packetsReceived: 980, packetsLost: 20 },
        { id: 'R', type: 'remote-inbound-rtp', roundTripTime: 0.12, fractionLost: 0.05, packetsLost: 50 },
      ]),
      a.sample,
      1000,
    );
    expect(b.stats.bitrateUp).toBe(1_000_000);
    expect(b.stats.bitrateDown).toBe(500_000);
    expect(b.stats.packetLoss).toBeCloseTo(0.05, 5);
    expect(b.stats.rttMs).toBe(120);
  });

  it('grades quality', () => {
    const s = (rttMs: number | null, packetLoss: number | null) => ({ rttMs, packetLoss, bitrateUp: 0, bitrateDown: 0, connectionType: null, timestamp: 0 });
    expect(qualityOf(s(40, 0))).toBe('excellent');
    expect(qualityOf(s(200, 0))).toBe('good');
    expect(qualityOf(s(40, 0.03))).toBe('good');
    expect(qualityOf(s(500, 0))).toBe('poor');
    expect(qualityOf(s(40, 0.2))).toBe('poor');
  });
});

describe('PurpleumeError', () => {
  it('is an Error with a stable name, code and retryable flag', () => {
    const e = new PurpleumeErrorImpl('rate_limited', 'slow down', { retryAfterMs: 1500, cause: 'x' });
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(PurpleumeError);
    expect(e.name).toBe('PurpleumeError');
    expect(e.code).toBe('rate_limited');
    expect(e.retryable).toBe(true);
    expect(e.retryAfterMs).toBe(1500);
    expect(e.cause).toBe('x');
    expect(new PurpleumeErrorImpl('forbidden', 'no').retryable).toBe(false);
    expect('retryAfterMs' in new PurpleumeErrorImpl('forbidden', 'no')).toBe(false);
  });
});

describe('default bitrates', () => {
  it('follow the capture size up to 4K', () => {
    expect(cameraBitrate(3840, 2160)).toBe(8_000_000);
    expect(cameraBitrate(1920, 1080)).toBe(2_500_000);
    expect(cameraBitrate(1280, 720)).toBe(1_500_000);
    expect(screenBitrate(1920, 1080)).toBe(1_500_000);
    expect(screenBitrate(2560, 1440)).toBe(2_500_000);
    expect(screenBitrate(3840, 2160)).toBe(5_000_000);
  });
});
