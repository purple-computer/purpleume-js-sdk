/**
 * Corners of reconnecting (O3 review, Web SDK): local changes while
 * reconnecting, a listener that disconnects in the middle of a rejoin, the
 * reason of a participant found gone, an unexpected reply to an offer, and
 * `token_in_use` on a reconnect.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../src/index.js';
import type { ConnectOptions, RoomEventName } from '../src/index.js';
import { FakeRTCPeerConnection, flush, installFakes, makeToken, wireParticipant, wireTrack, type Fakes, type Msg } from './fakes.js';

let f: Fakes;
const rooms: Room[] = [];
let unhandled: unknown[];
const onUnhandled = (e: unknown): void => {
  unhandled.push(e);
};
/** Node's process, without pulling Node's types into the SDK's type check. */
const proc = (globalThis as unknown as { process: { on(e: string, f: (x: unknown) => void): void; off(e: string, f: (x: unknown) => void): void } }).process;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T09:00:00Z'));
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  f = installFakes();
  unhandled = [];
  proc.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  for (const r of rooms.splice(0)) await r.disconnect();
  proc.off('unhandledRejection', onUnhandled);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(options: ConnectOptions = {}): Promise<Room> {
  const room = await Room.connect(makeToken(), { logLevel: 'silent', ...options });
  rooms.push(room);
  return room;
}

function record(room: Room, ...names: RoomEventName[]): [string, Msg][] {
  const seen: [string, Msg][] = [];
  for (const name of names) room.on(name, (e) => seen.push([name, e as Msg]));
  return seen;
}

const own = (sid: string, source: 'camera' | 'microphone', extra: Msg = {}): Msg => ({
  sid,
  kind: source === 'camera' ? 'video' : 'audio',
  source,
  muted: false,
  moderation: source === 'camera' ? 'clear' : 'off',
  ...extra,
});

describe('local changes while reconnecting (O3 W2)', () => {
  it('mutes at once while reconnecting and tells the server on the resumed connection', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    const seen = record(room, 'trackMuted');
    f.server.refuse = 1;
    f.server.conn.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');

    await room.localParticipant.setMuted(mic, true);
    expect(mic.muted).toBe(true);
    expect(media.enabled).toBe(false);
    expect(seen.map(([n, e]) => [n, e['muted']])).toEqual([['trackMuted', true]]);

    // The server still has the track unmuted: the mute goes out with the resume.
    f.server.ownTracks = [own(mic.sid, 'microphone')];
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(room.state).toBe('connected');
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(f.server.conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: true }]);
    expect(mic.muted).toBe(true);
    expect(seen).toHaveLength(1);
  });

  it('a mute while reconnecting is applied to the new session when the resume fails', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    f.server.refuse = 1;
    f.server.acceptResume = false;
    f.server.conn.close(1006);
    await flush();
    await room.localParticipant.setMuted('microphone', true);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(room.state).toBe('connected');
    const again = room.localParticipant.getPublication('microphone')!;
    expect(again).not.toBe(mic);
    expect(again.muted).toBe(true);
    expect(media.enabled).toBe(false);
  });

  it('stops the camera at once while reconnecting; the resumed offer no longer carries it', async () => {
    const room = await connect();
    await room.localParticipant.publishMicrophone();
    const cam = await room.localParticipant.publishCamera();
    const camera = f.captures[1]!.track;
    const seen = record(room, 'trackUnpublished');
    f.server.refuse = 1;
    f.server.conn.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');

    await room.localParticipant.unpublish('camera');
    expect(camera.stopped).toBe(true);
    expect(seen.map(([, e]) => e['publication'])).toEqual([cam]);
    expect(room.localParticipant.getPublication('camera')).toBeUndefined();

    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(room.state).toBe('connected');
    const offer = f.server.conn.last('offer')!;
    expect((offer['publications'] as Msg[]).map((p) => p['source'])).toEqual(['microphone']);
  });

  it('still refuses before the first connect and after the end', async () => {
    const room = await connect();
    await room.disconnect();
    await expect(room.localParticipant.setMuted('microphone', true)).rejects.toMatchObject({ code: 'not_connected' });
    await expect(room.localParticipant.unpublish('camera')).rejects.toMatchObject({ code: 'not_connected' });
  });
});

describe('a listener that disconnects during a rejoin (O3 W4)', () => {
  it('participantLeft during a fresh rejoin: no new PeerConnection, no timer, no reconnected after disconnected', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect({ autoSubscribe: false });
    await room.localParticipant.publishMicrophone();
    const seen = record(room, 'participantLeft', 'disconnected', 'reconnected', 'connectionQuality');
    room.on('participantLeft', () => void room.disconnect());

    // The node drained; on the new session the other participant is not back yet.
    f.server.participants = [];
    const pcsBefore = FakeRTCPeerConnection.instances.length;
    f.server.conn.close(4002);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();

    expect(seen.map(([n]) => n)).toEqual(['participantLeft', 'disconnected']);
    expect(room.state).toBe('disconnected');
    // Nothing was left open behind the listener's back.
    const created = FakeRTCPeerConnection.instances.slice(pcsBefore);
    expect(created.every((pc) => pc.closed)).toBe(true);
    expect(FakeRTCPeerConnection.instances.at(-1)!.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen.map(([n]) => n)).toEqual(['participantLeft', 'disconnected']);
    expect(unhandled).toEqual([]);
  });

  it('participantLeft during a resume: nothing joins or starts after disconnected', async () => {
    f.server.participants = [wireParticipant(7), wireParticipant(8)];
    const room = await connect({ autoSubscribe: false });
    const seen = record(room, 'participantLeft', 'participantJoined', 'disconnected', 'reconnected');
    room.on('participantLeft', () => void room.disconnect());
    f.server.participants = [wireParticipant(9)];
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(seen.map(([n]) => n)).toEqual(['participantLeft', 'disconnected', 'participantLeft']);
    expect(room.state).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });
});

describe('participantLeft found on a reconnect (O3 W6)', () => {
  it('carries reason "reconnect" after a resume and after a fresh rejoin', async () => {
    f.server.participants = [wireParticipant(7), wireParticipant(8)];
    const room = await connect({ autoSubscribe: false });
    const seen = record(room, 'participantLeft');

    f.server.participants = [wireParticipant(8)];
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(f.server.conn.received[0]!['resume']).toBeDefined();

    f.server.participants = [];
    f.server.conn.close(4002);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();

    expect(seen.map(([, e]) => [e['participant'].identity, e['reason']])).toEqual([
      ['user-7', 'reconnect'],
      ['user-8', 'reconnect'],
    ]);
  });
});

describe('an unexpected reply to an offer (O3 W9)', () => {
  it('fails the new publication at once and rolls the offer back', async () => {
    const room = await connect();
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      conn.send({ type: 'offerAccepted', replyTo: m['id'] });
      return true;
    };
    const p = room.localParticipant.publishMicrophone();
    p.catch(() => undefined);
    await flush();
    await vi.advanceTimersByTimeAsync(10);
    await expect(p).rejects.toMatchObject({ code: 'internal' });
    expect(FakeRTCPeerConnection.instances.at(-1)!.localDescriptions.at(-1)?.type).toBe('rollback');
    expect(room.state).toBe('connected');
  });
});

describe('token_in_use on a reconnect (O3 W10)', () => {
  it('waits the server\'s retryAfter before the next attempt', async () => {
    const room = await connect();
    f.server.acceptResume = false;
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
    const seen = record(room, 'reconnecting');
    f.server.conn.close(4002);
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(seen.map(([, e]) => e['delayMs'])).toEqual([125, 5000]);
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(room.state).toBe('connected');
  });
});
