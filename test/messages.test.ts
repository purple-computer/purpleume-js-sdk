/** The messages of a room (docs/data.md), and that they leave the call alone. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurpleumeError, Room } from '../src/index.js';
import type { ConnectOptions, RoomEventName } from '../src/index.js';
import { dataUrl } from '../src/messages.js';
import { flush, installFakes, makeToken, wireParticipant, type FakeConn, type Fakes, type Msg } from './fakes.js';

let f: Fakes;
const rooms: Room[] = [];
/** What the server says in `joined.data`, and to `hello`. */
let offer: Msg | undefined;
let ready: Msg | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T09:00:00Z'));
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  f = installFakes();
  offer = { ticket: 'ticket-1', maxPayloadBytes: 4096 };
  ready = { type: 'ready', canSend: true, pingIntervalMs: 25_000 };
  f.server.intercept = (conn, m) => {
    if (m['type'] === 'join') {
      f.server.joined(conn, m, offer ? { data: offer } : {});
      return true;
    }
    if (m['type'] === 'hello') {
      if (ready) conn.send(ready);
      return true;
    }
    return false;
  };
});

afterEach(async () => {
  for (const r of rooms.splice(0)) await r.disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(options: ConnectOptions = { messages: true }): Promise<Room> {
  const room = await Room.connect(makeToken(), { logLevel: 'silent', ...options });
  rooms.push(room);
  await flush();
  return room;
}

const isData = (c: FakeConn): boolean => new URL(c.ws.url).pathname === '/data';
const data = (): FakeConn[] => f.server.conns.filter(isData);
const rtc = (): FakeConn[] => f.server.conns.filter((c) => !isData(c));

function record(room: Room, ...names: RoomEventName[]): [string, Msg][] {
  const seen: [string, Msg][] = [];
  for (const name of names) room.on(name, (e) => seen.push([name, e as Msg]));
  return seen;
}

const failure = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (e) {
    expect(e).toBeInstanceOf(PurpleumeError);
    return (e as PurpleumeError).code;
  }
};

describe('without messages', () => {
  it('opens no second socket, whatever the server offers', async () => {
    const room = await connect({});
    expect(data()).toHaveLength(0);
    expect(room.messagesState).toBe('off');
    expect(await failure(room.sendMessage('x'))).toBe('not_connected');
  });

  it('opens none when the server does not offer any', async () => {
    offer = undefined;
    const room = await connect();
    expect(data()).toHaveLength(0);
    expect(room.messagesState).toBe('unavailable');
    expect(room.state).toBe('connected');
    expect(await failure(room.sendMessage('x'))).toBe('not_connected');
  });
});

describe('messages', () => {
  it('opens /data on the same host, with the ticket in hello only', async () => {
    const room = await connect();
    expect(room.messagesState).toBe('open');
    expect(data()).toHaveLength(1);
    const c = data()[0]!;
    expect(new URL(c.ws.url).host).toBe(new URL(rtc()[0]!.ws.url).host);
    expect(new URL(c.ws.url).search).toBe('?v=1');
    expect(c.received).toEqual([{ type: 'hello', participantSid: room.localParticipant.sid, ticket: 'ticket-1' }]);
  });

  it('derives the URL from the signaling URL', () => {
    expect(dataUrl('wss://global.rtc.purpleume.com/rtc?v=1')).toBe('wss://global.rtc.purpleume.com/data?v=1');
    expect(dataUrl('ws://127.0.0.1:8081/proxy/rtc?v=1')).toBe('ws://127.0.0.1:8081/proxy/data?v=1');
    expect(dataUrl('wss://[::1]:8081/rtc/#x')).toBe('wss://[::1]:8081/data?v=1');
    // Any other path keeps its prefix, as in the Go and Python SDKs.
    expect(dataUrl('wss://media.example.com/other/path?v=1')).toBe('wss://media.example.com/other/path/data?v=1');
    expect(dataUrl('wss://media.example.com/?v=1')).toBe('wss://media.example.com/data?v=1');
    expect(dataUrl('wss://media.example.com')).toBe('wss://media.example.com/data?v=1');
  });

  it('sends, and resolves with the ack', async () => {
    const room = await connect();
    const sent = room.sendMessage('hi', { topic: 'chat', to: 'bob' });
    const m = data()[0]!.last('message')!;
    expect(m).toMatchObject({ payload: 'hi', topic: 'chat', to: ['bob'] });
    data()[0]!.send({ type: 'ack', replyTo: m['id'], recipients: 1 });
    expect(await sent).toEqual({ recipients: 1 });
    const next = room.sendMessage('again');
    const n = data()[0]!.last('message')!;
    expect(n['id']).toBeGreaterThan(m['id'] as number);
    expect(n).not.toHaveProperty('to');
    data()[0]!.send({ type: 'error', replyTo: n['id'], code: 'rate_limited', message: 'slow', retryAfter: 2 });
    await expect(next).rejects.toMatchObject({ code: 'rate_limited', retryAfterMs: 2000 });
    const nobody = room.sendMessage('x', { to: ['ghost'] });
    data()[0]!.send({ type: 'error', replyTo: data()[0]!.last('message')!['id'], code: 'not_found', message: 'nobody' });
    expect(await failure(nobody)).toBe('not_found');
  });

  it('checks a message before it is sent', async () => {
    const room = await connect();
    for (const p of [
      room.sendMessage(''),
      room.sendMessage('日'.repeat(1366)),
      room.sendMessage('x', { topic: 'a b' }),
      room.sendMessage('x', { to: [] }),
      room.sendMessage({ a: 1 } as unknown as string),
    ]) {
      expect(await failure(p)).toBe('invalid_request');
    }
    expect(data()[0]!.of('message')).toEqual([]);
    void room.sendMessage('日'.repeat(1365)).catch(() => undefined);
    expect(data()[0]!.of('message')).toHaveLength(1);
  });

  it('delivers messages with their sender', async () => {
    f.server.participants = [wireParticipant(1)];
    const room = await connect();
    const bob = [...room.remoteParticipants.values()][0]!;
    const seen = record(room, 'message');
    const c = data()[0]!;
    c.send({ type: 'message', payload: 'a', topic: 't', from: { sid: bob.sid, identity: bob.identity }, sentAt: '2026-12-04T09:00:01.250Z' });
    c.send({ type: 'message', payload: 'b', from: { sid: 'pa_gone', identity: 'gone' }, sentAt: '2026-12-04T09:00:01Z' });
    c.send({ type: 'message', payload: 'c', sentAt: '2026-12-04T09:00:01Z' });
    c.send({ type: 'message', payload: 5 });
    c.sendRaw('not json');
    await flush();
    expect(seen.map(([, e]) => e['payload'])).toEqual(['a', 'b', 'c']);
    expect(seen[0]![1]).toMatchObject({ topic: 't', sentAt: Date.parse('2026-12-04T09:00:01.250Z') });
    expect(seen[0]![1]['participant']).toBe(bob);
    expect(seen[1]![1]['participant']).toBeUndefined();
    expect(seen[1]![1]['from']).toEqual({ sid: 'pa_gone', identity: 'gone' });
    expect(seen[2]![1]['from']).toBeUndefined();
  });

  it('allows sending only when the server offers messages and the token does not forbid it', async () => {
    const room = await connect();
    expect(room.localParticipant.permissions.canSendMessages).toBe(true);
    offer = undefined;
    const without = await connect();
    expect(without.localParticipant.permissions.canSendMessages).toBe(false);
  });

  it('reports the permission of the token', async () => {
    f.server.grants = { publish: true, subscribe: true, sources: ['camera'], message: false };
    ready = { type: 'ready', canSend: false, pingIntervalMs: 25_000 };
    const room = await connect();
    expect(room.localParticipant.permissions.canSendMessages).toBe(false);
    expect(await failure(room.sendMessage('x'))).toBe('forbidden');
  });

  it('gives up on an ack after 10 s without sending again', async () => {
    const room = await connect();
    const code = failure(room.sendMessage('x'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await code).toBe('timeout');
    expect(data()[0]!.of('message')).toHaveLength(1);
  });
});

describe('a lost message connection', () => {
  it('comes back by itself and leaves the call alone', async () => {
    const room = await connect();
    const seen = record(room, 'reconnecting', 'reconnected', 'disconnected', 'messagesState');
    const waiting = failure(room.sendMessage('x'));
    data()[0]!.close(4413);
    await flush();
    expect(await waiting).toBe('connection_failed');
    expect(await failure(room.sendMessage('x'))).toBe('not_connected');
    await vi.advanceTimersByTimeAsync(250); // 500 ms with the mocked jitter
    await flush();
    expect(data()).toHaveLength(2);
    expect(room.messagesState).toBe('open');
    expect(seen).toEqual([
      // 4413 too_slow: messages were dropped, and the application is told (docs/data.md 6).
      ['messagesState', { state: 'connecting', lost: true }],
      ['messagesState', { state: 'open' }],
    ]);
    expect(rtc()).toHaveLength(1);
    expect(rtc()[0]!.open).toBe(true);
  });

  it('says nothing was lost for certain when the connection just dropped', async () => {
    const room = await connect();
    const seen = record(room, 'messagesState');
    data()[0]!.close(1006);
    await flush();
    expect(seen).toEqual([['messagesState', { state: 'connecting' }]]);
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    expect(room.messagesState).toBe('open');
  });

  it('backs off up to 30 s for as long as the call lasts', async () => {
    ready = undefined;
    f.server.intercept = (conn, m) => {
      if (m['type'] === 'join') {
        f.server.joined(conn, m, { data: offer });
        return true;
      }
      if (m['type'] === 'hello') conn.close(4404);
      return m['type'] === 'hello';
    };
    const room = await connect();
    for (let i = 0; i < 9; i++) await vi.advanceTimersByTimeAsync(15_000);
    const n = data().length;
    expect(n).toBeGreaterThan(7);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(data()).toHaveLength(n + 1);
    expect(room.state).toBe('connected');
    expect(rtc()).toHaveLength(1);
  });

  it.each([4003, 4400, 4401, 4410, 4999])('does not come back after %i until the next joined', async (code) => {
    const room = await connect();
    data()[0]!.close(code);
    await flush();
    expect(room.messagesState).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(data()).toHaveLength(1);
    expect(room.state).toBe('connected');
    offer = { ticket: 'ticket-2', maxPayloadBytes: 4096 };
    rtc()[0]!.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(room.messagesState).toBe('open');
    expect(data()[1]!.received[0]!['ticket']).toBe('ticket-2');
  });

  it('notices silence', async () => {
    const room = await connect();
    f.server.intercept = (conn) => isData(conn) && conn === data()[0];
    await vi.advanceTimersByTimeAsync(50_000);
    expect(data()[0]!.clientClosed).toBe(1000);
    expect(room.messagesState).toBe('connecting');
    expect(room.state).toBe('connected');
  });
});

describe('a lost call', () => {
  it('keeps the messages over a resume, and checks them', async () => {
    const room = await connect();
    rtc()[0]!.close(1006);
    await flush();
    expect(room.messagesState).toBe('open');
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(room.state).toBe('connected');
    expect(data()).toHaveLength(1);
    expect(data()[0]!.of('ping')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(data()).toHaveLength(1);
  });

  it('opens a new connection after a resume when the old one is dead', async () => {
    const room = await connect();
    const dead = data()[0]!;
    const usual = f.server.intercept!;
    f.server.intercept = (conn, m) => conn === dead || usual(conn, m);
    rtc()[0]!.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    await vi.advanceTimersByTimeAsync(5_300);
    await flush();
    expect(data()).toHaveLength(2);
    expect(room.messagesState).toBe('open');
  });

  it('opens a new connection for a new session', async () => {
    const room = await connect();
    f.server.acceptResume = false;
    rtc()[0]!.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(data()).toHaveLength(2);
    expect(data()[0]!.open).toBe(false);
    expect(data()[1]!.received[0]!['participantSid']).toBe(room.localParticipant.sid);
  });

  it('does not try while the call is away, and ends with it', async () => {
    const room = await connect();
    f.server.refuse = 1000;
    rtc()[0]!.close(1006);
    data()[0]!.close(1006);
    await flush();
    const before = f.server.conns.length;
    const waiting = failure(room.sendMessage('x'));
    expect(await waiting).toBe('not_connected');
    f.server.refuse = 0;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(f.server.conns.slice(before).map(isData)).toEqual([false, true]);
    await room.disconnect();
    expect(data().every((c) => !c.open)).toBe(true);
    expect(room.messagesState).toBe('off');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(data()).toHaveLength(2);
  });
});

describe('sending while the connection is first opened (#234)', () => {
  it('waits for ready instead of failing', async () => {
    ready = undefined; // the server answers hello later
    const room = await connect();
    expect(room.messagesState).toBe('connecting');
    const sent = room.sendMessage('hello early');
    await flush();
    expect(data()[0]!.last('message')).toBeUndefined();
    data()[0]!.send({ type: 'ready', canSend: true, pingIntervalMs: 25_000 });
    await flush();
    const m = data()[0]!.last('message')!;
    expect(m).toMatchObject({ payload: 'hello early' });
    data()[0]!.send({ type: 'ack', replyTo: m['id'], recipients: 1 });
    expect(await sent).toEqual({ recipients: 1 });
  });

  it('gives up after 10 s', async () => {
    ready = undefined;
    const room = await connect();
    const waiting = failure(room.sendMessage('x'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waiting).toBe('not_connected');
  });

  it('fails when the call ends meanwhile', async () => {
    ready = undefined;
    const room = await connect();
    const waiting = failure(room.sendMessage('x'));
    await room.disconnect();
    expect(await waiting).toBe('not_connected');
  });
});
