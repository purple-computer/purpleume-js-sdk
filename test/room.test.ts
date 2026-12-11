import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurpleumeError, Room } from '../src/index.js';
import type { ConnectOptions, RoomEventName } from '../src/index.js';
import { BLUR_FILTER, PLACEHOLDER_FILTER } from '../src/track.js';
import {
  element,
  FakeMediaStreamTrack,
  flush,
  installFakes,
  makeToken,
  wireParticipant,
  wireTrack,
  type Fakes,
  type Msg,
} from './fakes.js';

let f: Fakes;
const rooms: Room[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-15T09:00:00Z'));
  f = installFakes();
});

afterEach(async () => {
  for (const r of rooms.splice(0)) await r.disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(options: ConnectOptions = {}, claims: Msg = {}): Promise<Room> {
  const room = await Room.connect(makeToken(claims), { logLevel: 'silent', ...options });
  rooms.push(room);
  return room;
}

/** Record events as `[name, payload]` pairs. */
function record(room: Room, ...names: RoomEventName[]): [string, Msg][] {
  const seen: [string, Msg][] = [];
  for (const name of names) room.on(name, (e) => seen.push([name, e as Msg]));
  return seen;
}

const names = (seen: [string, Msg][]): string[] => seen.map(([n]) => n);

function videoTrack(): MediaStreamTrack {
  return new FakeMediaStreamTrack('video') as unknown as MediaStreamTrack;
}

function audioTrack(): MediaStreamTrack {
  return new FakeMediaStreamTrack('audio') as unknown as MediaStreamTrack;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(PurpleumeError);
    return (e as PurpleumeError).code;
  }
  return 'resolved';
}

describe('connect and join', () => {
  it('derives the URL from the token region and sends the token only in join', async () => {
    const token = makeToken();
    const room = await Room.connect(token, { logLevel: 'silent' });
    rooms.push(room);
    const conn = f.server.conn;
    expect(conn.ws.url).toBe('wss://sjc.rtc.purpleume.com/rtc?v=1');
    expect(conn.ws.url).not.toContain(token);
    const join = conn.received[0]!;
    expect(join['type']).toBe('join');
    expect(join['id']).toBe(1);
    expect(join['token']).toBe(token);
    expect(join['resume']).toBeUndefined();
    expect(join['client']).toEqual({ sdk: 'js', version: '0.1.0-beta.6', platform: 'chrome/142' });

    expect(room.state).toBe('connected');
    expect(room.name).toBe('standup');
    expect(room.sid).toBe('rm_1');
    expect(room.region).toBe('sjc');
    expect(room.localParticipant.sid).toBe('pa_local_1');
    expect(room.localParticipant.identity).toBe('user-42');
    expect(room.localParticipant.name).toBe('Aiko');
    expect(room.localParticipant.isLocal).toBe(true);
    expect(room.localParticipant.permissions).toEqual({
      canPublish: true,
      canSubscribe: true,
      // No `joined.data`: the server offers no messages, whatever the grants say.
      canSendMessages: false,
      sources: ['camera', 'microphone', 'screen'],
    });
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'open' });
  });

  it('exposes the limits of joined, read-only, and follows them on resume', async () => {
    const room = await connect();
    expect(room.limits).toEqual({
      maxPublishTracks: 4,
      maxSubscribeTracks: 50,
      maxParticipants: 50,
      maxCameraBitrate: 1_500_000,
      maxScreenBitrate: 2_500_000,
      maxMessageBytes: 65_536,
    });
    expect(Object.isFrozen(room.limits)).toBe(true);
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      f.server.joined(conn, m, {
        limits: {
          maxPublishTracks: 2,
          maxSubscribeTracks: 10,
          maxParticipants: 10,
          maxCameraBitrate: 4_000_000,
          maxScreenBitrate: 6_000_000,
          maxResolution: '1080p',
          maxMessageBytes: 32_768,
        },
      });
      return true;
    };
    f.server.conn.close(1006);
    // The first retry waits a random part of the initial delay: wait past all of it.
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(room.state).toBe('connected');
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.limits?.maxResolution).toBe('1080p');
    expect(room.limits?.maxPublishTracks).toBe(2);
    expect(room.limits?.maxMessageBytes).toBe(32_768);
  });

  it('creates one PeerConnection with the unmodified iceServers', async () => {
    await connect();
    expect(f.pcs).toHaveLength(1);
    expect(f.pc().config['iceServers']).toEqual(f.server.iceServers);
    expect(f.pc().config['bundlePolicy']).toBe('max-bundle');
    expect(f.pc().config['iceTransportPolicy']).toBeUndefined();
  });

  it('populates remoteParticipants before connect resolves', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'microphone')])];
    const room = await connect({ autoSubscribe: false });
    const p = room.remoteParticipants.get('user-7')!;
    expect(p.sid).toBe('pa_remote_7');
    expect(p.name).toBe('User 7');
    expect(p.isLocal).toBe(false);
    expect([...p.publications.keys()]).toEqual(['tr_a', 'tr_b']);
    expect(p.getPublication('microphone')?.sid).toBe('tr_b');
    expect(p.getPublication('camera')?.kind).toBe('video');
    expect(p.connectionQuality).toBe('good');
  });

  it('uses the rtcUrl override but still requires a region in the token', async () => {
    await connect({ rtcUrl: 'http://localhost:8081' });
    expect(f.server.conn.ws.url).toBe('ws://localhost:8081/rtc?v=1');
    await connect({ rtcUrl: 'wss://proxy.example.com/custom/rtc?x=1' });
    expect(f.server.conn.ws.url).toBe('wss://proxy.example.com/custom/rtc?x=1&v=1');
    expect(await code(Room.connect(makeToken({ region: undefined }), { rtcUrl: 'ws://localhost:8081' }))).toBe('invalid_token');
  });

  it('rejects malformed tokens with invalid_token without opening a socket', async () => {
    expect(await code(Room.connect('not-a-jwt'))).toBe('invalid_token');
    expect(await code(Room.connect(makeToken({ region: 'SJC' })))).toBe('invalid_token');
    expect(await code(Room.connect(makeToken({ region: undefined })))).toBe('invalid_token');
    expect(f.server.conns).toHaveLength(0);
  });

  it('maps a fatal join error to the public code and does not retry', async () => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'token_expired', message: 'token is past exp', fatal: true });
      conn.close(4401);
      return true;
    };
    const p = Room.connect(makeToken(), { logLevel: 'silent' });
    p.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(60_000);
    const e = (await p.catch((x: unknown) => x)) as PurpleumeError;
    expect(e).toBeInstanceOf(PurpleumeError);
    expect(e.name).toBe('PurpleumeError');
    expect(e.code).toBe('unauthorized');
    expect(e.retryable).toBe(false);
    expect(f.server.conns).toHaveLength(1);
  });

  it.each([
    ['account_suspended', 4403, 'account_suspended'],
    ['banned', 4403, 'forbidden'],
    ['limit_exceeded', 4403, 'limit_exceeded'],
    ['region_at_capacity', 4503, 'region_at_capacity'],
    ['region_mismatch', 4401, 'unauthorized'],
  ])('join error %s rejects with %s', async (wire, close, expected) => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: wire, message: 'no', fatal: true });
      conn.close(close);
      return true;
    };
    expect(await code(Room.connect(makeToken(), { logLevel: 'silent' }))).toBe(expected);
  });

  it('reports rate limiting at join with retryAfterMs', async () => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'rate_limited', message: 'slow down', fatal: true, retryAfter: 7 });
      conn.close(4429);
      return true;
    };
    const e = (await Room.connect(makeToken(), { logLevel: 'silent' }).catch((x: unknown) => x)) as PurpleumeError;
    expect(e.code).toBe('rate_limited');
    expect(e.retryAfterMs).toBe(7000);
    expect(e.retryable).toBe(true);
  });

  it('rejects with connection_failed when the server cannot be reached', async () => {
    f.server.refuse = 1;
    expect(await code(Room.connect(makeToken(), { logLevel: 'silent' }))).toBe('connection_failed');
  });

  it('rejects with timeout when joined never arrives', async () => {
    f.server.autoJoin = false;
    const p = Room.connect(makeToken(), { logLevel: 'silent' });
    const result = code(p);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await result).toBe('timeout');
    // A server that takes the `join` late must not keep the session.
    expect(f.server.conn.received.map((m) => m['type'])).toEqual(['join', 'leave']);
    expect(f.server.conn.clientClosed).toBeDefined();
  });

  it('rejects with aborted when the signal fires', async () => {
    f.server.autoJoin = false;
    const ctrl = new AbortController();
    const result = code(Room.connect(makeToken(), { logLevel: 'silent', signal: ctrl.signal }));
    await flush();
    ctrl.abort();
    expect(await result).toBe('aborted');
    expect(f.server.conn.clientClosed).toBeDefined();

    const already = new AbortController();
    already.abort();
    expect(await code(Room.connect(makeToken(), { signal: already.signal }))).toBe('aborted');
  });

  it('leaves when the signal fires after join was sent', async () => {
    // Otherwise the server holds the session for the resume window and the others see a ghost.
    f.server.autoJoin = false;
    const ctrl = new AbortController();
    const result = code(Room.connect(makeToken(), { logLevel: 'silent', signal: ctrl.signal }));
    await flush();
    expect(f.server.conn.of('join')).toHaveLength(1);
    ctrl.abort();
    expect(await result).toBe('aborted');
    expect(f.server.conn.received.map((m) => m['type'])).toEqual(['join', 'leave']);
    expect(f.server.conn.clientClosed).toBeDefined();
  });

  it('leaves when the signal fires while joined is on its way', async () => {
    for (let ticks = 0; ticks < 12; ticks++) {
      const ctrl = new AbortController();
      let joined = false;
      f.server.intercept = (conn, m) => {
        if (m['type'] !== 'join') return false;
        f.server.joined(conn, m);
        joined = true;
        return true;
      };
      const before = f.server.conns.length;
      const pending = Room.connect(makeToken(), { logLevel: 'silent', signal: ctrl.signal }).then(
        (room) => room,
        (e: PurpleumeError) => e,
      );
      while (!joined) await Promise.resolve();
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      ctrl.abort();
      const result = await pending;
      const conn = f.server.conns[before]!;
      if (result instanceof PurpleumeError) {
        expect(result.code).toBe('aborted');
        expect(conn.of('leave')).toHaveLength(1);
        expect(conn.clientClosed).toBeDefined();
      } else {
        // The abort came after the connect had completed: the room is the caller's.
        expect(conn.of('leave')).toHaveLength(0);
        await result.disconnect();
      }
    }
  });

  it('rejects with unsupported_browser without WebRTC', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    expect(await code(Room.connect(makeToken()))).toBe('unsupported_browser');
  });
});

describe('publishing', () => {
  it('publishes camera and microphone with a complete declarative offer', async () => {
    const room = await connect();
    const seen = record(room, 'trackPublished');
    const lp = room.localParticipant;
    const [cam, mic] = await Promise.all([lp.publishCamera(), lp.publishMicrophone()]);

    const offers = f.server.conn.of('offer');
    const offer = offers.at(-1)!;
    expect(offer['publications']).toEqual([
      { mid: '0', source: 'camera' },
      { mid: '1', source: 'microphone' },
    ]);
    expect(offer['subscriptions']).toEqual([]);
    expect(typeof offer['sdp']).toBe('string');
    expect(offer['id']).toBeGreaterThan(1);

    // answer.publications maps mid -> trackSid.
    expect(cam.sid).toBe('tr_pub_1');
    expect(mic.sid).toBe('tr_pub_2');
    expect(cam.kind).toBe('video');
    expect(cam.source).toBe('camera');
    expect(mic.kind).toBe('audio');
    expect(cam.track.sid).toBe(cam.sid);
    expect(lp.publications.get(cam.sid)).toBe(cam);
    expect(lp.getPublication('microphone')).toBe(mic);
    expect(cam.moderation).toBe('clear');
    expect(mic.moderation).toBe('off');
    expect(names(seen)).toEqual(['trackPublished', 'trackPublished']);
    expect(seen[0]![1]['participant']).toBe(lp);

    const pc = f.pc();
    expect(pc.transceivers.map((t) => t.direction)).toEqual(['sendonly', 'sendonly']);
    expect(pc.transceivers[0]!.sender.track).toBe(f.captures[0]!.track);
    expect(cam.track.mediaStreamTrack).toBe(f.captures[0]!.track);
    // One encoding (no simulcast), capped by the limit from `joined`.
    expect(pc.transceivers[0]!.init['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    expect(pc.transceivers[1]!.init['sendEncodings']).toBeUndefined();
  });

  it('captures with the contract defaults', async () => {
    const room = await connect();
    await room.localParticipant.publishCamera();
    await room.localParticipant.publishMicrophone();
    expect(f.captures[0]!.constraints).toEqual({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false,
    });
    expect(f.captures[1]!.constraints).toEqual({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    await room.localParticipant.unpublish('camera');
    await room.localParticipant.publishCamera({ deviceId: 'cam-2', width: 640, height: 360, frameRate: 15, maxBitrate: 300_000 });
    expect(f.captures[2]!.constraints['video']).toEqual({
      deviceId: { exact: 'cam-2' },
      width: { ideal: 640 },
      height: { ideal: 360 },
      frameRate: { ideal: 15 },
    });
  });

  it('sends one offer for changes made in the same tick', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    const a = lp.publishTrack(videoTrack(), { source: 'camera' });
    const b = lp.publishTrack(audioTrack(), { source: 'microphone' });
    await Promise.all([a, b]);
    const offers = f.server.conn.of('offer');
    expect(offers).toHaveLength(1);
    expect(offers[0]!['publications']).toHaveLength(2);
  });

  it('surfaces rejected publications as errors and stops the captured track', async () => {
    const room = await connect();
    const limits = record(room, 'limitExceeded', 'trackPublished');
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      f.server.answer(conn, m, { rejected: [{ mid: '0', code: 'forbidden' }] });
      return true;
    };
    expect(await code(room.localParticipant.publishCamera())).toBe('forbidden');
    expect(f.captures[0]!.track.stopped).toBe(true);
    expect(room.localParticipant.publications.size).toBe(0);
    expect(f.pc().transceivers[0]!.direction).toBe('inactive');
    expect(limits).toEqual([]);

    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      const mid = String((m['publications'] as Msg[])[0]!['mid']);
      f.server.answer(conn, m, { rejected: [{ mid, code: 'limit_exceeded' }] });
      return true;
    };
    expect(await code(room.localParticipant.publishMicrophone())).toBe('limit_exceeded');
    expect(names(limits)).toEqual(['limitExceeded']);
    expect(limits[0]![1]['limit']).toBe('publish_tracks');
  });

  it('says in the timeout message where the publish stood', async () => {
    const room = await connect();
    // The server takes the offer and never answers.
    f.server.intercept = (_conn, m) => m['type'] === 'offer';
    const p = room.localParticipant.publishCamera().catch((x: unknown) => x);
    await vi.advanceTimersByTimeAsync(15_000);
    const e = (await p) as PurpleumeError;
    expect(e.code).toBe('timeout');
    expect(e.message).toMatch(/^publish timed out after 15000 ms \(camera in an offer sent 15\.0 s ago; .+\)$/);
    expect(f.captures[0]!.track.stopped).toBe(true);
  });

  it('checks grants, state and arguments before capturing', async () => {
    f.server.grants = { publish: true, subscribe: true, sources: ['microphone'] };
    const room = await connect();
    const lp = room.localParticipant;
    expect(await code(lp.publishCamera())).toBe('forbidden');
    expect(await code(lp.publishScreen())).toBe('forbidden');
    expect(f.captures).toHaveLength(0);
    expect(await code(lp.publishTrack(videoTrack(), { source: 'microphone' }))).toBe('invalid_request');
    const ended = new FakeMediaStreamTrack('audio');
    ended.stop();
    expect(await code(lp.publishTrack(ended as unknown as MediaStreamTrack, { source: 'microphone' }))).toBe('invalid_request');
    await lp.publishMicrophone();
    expect(await code(lp.publishMicrophone())).toBe('invalid_request');
    await room.disconnect();
    expect(await code(lp.publishMicrophone())).toBe('not_connected');
  });

  it('refuses camera and screen video in an audio room before capturing; the microphone works', async () => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      f.server.joined(conn, m, {
        limits: {
          maxPublishTracks: 4,
          maxSubscribeTracks: 50,
          maxParticipants: 50,
          maxCameraBitrate: 0,
          maxScreenBitrate: 0,
          maxResolution: 'audio',
          maxMessageBytes: 65_536,
        },
      });
      return true;
    };
    const room = await connect();
    const lp = room.localParticipant;
    expect(room.limits?.maxResolution).toBe('audio');
    expect(await code(lp.publishCamera())).toBe('forbidden');
    expect(await code(lp.publishScreen())).toBe('forbidden');
    const own = videoTrack();
    expect(await code(lp.publishTrack(own, { source: 'camera' }))).toBe('forbidden');
    expect(own.readyState).toBe('live');
    expect(f.captures).toHaveLength(0);
    expect(f.server.conn.of('offer')).toHaveLength(0);
    await lp.publishMicrophone();
    expect(f.server.conn.of('offer')).toHaveLength(1);
  });

  it('maps capture failures to device errors', async () => {
    const room = await connect();
    f.failCapture(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    expect(await code(room.localParticipant.publishCamera())).toBe('device_permission_denied');
    f.failCapture(Object.assign(new Error('none'), { name: 'NotFoundError' }));
    expect(await code(room.localParticipant.publishMicrophone())).toBe('device_not_found');
    f.failCapture(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
    const e = (await room.localParticipant.publishCamera().catch((x: unknown) => x)) as PurpleumeError;
    expect(e.code).toBe('device_in_use');
    expect((e.cause as Error).message).toBe('busy');
    expect(f.server.conn.of('offer')).toHaveLength(0);
  });

  it('unpublishes: inactive transceiver, offer without it, owned track stopped', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera();
    const mic = await lp.publishMicrophone();
    const el = element();
    cam.track.attach(el);
    const seen = record(room, 'trackUnpublished');
    await lp.unpublish('camera');

    const t = f.pc().byMid('0');
    expect(t.direction).toBe('inactive');
    expect(t.stopped).toBe(false);
    expect(t.sender.track).toBeNull();
    expect(f.captures[0]!.track.stopped).toBe(true);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '1', source: 'microphone' }]);
    expect(names(seen)).toEqual(['trackUnpublished']);
    expect(seen[0]![1]['publication']).toBe(cam);
    expect(lp.publications.size).toBe(1);
    expect(cam.track.attachedElements).toHaveLength(0);
    expect(el.srcObject).toBeNull();

    // A track the application owns is never stopped.
    const own = new FakeMediaStreamTrack('video');
    const pub = await lp.publishTrack(own as unknown as MediaStreamTrack, { source: 'camera' });
    // The idle send transceiver is reused, and gets a new track sid.
    expect(f.pc().transceivers).toHaveLength(2);
    expect(f.pc().byMid('0').direction).toBe('sendonly');
    expect(pub.sid).not.toBe(cam.sid);
    await lp.unpublish(pub);
    expect(own.stopped).toBe(false);
    await lp.unpublish(mic);
    await lp.unpublish('screen'); // nothing matches: no-op
    expect(f.server.conn.last('offer')!['publications']).toEqual([]);
  });

  it('unpublishes the screen when the user stops sharing from the browser UI', async () => {
    const room = await connect();
    const screen = await room.localParticipant.publishScreen();
    expect(f.captures[0]!.api).toBe('display');
    expect(f.captures[0]!.constraints).toEqual({ video: { frameRate: { ideal: 15 } }, audio: false });
    expect(f.captures[0]!.track.contentHint).toBe('detail');
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'screen' }]);
    const seen = record(room, 'trackUnpublished');
    f.captures[0]!.track.end();
    await flush();
    expect(names(seen)).toEqual(['trackUnpublished']);
    expect(seen[0]![1]['publication']).toBe(screen);
    expect(f.server.conn.last('offer')!['publications']).toEqual([]);
  });
});

describe('subscribing', () => {
  it('auto-subscribes to tracks present at join and published later', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const seen = record(room, 'trackPublished', 'trackSubscribed', 'participantJoined');
    await flush();

    const conn = f.server.conn;
    expect(conn.last('offer')!['subscriptions']).toEqual([{ mid: '0', trackSid: 'tr_a' }]);
    expect(conn.last('offer')!['publications']).toEqual([]);
    const t0 = f.pc().byMid('0');
    expect(t0.direction).toBe('recvonly');
    const pubA = room.remoteParticipants.get('user-7')!.getPublication('camera')!;
    expect(pubA.subscribed).toBe(true);
    // Media is mapped by mid: the track is the receiver of that transceiver.
    expect(pubA.track!.mediaStreamTrack).toBe(t0.receiver.track);
    expect(names(seen)).toEqual(['trackSubscribed']);
    expect(seen[0]![1]['track']).toBe(pubA.track);

    conn.send({ type: 'participantJoined', participant: wireParticipant(8) });
    conn.send({ type: 'trackPublished', participantSid: 'pa_remote_8', track: wireTrack('tr_c', 'microphone') });
    await flush();
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a' },
      { mid: '1', trackSid: 'tr_c' },
    ]);
    expect(names(seen)).toEqual(['trackSubscribed', 'participantJoined', 'trackPublished', 'trackSubscribed']);
    const p8 = room.remoteParticipants.get('user-8')!;
    expect(seen[3]![1]['participant']).toBe(p8);
    expect(p8.getPublication('microphone')!.track!.kind).toBe('audio');
    expect(f.pc().byMid('1').kind).toBe('audio');
  });

  it('does not subscribe with autoSubscribe off until subscribe() is called', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect({ autoSubscribe: false });
    const conn = f.server.conn;
    conn.send({ type: 'trackPublished', participantSid: 'pa_remote_7', track: wireTrack('tr_b', 'microphone') });
    await flush();
    expect(conn.of('offer')).toHaveLength(0);
    expect(f.pc().transceivers).toHaveLength(0);

    const pub = room.remoteParticipants.get('user-7')!.getPublication('microphone')!;
    expect(pub.subscribed).toBe(false);
    expect(pub.track).toBeUndefined();
    const p = pub.subscribe();
    expect(pub.subscribed).toBe(true);
    const track = await p;
    expect(conn.last('offer')!['subscriptions']).toEqual([{ mid: '0', trackSid: 'tr_b' }]);
    expect(pub.track).toBe(track);
    expect(track.sid).toBe('tr_b');
    // Already subscribed: resolves with the same track and sends nothing.
    expect(await pub.subscribe()).toBe(track);
    expect(conn.of('offer')).toHaveLength(1);
  });

  it('unsubscribes with an inactive transceiver and reuses the mid only for receiving', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'screen')])];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const pubA = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const track = pubA.track!;
    const el = track.attach();
    const seen = record(room, 'trackUnsubscribed');
    // The README's handler: the elements are still attached inside the listener.
    let removed: unknown[] = [];
    room.on('trackUnsubscribed', ({ track: t }) => { removed = t.detach(); });

    await pubA.unsubscribe();
    expect(removed).toEqual([el]);
    const t0 = f.pc().byMid('0');
    expect(t0.direction).toBe('inactive');
    expect(t0.stopped).toBe(false);
    expect(conn.last('offer')!['subscriptions']).toEqual([{ mid: '1', trackSid: 'tr_b' }]);
    expect(pubA.subscribed).toBe(false);
    expect(pubA.track).toBeUndefined();
    expect(names(seen)).toEqual(['trackUnsubscribed']);
    expect(seen[0]![1]['track']).toBe(track);
    expect(track.attachedElements).toHaveLength(0);
    expect(el.srcObject).toBeNull();
    await pubA.unsubscribe(); // no-op
    expect(conn.of('offer')).toHaveLength(2);

    // Publishing video must not take over the idle recvonly mid.
    await room.localParticipant.publishTrack(videoTrack(), { source: 'camera' });
    expect(f.pc().transceivers).toHaveLength(3);
    expect(t0.direction).toBe('inactive');
    expect(conn.last('offer')!['publications']).toEqual([{ mid: '2', source: 'camera' }]);

    // Subscribing again reuses it.
    await pubA.subscribe();
    expect(f.pc().transceivers).toHaveLength(3);
    expect(t0.direction).toBe('recvonly');
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '1', trackSid: 'tr_b' },
      { mid: '0', trackSid: 'tr_a' },
    ]);
    expect(f.pc().transceivers.every((t) => !t.stopped)).toBe(true);
  });

  it('frees the subscription when the track is unpublished or the participant leaves', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const seen = record(room, 'trackUnsubscribed', 'trackUnpublished', 'participantLeft');
    const pubA = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;

    conn.send({ type: 'trackUnpublished', participantSid: 'pa_remote_7', trackSid: 'tr_a' });
    await flush();
    expect(names(seen)).toEqual(['trackUnsubscribed', 'trackUnpublished']);
    expect(room.remoteParticipants.get('user-7')!.publications.size).toBe(0);
    expect(conn.last('offer')!['subscriptions']).toEqual([{ mid: '1', trackSid: 'tr_b' }]);
    expect(await code(pubA.subscribe())).toBe('not_connected');

    conn.send({ type: 'participantLeft', participantSid: 'pa_remote_8', reason: 'left' });
    await flush();
    expect(names(seen)).toEqual(['trackUnsubscribed', 'trackUnpublished', 'trackUnsubscribed', 'trackUnpublished', 'participantLeft']);
    expect(seen.at(-1)![1]['reason']).toBe('left');
    expect(room.remoteParticipants.has('user-8')).toBe(false);
    expect(conn.last('offer')!['subscriptions']).toEqual([]);
    expect(f.pc().transceivers.map((t) => t.direction)).toEqual(['inactive', 'inactive']);
  });

  it('surfaces rejected subscriptions as errors', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'microphone')])];
    const room = await connect({ autoSubscribe: false });
    const seen = record(room, 'limitExceeded', 'trackSubscribed');
    const p = room.remoteParticipants.get('user-7')!;
    let reject = 'not_found';
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      const subs = m['subscriptions'] as Msg[];
      f.server.answer(conn, m, { rejected: subs.map((s) => ({ mid: String(s['mid']), code: reject })) });
      return true;
    };
    const pubA = p.publications.get('tr_a')!;
    expect(await code(pubA.subscribe())).toBe('not_connected');
    expect(pubA.subscribed).toBe(false);
    expect(f.pc().byMid('0').direction).toBe('inactive');

    reject = 'limit_exceeded';
    expect(await code(p.publications.get('tr_b')!.subscribe())).toBe('limit_exceeded');
    expect(names(seen)).toEqual(['limitExceeded']);
    expect(seen[0]![1]['limit']).toBe('subscribe_tracks');
  });

  it('refuses to subscribe without the grant', async () => {
    f.server.grants = { publish: true, subscribe: false, sources: ['camera'] };
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    expect(f.server.conn.of('offer')).toHaveLength(0);
    expect(await code(room.remoteParticipants.get('user-7')!.publications.get('tr_a')!.subscribe())).toBe('forbidden');
  });
});

describe('negotiation queue', () => {
  it('keeps one offer outstanding and coalesces later changes into the next one', async () => {
    const room = await connect();
    const conn = f.server.conn;
    f.server.autoAnswer = false;

    const mic = room.localParticipant.publishMicrophone();
    await flush();
    expect(conn.of('offer')).toHaveLength(1);

    // Three more changes while the first offer is unanswered.
    conn.send({ type: 'participantJoined', participant: wireParticipant(7) });
    conn.send({ type: 'trackPublished', participantSid: 'pa_remote_7', track: wireTrack('tr_a') });
    conn.send({ type: 'trackPublished', participantSid: 'pa_remote_7', track: wireTrack('tr_b', 'microphone') });
    conn.send({ type: 'negotiate', iceRestart: false, reason: 'test' });
    const cam = room.localParticipant.publishTrack(videoTrack(), { source: 'camera' });
    await flush();
    expect(conn.of('offer')).toHaveLength(1);

    f.server.autoAnswer = true;
    f.server.answer(conn, conn.of('offer')[0]!);
    await flush();
    await Promise.all([mic, cam]);
    const offers = conn.of('offer');
    expect(offers).toHaveLength(2);
    expect(offers[1]!['id']).toBeGreaterThan(offers[0]!['id'] as number);
    expect(offers[1]!['publications']).toEqual([
      { mid: '0', source: 'microphone' },
      { mid: '1', source: 'camera' },
    ]);
    expect(offers[1]!['subscriptions']).toEqual([
      { mid: '2', trackSid: 'tr_a' },
      { mid: '3', trackSid: 'tr_b' },
    ]);
    // The publication keeps its sid across offers.
    expect((await mic).sid).toBe('tr_pub_1');
  });

  it('rolls back and fails the new publication on negotiation_failed', async () => {
    const room = await connect();
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'offer') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'negotiation_failed', message: 'no common codec', fatal: false });
      return true;
    };
    expect(await code(room.localParticipant.publishMicrophone())).toBe('connection_failed');
    expect(f.pc().localDescriptions.at(-1)).toEqual({ type: 'rollback' });
    expect(room.state).toBe('connected');
    expect(room.localParticipant.publications.size).toBe(0);
  });

  it('fails the publication when the browser cannot create an offer', async () => {
    const room = await connect();
    const { FakeRTCPeerConnection } = await import('./fakes.js');
    FakeRTCPeerConnection.failNextOffer = true;
    expect(await code(room.localParticipant.publishMicrophone())).toBe('connection_failed');
    expect(f.server.conn.of('offer')).toHaveLength(0);
    // The room keeps working.
    await room.localParticipant.publishMicrophone();
    expect(room.localParticipant.publications.size).toBe(1);
  });

  it('applies new iceServers from negotiate before offering, with an ICE restart when asked', async () => {
    const room = await connect();
    await room.localParticipant.publishMicrophone();
    const conn = f.server.conn;
    const fresh = [{ urls: ['turn:turn.sjc.purpleume.com:3478?transport=udp'], username: 'new-user', credential: 'new-credential' }];
    conn.send({ type: 'negotiate', iceRestart: true, iceServers: fresh, reason: 'credentials_refresh' });
    await flush();

    const pc = f.pc();
    expect(pc.configurations).toHaveLength(1);
    expect(pc.configurations[0]!['iceServers']).toEqual(fresh);
    expect(pc.configurations[0]!['bundlePolicy']).toBe('max-bundle');
    expect(pc.offerOptions.at(-1)).toEqual({ iceRestart: true });
    expect(conn.of('offer')).toHaveLength(2);
    expect(conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'microphone' }]);

    conn.send({ type: 'negotiate', iceRestart: false });
    await flush();
    expect(pc.offerOptions.at(-1)).toEqual({});
    expect(pc.configurations).toHaveLength(1);
    expect(conn.of('offer')).toHaveLength(3);
  });

  it('trickles local candidates and queues remote ones until the answer is applied', async () => {
    await connect();
    const conn = f.server.conn;
    const pc = f.pc();
    const init = { candidate: 'candidate:1 1 udp 2130706431 198.51.100.10 40012 typ host', sdpMid: '0', sdpMLineIndex: 0 };
    pc.onicecandidate?.({ candidate: { toJSON: () => init } });
    pc.onicecandidate?.({ candidate: null });
    expect(conn.of('candidate')).toHaveLength(1);
    expect(conn.last('candidate')!['candidate']).toEqual(init);

    conn.send({ type: 'candidate', candidate: init });
    await flush();
    expect(pc.remoteCandidates).toHaveLength(0);
    conn.send({ type: 'trackPublished', participantSid: 'nobody', track: wireTrack('tr_x') });
    conn.send({ type: 'negotiate', iceRestart: false });
    await flush();
    expect(pc.remoteCandidates).toEqual([init]);
    conn.send({ type: 'candidate', candidate: init });
    await flush();
    expect(pc.remoteCandidates).toHaveLength(2);
  });

  it('restarts ICE by itself when ICE fails', async () => {
    await connect();
    f.pc().ice('failed');
    await flush();
    expect(f.pc().offerOptions.at(-1)).toEqual({ iceRestart: true });
    f.pc().ice('disconnected');
    await vi.advanceTimersByTimeAsync(2999);
    expect(f.server.conn.of('offer')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.server.conn.of('offer')).toHaveLength(2);
  });
});

describe('mute', () => {
  it('mutes locally and tells the server', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const seen = record(room, 'trackMuted');
    await room.localParticipant.setMuted('microphone', true);
    const conn = f.server.conn;
    expect(conn.last('mute')).toMatchObject({ type: 'mute', trackSid: mic.sid, muted: true });
    expect(mic.muted).toBe(true);
    expect(f.captures[0]!.track.enabled).toBe(false);
    expect(f.captures[0]!.track.stopped).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]![1]).toMatchObject({ participant: room.localParticipant, publication: mic, muted: true });

    await room.localParticipant.setMuted(mic, true); // already muted: nothing sent
    expect(conn.of('mute')).toHaveLength(1);
    await room.localParticipant.setMuted(mic, false);
    expect(conn.last('mute')).toMatchObject({ trackSid: mic.sid, muted: false });
    expect(mic.muted).toBe(false);
    expect(f.captures[0]!.track.enabled).toBe(true);
    await room.localParticipant.setMuted('camera', true); // nothing matches
    expect(conn.of('mute')).toHaveLength(2);
    expect(conn.of('offer')).toHaveLength(1); // no SDP exchange for mute
  });

  const serverMute = (room: Room, trackSid: string, muted: boolean): void =>
    f.server.conn.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid, muted, by: 'server' });

  it('follows a server mute and refuses an unmute locally, before any media leaves', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    const conn = f.server.conn;
    const seen = record(room, 'trackMuted');
    serverMute(room, mic.sid, true);
    await flush();
    expect(mic.muted).toBe(true);
    expect(mic.mutedByServer).toBe(true);
    expect(mic.mutedByPublisher).toBe(false);
    expect(media.enabled).toBe(false);

    const refused = await room.localParticipant.setMuted(mic, false).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PurpleumeError);
    expect((refused as PurpleumeError).code).toBe('forbidden');
    await room.localParticipant.setMuted('microphone', false).catch(() => undefined);
    expect(media.enabled).toBe(false);
    expect(conn.of('mute')).toEqual([]);
    expect(seen.map(([, e]) => e['muted'])).toEqual([true]);
    expect(room.state).toBe('connected');

    // Lifted, and the user had not muted: the microphone sends again.
    serverMute(room, mic.sid, false);
    await flush();
    expect(mic.muted).toBe(false);
    expect(mic.mutedByServer).toBe(false);
    expect(media.enabled).toBe(true);
    expect(seen.map(([, e]) => e['muted'])).toEqual([true, false]);
  });

  it('keeps the user muted when the server lifts its mute, if the user muted meanwhile', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    const conn = f.server.conn;
    serverMute(room, mic.sid, true);
    await flush();
    const seen = record(room, 'trackMuted');

    // Muting is the user's to say even while the server mutes the track: the server takes it as the publisher's.
    await room.localParticipant.setMuted(mic, true);
    expect(conn.of('mute')).toMatchObject([{ trackSid: mic.sid, muted: true }]);
    expect(mic.muted).toBe(true);
    expect(mic.mutedByPublisher).toBe(true);
    expect(mic.mutedByServer).toBe(true);
    // Same `muted`, but who holds it changed.
    expect(seen.map(([, e]) => e['muted'])).toEqual([true]);

    // The server lifts its mute; the publisher's still stands, so it states `muted: true` (control.go Mute).
    serverMute(room, mic.sid, true);
    await flush();
    expect(mic.mutedByServer).toBe(false);
    expect(mic.mutedByPublisher).toBe(true);
    expect(mic.muted).toBe(true);
    expect(media.enabled).toBe(false);
    expect(conn.of('mute')).toHaveLength(1);

    // A second server mute is a mute again, not a lift.
    serverMute(room, mic.sid, true);
    await flush();
    expect(mic.mutedByServer).toBe(true);
    serverMute(room, mic.sid, true);
    await flush();
    expect(mic.mutedByServer).toBe(false);

    // Only the user unmutes it.
    await room.localParticipant.setMuted(mic, false);
    expect(conn.last('mute')).toMatchObject({ trackSid: mic.sid, muted: false });
    expect(mic.muted).toBe(false);
    expect(media.enabled).toBe(true);
  });

  it('keeps the user muted when the lift crosses the user mute on the way', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    serverMute(room, mic.sid, true);
    await flush();
    await room.localParticipant.setMuted(mic, true);
    // The server lifted its mute before it read our `mute`: it states `muted: false`.
    serverMute(room, mic.sid, false);
    await flush();
    expect(mic.mutedByServer).toBe(false);
    expect(mic.muted).toBe(true);
    expect(media.enabled).toBe(false);
  });

  it('takes the mute back when the server mutes the track while an unmute is on its way', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    const media = f.captures[0]!.track;
    await room.localParticipant.setMuted(mic, true);
    f.server.intercept = (c, m) => {
      if (m['type'] !== 'mute') return false;
      // The REST mute came first; the unmute is then refused.
      c.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: mic.sid, muted: true, by: 'server' });
      c.send({ type: 'error', replyTo: m['id'], code: 'forbidden', message: 'track was muted by the server', fatal: false });
      return true;
    };
    await room.localParticipant.setMuted(mic, false);
    await flush();
    expect(mic.muted).toBe(true);
    expect(mic.mutedByServer).toBe(true);
    // The server still holds the publisher's mute: so does the SDK.
    expect(mic.mutedByPublisher).toBe(true);
    expect(media.enabled).toBe(false);
    f.server.intercept = undefined;

    // So the lift says `muted: true`, and the track stays muted until the user unmutes it.
    serverMute(room, mic.sid, true);
    await flush();
    expect(mic.mutedByServer).toBe(false);
    expect(mic.muted).toBe(true);
    expect(f.server.conn.of('mute')).toHaveLength(2);
  });

  it('applies a server mute of a new publication that arrives before its answer is applied', async () => {
    const room = await connect();
    f.server.intercept = (c, m) => {
      if (m['type'] !== 'offer') return false;
      // The server tells the publisher of a muted source right after the answer;
      // the SDK may still be applying the answer then.
      c.send({ type: 'trackMuted', participantSid: room.localParticipant.sid, trackSid: 'tr_pub_1', muted: true, by: 'server' });
      f.server.answer(c, m);
      return true;
    };
    const seen = record(room, 'trackMuted');
    const mic = await room.localParticipant.publishMicrophone();
    expect(mic.sid).toBe('tr_pub_1');
    expect(mic.muted).toBe(true);
    expect(mic.mutedByServer).toBe(true);
    expect(f.captures[0]!.track.enabled).toBe(false);
    // Known before `trackPublished`: no event of its own.
    expect(seen).toEqual([]);
    // Not a lift of anything: it is the first word on this track.
    expect(f.server.conn.of('mute')).toEqual([]);
  });

  it('reports remote mute changes', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a', 'microphone', { muted: true })])];
    const room = await connect({ autoSubscribe: false });
    const pub = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    expect(pub.muted).toBe(true);
    const seen = record(room, 'trackMuted');
    f.server.conn.send({ type: 'trackMuted', participantSid: 'pa_remote_7', trackSid: 'tr_a', muted: false, by: 'publisher' });
    await flush();
    expect(pub.muted).toBe(false);
    expect(seen[0]![1]).toMatchObject({ publication: pub, muted: false });
  });
});

describe('moderation', () => {
  const flagged = (trackSid: string, participantSid: string, action = 'blur'): Msg => ({
    type: 'moderation',
    trackSid,
    participantSid,
    state: 'flagged',
    category: 'sexual',
    action,
    incidentId: 'inc_1',
  });

  it('moves an element attached to another track without a detach, cover and all', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const b = room.remoteParticipants.get('user-8')!.publications.get('tr_b')!;
    const el = element();
    a.track!.attach(el);
    conn.send(flagged('tr_b', 'pa_remote_8'));
    await flush();
    // Attached to b without being detached from a: a lets go of it.
    b.track!.attach(el);
    expect(a.track!.attachedElements).toEqual([]);
    expect(b.track!.attachedElements).toEqual([el]);
    expect(el.style.filter).toBe(BLUR_FILTER);
    // What happens to a no longer reaches the element: a flag of a and its clear leave b's blur on.
    conn.send(flagged('tr_a', 'pa_remote_7'));
    await flush();
    conn.send({ ...flagged('tr_a', 'pa_remote_7'), state: 'clear' });
    await flush();
    expect(el.style.filter).toBe(BLUR_FILTER);
    a.track!.detach();
    expect(el.style.filter).toBe(BLUR_FILTER);
    expect((el.srcObject as unknown as { getTracks(): unknown[] }).getTracks()).toEqual([b.track!.mediaStreamTrack]);
    // And back again.
    a.track!.attach(el);
    expect(b.track!.attachedElements).toEqual([]);
    expect(el.style.filter).toBe('');
  });

  it('blurs attached elements while flagged with action blur and restores them on clear', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const p = room.remoteParticipants.get('user-7')!;
    const pub = p.publications.get('tr_a')!;
    const created = pub.track!.attach() as unknown as ReturnType<typeof element>;
    const own = element();
    own.style.filter = 'grayscale(1)';
    pub.track!.attach(own);
    expect(created.tagName).toBe('video');
    expect(created.autoplay).toBe(true);
    expect(created.muted).toBe(false);
    expect(created.style.filter).toBe('');
    const seen = record(room, 'moderation');

    conn.send(flagged('tr_a', 'pa_remote_7'));
    await flush();
    expect(pub.moderation).toBe('flagged');
    expect(created.style.filter).toBe(BLUR_FILTER);
    expect(own.style.filter).toBe(BLUR_FILTER);
    expect(seen[0]![1]).toMatchObject({ participant: p, publication: pub, state: 'flagged', category: 'sexual', action: 'blur', incidentId: 'inc_1' });
    // Elements attached while flagged are blurred too; detaching removes the blur.
    const late = element();
    pub.track!.attach(late);
    expect(late.style.filter).toBe(BLUR_FILTER);
    pub.track!.detach(late);
    expect(late.style.filter).toBe('');

    conn.send({ ...flagged('tr_a', 'pa_remote_7'), state: 'clear' });
    await flush();
    expect(pub.moderation).toBe('clear');
    expect(created.style.filter).toBe('');
    expect(own.style.filter).toBe('grayscale(1)');
    expect(seen[1]![1]).toMatchObject({ state: 'clear', action: 'blur' });
  });

  it('applies the state a late joiner learns from joined and trackPublished', async () => {
    f.server.participants = [
      wireParticipant(7, [wireTrack('tr_a', 'camera', { moderation: 'flagged', moderationAction: 'blur' })]),
    ];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const pubA = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    expect(pubA.moderation).toBe('flagged');
    const elA = element();
    pubA.track!.attach(elA);
    expect(elA.style.filter).toBe(BLUR_FILTER);

    conn.send({
      type: 'trackPublished',
      participantSid: 'pa_remote_7',
      track: wireTrack('tr_s', 'screen', { moderation: 'flagged', moderationAction: 'blur' }),
    });
    await flush();
    const pubS = room.remoteParticipants.get('user-7')!.publications.get('tr_s')!;
    const elS = element();
    pubS.track!.attach(elS);
    expect(elS.style.filter).toBe(BLUR_FILTER);

    const seen = record(room, 'moderation');
    conn.send({ type: 'moderation', trackSid: 'tr_a', participantSid: 'pa_remote_7', state: 'clear', category: 'sexual', action: 'blur' });
    await flush();
    expect(elA.style.filter).toBe('');
    expect(elS.style.filter).toBe(BLUR_FILTER);
    // No incidentId from the server: none on the event.
    expect('incidentId' in seen[0]![1]).toBe(false);
  });

  it('blurs the local preview too: the publisher receives moderation for its own track', async () => {
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    expect(self.muted).toBe(true);
    const seen = record(room, 'moderation');
    f.server.conn.send(flagged(cam.sid, room.localParticipant.sid));
    await flush();
    expect(self.style.filter).toBe(BLUR_FILTER);
    expect(cam.moderation).toBe('flagged');
    expect(seen[0]![1]['participant']).toBe(room.localParticipant);
  });

  it('does not blur for notify or unknown actions and shows a placeholder for block', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const conn = f.server.conn;
    const pub = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    pub.track!.attach(el);
    const seen = record(room, 'moderation');
    // `block`: the server stops forwarding; the element must not keep showing the last frame.
    for (const [action, filter] of [['notify', ''], ['block', PLACEHOLDER_FILTER], ['something_new', '']] as const) {
      conn.send(flagged('tr_a', 'pa_remote_7', action));
      await flush();
      expect(el.style.filter).toBe(filter);
    }
    // An unknown action is surfaced as notify.
    expect(seen.map(([, e]) => e['action'])).toEqual(['notify', 'block', 'notify']);
    conn.send(flagged('tr_a', 'pa_remote_7', 'block'));
    conn.send({ ...flagged('tr_a', 'pa_remote_7', 'block'), state: 'clear' });
    await flush();
    expect(el.style.filter).toBe('');
  });

  it('with autoBlur off does not blur a track flagged with blur', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const manual = await connect({ moderation: { autoBlur: false } });
    await flush();
    const pub2 = manual.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el2 = element();
    pub2.track!.attach(el2);
    const seen2 = record(manual, 'moderation');
    f.server.conn.send(flagged('tr_a', 'pa_remote_7'));
    await flush();
    expect(el2.style.filter).toBe('');
    expect(seen2).toHaveLength(1);
    expect(pub2.moderation).toBe('flagged');
  });

  it('with autoBlur off still shows the placeholder for block, remote and local preview alike', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect({ moderation: { autoBlur: false } });
    await flush();
    const conn = f.server.conn;
    const pub = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    pub.track!.attach(el);
    conn.send(flagged('tr_a', 'pa_remote_7', 'block'));
    await flush();
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
    conn.send({ ...flagged('tr_a', 'pa_remote_7', 'block'), state: 'clear' });
    await flush();
    expect(el.style.filter).toBe('');

    const cam = await room.localParticipant.publishCamera();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    conn.send(flagged(cam.sid, room.localParticipant.sid, 'block'));
    await flush();
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);
    conn.send(flagged(cam.sid, room.localParticipant.sid, 'blur'));
    await flush();
    expect(self.style.filter).toBe('');
  });

  it('tracks moderation availability', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_m', 'microphone')])];
    const room = await connect({ autoSubscribe: false });
    const seen = record(room, 'moderationStatus');
    const pubs = room.remoteParticipants.get('user-7')!.publications;
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    await flush();
    expect(room.moderationStatus).toEqual({ available: false, failMode: 'closed' });
    expect(seen[0]![1]).toEqual({ available: false, failMode: 'closed' });
    expect(pubs.get('tr_a')!.moderation).toBe('unavailable');
    expect(pubs.get('tr_m')!.moderation).toBe('off');
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed' });
    await flush();
    expect(pubs.get('tr_a')!.moderation).toBe('clear');
  });

  it('shows a placeholder for moderated video while moderation is down with fail mode closed', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_o', 'screen', { moderation: 'off' })])];
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const el = element();
    const unmoderated = element();
    p.publications.get('tr_a')!.track!.attach(el);
    p.publications.get('tr_o')!.track!.attach(unmoderated);
    const cam = await room.localParticipant.publishCamera();
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;

    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    await flush();
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);
    expect(cam.moderation).toBe('unavailable');
    // Video that is not moderated keeps flowing and stays visible.
    expect(unmoderated.style.filter).toBe('');

    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed', processedIn: 'ams' });
    await flush();
    expect(el.style.filter).toBe('');
    expect(self.style.filter).toBe('');
    expect(cam.moderation).toBe('clear');

    // Fail mode open: unavailable, but nothing is withheld and nothing is covered.
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'open' });
    await flush();
    expect(p.publications.get('tr_a')!.moderation).toBe('unavailable');
    expect(el.style.filter).toBe('');
  });
});

describe('trackModerationStatus', () => {
  const status = (trackSid: string, participantSid: string, moderation: string, extra: Msg = {}): Msg => ({
    type: 'trackModerationStatus',
    trackSid,
    participantSid,
    moderation,
    failMode: 'closed',
    ...extra,
  });

  it('updates the publication, emits the event and covers only that track while unavailable and closed', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_s', 'screen')])];
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    const elA = element();
    const elS = element();
    elA.style.filter = 'sepia(1)';
    a.track!.attach(elA);
    p.publications.get('tr_s')!.track!.attach(elS);
    const seen = record(room, 'trackModerationStatus', 'moderationStatus');

    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable', { reason: 'project_concurrency' }));
    await flush();
    expect(a.moderation).toBe('unavailable');
    expect(elA.style.filter).toBe(PLACEHOLDER_FILTER);
    expect(elS.style.filter).toBe('');
    expect(seen).toEqual([
      ['trackModerationStatus', { participant: p, publication: a, moderation: 'unavailable', reason: 'project_concurrency', failMode: 'closed' }],
    ]);
    // The room as a whole is still available.
    expect(room.moderationStatus.available).toBe(true);
    // An element attached meanwhile is covered too.
    const late = element();
    a.track!.attach(late);
    expect(late.style.filter).toBe(PLACEHOLDER_FILTER);

    f.server.conn.send(status('tr_a', 'pa_remote_7', 'clear'));
    await flush();
    expect(a.moderation).toBe('clear');
    expect(elA.style.filter).toBe('sepia(1)');
    expect(late.style.filter).toBe('');
    expect(seen[1]).toEqual(['trackModerationStatus', { participant: p, publication: a, moderation: 'clear', failMode: 'closed' }]);
    expect('reason' in seen[1]![1]).toBe(false);
  });

  it('accepts unknown reasons, keeps the track visible with fail mode open, and ignores unknown states', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    const seen = record(room, 'trackModerationStatus');

    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable', { reason: 'reason_from_the_future', failMode: 'open' }));
    await flush();
    expect(a.moderation).toBe('unavailable');
    expect(el.style.filter).toBe('');
    expect(seen[0]![1]).toMatchObject({ reason: 'reason_from_the_future', failMode: 'open' });

    // A fail mode the SDK does not know is `open`; a state it does not know changes nothing.
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable', { failMode: 'half_open' }));
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'quarantined'));
    f.server.conn.send(status('tr_gone', 'pa_remote_7', 'unavailable'));
    await flush();
    expect(seen.map(([, e]) => [e['moderation'], e['failMode']])).toEqual([
      ['unavailable', 'open'],
      ['unavailable', 'open'],
    ]);
    expect(a.moderation).toBe('unavailable');
    expect(room.state).toBe('connected');
  });

  it('takes "off": the track is no longer moderated, its cover is lifted and an outage leaves it alone', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'screen')])];
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    const b = p.publications.get('tr_b')!;
    const elA = element();
    const elB = element();
    a.track!.attach(elA);
    b.track!.attach(elB);
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable', { reason: 'project_concurrency' }));
    f.server.conn.send({ type: 'moderation', trackSid: 'tr_b', participantSid: 'pa_remote_7', state: 'flagged', category: 'sexual', action: 'blur' });
    await flush();
    expect([elA.style.filter, elB.style.filter]).toEqual([PLACEHOLDER_FILTER, BLUR_FILTER]);
    const seen = record(room, 'trackModerationStatus');

    f.server.conn.send(status('tr_a', 'pa_remote_7', 'off', { failMode: 'open' }));
    // Even without the `moderation {state: "clear"}` that should come first, "off" lifts a flag.
    f.server.conn.send(status('tr_b', 'pa_remote_7', 'off', { failMode: 'open' }));
    await flush();
    expect([a.moderation, b.moderation]).toEqual(['off', 'off']);
    expect([elA.style.filter, elB.style.filter]).toEqual(['', '']);
    expect(seen).toEqual([
      ['trackModerationStatus', { participant: p, publication: a, moderation: 'off', failMode: 'open' }],
      ['trackModerationStatus', { participant: p, publication: b, moderation: 'off', failMode: 'open' }],
    ]);

    // A track that is not moderated is not made unavailable by an outage.
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    await flush();
    expect(a.moderation).toBe('off');
    expect(elA.style.filter).toBe('');
  });

  it('removes the placeholder when moderationStatus reports recovery, unless the track is named again', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'screen')])];
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    const b = p.publications.get('tr_b')!;
    const elA = element();
    const elB = element();
    a.track!.attach(elA);
    b.track!.attach(elB);
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable', { reason: 'project_concurrency' }));
    f.server.conn.send(status('tr_b', 'pa_remote_7', 'unavailable', { reason: 'unsupported_codec' }));
    await flush();
    expect([elA.style.filter, elB.style.filter]).toEqual([PLACEHOLDER_FILTER, PLACEHOLDER_FILTER]);

    // The whole service went away and came back; only tr_b is still not analysed.
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed', processedIn: 'sjc' });
    f.server.conn.send(status('tr_b', 'pa_remote_7', 'unavailable', { reason: 'unsupported_codec' }));
    await flush();
    expect(a.moderation).toBe('clear');
    expect(elA.style.filter).toBe('');
    expect(b.moderation).toBe('unavailable');
    expect(elB.style.filter).toBe(PLACEHOLDER_FILTER);
  });

  it('applies the fail mode of the room to a track that is already unavailable when joining', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a', 'camera', { moderation: 'unavailable' })])];
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    expect(a.moderation).toBe('unavailable');
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'clear'));
    await flush();
    expect(el.style.filter).toBe('');
  });

  it('covers the local preview, also when the status arrives before the answer names the track', async () => {
    f.server.autoAnswer = false;
    const room = await connect();
    await flush();
    const seen = record(room, 'trackModerationStatus');
    const publishing = room.localParticipant.publishCamera();
    await flush();
    const conn = f.server.conn;
    // The server knows the track before the client does (it is tr_pub_1 in the fake).
    conn.send(status('tr_pub_1', room.localParticipant.sid, 'unavailable', { reason: 'node_concurrency' }));
    await flush();
    expect(seen).toEqual([]);
    f.server.answer(conn, conn.last('offer')!);
    const cam = await publishing;
    expect(cam.sid).toBe('tr_pub_1');
    expect(cam.moderation).toBe('unavailable');
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    expect(self.style.filter).toBe(PLACEHOLDER_FILTER);

    conn.send(status(cam.sid, room.localParticipant.sid, 'clear'));
    await flush();
    expect(cam.moderation).toBe('clear');
    expect(self.style.filter).toBe('');
    expect(seen.map(([, e]) => [e['participant'], e['moderation']])).toEqual([[room.localParticipant, 'clear']]);
  });

  it('keeps the placeholder for an unavailable track under fail mode closed with autoBlur off', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect({ moderation: { autoBlur: false } });
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    const seen = record(room, 'trackModerationStatus');
    // autoBlur turns off the blur only: a withheld track is always blacked out.
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'unavailable'));
    await flush();
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
    expect(a.moderation).toBe('unavailable');
    expect(seen).toHaveLength(1);
    f.server.conn.send(status('tr_a', 'pa_remote_7', 'clear'));
    await flush();
    expect(el.style.filter).toBe('');
  });
});

describe('moderation at join', () => {
  it('surfaces unmoderatedReason and that the local video is not moderated', async () => {
    f.server.moderation = { enabled: false, available: true, failMode: 'open', unmoderatedReason: 'remote_not_allowed' };
    const room = await connect();
    await flush();
    expect(room.localParticipant.videoModerated).toBe(false);
    expect(room.localParticipant.unmoderatedReason).toBe('remote_not_allowed');
    const cam = await room.localParticipant.publishCamera();
    expect(cam.moderation).toBe('off');
  });

  it('has no unmoderatedReason when moderation is on, or simply not asked for', async () => {
    const on = await connect();
    expect(on.localParticipant.unmoderatedReason).toBeUndefined();
    expect(on.localParticipant.videoModerated).toBe(true);
    f.server.moderation = { enabled: false, available: true, failMode: 'open' };
    const off = await connect();
    expect(off.localParticipant.unmoderatedReason).toBeUndefined();
  });

  it('rejects a join the region cannot moderate with forbidden and the reason, without retrying', async () => {
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({
        type: 'error',
        replyTo: m['id'],
        code: 'forbidden',
        message: 'moderation is required and not available in this region',
        fatal: true,
        reason: 'moderation_unavailable_in_region',
      });
      conn.close(4403);
      return true;
    };
    const error = await Room.connect(makeToken(), { logLevel: 'silent' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PurpleumeError);
    expect(error).toMatchObject({ code: 'forbidden', reason: 'moderation_unavailable_in_region', retryable: false });
    expect(f.server.conns).toHaveLength(1);
  });

  it('carries an unknown reason through and has none when the server gives none', async () => {
    const refuse = (reason: unknown) => {
      f.server.intercept = (conn, m) => {
        if (m['type'] !== 'join') return false;
        conn.send({ type: 'error', replyTo: m['id'], code: 'forbidden', message: 'no', fatal: true, ...(reason !== undefined ? { reason } : {}) });
        // The close frame is lost: the fatal error alone must still end the attempt for good.
        return true;
      };
    };
    refuse('something_new');
    const first = Room.connect(makeToken(), { logLevel: 'silent' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await first).toMatchObject({ code: 'forbidden', reason: 'something_new' });
    refuse(undefined);
    const second = Room.connect(makeToken(), { logLevel: 'silent' }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1100);
    const plain = (await second) as PurpleumeError;
    expect(plain.code).toBe('forbidden');
    expect('reason' in plain).toBe(false);
  });
});

describe('reconnection', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  it('resumes after a socket drop: same session, ICE restart, complete state', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const token = makeToken();
    const room = await Room.connect(token, { logLevel: 'silent' });
    rooms.push(room);
    const mic = await room.localParticipant.publishMicrophone();
    await flush();
    const first = f.server.conn;
    const pc = f.pc();
    const seen = record(room, 'reconnecting', 'reconnected', 'participantLeft', 'participantJoined', 'trackUnsubscribed', 'trackPublished', 'trackUnpublished', 'disconnected');

    // While away: user-8 left and user-9 joined.
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(9, [wireTrack('tr_c', 'microphone')])];
    first.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');
    expect(seen[0]).toEqual(['reconnecting', { attempt: 1, delayMs: 150 }]);
    expect(f.server.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(149);
    expect(f.server.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();

    expect(f.server.conns).toHaveLength(2);
    const second = f.server.conn;
    const join = second.received[0]!;
    expect(join['token']).toBe(token);
    expect(join['resume']).toEqual({ participantSid: 'pa_local_1', resumeToken: 'rt_resume_token_1' });
    expect(room.state).toBe('connected');
    expect(room.localParticipant.sid).toBe('pa_local_1');
    // Same PeerConnection, new ICE servers applied, ICE restarted.
    expect(f.pcs).toHaveLength(1);
    expect(pc.closed).toBe(false);
    expect(pc.configurations).toHaveLength(1);
    expect(pc.offerOptions.at(-1)).toEqual({ iceRestart: true });
    const offer = second.last('offer')!;
    expect(offer['publications']).toEqual([{ mid: '2', source: 'microphone' }]);
    // tr_b vanished during the gap and is no longer requested; tr_c is new.
    expect(offer['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a' },
      { mid: '3', trackSid: 'tr_c' },
    ]);
    expect(pc.byMid('1').direction).toBe('inactive');
    // Publications keep their sid across a resume.
    expect(room.localParticipant.getPublication('microphone')).toBe(mic);
    expect(mic.sid).toBe('tr_pub_1');
    expect(names(seen)).toEqual([
      'reconnecting',
      'trackUnsubscribed',
      'trackUnpublished',
      'participantLeft',
      'participantJoined',
      'trackPublished',
      'reconnected',
    ]);
    expect(seen.at(-1)![1]).toEqual({ resumed: true });
    expect([...room.remoteParticipants.keys()]).toEqual(['user-7', 'user-9']);

    // The next drop uses the latest resume token.
    second.close(4408);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conn.received[0]!['resume']).toEqual({ participantSid: 'pa_local_1', resumeToken: 'rt_resume_token_2' });
  });

  it('abandons the offer in flight when the socket drops and rolls it back', async () => {
    const room = await connect();
    f.server.autoAnswer = false;
    const mic = room.localParticipant.publishMicrophone();
    await flush();
    expect(f.pc().signalingState).toBe('have-local-offer');
    f.server.autoAnswer = true;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    const pub = await mic;
    expect(f.pc().localDescriptions.some((d) => d['type'] === 'rollback')).toBe(true);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'microphone' }]);
    expect(pub.sid).toBe('tr_pub_1');
    expect(f.pc().offerOptions.at(-1)).toEqual({ iceRestart: true });
  });

  it('falls back to a fresh session when the server answers resumed:false and republishes', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera();
    const mic = await lp.publishMicrophone();
    await lp.setMuted(mic, true);
    await flush();
    const self = element();
    cam.track.attach(self);
    const oldPc = f.pc();
    const oldRemote = room.remoteParticipants.get('user-7')!;
    const oldRemoteTrack = oldRemote.publications.get('tr_a')!.track!;
    const remoteEl = element();
    oldRemoteTrack.attach(remoteEl);
    const seen = record(room, 'reconnected', 'trackUnpublished', 'trackPublished', 'trackSubscribed', 'trackUnsubscribed', 'participantLeft', 'participantJoined');

    f.server.acceptResume = false;
    // The room came back on another node: the remote track has a new sid.
    f.server.participants = [{ ...wireParticipant(7, [wireTrack('tr_a2')]), sid: 'pa_remote_7b' }];
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();

    const conn = f.server.conn;
    expect(conn.received[0]!['resume']).toBeDefined();
    expect(room.state).toBe('connected');
    // The old PeerConnection is discarded.
    expect(f.pcs).toHaveLength(2);
    expect(oldPc.closed).toBe(true);
    expect(lp.sid).toBe('pa_local_2');
    expect(room.sid).toBe('rm_2');

    const offer = conn.last('offer')!;
    expect(offer['publications']).toEqual([
      { mid: '0', source: 'camera' },
      { mid: '1', source: 'microphone' },
    ]);
    expect(offer['subscriptions']).toEqual([{ mid: '2', trackSid: 'tr_a2' }]);
    expect(f.pc().offerOptions.at(-1)).toEqual({});

    // New publications with new sids, same media.
    const cam2 = lp.getPublication('camera')!;
    const mic2 = lp.getPublication('microphone')!;
    expect(cam2).not.toBe(cam);
    expect(cam2.sid).not.toBe(cam.sid);
    expect(lp.publications.size).toBe(2);
    expect(cam2.track.mediaStreamTrack).toBe(cam.track.mediaStreamTrack);
    expect(f.captures[0]!.track.stopped).toBe(false);
    expect(f.pc().transceivers[0]!.sender.track).toBe(f.captures[0]!.track);
    // The self-view moved to the new track object.
    expect(cam2.track.attachedElements).toEqual([self]);
    expect(cam.track.attachedElements).toEqual([]);
    // The mute survives: it is sent again for the new track sid.
    expect(mic2.muted).toBe(true);
    expect(conn.last('mute')).toMatchObject({ trackSid: mic2.sid, muted: true });

    // Same RemoteParticipant object for the same identity, with a new sid and a new publication.
    const remote = room.remoteParticipants.get('user-7')!;
    expect(remote).toBe(oldRemote);
    expect(remote.sid).toBe('pa_remote_7b');
    expect([...remote.publications.keys()]).toEqual(['tr_a2']);
    expect(remote.publications.get('tr_a2')!.track).toBeDefined();
    expect(oldRemoteTrack.attachedElements).toEqual([]);
    expect(remoteEl.srcObject).toBeNull();

    expect(names(seen)).toEqual([
      'trackUnsubscribed',
      'trackUnpublished', // remote tr_a
      'trackUnpublished', // local camera
      'trackUnpublished', // local microphone
      'trackPublished', // remote tr_a2
      'reconnected',
      'trackPublished', // local camera
      'trackPublished', // local microphone
      'trackSubscribed',
    ]);
    expect(seen[5]![1]).toEqual({ resumed: false });
  });

  it('does not turn a server mute into a mute of the user over a fresh rejoin', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // first attempt after 150 ms
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera();
    const mic = await lp.publishMicrophone();
    const camMedia = f.captures[0]!.track;
    const micMedia = f.captures[1]!.track;
    // The server muted both; the user muted the camera too.
    for (const pub of [cam, mic]) {
      f.server.conn.send({ type: 'trackMuted', participantSid: lp.sid, trackSid: pub.sid, muted: true, by: 'server' });
    }
    await flush();
    await lp.setMuted(cam, true);

    f.server.acceptResume = false;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(room.state).toBe('connected');
    const conn = f.server.conn;
    const cam2 = lp.getPublication('camera')!;
    const mic2 = lp.getPublication('microphone')!;
    expect(cam2.sid).not.toBe(cam.sid);
    // The new session holds no server mute: only the user's own is sent again.
    expect(conn.of('mute')).toMatchObject([{ trackSid: cam2.sid, muted: true }]);
    expect(cam2.muted).toBe(true);
    expect(cam2.mutedByPublisher).toBe(true);
    expect(cam2.mutedByServer).toBe(false);
    expect(camMedia.enabled).toBe(false);
    expect(mic2.muted).toBe(false);
    expect(mic2.mutedByServer).toBe(false);
    expect(micMedia.enabled).toBe(true);

    // A server that carries the mute over tells the new publication: it is the server's again.
    conn.send({ type: 'trackMuted', participantSid: lp.sid, trackSid: mic2.sid, muted: true, by: 'server' });
    await flush();
    expect(mic2.mutedByServer).toBe(true);
    expect(micMedia.enabled).toBe(false);
    conn.send({ type: 'trackMuted', participantSid: lp.sid, trackSid: mic2.sid, muted: false, by: 'server' });
    await flush();
    expect(micMedia.enabled).toBe(true);
  });

  it('restores explicit subscriptions after a fresh rejoin with autoSubscribe off', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_m', 'microphone')])];
    const room = await connect({ autoSubscribe: false });
    await room.remoteParticipants.get('user-7')!.getPublication('microphone')!.subscribe();
    f.server.acceptResume = false;
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a9'), wireTrack('tr_m9', 'microphone')])];
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conn.last('offer')!['subscriptions']).toEqual([{ mid: '0', trackSid: 'tr_m9' }]);
    const pubs = room.remoteParticipants.get('user-7')!.publications;
    expect(pubs.get('tr_m9')!.subscribed).toBe(true);
    expect(pubs.get('tr_a9')!.subscribed).toBe(false);
  });

  it('asks getToken for a new token when the original has expired', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const original = makeToken({ exp: nowSec + 60 });
    const renewed = makeToken({ exp: nowSec + 7200, jti: 'renewed' });
    const getToken = vi.fn(() => Promise.resolve(renewed));
    const room = await Room.connect(original, { logLevel: 'silent', getToken });
    rooms.push(room);

    // Not expired yet: the same token is used and getToken is not called.
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(getToken).not.toHaveBeenCalled();
    expect(f.server.conn.received[0]!['token']).toBe(original);

    await vi.advanceTimersByTimeAsync(120_000);
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    const join = f.server.conn.received[0]!;
    expect(join['token']).toBe(renewed);
    // A new token still resumes the session.
    expect(join['resume']).toMatchObject({ participantSid: 'pa_local_1' });
    expect(room.state).toBe('connected');
  });

  it.each([
    ['room', { room: 'another-room' }],
    ['identity', { sub: 'someone-else' }],
  ])('ends instead of joining when getToken returns a token for another %s', async (_what, claims) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // first attempt after 150 ms
    const nowSec = Math.floor(Date.now() / 1000);
    const getToken = vi.fn(() => Promise.resolve(makeToken({ exp: nowSec + 7200, ...claims })));
    const room = await Room.connect(makeToken({ exp: nowSec + 60 }), { logLevel: 'silent', getToken });
    rooms.push(room);
    await room.localParticipant.publishMicrophone();
    const seen = record(room, 'disconnected');
    await vi.advanceTimersByTimeAsync(120_000);
    const conns = f.server.conns.length;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    // No socket was opened with the other token.
    expect(f.server.conns).toHaveLength(conns);
    expect(room.state).toBe('disconnected');
    expect(seen[0]![1]['reason']).toBe('unauthorized');
    expect((seen[0]![1]['error'] as PurpleumeError).code).toBe('invalid_token');
    // The microphone is let go of.
    expect(f.captures[0]!.track.stopped).toBe(true);
  });

  it('ends with unauthorized when the token expired and there is no getToken', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const room = await connect({}, { exp: nowSec + 60 });
    const seen = record(room, 'disconnected');
    await vi.advanceTimersByTimeAsync(120_000);
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'token_expired', message: 'token is past exp', fatal: true });
      conn.close(4401);
      return true;
    };
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.server.conns).toHaveLength(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]![1]['reason']).toBe('unauthorized');
    expect((seen[0]![1]['error'] as PurpleumeError).code).toBe('unauthorized');
    expect(room.state).toBe('disconnected');
  });

  it('joins afresh after serverRestart, after a random delay within graceMs / 2', async () => {
    const renewed = makeToken({ jti: 'after-restart' });
    const getToken = vi.fn(() => renewed);
    const room = await connect({ getToken });
    const mic = await room.localParticipant.publishMicrophone();
    const first = f.server.conn;
    const seen = record(room, 'reconnecting', 'reconnected', 'trackUnpublished', 'trackPublished', 'disconnected');

    first.send({ type: 'serverRestart', graceMs: 30_000 });
    await flush();
    // random() = 0.5 -> 0.5 * 30000 / 2 = 7500 ms.
    await vi.advanceTimersByTimeAsync(7499);
    expect(f.server.conns).toHaveLength(1);
    expect(room.state).toBe('connected');
    expect(first.of('leave')).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(first.of('leave')).toHaveLength(1);
    expect(first.clientClosed).toBeDefined();
    expect(f.server.conns).toHaveLength(2);
    const join = f.server.conn.received[0]!;
    // No resume: the state lives on the draining node.
    expect(join['resume']).toBeUndefined();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(join['token']).toBe(renewed);

    expect(room.state).toBe('connected');
    expect(room.localParticipant.sid).toBe('pa_local_2');
    expect(f.pcs).toHaveLength(2);
    expect(f.pcs[0]!.closed).toBe(true);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'microphone' }]);
    const again = room.localParticipant.getPublication('microphone')!;
    expect(again.sid).not.toBe(mic.sid);
    expect(seen).toEqual([
      ['reconnecting', { attempt: 1, delayMs: 0 }],
      ['trackUnpublished', expect.objectContaining({ publication: mic })],
      ['reconnected', { resumed: false }],
      ['trackPublished', expect.objectContaining({ publication: again })],
    ]);
  });

  it('rejoins without resume when the drained node closes with 4002 first', async () => {
    const room = await connect();
    f.server.conn.send({ type: 'serverRestart', graceMs: 60_000 });
    await flush();
    f.server.conn.close(4002);
    await flush();
    expect(room.state).toBe('reconnecting');
    // "Immediately, small jitter": random() * 250 ms.
    await vi.advanceTimersByTimeAsync(125);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();
    expect(room.state).toBe('connected');
    // The drain timer was cancelled: no second rejoin.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.server.conns).toHaveLength(2);
  });

  it.each([
    [4000, 'kicked'],
    [4001, 'room_closed'],
    [4003, 'replaced'],
    [4400, 'protocol_error'],
    [4403, 'forbidden'],
    [4401, 'unauthorized'],
    [4999, 'unknown'],
    [4100, 'unknown'],
    [1000, 'unknown'],
  ])('does not retry after close code %i (%s)', async (closeCode, reason) => {
    const room = await connect();
    await room.localParticipant.publishMicrophone();
    const seen = record(room, 'disconnected', 'reconnecting');
    // Before 4401 (retried with a new token) a kicked notice would end the room as `kicked` (below).
    if (closeCode !== 4401) f.server.conn.send({ type: 'kicked', reason: 'kicked', message: 'bye' });
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(names(seen)).toEqual(['disconnected']);
    expect(seen[0]![1]['reason']).toBe(reason);
    expect(f.server.conns).toHaveLength(1);
    expect(room.state).toBe('disconnected');
    expect(f.pc().closed).toBe(true);
    expect(f.captures[0]!.track.stopped).toBe(true);
  });

  it.each([
    [4000, 'kicked', 'kicked', 'Removed by the REST API'],
    [4000, 'banned', 'kicked', 'Banned'],
    [4000, 'moderation', 'kicked', 'Removed by video moderation'],
    [4403, 'account_suspended', 'forbidden', 'The account is suspended'],
    [4403, 'free_allowance_exhausted', 'forbidden', 'The free allowance is used up'],
  ])('close %i after kicked {reason: %s} ends with %s, the reason and the message on the error', async (closeCode, kicked, reason, message) => {
    const room = await connect();
    const seen = record(room, 'disconnected');
    f.server.conn.send({ type: 'kicked', reason: kicked, message });
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names(seen)).toEqual(['disconnected']);
    expect(seen[0]![1]['reason']).toBe(reason);
    const error = seen[0]![1]['error'] as PurpleumeError;
    expect(error).toBeInstanceOf(PurpleumeError);
    expect(error.code).toBe('forbidden');
    expect(error.reason).toBe(kicked);
    expect(error.message).toBe(message);
    expect(error.retryable).toBe(false);
  });

  it.each([
    [4001, 'room_closed'],
    [4003, 'replaced'],
  ])('close %i after kicked {reason: %s} ends with not_connected and the reason, like Android and iOS', async (closeCode, reason) => {
    const room = await connect();
    const seen = record(room, 'disconnected');
    f.server.conn.send({ type: 'kicked', reason, message: 'The session ended' });
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen[0]![1]['reason']).toBe(reason);
    const error = seen[0]![1]['error'] as PurpleumeError;
    expect(error.code).toBe('not_connected');
    expect(error.reason).toBe(reason);
    expect(error.message).toBe('The session ended');
    expect(error.retryable).toBe(false);
  });

  it.each([
    [1006, 'kicked', 'kicked', 'forbidden'],
    [1006, 'banned', 'kicked', 'forbidden'],
    [1006, 'room_closed', 'room_closed', 'not_connected'],
    [1006, 'replaced', 'replaced', 'not_connected'],
    [1006, 'free_allowance_exhausted', 'forbidden', 'forbidden'],
    [1006, 'spending_limit', 'forbidden', 'forbidden'],
    [4408, 'account_suspended', 'forbidden', 'forbidden'],
    [4002, 'moderation', 'kicked', 'forbidden'],
    [1006, 'reason_from_the_future', 'kicked', 'forbidden'],
  ])('a retryable close %i after kicked {reason: %s} ends the room as %s instead of rejoining', async (closeCode, kicked, reason, code) => {
    const room = await connect();
    const seen = record(room, 'disconnected', 'reconnecting');
    f.server.conn.send({ type: 'kicked', reason: kicked, message: 'bye' });
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names(seen)).toEqual(['disconnected']);
    expect(seen[0]![1]['reason']).toBe(reason);
    const error = seen[0]![1]['error'] as PurpleumeError;
    expect(error.code).toBe(code);
    expect(error.reason).toBe(kicked);
    expect(f.server.conns).toHaveLength(1);
  });

  it('close 4001 without a kicked notice ends with room_closed and no error', async () => {
    const room = await connect();
    const seen = record(room, 'disconnected');
    f.server.conn.close(4001);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen[0]![1]['reason']).toBe('room_closed');
    expect(seen[0]![1]['error']).toBeUndefined();
  });

  it('close 4000 without a kicked notice ends with kicked and no error', async () => {
    const room = await connect();
    const seen = record(room, 'disconnected');
    f.server.conn.close(4000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen[0]![1]['reason']).toBe('kicked');
    expect(seen[0]![1]['error']).toBeUndefined();
  });

  it.each([[1001], [1006], [1011], [1012], [1013], [4408], [3000]])('reconnects with resume after close code %i', async (closeCode) => {
    const room = await connect();
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.state).toBe('connected');
  });

  it('fetches a new token and joins once after 4401', async () => {
    const renewed = makeToken({ jti: 'renewed' });
    const getToken = vi.fn(() => renewed);
    const room = await connect({ getToken });
    const seen = record(room, 'disconnected', 'reconnected');
    f.server.conn.close(4401);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(f.server.conn.received[0]!['token']).toBe(renewed);
    expect(names(seen)).toEqual(['reconnected']);

    // Rejected again: no second fetch, the room ends.
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'unauthorized', message: 'revoked', fatal: true });
      conn.close(4401);
      return true;
    };
    f.server.conn.close(4401);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(f.server.conns).toHaveLength(3);
    expect(names(seen)).toEqual(['reconnected', 'disconnected']);
    expect(seen[1]![1]['reason']).toBe('unauthorized');
  });

  it('waits retryAfter after 4429 and reports rateLimited', async () => {
    const room = await connect();
    const seen = record(room, 'rateLimited', 'reconnecting');
    f.server.conn.send({ type: 'error', code: 'rate_limited', message: 'too many messages', fatal: true, retryAfter: 3 });
    f.server.conn.close(4429);
    await flush();
    expect(seen).toEqual([
      ['rateLimited', { retryAfterMs: 3000 }],
      ['reconnecting', { attempt: 1, delayMs: 3150 }],
    ]);
    await vi.advanceTimersByTimeAsync(3149);
    expect(f.server.conns).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(room.state).toBe('connected');
  });

  it('waits at least 1 s after 4429 without retryAfter', async () => {
    const room = await connect();
    const seen = record(room, 'reconnecting');
    f.server.conn.close(4429);
    await flush();
    expect(seen[0]![1]).toEqual({ attempt: 1, delayMs: 1150 });
  });

  it('backs off from 2 s when the region is at capacity (4503)', async () => {
    const room = await connect();
    const seen = record(room, 'reconnecting');
    f.server.refuse = 0;
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      conn.send({ type: 'error', replyTo: m['id'], code: 'region_at_capacity', message: 'full', fatal: true });
      conn.close(4503);
      return true;
    };
    f.server.conn.close(4503);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    await flush();
    // random() = 0.5 of 2 s, 4 s, 8 s, 16 s.
    expect(seen.map(([, e]) => e['delayMs'])).toEqual([1000, 2000, 4000, 8000]);
    expect(room.state).toBe('reconnecting');
  });

  it('gives up with reconnect_failed after maxAttempts', async () => {
    const room = await connect({ reconnect: { maxAttempts: 3, initialDelayMs: 100, maxDelayMs: 150 } });
    const seen = record(room, 'reconnecting', 'disconnected');
    f.server.refuse = 100;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.slice(0, 3)).toEqual([
      ['reconnecting', { attempt: 1, delayMs: 50 }],
      ['reconnecting', { attempt: 2, delayMs: 75 }],
      ['reconnecting', { attempt: 3, delayMs: 75 }],
    ]);
    expect(names(seen)).toEqual(['reconnecting', 'reconnecting', 'reconnecting', 'disconnected']);
    expect(seen[3]![1]['reason']).toBe('reconnect_failed');
    expect((seen[3]![1]['error'] as PurpleumeError).code).toBe('connection_failed');
    expect(room.state).toBe('disconnected');
  });

  it('stops resuming once the resume window has passed', async () => {
    const room = await connect({ reconnect: { maxAttempts: 50, maxDelayMs: 40_000, initialDelayMs: 40_000 } });
    f.server.refuse = 4;
    f.server.conn.close(1006);
    // Attempts at 20 s, 40 s, 60 s, 80 s are refused; the fifth is past the 60 s window.
    await vi.advanceTimersByTimeAsync(100_000);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(f.server.conn.received[0]!['resume']).toBeUndefined();
    expect(room.state).toBe('connected');
  });

  it.each([
    [1006, 'reconnect_failed'],
    [4002, 'server_restart'],
    [4408, 'idle_timeout'],
    [4429, 'rate_limited'],
    [4503, 'region_at_capacity'],
    [4000, 'kicked'],
  ])('with reconnect disabled, close code %i ends the room with %s', async (closeCode, reason) => {
    const room = await connect({ reconnect: false });
    const seen = record(room, 'disconnected', 'reconnecting');
    f.server.conn.send({ type: 'serverRestart', graceMs: 1000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.state).toBe('connected');
    f.server.conn.close(closeCode);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names(seen)).toEqual(['disconnected']);
    expect(seen[0]![1]['reason']).toBe(reason);
    expect(f.server.conns).toHaveLength(1);
  });

  it('treats a silent server as a dead connection (2 x pingInterval) and resumes', async () => {
    const room = await connect();
    const first = f.server.conn;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.of('ping')).toHaveLength(1);
    expect(typeof first.last('ping')!['ts']).toBe('number');
    expect(room.state).toBe('connected');

    f.server.intercept = (_conn, m) => m['type'] === 'ping';
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    f.server.intercept = undefined;
    expect(first.clientClosed).toBeDefined();
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.state).toBe('connected');
  });

  it('treats an unanswered offer as a dead connection after 10 s', async () => {
    const room = await connect();
    f.server.autoAnswer = false;
    const mic = room.localParticipant.publishMicrophone();
    await vi.advanceTimersByTimeAsync(9999);
    expect(room.state).toBe('connected');
    f.server.autoAnswer = true;
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(room.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect((await mic).sid).toBe('tr_pub_1');
  });

  it('refuses publish and subscribe while reconnecting (muting and unpublishing still work: reconnect-edges.test.ts)', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect({ autoSubscribe: false });
    f.server.conn.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');
    expect(await code(room.localParticipant.publishMicrophone())).toBe('not_connected');
    expect(await code(room.remoteParticipants.get('user-7')!.publications.get('tr_a')!.subscribe())).toBe('not_connected');
    expect(await code(room.getStats())).toBe('not_connected');
  });
});

describe('server pushback events', () => {
  it('emits rateLimited and limitExceeded for non-fatal errors and stays connected', async () => {
    const room = await connect();
    const seen = record(room, 'rateLimited', 'limitExceeded', 'disconnected');
    const conn = f.server.conn;
    conn.send({ type: 'error', code: 'rate_limited', message: 'slow down', fatal: false, retryAfter: 2 });
    conn.send({ type: 'error', code: 'rate_limited', message: 'slow down', fatal: false });
    conn.send({ type: 'error', code: 'limit_exceeded', message: 'too many publishers in this room', fatal: false, limit: 'publishers_per_room' });
    conn.send({ type: 'error', code: 'limit_exceeded', message: 'a limit was hit', fatal: false });
    conn.send({ type: 'error', code: 'not_found', message: 'unknown track', fatal: false });
    await flush();
    expect(seen).toEqual([
      ['rateLimited', { retryAfterMs: 2000 }],
      ['rateLimited', {}],
      ['limitExceeded', { limit: 'publishers_per_room', message: 'too many publishers in this room' }],
      ['limitExceeded', { limit: 'unknown', message: 'a limit was hit' }],
    ]);
    expect(room.state).toBe('connected');
  });

  it('ignores unknown message types, unknown fields, the reserved relay field and bad frames', async () => {
    const room = await connect();
    const conn = f.server.conn;
    conn.send({ type: 'somethingFromTheFuture', payload: { a: 1 } });
    conn.send({ type: 'participantJoined', participant: { ...wireParticipant(7), future: true }, relay: { via: 'ams' } });
    conn.sendRaw('not json');
    conn.sendRaw(new ArrayBuffer(4));
    const seen = record(room, 'participantLeft');
    conn.send({ type: 'participantLeft', participantSid: 'pa_remote_7', reason: 'a_new_reason' });
    conn.send({ type: 'trackMuted', participantSid: 'nobody', trackSid: 'tr_nothing', muted: true, by: 'server' });
    await flush();
    expect(room.state).toBe('connected');
    expect(room.remoteParticipants.size).toBe(0);
    // An unknown reason is passed on as the server wrote it.
    expect(seen[0]![1]['reason']).toBe('a_new_reason');
  });
});

describe('events', () => {
  it('supports on, once, off and survives a throwing listener', async () => {
    const room = await connect();
    const conn = f.server.conn;
    const calls: string[] = [];
    const a = (): void => void calls.push('a');
    const b = (): void => void calls.push('b');
    expect(room.on('participantJoined', a)).toBe(room);
    room.on('participantJoined', a); // twice: no-op
    room.on('participantJoined', () => {
      throw new Error('listener bug');
    });
    room.once('participantJoined', b);
    conn.send({ type: 'participantJoined', participant: wireParticipant(1) });
    conn.send({ type: 'participantJoined', participant: wireParticipant(2) });
    await flush();
    expect(calls).toEqual(['a', 'b', 'a']);
    room.off('participantJoined', a);
    room.once('participantJoined', b);
    room.off('participantJoined', b);
    conn.send({ type: 'participantJoined', participant: wireParticipant(3) });
    await flush();
    expect(calls).toEqual(['a', 'b', 'a']);
    expect(room.remoteParticipants.size).toBe(3);
  });
});

describe('disconnect', () => {
  it('leaves, stops captured tracks, detaches, and is idempotent', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const own = new FakeMediaStreamTrack('audio');
    await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'microphone' });
    await flush();
    const self = element();
    cam.track.attach(self);
    const remote = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const remoteEl = element();
    remote.track!.attach(remoteEl);
    const seen = record(room, 'disconnected', 'reconnecting');
    const conn = f.server.conn;

    await expect(room.disconnect()).resolves.toBeUndefined();
    await expect(room.disconnect()).resolves.toBeUndefined();
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    await room.disconnect();

    expect(conn.of('leave')).toHaveLength(1);
    expect(conn.clientClosed).toBeDefined();
    expect(seen).toEqual([['disconnected', { reason: 'client_initiated' }]]);
    expect(room.state).toBe('disconnected');
    expect(f.pc().closed).toBe(true);
    expect(f.captures[0]!.track.stopped).toBe(true);
    expect(own.stopped).toBe(false);
    expect(self.srcObject).toBeNull();
    expect(remoteEl.srcObject).toBeNull();
    expect(cam.track.attachedElements).toHaveLength(0);
    expect(f.server.conns).toHaveLength(1);
    // No timers left behind: nothing more is sent.
    expect(conn.of('ping')).toHaveLength(0);
  });

  it('does not leave after a resume join that timed out: the next attempt resumes the session', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // first attempt after 150 ms
    const room = await connect();
    f.server.autoJoin = false;
    const before = f.server.conns.length;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    const first = f.server.conns[before]!;
    expect(first.of('join')[0]!['resume']).toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.clientClosed).toBeDefined();
    expect(first.received.map((m) => m['type'])).toEqual(['join']);
    expect(room.state).toBe('reconnecting');
  });

  it('resumes the session only to leave it when it disconnects between reconnect attempts', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // first attempt after 150 ms
    const room = await connect();
    const sid = room.localParticipant.sid;
    f.server.refuse = 1;
    const before = f.server.conns.length;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    // The first attempt could not connect; the next one waits.
    expect(room.state).toBe('reconnecting');
    expect(f.server.conns.length).toBe(before);
    await room.disconnect();
    await flush();
    expect(f.server.conns.length).toBe(before + 1);
    const conn = f.server.conn;
    expect(conn.received.map((m) => m['type'])).toEqual(['join', 'leave']);
    expect(conn.received[0]!['resume']).toMatchObject({ participantSid: sid });
    expect(conn.clientClosed).toBeDefined();
    // Nothing more: no reconnect after the disconnect.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.server.conns.length).toBe(before + 1);
  });

  it('leaves no session behind when it disconnects after the resume window', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5); // first attempt after 150 ms
    const room = await connect();
    f.server.refuse = 1000;
    const before = f.server.conns.length;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(room.state).toBe('reconnecting');
    f.server.refuse = 0;
    await room.disconnect();
    await flush();
    expect(f.server.conns.length).toBe(before);
  });

  it('leaves the session when it disconnects while rejoining', async () => {
    const room = await connect();
    f.server.autoJoin = false;
    const before = f.server.conns.length;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.server.conns.length).toBe(before + 1);
    expect(f.server.conn.of('join')).toHaveLength(1);
    await room.disconnect();
    expect(f.server.conn.received.map((m) => m['type'])).toEqual(['join', 'leave']);
    expect(f.server.conn.clientClosed).toBeDefined();
  });

  it('cancels a reconnect in progress and rejects pending operations', async () => {
    const room = await connect();
    f.server.autoAnswer = false;
    const pending = code(room.localParticipant.publishMicrophone());
    await flush();
    f.server.refuse = 100;
    f.server.conn.close(1006);
    await flush();
    expect(room.state).toBe('reconnecting');
    const seen = record(room, 'disconnected', 'reconnecting');
    await room.disconnect();
    expect(await pending).toBe('aborted');
    expect(f.captures[0]!.track.stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual([['disconnected', { reason: 'client_initiated' }]]);
  });
});

describe('stats', () => {
  it('normalises getStats from the selected candidate pair', async () => {
    const room = await connect();
    const pc = f.pc();
    const report = (sent: number, received: number, lost: number, packets: number): void => {
      pc.stats = new Map<string, Msg>([
        ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
        ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', currentRoundTripTime: 0.042, nominated: true, state: 'succeeded' }],
        ['L', { id: 'L', type: 'local-candidate', candidateType: 'relay', protocol: 'udp', relayProtocol: 'tcp' }],
        ['O', { id: 'O', type: 'outbound-rtp', bytesSent: sent, packetsSent: 100 }],
        ['I', { id: 'I', type: 'inbound-rtp', bytesReceived: received, packetsReceived: packets, packetsLost: lost }],
      ]);
    };
    report(1000, 2000, 0, 100);
    const first = await room.getStats();
    expect(first).toMatchObject({ rttMs: 42, connectionType: 'relay', bitrateUp: 0, bitrateDown: 0, packetLoss: null });
    expect(first.timestamp).toBe(Date.now());

    vi.setSystemTime(Date.now() + 2000);
    report(1000 + 250_000, 2000 + 125_000, 10, 190);
    const second = await room.getStats();
    expect(second.bitrateUp).toBe(1_000_000);
    expect(second.bitrateDown).toBe(500_000);
    expect(second.packetLoss).toBeCloseTo(0.1, 5);
  });

  it('reports local connection quality changes', async () => {
    const room = await connect();
    const seen = record(room, 'connectionQuality');
    const pc = f.pc();
    pc.stats = new Map<string, Msg>([
      ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', currentRoundTripTime: 0.5, selected: true }],
      ['L', { id: 'L', type: 'local-candidate', candidateType: 'host', protocol: 'tcp' }],
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).toEqual([['connectionQuality', { participant: room.localParticipant, quality: 'poor' }]]);
    expect(room.localParticipant.connectionQuality).toBe('poor');
    expect((await room.getStats()).connectionType).toBe('tcp');
    pc.ice('disconnected');
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.localParticipant.connectionQuality).toBe('lost');
  });
});

describe('logging', () => {
  it('never prints tokens, resume tokens, SDP or TURN credentials, even at debug level', async () => {
    const lines: unknown[][] = [];
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args));
    }
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const token = makeToken();
    const room = await Room.connect(token, { logLevel: 'debug' });
    rooms.push(room);
    await room.localParticipant.publishCamera();
    f.server.conn.send({ type: 'negotiate', iceRestart: true, iceServers: f.server.iceServers });
    f.server.conn.send({ type: 'error', code: 'internal', message: `bad token ${token}`, fatal: false });
    await flush();
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    await room.disconnect();

    const text = JSON.stringify(lines);
    expect(lines.length).toBeGreaterThan(5);
    expect(text).not.toContain(token);
    expect(text).not.toContain(token.split('.')[1]);
    expect(text).not.toContain('rt_resume_token');
    expect(text).not.toContain('fake-offer');
    expect(text).not.toContain('fake-answer');
    expect(text).not.toContain('ice-pwd');
    expect(text).not.toContain('turn-secret-1');
  });

  it('prints nothing below the configured level', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const room = await Room.connect(makeToken());
    rooms.push(room);
    await room.localParticipant.publishMicrophone();
    expect(debug).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe('paused moderation', () => {
  const paused = (trackSid: string, participantSid: string, extra: Msg = {}): Msg => ({
    type: 'moderation',
    trackSid,
    participantSid,
    state: 'paused',
    reason: 'quota',
    resumesAt: '2027-01-07T00:00:00Z',
    ...extra,
  });
  const resumed = (trackSid: string, participantSid: string): Msg => ({ type: 'moderation', trackSid, participantSid, state: 'resumed' });

  it('pauses a track: event with reason and resumesAt, publication state, and no cover even with fail mode closed', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    const seen = record(room, 'moderation');

    f.server.conn.send(paused('tr_a', 'pa_remote_7'));
    await flush();
    expect(a.moderation).toBe('paused');
    expect(a.moderationPause).toEqual({ reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') });
    expect(el.style.filter).toBe('');
    expect(seen).toEqual([
      ['moderation', { participant: p, publication: a, state: 'paused', reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') }],
    ]);
    expect('category' in seen[0]![1]).toBe(false);
    expect('action' in seen[0]![1]).toBe(false);

    f.server.conn.send(resumed('tr_a', 'pa_remote_7'));
    await flush();
    expect(a.moderation).toBe('clear');
    expect(a.moderationPause).toBeUndefined();
    expect(el.style.filter).toBe('');
    expect(seen[1]).toEqual(['moderation', { participant: p, publication: a, state: 'resumed' }]);
    expect('reason' in seen[1]![1]).toBe(false);
  });

  it('lifts the placeholder of a track that was unavailable under fail mode closed', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    f.server.conn.send({ type: 'trackModerationStatus', trackSid: 'tr_a', participantSid: 'pa_remote_7', moderation: 'unavailable', failMode: 'closed' });
    await flush();
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
    f.server.conn.send(paused('tr_a', 'pa_remote_7', { reason: 'review', resumesAt: undefined }));
    await flush();
    expect(a.moderation).toBe('paused');
    expect(a.moderationPause).toEqual({ reason: 'review' });
    expect(el.style.filter).toBe('');
    // A later trackModerationStatus replaces the pause.
    f.server.conn.send({ type: 'trackModerationStatus', trackSid: 'tr_a', participantSid: 'pa_remote_7', moderation: 'unavailable', failMode: 'closed' });
    await flush();
    expect(a.moderation).toBe('unavailable');
    expect(a.moderationPause).toBeUndefined();
    expect(el.style.filter).toBe(PLACEHOLDER_FILTER);
  });

  it('passes an unknown reason through and leaves out a resumesAt that is not a time', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const seen = record(room, 'moderation');
    f.server.conn.send(paused('tr_a', 'pa_remote_7', { reason: 'reason_from_the_future', resumesAt: 'soon' }));
    await flush();
    expect(a.moderationPause).toEqual({ reason: 'reason_from_the_future' });
    expect(seen[0]![1]).toMatchObject({ state: 'paused', reason: 'reason_from_the_future' });
    expect('resumesAt' in seen[0]![1]).toBe(false);
  });

  it('takes a paused track from joined and trackPublished without an event and without a cover', async () => {
    f.server.participants = [
      wireParticipant(7, [wireTrack('tr_a', 'camera', { moderation: 'paused', moderationPause: { reason: 'quota', resumesAt: '2027-01-07T00:00:00Z' } })]),
    ];
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    expect(a.moderation).toBe('paused');
    expect(a.moderationPause).toEqual({ reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') });
    const elA = element();
    a.track!.attach(elA);
    expect(elA.style.filter).toBe('');

    const seen = record(room, 'moderation');
    f.server.conn.send({
      type: 'trackPublished',
      participantSid: 'pa_remote_7',
      track: wireTrack('tr_s', 'screen', { moderation: 'paused', moderationPause: { reason: 'review' } }),
    });
    await flush();
    const s = p.publications.get('tr_s')!;
    expect(s.moderation).toBe('paused');
    expect(s.moderationPause).toEqual({ reason: 'review' });
    const elS = element();
    s.track!.attach(elS);
    expect(elS.style.filter).toBe('');
    expect(seen).toEqual([]);
  });

  it('keeps a paused track paused through moderationStatus available false and true', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_b', 'screen')])];
    const room = await connect();
    await flush();
    const p = room.remoteParticipants.get('user-7')!;
    const a = p.publications.get('tr_a')!;
    const b = p.publications.get('tr_b')!;
    const el = element();
    a.track!.attach(el);
    f.server.conn.send(paused('tr_a', 'pa_remote_7'));
    await flush();
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    await flush();
    expect(a.moderation).toBe('paused');
    expect(a.moderationPause?.reason).toBe('quota');
    expect(el.style.filter).toBe('');
    expect(b.moderation).toBe('unavailable');
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed' });
    await flush();
    expect(a.moderation).toBe('paused');
    expect(a.moderationPause?.reason).toBe('quota');
    expect(b.moderation).toBe('clear');
  });

  it('ignores an unknown state and keeps flagged and clear as they were', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await flush();
    const a = room.remoteParticipants.get('user-7')!.publications.get('tr_a')!;
    const el = element();
    a.track!.attach(el);
    const seen = record(room, 'moderation');
    f.server.conn.send({ type: 'moderation', trackSid: 'tr_a', participantSid: 'pa_remote_7', state: 'hibernating', reason: 'quota' });
    await flush();
    expect(seen).toEqual([]);
    expect(a.moderation).toBe('clear');

    f.server.conn.send(paused('tr_a', 'pa_remote_7'));
    f.server.conn.send({ type: 'moderation', trackSid: 'tr_a', participantSid: 'pa_remote_7', state: 'flagged', category: 'sexual', action: 'blur' });
    await flush();
    expect(a.moderation).toBe('flagged');
    expect(a.moderationPause).toBeUndefined();
    expect(el.style.filter).toBe(BLUR_FILTER);
    expect(seen[1]![1]).toMatchObject({ state: 'flagged', category: 'sexual', action: 'blur' });
    f.server.conn.send({ type: 'moderation', trackSid: 'tr_a', participantSid: 'pa_remote_7', state: 'clear', category: 'sexual', action: 'blur' });
    await flush();
    expect(a.moderation).toBe('clear');
    expect(el.style.filter).toBe('');
    expect(seen.map(([, e]) => e['state'])).toEqual(['paused', 'flagged', 'clear']);
  });

  it('pauses the local preview, also when the pause arrives before the answer names the track', async () => {
    f.server.autoAnswer = false;
    f.server.moderation = { enabled: true, available: true, failMode: 'closed', processedIn: 'sjc' };
    const room = await connect();
    await flush();
    const seen = record(room, 'moderation', 'trackPublished');
    const publishing = room.localParticipant.publishCamera();
    await flush();
    const conn = f.server.conn;
    conn.send(paused('tr_pub_1', room.localParticipant.sid));
    await flush();
    expect(seen).toEqual([]);
    f.server.answer(conn, conn.last('offer')!);
    const cam = await publishing;
    expect(cam.moderation).toBe('paused');
    expect(cam.moderationPause).toEqual({ reason: 'quota', resumesAt: new Date('2027-01-07T00:00:00Z') });
    const self = cam.track.attach() as unknown as ReturnType<typeof element>;
    expect(self.style.filter).toBe('');
    expect(names(seen)).toEqual(['trackPublished', 'moderation']);
    expect(seen[1]![1]).toMatchObject({ participant: room.localParticipant, publication: cam, state: 'paused', reason: 'quota' });

    conn.send(resumed(cam.sid, room.localParticipant.sid));
    await flush();
    expect(cam.moderation).toBe('clear');
    expect(seen[2]![1]).toMatchObject({ participant: room.localParticipant, state: 'resumed' });
  });
});
