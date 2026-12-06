import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Room } from '../src/index.js';
import { SCREEN_MAX_PIXELS, screenScaleDown, screenShareSize } from '../src/media.js';
import { FakeMediaStreamTrack, installFakes, makeToken, type Fakes, type Msg } from './fakes.js';

// O3 KU7: the server (internal/sfu/roomclass.go, screenPixels times classSlack
// 1.5) does not forward a screen share larger than this; these values must
// stay the same as the server's.
describe('screen share size per room class', () => {
  it('is the server rule: one class step above the room, times 1.5', () => {
    expect(SCREEN_MAX_PIXELS).toEqual({
      '720p': 5_529_600, // 1.5 x 2560 x 1440
      '1080p': 12_441_600, // 1.5 x 3840 x 2160
      '2160p': 49_766_400, // 1.5 x 7680 x 4320
    });
  });

  it('scales a screen that is too large, keeping its proportions', () => {
    // A 4K screen in a 720p room.
    const fit = screenShareSize(3840, 2160, '720p')!;
    expect(fit[0] * fit[1]).toBeLessThanOrEqual(SCREEN_MAX_PIXELS['720p']!);
    expect(fit[0] % 2).toBe(0);
    expect(fit[1] % 2).toBe(0);
    expect(Math.abs(fit[0] / fit[1] - 16 / 9)).toBeLessThan(0.01);
    expect(fit).toEqual([3134, 1762]);
    // On its side, the same.
    expect(screenShareSize(2160, 3840, '720p')).toEqual([1762, 3134]);
    // An 8K screen in a 1080p room.
    const big = screenShareSize(7680, 4320, '1080p')!;
    expect(big[0] * big[1]).toBeLessThanOrEqual(SCREEN_MAX_PIXELS['1080p']!);
    // The encoder's factor makes it at most that size.
    const scale = screenScaleDown(3840, 2160, '720p')!;
    expect(Math.floor(3840 / scale)).toBeLessThanOrEqual(3134);
    expect(Math.floor(2160 / scale)).toBeLessThanOrEqual(1762);
  });

  it('leaves alone what fits, an unknown size and an unknown class', () => {
    expect(screenShareSize(2880, 1800, '720p')).toBeUndefined(); // a laptop screen in a 720p room
    expect(screenShareSize(3840, 2160, '1080p')).toBeUndefined();
    expect(screenShareSize(7680, 4320, '2160p')).toBeUndefined();
    expect(screenShareSize(0, 0, '720p')).toBeUndefined();
    expect(screenShareSize(3840, 2160, undefined)).toBeUndefined();
    expect(screenShareSize(3840, 2160, '4320p')).toBeUndefined();
    expect(screenShareSize(3840, 2160, 'audio')).toBeUndefined();
    expect(screenScaleDown(2880, 1800, '720p')).toBeUndefined();
  });
});

describe('publishing a screen share', () => {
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

  async function connect(maxResolution?: string): Promise<Room> {
    f.server.maxResolution = maxResolution;
    const room = await Room.connect(makeToken(), { logLevel: 'silent' });
    rooms.push(room);
    return room;
  }

  const encodings = (): Msg[] => (f.pc().transceivers.at(-1)!.init['sendEncodings'] as Msg[] | undefined) ?? [];

  it('sends a 4K screen scaled down in a 720p room', async () => {
    const room = await connect('720p');
    f.captureSettings = { width: 3840, height: 2160 };
    await room.localParticipant.publishScreen();
    const [e] = encodings();
    expect(e!['scaleResolutionDownBy']).toBe(2160 / 1762);
    // The default bitrate follows the size that is sent.
    expect(e!['maxBitrate']).toBe(2_500_000);
  });

  it('sends it as it is where it fits, or when the class is not known', async () => {
    let room = await connect('1080p');
    f.captureSettings = { width: 3840, height: 2160 };
    await room.localParticipant.publishScreen();
    expect(encodings()[0]!['scaleResolutionDownBy']).toBeUndefined();
    await room.disconnect();

    vi.unstubAllGlobals();
    f = installFakes();
    room = await connect(undefined);
    f.captureSettings = { width: 3840, height: 2160 };
    await room.localParticipant.publishScreen();
    expect(encodings()[0]!['scaleResolutionDownBy']).toBeUndefined();
  });

  it('scales a screen track the application hands in, and sets a reused transceiver back for a camera', async () => {
    const room = await connect('720p');
    const own = new FakeMediaStreamTrack('video');
    own.settings = { width: 3840, height: 2160 };
    await room.localParticipant.publishTrack(own as unknown as MediaStreamTrack, { source: 'screen' });
    const tr = f.pc().transceivers.at(-1)!;
    expect((tr.init['sendEncodings'] as Msg[])[0]!['scaleResolutionDownBy']).toBe(2160 / 1762);
    await room.localParticipant.unpublish('screen');
    const cam = new FakeMediaStreamTrack('video');
    cam.settings = { width: 1280, height: 720 };
    await room.localParticipant.publishTrack(cam as unknown as MediaStreamTrack, { source: 'camera' });
    expect(f.pc().transceivers.at(-1)).toBe(tr);
    expect((tr.sender.params['encodings'] as Msg[])[0]!['scaleResolutionDownBy']).toBe(1);
  });
});
