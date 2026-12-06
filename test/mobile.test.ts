/**
 * Mobile and iOS Safari robustness: playback that needs a gesture, capture
 * that the system interrupts in the background, devices that go away, and
 * timers that the browser throttles.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurpleumeError, Room } from '../src/index.js';
import type { ConnectOptions, RoomEventName } from '../src/index.js';
import {
  element,
  FakeMediaStream,
  FakeMediaStreamTrack,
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
const fake = (t: MediaStreamTrack): FakeMediaStreamTrack => t as unknown as FakeMediaStreamTrack;
const NOT_ALLOWED = Object.assign(new Error('play() failed because the user did not interact with the document first'), { name: 'NotAllowedError' });

describe('playback', () => {
  it('attach sets playsInline and autoplay, and mutes only local elements', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_m', 'microphone')])];
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const self = element();
    cam.track.attach(self);
    expect(self.playsInline).toBe(true);
    expect(self.attributes['playsinline']).toBe('');
    expect(self.autoplay).toBe(true);
    expect(self.muted).toBe(true);
    expect(self.plays).toBe(1);

    const p = room.remoteParticipants.get('user-7')!;
    const video = p.getPublication('camera')!.track!.attach() as unknown as ReturnType<typeof element>;
    expect(video.tagName).toBe('video');
    expect(video.playsInline).toBe(true);
    expect(video.autoplay).toBe(true);
    expect(video.muted).toBe(false);
    const audio = p.getPublication('microphone')!.track!.attach() as unknown as ReturnType<typeof element>;
    expect(audio.tagName).toBe('audio');
    expect(audio.autoplay).toBe(true);
    expect(audio.muted).toBe(false);
    expect(room.playbackBlockedElements).toEqual([]);
  });

  it('reports a refused play() per element and starts them from resumePlayback', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a'), wireTrack('tr_m', 'microphone')])];
    const room = await connect();
    const seen = record(room, 'playbackBlocked');
    const p = room.remoteParticipants.get('user-7')!;
    const audioTrack = p.getPublication('microphone')!.track!;
    const videoTrack = p.getPublication('camera')!.track!;

    const audio = element('audio');
    audio.playError = NOT_ALLOWED;
    const video = element();
    video.playError = NOT_ALLOWED;
    const fine = element();
    audioTrack.attach(audio);
    videoTrack.attach(video);
    videoTrack.attach(fine);
    await flush();

    expect(seen).toEqual([
      ['playbackBlocked', { element: audio, track: audioTrack, error: NOT_ALLOWED }],
      ['playbackBlocked', { element: video, track: videoTrack, error: NOT_ALLOWED }],
    ]);
    expect(room.playbackBlockedElements).toEqual([audio, video]);

    // From a user gesture: every play() must be called before anything is awaited.
    audio.playError = undefined;
    const done = room.resumePlayback();
    expect(audio.plays).toBe(2);
    expect(video.plays).toBe(2);
    expect(fine.plays).toBe(1);
    await expect(done).resolves.toBeUndefined();
    // The one that started is off the list; the one still refused stays, without a second event.
    expect(room.playbackBlockedElements).toEqual([video]);
    await flush();
    expect(seen).toHaveLength(2);

    video.playError = undefined;
    await room.resumePlayback();
    expect(room.playbackBlockedElements).toEqual([]);
    await room.resumePlayback();
    expect(video.plays).toBe(3);
  });

  it('does not report a play() that was merely superseded, and forgets detached elements', async () => {
    f.server.participants = [wireParticipant(7, [wireTrack('tr_a')])];
    const room = await connect();
    const seen = record(room, 'playbackBlocked');
    const track = room.remoteParticipants.get('user-7')!.getPublication('camera')!.track!;
    const aborted = element();
    aborted.playError = Object.assign(new Error('interrupted by a new load request'), { name: 'AbortError' });
    track.attach(aborted);
    await flush();
    expect(seen).toEqual([]);

    const blocked = element();
    blocked.playError = NOT_ALLOWED;
    track.attach(blocked);
    await flush();
    expect(room.playbackBlockedElements).toEqual([blocked]);
    track.detach(blocked);
    expect(room.playbackBlockedElements).toEqual([]);

    // Detached before the refusal arrived: nothing to report.
    const gone = element();
    gone.playError = NOT_ALLOWED;
    track.attach(gone);
    track.detach(gone);
    await flush();
    expect(names(seen)).toEqual(['playbackBlocked']);

    // A throwing play() is a refusal too, and attach still does not throw.
    const broken = element();
    broken.play = () => {
      throw NOT_ALLOWED;
    };
    expect(() => track.attach(broken)).not.toThrow();
    await flush();
    expect(room.playbackBlockedElements).toEqual([broken]);
    await expect(room.resumePlayback()).resolves.toBeUndefined();
    await room.disconnect();
    expect(room.playbackBlockedElements).toEqual([]);
  });
});

describe('background and foreground', () => {
  it('re-acquires a camera the system ended in the background, with the original constraints and replaceTrack', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera({ deviceId: 'cam-2', width: 640, height: 360, frameRate: 15 });
    const mic = await lp.publishMicrophone({ noiseSuppression: false });
    const self = element();
    cam.track.attach(self);
    const seen = record(room, 'trackRestarted', 'trackEnded', 'trackUnpublished', 'trackPublished');
    const pc = f.pc();
    const offers = f.server.conn.of('offer').length;
    const first = f.captures[0]!.track;
    const sid = cam.sid;

    f.setHidden(true);
    first.end();
    await flush();
    // In the background nothing is attempted: capture would be refused there.
    expect(f.captures).toHaveLength(2);
    expect(seen).toEqual([]);
    expect(lp.getPublication('camera')).toBe(cam);

    f.setHidden(false);
    await flush();
    expect(f.captures).toHaveLength(3);
    const again = f.captures[2]!;
    expect(again.api).toBe('user');
    expect(again.constraints).toEqual(f.captures[0]!.constraints);
    expect(again.constraints['video']).toEqual({ deviceId: { exact: 'cam-2' }, width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15 } });
    // Swapped into the same sender: no transceiver added, no offer sent.
    expect(pc.transceivers).toHaveLength(2);
    expect(pc.transceivers[0]!.sender.replaced).toEqual([again.track]);
    expect(pc.transceivers[0]!.sender.track).toBe(again.track);
    expect(f.server.conn.of('offer')).toHaveLength(offers);

    expect(seen).toEqual([['trackRestarted', { participant: lp, publication: cam, track: cam.track }]]);
    expect(lp.getPublication('camera')).toBe(cam);
    expect(cam.sid).toBe(sid);
    expect(cam.track.mediaStreamTrack).toBe(again.track);
    // The self-view shows the new capture.
    expect((self.srcObject as unknown as FakeMediaStream).getTracks()).toEqual([again.track]);
    expect(self.plays).toBe(2);
    // The old track is no longer listened to; the microphone was left alone.
    expect(first.listenerCount('ended')).toBe(0);
    expect(again.track.listenerCount('ended')).toBe(1);
    expect(f.captures[1]!.track.stopped).toBe(false);
    expect(lp.getPublication('microphone')).toBe(mic);
  });

  it('leaves the room when the page is discarded (pagehide, not persisted): leave, then close 1000', async () => {
    const room = await connect();
    const seen = record(room, 'disconnected');
    const conn = f.server.conn;
    f.win.dispatch('pagehide', { persisted: false });
    await flush();
    expect(conn.of('leave')).toHaveLength(1);
    expect(conn.clientClosed).toBe(1000);
    expect(room.state).toBe('disconnected');
    expect(names(seen)).toEqual(['disconnected']);
  });

  it('stays connected when the page goes into the back/forward cache (persisted) or without an event', async () => {
    const room = await connect();
    const conn = f.server.conn;
    f.win.dispatch('pagehide', { persisted: true });
    f.win.dispatch('pagehide');
    await flush();
    expect(conn.of('leave')).toHaveLength(0);
    expect(conn.clientClosed).toBeUndefined();
    expect(room.state).toBe('connected');
    f.win.dispatch('pageshow');
  });

  it('with leaveOnPageHide: false, a discarded page does not leave', async () => {
    const room = await connect({ leaveOnPageHide: false });
    const conn = f.server.conn;
    f.win.dispatch('pagehide', { persisted: false });
    await flush();
    expect(conn.of('leave')).toHaveLength(0);
    expect(room.state).toBe('connected');
  });

  it('keeps a muted publication muted across the restart and follows pagehide / pageshow', async () => {
    const room = await connect();
    const mic = await room.localParticipant.publishMicrophone();
    await room.localParticipant.setMuted(mic, true);
    const seen = record(room, 'trackRestarted');
    f.win.dispatch('pagehide');
    f.captures[0]!.track.end();
    await flush();
    expect(f.captures).toHaveLength(1);
    f.win.dispatch('pageshow');
    await flush();
    expect(f.captures).toHaveLength(2);
    expect(f.captures[1]!.constraints).toEqual({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    expect(f.captures[1]!.track.enabled).toBe(false);
    expect(mic.muted).toBe(true);
    expect(names(seen)).toEqual(['trackRestarted']);
    // Unmuting acts on the new track.
    await room.localParticipant.setMuted(mic, false);
    expect(f.captures[1]!.track.enabled).toBe(true);
  });

  it('gives a track the system muted time to recover, and restarts it only when it does not', async () => {
    const room = await connect();
    await room.localParticipant.publishCamera();
    const first = f.captures[0]!.track;

    // iOS mutes the capture in the background and usually unmutes it on return.
    f.setHidden(true);
    first.muted = true;
    f.setHidden(false);
    await vi.advanceTimersByTimeAsync(1000);
    first.muted = false;
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(f.captures).toHaveLength(1);

    // This time it stays muted.
    f.setHidden(true);
    first.muted = true;
    f.setHidden(false);
    await vi.advanceTimersByTimeAsync(1499);
    expect(f.captures).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(f.captures).toHaveLength(2);
    expect(first.stopped).toBe(true);
    expect(f.pc().transceivers[0]!.sender.track).toBe(f.captures[1]!.track);
  });

  it('treats an end reported right after returning as an interruption, not as a lost device', async () => {
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const seen = record(room, 'trackRestarted', 'trackEnded', 'trackUnpublished');
    f.setHidden(true);
    f.setHidden(false);
    await vi.advanceTimersByTimeAsync(500);
    f.captures[0]!.track.end();
    await flush();
    expect(names(seen)).toEqual(['trackRestarted']);
    expect(room.localParticipant.getPublication('camera')).toBe(cam);
  });

  it('does not thrash: restarts are spaced out and give up after three in a minute', async () => {
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    const seen = record(room, 'trackRestarted', 'trackEnded', 'trackUnpublished');
    const interrupt = async (): Promise<void> => {
      f.setHidden(true);
      f.captures.at(-1)!.track.end();
      f.setHidden(false);
      await flush();
    };

    await interrupt();
    expect(f.captures).toHaveLength(2);
    // Interrupted again at once: not captured again straight away ...
    await interrupt();
    expect(f.captures).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4999);
    await flush();
    expect(f.captures).toHaveLength(2);
    // ... but five seconds after the previous restart.
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(f.captures).toHaveLength(3);
    await interrupt();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(f.captures).toHaveLength(4);
    expect(names(seen)).toEqual(['trackRestarted', 'trackRestarted', 'trackRestarted']);

    // A fourth time within the minute: the SDK stops fighting the system.
    await interrupt();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(f.captures).toHaveLength(4);
    expect(names(seen).slice(3)).toEqual(['trackUnpublished', 'trackEnded']);
    expect(seen.at(-1)![1]).toMatchObject({ publication: cam, reason: 'restart_failed' });
    expect((seen.at(-1)![1]['error'] as PurpleumeError).code).toBe('device_in_use');
    expect(room.localParticipant.getPublication('camera')).toBeUndefined();
  });

  it('unpublishes with trackEnded restart_failed when the capture cannot be started again', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera();
    const seen = record(room, 'trackRestarted', 'trackEnded', 'trackUnpublished');
    f.setHidden(true);
    f.captures[0]!.track.end();
    f.failCapture(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    f.setHidden(false);
    await flush();

    expect(names(seen)).toEqual(['trackUnpublished', 'trackEnded']);
    const ended = seen[1]![1];
    expect(ended['participant']).toBe(lp);
    expect(ended['publication']).toBe(cam);
    expect(ended['reason']).toBe('restart_failed');
    expect(ended['error']).toBeInstanceOf(PurpleumeError);
    expect((ended['error'] as PurpleumeError).code).toBe('device_permission_denied');
    expect(lp.publications.size).toBe(0);
    expect(f.server.conn.last('offer')!['publications']).toEqual([]);
    expect(f.pc().transceivers[0]!.direction).toBe('inactive');
  });

  it('fails the restart cleanly when the sender refuses the new track', async () => {
    const room = await connect();
    await room.localParticipant.publishCamera();
    const seen = record(room, 'trackRestarted', 'trackEnded');
    f.setHidden(true);
    f.captures[0]!.track.end();
    FakeRTCPeerConnection.failNextReplace = true;
    f.setHidden(false);
    await flush();
    expect(names(seen)).toEqual(['trackEnded']);
    expect(seen[0]![1]['reason']).toBe('restart_failed');
    // The capture that could not be used does not keep the camera light on.
    expect(f.captures[1]!.track.stopped).toBe(true);
  });

  it('does nothing for healthy tracks, for tracks the application owns, or after unpublish', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    await lp.publishCamera();
    const own = new FakeMediaStreamTrack('audio');
    await lp.publishTrack(own as unknown as MediaStreamTrack, { source: 'microphone' });
    f.setHidden(true);
    own.readyState = 'ended';
    f.setHidden(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(f.captures).toHaveLength(1);

    f.setHidden(true);
    const cam = f.captures[0]!.track;
    cam.end();
    await lp.unpublish('camera').catch(() => undefined);
    f.setHidden(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(f.captures).toHaveLength(1);
  });

  it('stops a capture that finishes after the room was left, and removes its listeners', async () => {
    const room = await connect();
    await room.localParticipant.publishCamera();
    expect(f.doc.count).toBe(1);
    expect(f.win.count).toBe(2);
    expect(f.devices.count).toBe(1);
    f.setHidden(true);
    f.captures[0]!.track.end();
    f.setHidden(false);
    // The capture is under way when the application leaves.
    await room.disconnect();
    await flush();
    expect(f.captures).toHaveLength(2);
    expect(f.captures[1]!.track.stopped).toBe(true);
    expect(f.doc.count).toBe(0);
    expect(f.win.count).toBe(0);
    expect(f.devices.count).toBe(0);
    f.setHidden(true);
    f.setHidden(false);
    await flush();
    expect(f.captures).toHaveLength(2);
  });

  it('sends the restarted track on the new PeerConnection when a rejoin happens meanwhile', async () => {
    const room = await connect();
    const cam = await room.localParticipant.publishCamera();
    f.setHidden(true);
    f.captures[0]!.track.end();
    f.setHidden(false);
    await flush();
    const fresh = f.captures[1]!.track;
    f.server.acceptResume = false;
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.pcs).toHaveLength(2);
    expect(f.pc().transceivers[0]!.sender.track).toBe(fresh);
    expect(room.localParticipant.getPublication('camera')!.track.mediaStreamTrack).toBe(fresh);
    expect(room.localParticipant.getPublication('camera')).not.toBe(cam);
  });
});

describe('device loss', () => {
  it('unpublishes a captured track that ends while the page is visible and emits trackEnded', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    const cam = await lp.publishCamera();
    const mic = await lp.publishMicrophone();
    const self = element();
    cam.track.attach(self);
    const seen = record(room, 'trackEnded', 'trackUnpublished', 'trackRestarted', 'devicesChanged');

    // The microphone is unplugged.
    f.captures[1]!.track.end();
    await flush();
    expect(seen).toEqual([
      ['trackUnpublished', { participant: lp, publication: mic }],
      ['trackEnded', { participant: lp, publication: mic, reason: 'device_lost' }],
    ]);
    expect(lp.getPublication('microphone')).toBeUndefined();
    expect(f.server.conn.last('offer')!['publications']).toEqual([{ mid: '0', source: 'camera' }]);
    expect(f.pc().transceivers[1]!.direction).toBe('inactive');
    // No capture is attempted on the SDK's own initiative.
    expect(f.captures).toHaveLength(2);

    // The camera permission is revoked: same path, and the preview is detached.
    f.captures[0]!.track.end();
    await flush();
    expect(names(seen).slice(2)).toEqual(['trackUnpublished', 'trackEnded']);
    expect(seen[3]![1]).toEqual({ participant: lp, publication: cam, reason: 'device_lost' });
    expect(self.srcObject).toBeNull();
    expect(lp.publications.size).toBe(0);
    expect(room.state).toBe('connected');
  });

  it('emits devicesChanged so the application can publish again', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    await lp.publishMicrophone();
    const seen = record(room, 'devicesChanged', 'trackEnded', 'trackPublished');
    f.captures[0]!.track.end();
    await flush();
    room.once('devicesChanged', () => void lp.publishMicrophone());
    f.devices.dispatch('devicechange');
    await flush();
    expect(names(seen)).toEqual(['trackEnded', 'devicesChanged', 'trackPublished']);
    expect(seen[1]![1]).toEqual({});
    expect(lp.getPublication('microphone')!.track.mediaStreamTrack).toBe(f.captures[1]!.track);
    // The idle audio mid is reused for the new microphone.
    expect(f.pc().transceivers).toHaveLength(1);
  });

  it('keeps treating a screen share that ends as an ordinary unpublish, and ignores tracks it does not own', async () => {
    const room = await connect();
    const lp = room.localParticipant;
    await lp.publishScreen();
    const own = new FakeMediaStreamTrack('audio');
    await lp.publishTrack(own as unknown as MediaStreamTrack, { source: 'microphone' });
    const seen = record(room, 'trackEnded', 'trackUnpublished');
    own.end();
    await flush();
    expect(seen).toEqual([]);
    f.captures[0]!.track.end();
    await flush();
    expect(names(seen)).toEqual(['trackUnpublished']);
  });

  it('rejects a publish whose capture ends before the server answered', async () => {
    const room = await connect();
    f.server.autoAnswer = false;
    const pending = room.localParticipant.publishMicrophone();
    await flush();
    const seen = record(room, 'trackEnded', 'trackUnpublished');
    f.captures[0]!.track.end();
    await expect(pending).rejects.toBeInstanceOf(PurpleumeError);
    expect(seen).toEqual([]);
    expect(fake(f.captures[0]!.track as unknown as MediaStreamTrack).stopped).toBe(true);
  });
});

describe('liveness with throttled timers', () => {
  it('does not take a late keepalive tick for a dead connection', async () => {
    const room = await connect();
    const seen = record(room, 'reconnecting');
    const conn = f.server.conn;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conn.of('ping')).toHaveLength(1);

    // A background tab: the browser runs the timer once a minute. By the
    // clock nothing arrived for 70 s, yet no ping was sent in that time either.
    for (let i = 2; i <= 4; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();
      expect(conn.of('ping')).toHaveLength(i);
      expect(conn.clientClosed).toBeUndefined();
      expect(room.state).toBe('connected');
    }
    expect(seen).toEqual([]);
    expect(f.server.conns).toHaveLength(1);
  });

  it('still finds a dead connection in a throttled tab: by an unanswered probe', async () => {
    const room = await connect();
    const conn = f.server.conn;
    await vi.advanceTimersByTimeAsync(10_000);
    // From here on the server is silent.
    f.server.intercept = (_c, m) => m['type'] === 'ping';
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    // The late tick only probed.
    expect(conn.clientClosed).toBeUndefined();
    expect(conn.of('ping')).toHaveLength(2);
    // The next one finds the probe unanswered after far more than two intervals.
    vi.setSystemTime(Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(conn.clientClosed).toBeDefined();
    f.server.intercept = undefined;
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(f.server.conns).toHaveLength(2);
    expect(f.server.conn.received[0]!['resume']).toBeDefined();
    expect(room.state).toBe('connected');
  });

  it('restarts the 2 x interval countdown after a stall when timers run on time again', async () => {
    await connect();
    const conn = f.server.conn;
    f.server.intercept = (_c, m) => m['type'] === 'ping';
    // The page was frozen for five minutes (lid closed), then runs normally.
    vi.setSystemTime(Date.now() + 300_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conn.clientClosed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(conn.clientClosed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(conn.clientClosed).toBeDefined();
  });

  it('allows three intervals of silence while the page is hidden', async () => {
    await connect();
    const conn = f.server.conn;
    f.doc.hidden = true;
    f.server.intercept = (_c, m) => m['type'] === 'ping';
    await vi.advanceTimersByTimeAsync(20_000);
    await flush();
    // Visible, this would have been the end (see room.test.ts).
    expect(conn.clientClosed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(conn.clientClosed).toBeDefined();
  });

  it('pings at once when the page returns to the foreground', async () => {
    await connect();
    const conn = f.server.conn;
    f.setHidden(true);
    expect(conn.of('ping')).toHaveLength(0);
    f.setHidden(false);
    expect(conn.of('ping')).toHaveLength(1);
    await flush();
    expect(conn.clientClosed).toBeUndefined();
  });

  it('keeps the reconnect defaults: 300 ms, 5 s, at least 10 attempts and on until a minute past the resume window', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const room = await connect();
    const seen = record(room, 'reconnecting', 'disconnected');
    f.server.refuse = 1000;
    const t0 = Date.now();
    let endedAt = 0;
    room.on('disconnected', () => (endedAt = Date.now()));
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(200_000);
    await flush();
    const delays = seen.filter(([n]) => n === 'reconnecting').map(([, e]) => e['delayMs'] as number);
    expect(delays.length).toBeGreaterThan(10);
    expect(delays[0]).toBe(300);
    expect(Math.max(...delays)).toBe(5000);
    expect(seen.at(-1)![1]['reason']).toBe('reconnect_failed');
    // Not before the resume window (60 s) plus a minute, and not long after.
    expect(endedAt - t0).toBeGreaterThanOrEqual(120_000);
    expect(endedAt - t0).toBeLessThan(130_000);
  });

  it('with maxAttempts set, stops after exactly that many attempts', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const room = await connect({ reconnect: { maxAttempts: 10 } });
    const seen = record(room, 'reconnecting', 'disconnected');
    f.server.refuse = 100;
    f.server.conn.close(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(seen.filter(([n]) => n === 'reconnecting')).toHaveLength(10);
    expect(seen.at(-1)![1]['reason']).toBe('reconnect_failed');
  });
});

describe('moderation status', () => {
  it('exposes where frames are processed and whether the local video is moderated', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'open', processedIn: 'sjc' };
    const room = await connect();
    const seen = record(room, 'moderationStatus');
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'open', processedIn: 'sjc' });
    expect(room.localParticipant.videoModerated).toBe(true);

    // Fail-over to another region: still available, processed elsewhere.
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'open', processedIn: 'ams' });
    await flush();
    expect(room.moderationStatus.processedIn).toBe('ams');
    expect(seen).toEqual([['moderationStatus', { available: true, failMode: 'open', processedIn: 'ams' }]]);

    // Unavailable everywhere: the server leaves processedIn out, which means "nowhere", and
    // the local video is not moderated right now.
    f.server.conn.send({ type: 'moderationStatus', available: false, failMode: 'closed' });
    await flush();
    expect(room.moderationStatus).toEqual({ available: false, failMode: 'closed' });
    expect('processedIn' in room.moderationStatus).toBe(false);
    expect(room.localParticipant.videoModerated).toBe(false);

    // Recovered in the other region.
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed', processedIn: 'ams' });
    await flush();
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'closed', processedIn: 'ams' });

    // Available, but this project's frames are analysed nowhere (it keeps them in the region
    // and only another region could analyse them): absent again, not "unchanged".
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed' });
    await flush();
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'closed' });
    expect('processedIn' in room.moderationStatus).toBe(false);
    // An empty string is the same as absent.
    f.server.conn.send({ type: 'moderationStatus', available: true, failMode: 'closed', processedIn: '' });
    await flush();
    expect('processedIn' in room.moderationStatus).toBe(false);
  });

  it('reports videoModerated false when moderation is not enabled for this participant', async () => {
    f.server.moderation = { enabled: false, available: true, failMode: 'open' };
    const room = await connect();
    expect(room.localParticipant.videoModerated).toBe(false);
    expect(room.moderationStatus).toEqual({ available: true, failMode: 'open' });
  });

  it('emits moderationStatus after a reconnect when the processing region changed meanwhile', async () => {
    f.server.moderation = { enabled: true, available: true, failMode: 'open', processedIn: 'sjc' };
    const room = await connect();
    const seen = record(room, 'moderationStatus', 'reconnected');
    f.server.moderation = { enabled: true, available: true, failMode: 'open', processedIn: 'ams' };
    f.server.conn.close(1006);
    await vi.advanceTimersByTimeAsync(150);
    await flush();
    expect(seen).toEqual([
      ['moderationStatus', { available: true, failMode: 'open', processedIn: 'ams' }],
      ['reconnected', { resumed: true }],
    ]);
  });
});
