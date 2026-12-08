/**
 * What a resumed `joined` says about our own tracks (protocol sections 3.3
 * and 4.6), limit identifiers (section 5.3), the availability rule over a
 * fail-over (section 4.8), and pauses over two resumes in a row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurpleumeError, Room } from '../src/index.js';
import type { RemoteTrackPublication, RoomEventName } from '../src/index.js';
import { BLUR_FILTER, PLACEHOLDER_FILTER } from '../src/track.js';
import { element, flush, installFakes, makeToken, wireParticipant, wireTrack, type Fakes, type Msg } from './fakes.js';

let f: Fakes;
const rooms: Room[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-15T09:00:00Z'));
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  f = installFakes();
});

afterEach(async () => {
  for (const r of rooms.splice(0)) await r.disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(): Promise<Room> {
  const room = await Room.connect(makeToken(), { logLevel: 'silent' });
  rooms.push(room);
  return room;
}

function record(room: Room, ...names: RoomEventName[]): [string, Msg][] {
  const seen: [string, Msg][] = [];
  for (const name of names) room.on(name, (e) => seen.push([name, e as Msg]));
  return seen;
}

/** Drop the socket and let the SDK resume (first attempt: 150 ms with the mocked jitter). */
async function dropAndResume(): Promise<void> {
  f.server.conn.close(1006);
  await flush();
  await vi.advanceTimersByTimeAsync(150);
  await flush();
}

const own = (sid: string, source: 'camera' | 'microphone', extra: Msg = {}): Msg => ({
  sid,
  kind: source === 'camera' ? 'video' : 'audio',
  source,
  muted: false,
  moderation: source === 'camera' ? 'clear' : 'off',
  ...extra,
});

describe('own tracks after a resume', () => {
  it('follows a mute and an unmute the server made during the gap', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    const seen = record(room, 'trackMuted', 'reconnected');

    f.server.ownTracks = [own(mic.sid, 'microphone', { muted: true, mutedBy: 'server' })];
    await dropAndResume();
    expect(room.state).toBe('connected');
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(mic.muted).toBe(true);
    expect(media.enabled).toBe(false);
    // Stated by the server: nothing to send back.
    expect(f.server.conn.of('mute')).toEqual([]);
    expect(seen.map(([n, e]) => [n, e['muted']])).toEqual([
      ['trackMuted', true],
      ['reconnected', undefined],
    ]);
    expect(seen[0]![1]).toMatchObject({ participant: room.localParticipant, publication: mic });

    // Still muted by the server: confirmation, not news.
    await dropAndResume();
    expect(seen).toHaveLength(3);

    // The server unmuted the track while we were away again.
    f.server.ownTracks = [own(mic.sid, 'microphone')];
    await dropAndResume();
    expect(mic.muted).toBe(false);
    expect(media.enabled).toBe(true);
    expect(f.server.conn.of('mute')).toEqual([]);
    expect(seen.map(([n, e]) => [n, e['muted']]).slice(3)).toEqual([
      ['trackMuted', false],
      ['reconnected', undefined],
    ]);
  });

  it('never unmutes the user: a mute the server did not get is sent again', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    await room.localParticipant.setMuted(mic, true);
    const seen = record(room, 'trackMuted');

    // The `mute` was lost with the socket: the server lists the track unmuted.
    f.server.ownTracks = [own(mic.sid, 'microphone')];
    await dropAndResume();
    expect(mic.muted).toBe(true);
    expect(media.enabled).toBe(false);
    expect(f.server.conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: true }]);
    expect(seen).toEqual([]);

    // The other way round: the user unmuted, the server still has the old mute. An unknown `mutedBy` is the publisher.
    await room.localParticipant.setMuted(mic, false);
    f.server.ownTracks = [own(mic.sid, 'microphone', { muted: true, mutedBy: 'somebody_new' })];
    await dropAndResume();
    expect(mic.muted).toBe(false);
    expect(media.enabled).toBe(true);
    expect(f.server.conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: false }]);

    // Both agree: nothing is sent.
    f.server.ownTracks = [own(mic.sid, 'microphone')];
    await dropAndResume();
    expect(f.server.conn.of('mute')).toEqual([]);
  });

  it('keeps a server mute apart from a mute of the user that the server also holds', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    f.server.conn.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: mic.sid, muted: true, by: 'server' });
    await flush();
    // The user muted too while the server muted the track.
    await room.localParticipant.setMuted(mic, true);
    const seen = record(room, 'trackMuted');
    // The server lifted its own mute during the gap; the publisher's is still in force there.
    f.server.ownTracks = [own(mic.sid, 'microphone', { muted: true, mutedBy: 'publisher' })];
    await dropAndResume();
    expect(mic.muted).toBe(true);
    expect(mic.mutedByServer).toBe(false);
    expect(mic.mutedByPublisher).toBe(true);
    expect(media.enabled).toBe(false);
    expect(f.server.conn.of('mute')).toEqual([]);
    expect(seen.map(([, e]) => e['muted'])).toEqual([true]);
  });

  it('says the mute of the user again when the server still mutes the track after a resume', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    // Muted by the user while reconnecting, muted by the server during the same gap.
    f.server.conn.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');
    await room.localParticipant.setMuted(mic, true);
    f.server.ownTracks = [own(mic.sid, 'microphone', { muted: true, mutedBy: 'server' })];
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(room.state).toBe('connected');
    expect(mic.mutedByServer).toBe(true);
    expect(mic.mutedByPublisher).toBe(true);
    // The server takes the publisher's mute while it mutes the track: so the lift leaves it muted.
    expect(f.server.conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: true }]);
    f.server.conn.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: mic.sid, muted: true, by: 'server' });
    await flush();
    expect(mic.mutedByServer).toBe(false);
    expect(media.enabled).toBe(false);
  });

  it('says an unmute the server could not take while it muted the track once it lifts its mute', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    await room.localParticipant.setMuted(mic, true);
    // Unmuted by the user while reconnecting; the server muted the track during the gap.
    f.server.conn.close(1006);
    await flush();
    await room.localParticipant.setMuted(mic, false);
    f.server.ownTracks = [own(mic.sid, 'microphone', { muted: true, mutedBy: 'server' })];
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(mic.muted).toBe(true);
    expect(mic.mutedByPublisher).toBe(false);
    // `mute {muted: false}` would be refused now.
    expect(f.server.conn.of('mute')).toEqual([]);
    // The lift states `muted: true`: the server still has our old mute. The user's choice stands.
    f.server.conn.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: mic.sid, muted: true, by: 'server' });
    await flush();
    expect(f.server.conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: false }]);
    expect(mic.muted).toBe(false);
    expect(media.enabled).toBe(true);
  });

  it('takes moderation state, action and the per-track fail mode from the entry and covers the local preview', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'open', processedIn: 'sjc' };
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const mic = await room.localParticipant.publishMicrophone();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    expect(cam.moderation).toBe('clear');
    const seen = record(room, 'trackModerationStatus', 'moderation', 'moderationStatus', 'trackMuted');

    // Not analysed for a reason of its own, under fail mode closed.
    f.server.ownTracks = [
      own(cam.sid, 'camera', { moderation: 'unavailable', moderationReason: 'project_concurrency', moderationFailMode: 'closed' }),
      own(mic.sid, 'microphone'),
      own('tr_never_heard_of', 'camera', { muted: true, mutedBy: 'server', moderation: 'flagged', moderationAction: 'block' }),
    ];
    await dropAndResume();
    expect(cam.moderation).toBe('unavailable');
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);
    expect(room.localParticipant.publications.size).toBe(2);
    expect(seen).toEqual([
      [
        'trackModerationStatus',
        { participant: room.localParticipant, publication: cam, moderation: 'unavailable', reason: 'project_concurrency', failMode: 'closed' },
      ],
    ]);

    // Unchanged on the next resume: no second event. An unknown fail mode is `open`: no placeholder.
    await dropAndResume();
    expect(seen).toHaveLength(1);
    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'unavailable', moderationFailMode: 'ajar' })];
    await dropAndResume();
    expect(self.style.filter).toBe('');
    expect(seen[1]).toEqual(['trackModerationStatus', { participant: room.localParticipant, publication: cam, moderation: 'unavailable', failMode: 'open' }]);

    // Flagged with `block` during the gap: placeholder. With `blur`: blur.
    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'flagged', moderationAction: 'block' })];
    await dropAndResume();
    expect(cam.moderation).toBe('flagged');
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);
    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'flagged', moderationAction: 'blur' })];
    await dropAndResume();
    expect(self.style.filter).toBe(BLUR_FILTER);
    expect(seen).toHaveLength(2);

    // Analysed again.
    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'unavailable', moderationFailMode: 'closed' })];
    await dropAndResume();
    f.server.ownTracks = [own(cam.sid, 'camera')];
    await dropAndResume();
    expect(cam.moderation).toBe('clear');
    expect(self.style.filter).toBe('');
    expect(seen.slice(2)).toEqual([
      ['trackModerationStatus', { participant: room.localParticipant, publication: cam, moderation: 'unavailable', failMode: 'closed' }],
      ['trackModerationStatus', { participant: room.localParticipant, publication: cam, moderation: 'clear', failMode: 'open' }],
    ]);
  });

  it('forgets a per-track fail mode the entry no longer carries: the fail mode of the room applies', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'open' };
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    f.server.conn.send({
      type: 'trackModerationStatus',
      trackSid: cam.sid,
      participantSid: room.localParticipant.sid,
      moderation: 'unavailable',
      failMode: 'closed',
    });
    await flush();
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);

    // The whole service went down meanwhile: unavailable without a fail mode of its own.
    f.server.moderation = { enabled: true, available: false, failMode: 'open' };
    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'unavailable' })];
    const seen = record(room, 'trackModerationStatus', 'moderationStatus');
    await dropAndResume();
    expect(cam.moderation).toBe('unavailable');
    expect(self.style.filter).toBe('');
    expect(seen).toEqual([['moderationStatus', { available: false, failMode: 'open' }]]);
  });

  it('reports a pause and a resume of its own camera that happened during the gap', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    const seen = record(room, 'moderation', 'trackModerationStatus');

    f.server.ownTracks = [own(cam.sid, 'camera', { moderation: 'paused', moderationPause: { reason: 'quota', resumesAt: '2027-01-07T00:00:00Z' } })];
    await dropAndResume();
    expect(cam.moderation).toBe('paused');
    expect(cam.moderationPause).toEqual({ reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') });
    expect(self.style.filter).toBe('');
    expect(seen).toEqual([
      ['moderation', { participant: room.localParticipant, publication: cam, state: 'paused', reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') }],
    ]);

    // Unchanged on the next resume: no second event.
    await dropAndResume();
    expect(seen).toHaveLength(1);

    f.server.ownTracks = [own(cam.sid, 'camera')];
    await dropAndResume();
    expect(cam.moderation).toBe('clear');
    expect(cam.moderationPause).toBeUndefined();
    expect(seen[1]).toEqual(['moderation', { participant: room.localParticipant, publication: cam, state: 'resumed' }]);
    expect(seen).toHaveLength(2);
  });

  it('keeps the local state when the server predates participant.tracks', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const cam = await room.localParticipant.publishCamera();
    const conn = f.server.conn;
    conn.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: mic.sid, muted: true, by: 'server' });
    conn.send({ type: 'trackModerationStatus', trackSid: cam.sid, participantSid: room.localParticipant.sid, moderation: 'unavailable', failMode: 'closed' });
    await flush();
    const seen = record(room, 'trackMuted', 'trackModerationStatus');
    f.server.ownTracks = undefined;
    await dropAndResume();
    expect(room.state).toBe('connected');
    expect(mic.muted).toBe(true);
    expect(cam.moderation).toBe('unavailable');
    expect(f.server.conn.of('mute')).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe('limit identifiers', () => {
  it('passes rejected[].limit on, known or not, and falls back to the obvious one for an older server', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await Room.connect(makeToken(), { logLevel: 'silent', autoSubscribe: false });
    rooms.push(room);
    const seen = record(room, 'limitExceeded');
    let limit: string | undefined = 'a_limit_from_the_future';
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      const entry = ((m['publications'] as Msg[])[0] ?? (m['subscriptions'] as Msg[])[0])!;
      f.server.answer(conn, m, { rejected: [{ mid: String(entry['mid']), code: 'limit_exceeded', ...(limit ? { limit } : {}) }] });
      return true;
    };
    const failed = async (p: Promise<unknown>): Promise<PurpleumeError> => (await p.catch((e: unknown) => e)) as PurpleumeError;

    let e = await failed(room.localParticipant.publishMicrophone());
    expect([e.code, e.limit]).toEqual(['limit_exceeded', 'a_limit_from_the_future']);
    limit = 'publish_tracks';
    e = await failed(room.localParticipant.publishMicrophone());
    expect(e.limit).toBe('publish_tracks');
    limit = undefined;
    e = await failed(room.localParticipant.publishMicrophone());
    expect(e.limit).toBe('publish_tracks');

    const pub = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    limit = 'subscribe_tracks';
    e = await failed(pub.subscribe());
    expect([e.code, e.limit]).toEqual(['limit_exceeded', 'subscribe_tracks']);
    limit = undefined;
    e = await failed(pub.subscribe());
    expect(e.limit).toBe('subscribe_tracks');

    expect(seen.map(([, ev]) => ev['limit'])).toEqual([
      'a_limit_from_the_future',
      'publish_tracks',
      'publish_tracks',
      'subscribe_tracks',
      'subscribe_tracks',
    ]);
  });

  it('has no limit on an entry refused for another reason', async () => {
    const room = await connect();
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      f.server.answer(conn, m, { rejected: [{ mid: '0', code: 'forbidden', limit: 'publish_tracks' }] });
      return true;
    };
    const e = (await room.localParticipant.publishMicrophone().catch((x: unknown) => x)) as PurpleumeError;
    expect(e.code).toBe('forbidden');
    expect('limit' in e).toBe(false);
  });

  it.each([
    ['limit_exceeded', 4403, 'room_participants', 'room_participants'],
    ['limit_exceeded', 4403, 'project_participants', 'project_participants'],
    ['region_at_capacity', 4503, 'region_capacity', 'region_capacity'],
    ['limit_exceeded', 4403, 'something_new', 'something_new'],
    ['limit_exceeded', 4403, undefined, undefined],
    ['region_at_capacity', 4503, undefined, undefined],
  ])('a refused join (%s, %i) carries error.limit %s', async (wire, close, sent, expected) => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: wire, message: 'no', fatal: true, ...(sent ? { limit: sent } : {}) });
      conn.close(close);
      return true;
    };
    const p = Room.connect(makeToken(), { logLevel: 'silent', reconnect: { maxAttempts: 1 } });
    p.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    const e = (await p.catch((x: unknown) => x)) as PurpleumeError;
    expect(e).toBeInstanceOf(PurpleumeError);
    expect(e.code).toBe(wire);
    expect(e.limit).toBe(expected);
    expect('limit' in e).toBe(expected !== undefined);
  });
});

describe('moderationStatus {available: true}', () => {
  it('clears every unavailable track on a fail-over too; the ones named again stay unavailable', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const b = room.remoteParticipants.get('user-8')!.publications.get('tr_b')!;
    const cam = await room.localParticipant.publishCamera();
    const [elA, elB] = [element(), element()];
    a.track!.attach(elA);
    b.track!.attach(elB);
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    const conn = f.server.conn;
    const status = (trackSid: string, participantSid: string): Msg => ({
      type: 'trackModerationStatus',
      trackSid,
      participantSid,
      moderation: 'unavailable',
      reason: 'remote_not_allowed',
      failMode: 'closed',
    });
    conn.send(status('tr_a', 'pa_remote_7'));
    conn.send(status('tr_b', 'pa_remote_8'));
    conn.send(status(cam.sid, room.localParticipant.sid));
    await flush();
    expect([a.moderation, b.moderation, cam.moderation]).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect([elA.style.filter, elB.style.filter, self.style.filter]).toEqual([PLACEHOLDER_FILTER, PLACEHOLDER_FILTER, PLACEHOLDER_FILTER]);
    const seen = record(room, 'moderationStatus', 'trackModerationStatus');

    // Fail-over: the service never went away, only the place of analysis moved.
    conn.send({ type: 'moderationStatus', available: true, failMode: 'closed', processedIn: 'ams' });
    await flush();
    expect([a.moderation, b.moderation, cam.moderation]).toEqual(['clear', 'clear', 'clear']);
    expect([elA.style.filter, elB.style.filter, self.style.filter]).toEqual(['', '', '']);
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'closed', processedIn: 'ams' });

    // The server names what is still not analysed, right behind it.
    conn.send(status('tr_b', 'pa_remote_8'));
    await flush();
    expect([a.moderation, b.moderation, cam.moderation]).toEqual(['clear', 'unavailable', 'clear']);
    expect([elA.style.filter, elB.style.filter, self.style.filter]).toEqual(['', PLACEHOLDER_FILTER, '']);
    expect(seen.map(([n]) => n)).toEqual(['moderationStatus', 'trackModerationStatus']);
  });
});

describe('paused subscriptions over two resumes', () => {
  const paused = (mid: string, trackSid: string): Msg => ({ type: 'subscriptionPaused', mid, trackSid, reason: 'bandwidth' });
  const camera = (room: Room, n: number): RemoteTrackPublication => room.remoteParticipants.get(`user-${n}`)!.getPublication('camera')!;

  it('still reports a pause that ended during the gap when the first resume offer was never answered', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')]), wireParticipant(9, [wireTrack('tr_c')])];
    const room = await connect();
    const [a, b, c] = [camera(room, 7), camera(room, 8), camera(room, 9)];
    f.server.conn.send(paused('0', 'tr_a'));
    f.server.conn.send(paused('1', 'tr_b'));
    await flush();
    const seen = record(room, 'trackPaused', 'trackResumed');

    // First resume: `a` is named again, `b` is not (it resumed during the gap), `c` is news.
    // The ICE-restart offer is never answered: the socket drops again first.
    f.server.autoAnswer = false;
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      f.server.joined(conn, m);
      conn.send(paused('0', 'tr_a'));
      conn.send(paused('2', 'tr_c'));
      return true;
    };
    await dropAndResume();
    expect(room.state).toBe('connected');
    expect(f.server.conn.of('offer')).toHaveLength(1);
    expect([a.paused, b.paused, c.paused]).toEqual([true, false, true]);
    // Nothing is settled before an answer.
    expect(seen.map(([n, e]) => [n, (e['publication'] as RemoteTrackPublication).sid])).toEqual([['trackPaused', 'tr_c']]);

    // Second resume: `a` resumed meanwhile as well; only `c` is named. This offer is answered.
    f.server.autoAnswer = true;
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      f.server.joined(conn, m);
      conn.send(paused('2', 'tr_c'));
      return true;
    };
    await dropAndResume();
    expect(room.state).toBe('connected');
    expect([a.paused, b.paused, c.paused]).toEqual([false, false, true]);
    const tail = seen.slice(1).map(([n, e]) => [n, (e['publication'] as RemoteTrackPublication).sid]);
    expect(tail).toHaveLength(2);
    // `b` comes from the first resume, `a` from the second; `c` was confirmed, not announced again.
    expect(tail).toEqual(expect.arrayContaining([
      ['trackResumed', 'tr_b'],
      ['trackResumed', 'tr_a'],
    ]));

    // Settled once: a later answer reports nothing again.
    await room.localParticipant.publishMicrophone();
    expect(seen).toHaveLength(3);
  });
});
