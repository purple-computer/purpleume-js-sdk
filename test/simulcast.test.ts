import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../src/index.js';
import type { ConnectOptions, RemoteTrackPublication, RoomEventName } from '../src/index.js';
import { engineOf } from '../src/quirks.js';
import { layerCount, lowerQuality, parseLayers, simulcastPlan, splitBitrate } from '../src/simulcast.js';
import {
  element,
  FakeIntersectionObserver,
  FakeMediaStreamTrack,
  FakeResizeObserver,
  FakeRTCPeerConnection,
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
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  f = installFakes();
});

afterEach(async () => {
  for (const r of rooms.splice(0)) await r.disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function connect(options: ConnectOptions = {}): Promise<Room> {
  const room = await Room.connect(makeToken(), { logLevel: 'silent', ...options });
  rooms.push(room);
  await flush();
  return room;
}

function record(room: Room, ...names: RoomEventName[]): [string, Msg][] {
  const seen: [string, Msg][] = [];
  for (const name of names) room.on(name, (e) => seen.push([name, e as Msg]));
  return seen;
}

const names = (seen: [string, Msg][]): string[] => seen.map(([n]) => n);

const camera = (room: Room, n: number): RemoteTrackPublication => room.remoteParticipants.get(`user-${n}`)!.getPublication('camera')!;

const LAYERS_720 = [
  { rid: 'q', width: 320, height: 180 },
  { rid: 'h', width: 640, height: 360 },
  { rid: 'f', width: 1280, height: 720 },
];

const sum = (encodings: Msg[]): number => encodings.reduce((n, e) => n + (e['maxBitrate'] as number), 0);

describe('simulcast: publishing', () => {
  it('publishes the camera with rids q/h/f, lowest first, set when the transceiver is created', async () => {
    f.enableSimulcast();
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();

    const pc = f.pc();
    expect(pc.transceivers).toHaveLength(1);
    const init = pc.transceivers[0]!.init;
    expect(init['direction']).toBe('sendonly');
    // 1 : 3 : 11 of the budget, as protocol section 4.10 prescribes for every SDK.
    expect(init['sendEncodings']).toEqual([
      { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 100_000, maxFramerate: 15 },
      { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 300_000 },
      { rid: 'f', maxBitrate: 1_100_000 },
    ]);
    // The limit from `joined` (1.5 Mbit/s) applies to the sum of the layers.
    expect(sum(init['sendEncodings'] as Msg[])).toBe(1_500_000);
    // Nothing is changed after creation: no setParameters on a fresh transceiver.
    expect(pc.transceivers[0]!.sender.applied).toEqual([]);

    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera', layers: LAYERS_720 }]);
    expect(cam.layers).toEqual(LAYERS_720);
  });

  it('keeps the sum of the layers within maxBitrate and within the server limit', async () => {
    f.enableSimulcast();
    const room = await connect();
    await room.localParticipant.publishCamera({ maxBitrate: 600_000 });
    const low = f.pc().transceivers[0]!.init['sendEncodings'] as Msg[];
    expect(low.map((e) => e['maxBitrate'])).toEqual([40_000, 120_000, 440_000]);
    expect(sum(low)).toBe(600_000);

    await room.localParticipant.unpublish('camera');
    // More than the server allows: capped to the limit, then split.
    f.captureSettings = { width: 1920, height: 1080 };
    await room.localParticipant.publishCamera({ maxBitrate: 9_000_000 });
    const capped = f.pc().transceivers[0]!.sender.applied.at(-1)!['encodings'] as Msg[];
    expect(sum(capped)).toBe(1_500_000);
    expect(f.server.conn.last('offer')!['publications'][0]['layers']).toEqual([
      { rid: 'q', width: 480, height: 270 },
      { rid: 'h', width: 960, height: 540 },
      { rid: 'f', width: 1920, height: 1080 },
    ]);
  });

  it('splits any total 1:3:11 (three layers) or 1:3 (two) into parts that add up to it', () => {
    expect(splitBitrate(3)).toEqual([1, 1, 1]);
    expect(splitBitrate(1, 2)).toEqual([1, 1]);
    for (const total of [90_000, 150_000, 300_000, 400_000, 480_000, 600_000, 800_000, 999_999, 1_500_000, 2_500_000, 7_777_777]) {
      const three = splitBitrate(total);
      expect(three).toHaveLength(3);
      expect(three.reduce((a, b) => a + b, 0)).toBe(total);
      expect(three[0]).toBe(Math.floor(total / 15));
      expect(three[1]).toBe(Math.floor((total * 3) / 15));
      const two = splitBitrate(total, 2);
      expect(two).toEqual([Math.floor(total / 4), total - Math.floor(total / 4)]);
      expect(splitBitrate(total, 1)).toEqual([total]);
    }
    // The numbers of the protocol document, and the ones the Android SDK must produce too.
    expect(splitBitrate(1_500_000)).toEqual([100_000, 300_000, 1_100_000]);
    expect(splitBitrate(900_000)).toEqual([60_000, 180_000, 660_000]);
    expect(splitBitrate(800_000, 2)).toEqual([200_000, 600_000]);
  });

  it('chooses the number of layers from the shorter side of the capture', () => {
    const count = (w: number, h: number): number => layerCount(w, h);
    expect([count(320, 180), count(480, 269), count(269, 1000)]).toEqual([1, 1, 1]);
    expect([count(480, 270), count(640, 360), count(960, 539), count(360, 640)]).toEqual([2, 2, 2, 2]);
    expect([count(960, 540), count(1280, 720), count(1920, 1080), count(720, 1280)]).toEqual([3, 3, 3, 3]);
    // A size that cannot be read: three layers, announced without sizes.
    expect(count(0, 0)).toBe(3);

    expect(simulcastPlan(426, 240, 400_000)).toBeUndefined();
    expect(simulcastPlan(640, 360, 800_000)).toEqual({
      encodings: [
        { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 200_000, maxFramerate: 15 },
        { rid: 'f', maxBitrate: 600_000 },
      ],
      layers: [
        { rid: 'h', width: 320, height: 180 },
        { rid: 'f', width: 640, height: 360 },
      ],
    });
    // Intended sizes: capture over the scale, rounded down to even.
    expect(simulcastPlan(854, 480, 800_000)!.layers).toEqual([
      { rid: 'h', width: 426, height: 240 },
      { rid: 'f', width: 854, height: 480 },
    ]);
    expect(simulcastPlan(1366, 770, 1_500_000)!.layers).toEqual([
      { rid: 'q', width: 340, height: 192 },
      { rid: 'h', width: 682, height: 384 },
      { rid: 'f', width: 1366, height: 770 },
    ]);
    expect(simulcastPlan(0, 0, 1_500_000)!.layers).toEqual([{ rid: 'q' }, { rid: 'h' }, { rid: 'f' }]);
    expect(simulcastPlan(0, 0, 1_500_000)!.encodings.map((e) => e.rid)).toEqual(['q', 'h', 'f']);
    // Only the lowest layer is capped at 15 fps; the upper layers keep the capture's rate.
    expect(simulcastPlan(1280, 720, 1_500_000)!.encodings.map((e) => e.maxFramerate)).toEqual([15, undefined, undefined]);
    expect(simulcastPlan(640, 360, 800_000)!.encodings.map((e) => e.maxFramerate)).toEqual([15, undefined]);
  });

  it('publishes a mid-sized capture as two layers, h and f', async () => {
    f.enableSimulcast();
    f.captureSettings = { width: 640, height: 360 };
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    expect(f.pc().transceivers[0]!.init['sendEncodings']).toEqual([
      { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 200_000, maxFramerate: 15 },
      { rid: 'f', maxBitrate: 600_000 },
    ]);
    const layers = [
      { rid: 'h', width: 320, height: 180 },
      { rid: 'f', width: 640, height: 360 },
    ];
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera', layers }]);
    expect(cam.layers).toEqual(layers);

    // A three-layer camera afterwards is a different set of encodings: the idle two-layer mid is not reused.
    await room.localParticipant.unpublish('camera');
    f.captureSettings = { width: 1280, height: 720 };
    await room.localParticipant.publishCamera();
    expect(f.pc().transceivers).toHaveLength(2);
    expect((f.pc().transceivers[1]!.init['sendEncodings'] as Msg[]).map((e) => e['rid'])).toEqual(['q', 'h', 'f']);
  });

  it('announces a simulcast track of unknown size without layer sizes', async () => {
    f.enableSimulcast();
    const room = await connect();
    const own = new FakeMediaStreamTrack('video');
    const pub = await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'camera', simulcast: true });
    expect(pub.layers).toEqual([{ rid: 'q' }, { rid: 'h' }, { rid: 'f' }]);
    expect(f.server.conn.last('offer')!['publications']).toEqual([
      { mid: '0', source: 'camera', layers: [{ rid: 'q' }, { rid: 'h' }, { rid: 'f' }] },
    ]);
    expect(sum(f.pc().transceivers[0]!.init['sendEncodings'] as Msg[])).toBe(1_500_000);
  });

  it('never simulcasts a screen share', async () => {
    f.enableSimulcast();
    const room = await connect();
    f.captureSettings = { width: 1920, height: 1080 };
    const screen = await room.localParticipant.publishScreen();
    const init = f.pc().transceivers[0]!.init;
    expect(init['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'screen' }]);
    expect(screen.layers).toBeUndefined();
    // Nor a screen track handed in by the application, even when asked.
    await room.localParticipant.unpublish('screen');
    const own = new FakeMediaStreamTrack('video');
    own.settings = { width: 1920, height: 1080 };
    await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'screen', simulcast: true });
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'screen' }]);
    expect(f.pc().transceivers).toHaveLength(1);
  });

  it('falls back to one encoding when asked to, for a small capture, and in browsers without support', async () => {
    const single = async (prepare: () => void, options: Msg = {}): Promise<Msg> => {
      vi.unstubAllGlobals();
      f = installFakes();
      prepare();
      const room = await connect();
      const cam = await room.localParticipant.publishCamera(options);
      expect(cam.layers).toBeUndefined();
      expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera' }]);
      return f.pc().transceivers[0]!.init;
    };

    // The application said no.
    expect((await single(() => f.enableSimulcast(), { simulcast: false }))['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    // The shorter side is below 270: not worth splitting.
    const small = (): void => {
      f.enableSimulcast();
      f.captureSettings = { width: 426, height: 240 };
    };
    expect((await single(small))['sendEncodings']).toEqual([{ maxBitrate: 400_000 }]);
    const portrait = (): void => {
      f.enableSimulcast();
      f.captureSettings = { width: 240, height: 426 };
    };
    expect((await single(portrait))['sendEncodings']).toEqual([{ maxBitrate: 400_000 }]);
    // No RTCRtpSender parameters at all (feature detection).
    expect((await single(() => undefined))['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    // Firefox before 110 has the API but ignores sendEncodings on addTransceiver.
    const oldFirefox = (): void => {
      f.enableSimulcast();
      f.setUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:109.0) Gecko/20100101 Firefox/109.0');
    };
    expect((await single(oldFirefox))['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    // Safari before 15.
    const oldSafari = (): void => {
      f.enableSimulcast();
      f.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.1 Safari/605.1.15');
    };
    expect((await single(oldSafari))['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
  });

  it('notices a browser that silently dropped the encodings and announces no layers', async () => {
    f.enableSimulcast();
    FakeRTCPeerConnection.ignoreSendEncodings = true;
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    expect(cam.layers).toBeUndefined();
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera' }]);
    // The one encoding it does send is still capped to the whole budget.
    expect(f.pc().transceivers[0]!.sender.applied.at(-1)).toEqual({ encodings: [{ maxBitrate: 1_500_000 }] });
  });

  it('simulcasts in current Firefox, Safari and iOS browsers', async () => {
    for (const ua of [
      'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/142.0.0.0 Mobile/15E148 Safari/604.1',
    ]) {
      vi.unstubAllGlobals();
      f = installFakes();
      f.enableSimulcast();
      f.setUserAgent(ua);
      const room = await connect();
      const cam = await room.localParticipant.publishCamera();
      expect(cam.layers?.map((l) => l.rid)).toEqual(['q', 'h', 'f']);
    }
    expect(engineOf('Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 CriOS/120.0 Mobile/15E148 Safari/604.1')).toEqual({
      name: 'webkit',
      major: 14,
    });
    expect(engineOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36 Edg/142.0')).toEqual({ name: 'chromium', major: 142 });
    expect(engineOf('')).toEqual({ name: 'unknown', major: 0 });
  });

  it('simulcasts a camera track from publishTrack only when asked', async () => {
    f.enableSimulcast();
    const room = await connect();
    const own = new FakeMediaStreamTrack('video');
    own.settings = { width: 1280, height: 720 };
    const plain = await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'camera' });
    expect(plain.layers).toBeUndefined();
    expect(f.pc().transceivers[0]!.init['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    await room.localParticipant.unpublish(plain);
    const layered = await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'camera', simulcast: true });
    expect(layered.layers).toEqual(LAYERS_720);
    // A different number of encodings is a different transceiver: the idle single one is not reused.
    expect(f.pc().transceivers).toHaveLength(2);
    expect((f.pc().transceivers[1]!.init['sendEncodings'] as Msg[]).map((e) => e['rid'])).toEqual(['q', 'h', 'f']);
  });

  it('reuses an idle transceiver only for the same kind of publication', async () => {
    f.enableSimulcast();
    const room = await connect();
    const lp = room.localParticipant;
    await lp.publishCamera();
    await lp.unpublish('camera');
    // The idle simulcast transceiver must not carry a screen share.
    await lp.publishScreen();
    const pc = f.pc();
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.transceivers[1]!.init['sendEncodings']).toEqual([{ maxBitrate: 1_500_000 }]);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '1', source: 'screen' }]);
    await lp.unpublish('screen');

    // A camera again: the simulcast mid is reused and its layers get the new budget.
    const cam = await lp.publishCamera({ maxBitrate: 900_000 });
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.transceivers[0]!.direction).toBe('sendonly');
    expect(pc.transceivers[0]!.sender.applied.at(-1)!['encodings']).toEqual([
      { rid: 'q', scaleResolutionDownBy: 4, maxBitrate: 60_000, maxFramerate: 15 },
      { rid: 'h', scaleResolutionDownBy: 2, maxBitrate: 180_000 },
      { rid: 'f', maxBitrate: 660_000 },
    ]);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera', layers: LAYERS_720 }]);
    expect(cam.layers).toEqual(LAYERS_720);
  });

  it('republishes with simulcast after a rejoin', async () => {
    f.enableSimulcast();
    const room = await connect();
    await room.localParticipant.publishCamera();
    f.server.acceptResume = false;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(room.state).toBe('connected');
    expect(f.pcs).toHaveLength(2);
    expect((f.pc().transceivers[0]!.init['sendEncodings'] as Msg[]).map((e) => e['rid'])).toEqual(['q', 'h', 'f']);
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera', layers: LAYERS_720 }]);
    expect(room.localParticipant.getPublication('camera')!.layers).toEqual(LAYERS_720);
  });
});

describe('simulcast: SDP', () => {
  it('passes the SDP of the browser and of the server through untouched', async () => {
    f.enableSimulcast();
    const body = [
      'v=0',
      'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'a=group:BUNDLE 0 1',
      'a=extmap-allow-mixed',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
      'a=mid:0',
      'a=extmap:3 http://www.ietf.org/id/draft-holmer-rmcat-transport-wide-cc-extensions-01',
      'a=extmap:10 urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id',
      'a=extmap:11 urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id',
      'a=sendonly',
      'a=rtpmap:96 VP8/90000',
      'a=rtcp-fb:96 goog-remb',
      'a=rtcp-fb:96 transport-cc',
      'a=rtcp-fb:96 nack pli',
      'a=rid:q send',
      'a=rid:h send',
      'a=rid:f send',
      'a=simulcast:send q;h;f',
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97',
      'a=mid:1',
      'a=recvonly',
      'a=rtcp-fb:96 transport-cc',
      'a=x-unknown-to-the-sdk:  keep   this  ',
    ].join('\r\n');
    const made: string[] = [];
    FakeRTCPeerConnection.offerSdp = (n) => {
      const sdp = `${body}\r\na=x-offer:${n}\r\n`;
      made.push(sdp);
      return sdp;
    };
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    await room.localParticipant.publishCamera();
    camera(room, 7).setQuality('low');
    f.server.conn.send({ type: 'negotiate', iceRestart: true });
    await flush();

    const offers = f.server.conn.of('offer');
    expect(offers.length).toBeGreaterThanOrEqual(3);
    // Every offer on the wire is byte for byte what createOffer returned ...
    expect(offers.map((o) => o['sdp'])).toEqual(made);
    for (const sdp of offers.map((o) => String(o['sdp']))) {
      expect(sdp).toContain('transport-wide-cc-extensions-01');
      expect(sdp).toContain('a=rtcp-fb:96 transport-cc');
      expect(sdp).toContain('a=simulcast:send q;h;f');
    }
    // ... and what was set as the local description.
    const pc = f.pc();
    expect(pc.localDescriptions.filter((d) => d['type'] === 'offer').map((d) => d['sdp'])).toEqual(made);
    // The answer is applied as the server sent it.
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: `v=0\r\nfake-answer to ${offers.at(-1)!['id']}\r\na=ice-pwd:server\r\n` });
  });
});

describe('simulcast: remote layers and quality', () => {
  it('exposes the layers of remote publications', async () => {
    const layers = [{ rid: 'q', width: 320, height: 180 }, { rid: 'x', width: 1 }, { rid: 'h' }, { rid: 'f', width: 1280, height: 720 }];
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a', 'camera', { layers }), wireTrack('tr_s', 'screen')])];
    const room = await connect();
    const p = room.remoteParticipants.get('user-7')!;
    // Unknown rids are ignored; sizes are optional.
    expect(p.getPublication('camera')!.layers).toEqual([{ rid: 'q', width: 320, height: 180 }, { rid: 'h' }, { rid: 'f', width: 1280, height: 720 }]);
    expect(p.getPublication('screen')!.layers).toBeUndefined();

    f.server.conn.send({ type: 'participantJoined', participant: wireParticipant(8) });
    f.server.conn.send({ type: 'trackPublished', participantSid: 'pa_remote_8', track: wireTrack('tr_b', 'camera', { layers: LAYERS_720 }) });
    await flush();
    expect(camera(room, 8).layers).toEqual(LAYERS_720);
    expect(parseLayers('nope')).toBeUndefined();
    expect(parseLayers([{ rid: 'z' }])).toBeUndefined();
  });

  it('changes quality with subscriptionQuality, without an offer, and repeats it in every later offer', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const room = await connect();
    const conn = f.server.conn;
    const a = camera(room, 7);
    expect(a.quality).toBe('auto');
    // `auto` is what an absent member means: nothing is added by default.
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a' },
      { mid: '1', trackSid: 'tr_b' },
    ]);
    const offers = conn.of('offer').length;

    a.setQuality('low');
    await flush();
    expect(a.quality).toBe('low');
    const sent = conn.of('subscriptionQuality');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'subscriptionQuality', mid: '0', quality: 'low' });
    expect(typeof sent[0]!['id']).toBe('number');
    expect(conn.of('offer')).toHaveLength(offers);

    // Same value again: nothing is sent.
    a.setQuality('low');
    expect(conn.of('subscriptionQuality')).toHaveLength(1);

    // Any later offer states it again, or the server would reset it to auto.
    await room.localParticipant.publishMicrophone();
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a', quality: 'low' },
      { mid: '1', trackSid: 'tr_b' },
    ]);
    conn.send({ type: 'negotiate', iceRestart: true });
    await flush();
    expect(conn.last('offer')!['subscriptions'][0]).toEqual({ mid: '0', trackSid: 'tr_a', quality: 'low' });

    a.setQuality('medium');
    camera(room, 8).setQuality('high');
    expect(conn.of('subscriptionQuality').slice(1).map((m) => [m['mid'], m['quality']])).toEqual([
      ['0', 'medium'],
      ['1', 'high'],
    ]);
    // Back to auto; an unknown value is auto as well.
    a.setQuality('auto');
    expect(conn.last('subscriptionQuality')).toMatchObject({ mid: '0', quality: 'auto' });
    camera(room, 8).setQuality('ultra' as never);
    expect(camera(room, 8).quality).toBe('auto');
    expect(conn.last('subscriptionQuality')).toMatchObject({ mid: '1', quality: 'auto' });
    await room.localParticipant.unpublish('microphone');
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a' },
      { mid: '1', trackSid: 'tr_b' },
    ]);
  });

  it('carries a quality chosen before subscribing in the offer that subscribes', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_m', 'microphone')])];
    const room = await connect({ autoSubscribe: false });
    const a = camera(room, 7);
    a.setQuality('medium');
    // Audio has no layers: the value is kept but never sent.
    const mic = room.remoteParticipants.get('user-7')!.getPublication('microphone')!;
    mic.setQuality('low');
    await Promise.all([a.subscribe(), mic.subscribe()]);
    const conn = f.server.conn;
    expect(conn.of('subscriptionQuality')).toHaveLength(0);
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a', quality: 'medium' },
      { mid: '1', trackSid: 'tr_m' },
    ]);
    // Remembered across unsubscribe and subscribe.
    await a.unsubscribe();
    await a.subscribe();
    expect(conn.last('offer')!['subscriptions'].find((s: Msg) => s['trackSid'] === 'tr_a')['quality']).toBe('medium');
    expect(conn.of('subscriptionQuality')).toHaveLength(0);
  });

  it('does not send subscriptionQuality before the subscription has been answered', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    f.server.autoAnswer = false;
    const room = await connect();
    const conn = f.server.conn;
    const offer = conn.last('offer')!;
    expect(offer['subscriptions']).toEqual([{ mid: '0', trackSid: 'tr_a' }]);

    // The offer is on its way: the mid must not be addressed yet.
    camera(room, 7).setQuality('low');
    await flush();
    expect(conn.of('subscriptionQuality')).toHaveLength(0);
    expect(conn.of('offer')).toHaveLength(1);

    // Answered: the value that could not travel in the offer is sent now.
    f.server.answer(conn, offer);
    await flush();
    expect(conn.of('subscriptionQuality').map((m) => [m['mid'], m['quality']])).toEqual([['0', 'low']]);
    expect(conn.of('offer')).toHaveLength(1);
    // And every later offer repeats it.
    f.server.autoAnswer = true;
    await room.localParticipant.publishMicrophone();
    expect(conn.last('offer')!['subscriptions']).toEqual([{ mid: '0', trackSid: 'tr_a', quality: 'low' }]);
  });

  it('never sends subscriptionQuality for a subscription the answer rejected', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    f.server.autoAnswer = false;
    const room = await connect();
    const conn = f.server.conn;
    const pub = camera(room, 7);
    pub.setQuality('low');
    f.server.answer(conn, conn.last('offer')!, { rejected: [{ mid: '0', code: 'not_found' }] });
    await flush();
    expect(pub.subscribed).toBe(false);
    expect(conn.of('subscriptionQuality')).toHaveLength(0);
  });

  it('ignores a not_found reply to subscriptionQuality', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const room = await connect({ logLevel: 'warn' });
    const seen = record(room, 'rateLimited', 'limitExceeded', 'disconnected', 'reconnecting', 'trackUnsubscribed');
    camera(room, 7).setQuality('low');
    const id = f.server.conn.last('subscriptionQuality')!['id'] as number;
    f.server.conn.send({ type: 'error', replyTo: id, code: 'not_found', message: 'no subscription on that mid', fatal: false });
    await flush();
    expect(seen).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(room.state).toBe('connected');
    expect(camera(room, 7).subscribed).toBe(true);
    expect(camera(room, 7).quality).toBe('low');
  });

  it('keeps quality and priority across a resume and a fresh rejoin', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')])];
    const room = await connect();
    camera(room, 7).setQuality('low');
    camera(room, 8).setPriority(3);
    await flush();

    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(f.server.conn.last('offer')!['subscriptions']).toEqual([
      { mid: '1', trackSid: 'tr_b' },
      { mid: '0', trackSid: 'tr_a', quality: 'low' },
    ]);
    // The offer said it; no separate message is needed on the new connection.
    expect(f.server.conn.of('subscriptionQuality')).toHaveLength(0);

    f.server.acceptResume = false;
    f.server.participants = [
      { ...wireParticipant(7, [wireTrack('tr_a2')]), sid: 'pa_remote_7b' },
      { ...wireParticipant(8, [wireTrack('tr_b2')]), sid: 'pa_remote_8b' },
    ];
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(camera(room, 7).sid).toBe('tr_a2');
    expect(camera(room, 7).quality).toBe('low');
    expect(camera(room, 8).priority).toBe(3);
    expect(f.server.conn.last('offer')!['subscriptions']).toEqual([
      { mid: '1', trackSid: 'tr_b2' },
      { mid: '0', trackSid: 'tr_a2', quality: 'low' },
    ]);
  });

  it('orders qualities so that the lower one wins', () => {
    expect(lowerQuality('auto', 'low')).toBe('low');
    expect(lowerQuality('low', 'auto')).toBe('low');
    expect(lowerQuality('medium', 'low')).toBe('low');
    expect(lowerQuality('high', 'medium')).toBe('medium');
    // high and auto select the same layer: the application's word is kept.
    expect(lowerQuality('high', 'auto')).toBe('high');
    expect(lowerQuality('auto', 'auto')).toBe('auto');
  });
});

describe('simulcast: paused subscriptions', () => {
  const paused = (mid: string, trackSid: string, reason = 'bandwidth'): Msg => ({ type: 'subscriptionPaused', mid, trackSid, reason });
  const resumed = (mid: string, trackSid: string): Msg => ({ type: 'subscriptionResumed', mid, trackSid });

  it('tracks subscriptionPaused / subscriptionResumed and emits trackPaused / trackResumed', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const seen = record(room, 'trackPaused', 'trackResumed', 'trackUnsubscribed');
    const a = camera(room, 7);
    const conn = f.server.conn;
    expect(a.paused).toBe(false);

    conn.send(paused('0', 'tr_a'));
    await flush();
    expect(a.paused).toBe(true);
    expect(a.subscribed).toBe(true);
    expect(seen).toEqual([['trackPaused', { participant: room.remoteParticipants.get('user-7'), publication: a, reason: 'bandwidth' }]]);
    // Said twice: one event.
    conn.send(paused('0', 'tr_a'));
    await flush();
    expect(seen).toHaveLength(1);

    conn.send(resumed('0', 'tr_a'));
    await flush();
    expect(a.paused).toBe(false);
    expect(seen[1]).toEqual(['trackResumed', { participant: room.remoteParticipants.get('user-7'), publication: a, reason: 'bandwidth' }]);
    conn.send(resumed('0', 'tr_a'));
    await flush();
    expect(seen).toHaveLength(2);

    // A reason this SDK does not know is a bandwidth pause.
    conn.send(paused('0', 'tr_a', 'solar_flare'));
    await flush();
    expect(a.paused).toBe(true);
    expect(seen[2]![1]['reason']).toBe('bandwidth');
    // No renegotiation happened for any of it.
    expect(conn.of('offer')).toHaveLength(1);
  });

  it('ignores a pause for a binding that is not current', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const seen = record(room, 'trackPaused');
    f.server.conn.send(paused('5', 'tr_a'));
    f.server.conn.send(paused('0', 'tr_gone'));
    await flush();
    expect(camera(room, 7).paused).toBe(false);
    expect(seen).toEqual([]);
  });

  it('clears paused on unsubscribe, when the mid is bound to another track, on trackUnpublished and on participantLeft', async () => {
    f.server.participants = [
      wireParticipant(7, [wireTrack('tr_a')]),
      wireParticipant(8, [wireTrack('tr_b')]),
      wireParticipant(9, [wireTrack('tr_c')]),
    ];
    const room = await connect();
    const seen = record(room, 'trackResumed');
    const conn = f.server.conn;
    const [a, b, c] = [camera(room, 7), camera(room, 8), camera(room, 9)];
    conn.send(paused('0', 'tr_a'));
    conn.send(paused('1', 'tr_b'));
    conn.send(paused('2', 'tr_c'));
    await flush();
    expect([a.paused, b.paused, c.paused]).toEqual([true, true, true]);

    // Unsubscribe: the pause ends with the subscription, silently.
    await a.unsubscribe();
    expect(a.paused).toBe(false);

    // trackUnpublished.
    conn.send({ type: 'trackUnpublished', participantSid: 'pa_remote_8', trackSid: 'tr_b' });
    await flush();
    expect(b.paused).toBe(false);

    // participantLeft.
    conn.send({ type: 'participantLeft', participantSid: 'pa_remote_9', reason: 'left' });
    await flush();
    expect(c.paused).toBe(false);
    expect(seen).toEqual([]);

    // The mid of `a` is bound to a new track: that track is not paused, and a
    // late pause for the old binding does not stick to it.
    conn.send({ type: 'participantJoined', participant: wireParticipant(10) });
    conn.send({ type: 'trackPublished', participantSid: 'pa_remote_10', track: wireTrack('tr_d') });
    await flush();
    const d = camera(room, 10);
    expect(d.subscribed).toBe(true);
    expect(['0', '1', '2']).toContain(conn.last('offer')!['subscriptions'][0]['mid']);
    expect(d.paused).toBe(false);
    conn.send(paused(String(conn.last('offer')!['subscriptions'][0]['mid']), 'tr_a'));
    await flush();
    expect(d.paused).toBe(false);
    expect(a.paused).toBe(false);
    // Subscribing again starts unpaused.
    await a.subscribe();
    expect(a.paused).toBe(false);
  });

  it('after a resume clears everything and applies what the server sends again', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')]), wireParticipant(9, [wireTrack('tr_c')])];
    const room = await connect();
    const [a, b, c] = [camera(room, 7), camera(room, 8), camera(room, 9)];
    f.server.conn.send(paused('0', 'tr_a'));
    f.server.conn.send(paused('1', 'tr_b'));
    await flush();
    const seen = record(room, 'trackPaused', 'trackResumed', 'reconnected');

    // While away: b resumed, c was paused. The server repeats the pauses right behind `joined`.
    f.server.intercept = (conn, m) => {
      if (m['type'] !== 'join') return false;
      f.server.joined(conn, m);
      conn.send(paused('0', 'tr_a'));
      conn.send(paused('2', 'tr_c'));
      return true;
    };
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await flush();

    expect(room.state).toBe('connected');
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect([a.paused, b.paused, c.paused]).toEqual([true, false, true]);
    // `a` stayed paused: no event. `c` is news. `b` resumed during the gap.
    expect(seen.map(([n, e]) => [n, (e['publication'] as RemoteTrackPublication | undefined)?.sid])).toEqual([
      ['reconnected', undefined],
      ['trackPaused', 'tr_c'],
      ['trackResumed', 'tr_b'],
    ]);
  });

  it('starts unpaused after a fresh rejoin', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    f.server.conn.send(paused('0', 'tr_a'));
    await flush();
    const old = camera(room, 7);
    expect(old.paused).toBe(true);
    const seen = record(room, 'trackResumed', 'trackPaused');
    f.server.acceptResume = false;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(old.paused).toBe(false);
    expect(camera(room, 7)).not.toBe(old);
    expect(camera(room, 7).paused).toBe(false);
    expect(seen).toEqual([]);
  });
});

describe('simulcast: subscription priority', () => {
  beforeEach(() => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')]), wireParticipant(9, [wireTrack('tr_c')])];
  });

  const order = (): string[] => (f.server.conn.last('offer')!['subscriptions'] as Msg[]).map((s) => String(s['trackSid']));

  it('orders offer.subscriptions by priority, higher first, then by subscription order', async () => {
    const room = await connect();
    const conn = f.server.conn;
    expect(order()).toEqual(['tr_a', 'tr_b', 'tr_c']);
    expect(camera(room, 9).priority).toBe(0);

    camera(room, 9).setPriority(5);
    await flush();
    expect(camera(room, 9).priority).toBe(5);
    expect(order()).toEqual(['tr_c', 'tr_a', 'tr_b']);
    // The mids did not move; only the order of the list did.
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '2', trackSid: 'tr_c' },
      { mid: '0', trackSid: 'tr_a' },
      { mid: '1', trackSid: 'tr_b' },
    ]);

    camera(room, 7).setPriority(5);
    await flush();
    expect(order()).toEqual(['tr_a', 'tr_c', 'tr_b']);

    const offers = conn.of('offer').length;
    // Same value, and a change that does not move anything: no offer.
    camera(room, 7).setPriority(5);
    camera(room, 8).setPriority(-1);
    await flush();
    expect(conn.of('offer')).toHaveLength(offers);

    camera(room, 8).setPriority(10);
    await flush();
    expect(order()).toEqual(['tr_b', 'tr_a', 'tr_c']);
    // Not a number: the default.
    camera(room, 8).setPriority(Number.NaN);
    await flush();
    expect(camera(room, 8).priority).toBe(0);
    expect(order()).toEqual(['tr_a', 'tr_c', 'tr_b']);
  });

  it('coalesces several priority changes made together into one offer', async () => {
    const room = await connect();
    const offers = f.server.conn.of('offer').length;
    camera(room, 9).setPriority(2);
    camera(room, 8).setPriority(1);
    await flush();
    expect(f.server.conn.of('offer')).toHaveLength(offers + 1);
    expect(order()).toEqual(['tr_c', 'tr_b', 'tr_a']);
  });

  it('applies a priority set before subscribing', async () => {
    const room = await connect({ autoSubscribe: false });
    camera(room, 8).setPriority(1);
    await Promise.all([camera(room, 7).subscribe(), camera(room, 8).subscribe()]);
    expect(order()).toEqual(['tr_b', 'tr_a']);
  });
});

describe('adaptive stream', () => {
  beforeEach(() => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')]), wireParticipant(8, [wireTrack('tr_b')]), wireParticipant(9, [wireTrack('tr_c')])];
  });

  const qualities = (from = 0): [string, string][] =>
    f.server.conn
      .of('subscriptionQuality')
      .slice(from)
      .map((m) => [String(m['mid']), String(m['quality'])]);

  async function settle(ms = 100): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  }

  it('is off by default and does nothing without IntersectionObserver', async () => {
    f.enableObservers();
    const room = await connect();
    camera(room, 7).track!.attach(element());
    await settle(1000);
    expect(FakeIntersectionObserver.instances).toHaveLength(0);

    vi.unstubAllGlobals();
    f = installFakes();
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const other = await connect();
    const stop = other.autoPrioritizeVisible();
    camera(other, 7).track!.attach(element());
    await settle(1000);
    expect(f.server.conn.of('subscriptionQuality')).toHaveLength(0);
    expect(f.server.conn.of('offer')).toHaveLength(1);
    expect(() => stop()).not.toThrow();
  });

  it('puts visible tracks first and asks for low quality for hidden and small elements', async () => {
    f.enableObservers();
    const room = await connect();
    const conn = f.server.conn;
    const [e7, e8, e9] = [element(), element(), element()];
    camera(room, 7).track!.attach(e7);
    camera(room, 8).track!.attach(e8);
    room.autoPrioritizeVisible({ debounceMs: 100, pixelRatio: 1 });
    // Elements attached before and after are both watched.
    camera(room, 9).track!.attach(e9);
    const io = FakeIntersectionObserver.instances[0]!;
    expect([...io.observed]).toEqual([e7, e8, e9]);
    expect(io.options['threshold']).toEqual([0, 0.1]);
    // Nothing is assumed before the observer has reported.
    await settle();
    expect(qualities()).toEqual([]);
    expect(conn.of('offer')).toHaveLength(1);

    io.report(e7, 1, 600);
    io.report(e8, 0, 300);
    io.report(e9, 1, 150);
    // Debounced: nothing yet.
    await vi.advanceTimersByTimeAsync(99);
    expect(qualities()).toEqual([]);
    await settle(1);
    expect(qualities()).toEqual([
      ['1', 'low'],
      ['2', 'low'],
    ]);
    // One offer for the new order: visible first, hidden last; the qualities are restated.
    expect(conn.of('offer')).toHaveLength(2);
    expect(conn.last('offer')!['subscriptions']).toEqual([
      { mid: '0', trackSid: 'tr_a' },
      { mid: '2', trackSid: 'tr_c', quality: 'low' },
      { mid: '1', trackSid: 'tr_b', quality: 'low' },
    ]);
    // The application's own request is untouched.
    expect(camera(room, 9).quality).toBe('auto');

    // Grown to medium size: a message, no offer (the order is the same).
    io.report(e9, 1, 400);
    await settle();
    expect(qualities(2)).toEqual([['2', 'medium']]);
    expect(conn.of('offer')).toHaveLength(2);

    // Scrolled into view, large: no cap, and back in subscription order.
    io.report(e8, 0.5, 700);
    await settle();
    expect(qualities(3)).toEqual([['1', 'auto']]);
    expect((conn.last('offer')!['subscriptions'] as Msg[]).map((s) => s['trackSid'])).toEqual(['tr_a', 'tr_b', 'tr_c']);

    // Barely inside (below visibleRatio) counts as hidden.
    io.report(e8, 0.05, 700);
    await settle();
    expect(qualities(4)).toEqual([['1', 'low']]);
  });

  it('requests the lower of the application quality and the adaptive one, and lets priority win over visibility', async () => {
    f.enableObservers();
    const room = await connect();
    const [e7, e8] = [element(), element()];
    camera(room, 7).track!.attach(e7);
    camera(room, 8).track!.attach(e8);
    room.autoPrioritizeVisible({ debounceMs: 0, pixelRatio: 2, lowMaxHeight: 200, mediumMaxHeight: 500 });
    const io = FakeIntersectionObserver.instances[0]!;
    // 150 CSS px at pixel ratio 2 is 300 physical: medium with these thresholds.
    io.report(e7, 1, 150);
    io.report(e8, 0, 150);
    await settle(0);
    expect(qualities()).toEqual([
      ['0', 'medium'],
      ['1', 'low'],
    ]);
    camera(room, 7).setQuality('low');
    expect(qualities(2)).toEqual([['0', 'low']]);
    // Raising the application's cap does not go above what the size calls for.
    camera(room, 7).setQuality('high');
    expect(qualities(3)).toEqual([['0', 'medium']]);

    // A hidden track the application marked important still goes first.
    camera(room, 8).setPriority(1);
    await flush();
    expect((f.server.conn.last('offer')!['subscriptions'] as Msg[]).map((s) => s['trackSid'])).toEqual(['tr_b', 'tr_a', 'tr_c']);
  });

  it('uses the tallest visible element of a track and follows resizes', async () => {
    f.enableObservers(true);
    const room = await connect();
    const [thumb, stage] = [element(), element()];
    const track = camera(room, 7).track!;
    track.attach(thumb);
    track.attach(stage);
    room.autoPrioritizeVisible({ debounceMs: 0, pixelRatio: 1 });
    const io = FakeIntersectionObserver.instances[0]!;
    const ro = FakeResizeObserver.instances[0]!;
    expect([...ro.observed]).toEqual([thumb, stage]);
    io.report(thumb, 1, 100);
    io.report(stage, 1, 800);
    await settle(0);
    expect(qualities()).toEqual([]);
    // The stage scrolls away: only the thumbnail is left.
    io.report(stage, 0, 800);
    await settle(0);
    expect(qualities()).toEqual([['0', 'low']]);
    // The thumbnail is enlarged without its intersection changing.
    ro.resize(thumb, 300);
    await settle(0);
    expect(qualities(1)).toEqual([['0', 'medium']]);
    ro.resize(thumb, 900);
    await settle(0);
    expect(qualities(2)).toEqual([['0', 'auto']]);
  });

  it('lets go of detached elements and undoes everything when stopped', async () => {
    f.enableObservers();
    const room = await connect();
    const [e7, e8] = [element(), element()];
    camera(room, 7).track!.attach(e7);
    camera(room, 8).track!.attach(e8);
    const stop = room.autoPrioritizeVisible({ debounceMs: 0, pixelRatio: 1 });
    const io = FakeIntersectionObserver.instances[0]!;
    io.report(e7, 0, 100);
    io.report(e8, 0, 100);
    await settle(0);
    expect(qualities()).toEqual([
      ['0', 'low'],
      ['1', 'low'],
    ]);

    // Detached: the track has no element left, so adaptive stream has no say.
    camera(room, 7).track!.detach(e7);
    expect(io.observed.has(e7)).toBe(false);
    await settle(0);
    expect(qualities(2)).toEqual([['0', 'auto']]);

    // Unsubscribing detaches, which unobserves.
    await camera(room, 8).unsubscribe();
    expect(io.observed.size).toBe(0);
    await camera(room, 8).subscribe();
    const e8b = element();
    camera(room, 8).track!.attach(e8b);
    io.report(e8b, 0, 100);
    await settle(0);
    const before = f.server.conn.of('subscriptionQuality').length;
    expect(f.server.conn.last('subscriptionQuality')).toMatchObject({ quality: 'low' });

    stop();
    await flush();
    expect(io.disconnected).toBe(true);
    expect(qualities(before)).toEqual([[String(f.server.conn.last('subscriptionQuality')!['mid']), 'auto']]);
    expect((f.server.conn.last('offer')!['subscriptions'] as Msg[]).every((s) => s['quality'] === undefined)).toBe(true);
    // Calling it again replaces the previous observer.
    room.autoPrioritizeVisible();
    room.autoPrioritizeVisible({ debounceMs: 0 });
    expect(FakeIntersectionObserver.instances).toHaveLength(3);
    expect(FakeIntersectionObserver.instances[1]!.disconnected).toBe(true);
    await room.disconnect();
    expect(FakeIntersectionObserver.instances[2]!.disconnected).toBe(true);
  });

  it('follows an element attached to another track without a detach', async () => {
    f.enableObservers();
    const room = await connect();
    const el = element();
    camera(room, 7).track!.attach(el);
    room.autoPrioritizeVisible({ debounceMs: 0, pixelRatio: 1 });
    const io = FakeIntersectionObserver.instances[0]!;
    io.report(el, 1, 900);
    await settle(0);
    // Now it shows user 8's camera, small: user 8's track is the one shown small, user 7's is not watched any more.
    camera(room, 8).track!.attach(el);
    expect(io.observed.has(el)).toBe(true);
    const from = qualities().length;
    io.report(el, 1, 120);
    await settle(0);
    expect(qualities(from)).toContainEqual(['1', 'low']);
    expect(qualities(from)).not.toContainEqual(['0', 'low']);
    // Detaching the old track later does not stop watching the element for the new one.
    camera(room, 7).track!.detach();
    expect(io.observed.has(el)).toBe(true);
  });

  it('can be switched on with the adaptiveStream connect option', async () => {
    f.enableObservers();
    const room = await connect({ adaptiveStream: { debounceMs: 0, pixelRatio: 1 } });
    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const el = element();
    camera(room, 7).track!.attach(el);
    // Local previews and audio are not watched.
    const cam = await room.localParticipant.publishCamera();
    cam.track.attach(element());
    const io = FakeIntersectionObserver.instances[0]!;
    expect([...io.observed]).toEqual([el]);
    io.report(el, 1, 120);
    await settle(0);
    expect(qualities()).toEqual([['0', 'low']]);
  });
});
