import type { CameraOptions, MicrophoneOptions, ScreenOptions } from './api.js';
import { err, type PurpleumeErrorImpl } from './errors.js';
import { mediaDevices } from './platform.js';

/** Translate a `getUserMedia` / `getDisplayMedia` failure. */
export function mapCaptureError(e: unknown, what: string): PurpleumeErrorImpl {
  const name = (e as { name?: unknown } | null)?.name;
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
    case 'PermissionDeniedError':
      return err('device_permission_denied', `permission to use the ${what} was denied`, { cause: e });
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
      return err('device_not_found', `no ${what} matches the request`, { cause: e });
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      return err('device_in_use', `the ${what} could not be started (it may be in use)`, { cause: e });
    default:
      return err('unknown', `capturing the ${what} failed`, { cause: e });
  }
}

function devices(): MediaDevices {
  const md = mediaDevices();
  if (!md || typeof md.getUserMedia !== 'function') {
    throw err('unsupported_browser', 'media capture is not available (is the page served over https?)');
  }
  return md;
}

function single(stream: MediaStream, kind: 'audio' | 'video', what: string): MediaStreamTrack {
  const tracks = kind === 'audio' ? stream.getAudioTracks() : stream.getVideoTracks();
  const [track] = tracks;
  // Anything else the browser handed over would keep a device indicator on.
  for (const t of stream.getTracks()) if (t !== track) t.stop();
  if (!track) throw err('device_not_found', `the browser returned no ${what} track`);
  return track;
}

/** Video constraints for {@link CameraOptions} with the contract's defaults (1280x720 at 30). */
export function cameraConstraints(o: CameraOptions = {}): MediaTrackConstraints {
  const c: MediaTrackConstraints = {
    width: { ideal: o.width ?? 1280 },
    height: { ideal: o.height ?? 720 },
    frameRate: { ideal: o.frameRate ?? 30 },
  };
  if (o.deviceId !== undefined && o.deviceId !== '') c.deviceId = { exact: o.deviceId };
  else if (o.facingMode !== undefined) c.facingMode = o.facingMode;
  return c;
}

/** Audio constraints for {@link MicrophoneOptions}; all processing defaults to on. */
export function microphoneConstraints(o: MicrophoneOptions = {}): MediaTrackConstraints {
  const c: MediaTrackConstraints = {
    echoCancellation: o.echoCancellation ?? true,
    noiseSuppression: o.noiseSuppression ?? true,
    autoGainControl: o.autoGainControl ?? true,
  };
  if (o.deviceId !== undefined && o.deviceId !== '') c.deviceId = { exact: o.deviceId };
  return c;
}

/** Capture the camera. */
export async function captureCamera(options?: CameraOptions): Promise<MediaStreamTrack> {
  const md = devices();
  let stream: MediaStream;
  try {
    stream = await md.getUserMedia({ video: cameraConstraints(options), audio: false });
  } catch (e) {
    throw mapCaptureError(e, 'camera');
  }
  return single(stream, 'video', 'camera');
}

/** Capture the microphone. */
export async function captureMicrophone(options?: MicrophoneOptions): Promise<MediaStreamTrack> {
  const md = devices();
  let stream: MediaStream;
  try {
    stream = await md.getUserMedia({ audio: microphoneConstraints(options), video: false });
  } catch (e) {
    throw mapCaptureError(e, 'microphone');
  }
  return single(stream, 'audio', 'microphone');
}

/** What is needed to capture a camera or microphone again, exactly as the first time. */
export interface CaptureRecipe {
  device: 'camera' | 'microphone';
  constraints: MediaTrackConstraints;
}

/** Capture again from a recipe: after the system ended the capture while the page was in the background. */
export async function recapture(recipe: CaptureRecipe): Promise<MediaStreamTrack> {
  const md = devices();
  const video = recipe.device === 'camera';
  let stream: MediaStream;
  try {
    stream = await md.getUserMedia(video ? { video: recipe.constraints, audio: false } : { audio: recipe.constraints, video: false });
  } catch (e) {
    throw mapCaptureError(e, recipe.device);
  }
  return single(stream, video ? 'video' : 'audio', recipe.device);
}

/** Capture a screen, window or tab (video only; default 15 fps, content hint `detail`). */
export async function captureScreen(options: ScreenOptions = {}): Promise<MediaStreamTrack> {
  const md = mediaDevices();
  if (!md || typeof md.getDisplayMedia !== 'function') {
    throw err('unsupported_browser', 'screen capture is not available in this browser');
  }
  let stream: MediaStream;
  try {
    stream = await md.getDisplayMedia({ video: { frameRate: { ideal: options.frameRate ?? 15 } }, audio: false });
  } catch (e) {
    throw mapCaptureError(e, 'screen');
  }
  const track = single(stream, 'video', 'screen');
  try {
    track.contentHint = options.contentHint ?? 'detail';
  } catch {
    // contentHint is advisory and missing in some browsers.
  }
  return track;
}

/**
 * Largest screen-share picture, width x height, the server forwards in a room
 * of each class (joined.limits.maxResolution). The same values as the
 * server's internal/sfu/roomclass.go: one class step above the room
 * (2560x1440, 3840x2160, 7680x4320) with its 1.5 times slack. A class not
 * listed here is not scaled (O3 KU7).
 */
export const SCREEN_MAX_PIXELS: Readonly<Record<string, number>> = Object.freeze({
  '720p': 1.5 * 2560 * 1440,
  '1080p': 1.5 * 3840 * 2160,
  '2160p': 1.5 * 7680 * 4320,
});

/**
 * Size a screen share of `width` x `height` is scaled down to in a room of
 * `maxResolution`, keeping its proportions (both sides even), or `undefined`
 * when it already fits, its size is unknown or the class is unknown.
 */
export function screenShareSize(width: number, height: number, maxResolution: string | undefined): [number, number] | undefined {
  const max = maxResolution === undefined ? undefined : SCREEN_MAX_PIXELS[maxResolution];
  if (max === undefined || !(width > 0) || !(height > 0) || width * height <= max) return undefined;
  const scale = Math.sqrt(max / (width * height));
  let w = 2 * Math.floor((width * scale) / 2);
  let h = 2 * Math.floor((height * scale) / 2);
  // Floating point may land one step over; step down until it fits.
  while (w * h > max) {
    if (w / width >= h / height) w -= 2;
    else h -= 2;
  }
  return [Math.max(w, 2), Math.max(h, 2)];
}

/**
 * `scaleResolutionDownBy` for a screen share of `width` x `height` in a room
 * of `maxResolution`: the encoder then sends at most
 * {@link screenShareSize}. `undefined` when the picture already fits, its
 * size is unknown or the class is unknown.
 */
export function screenScaleDown(width: number, height: number, maxResolution: string | undefined): number | undefined {
  const fit = screenShareSize(width, height, maxResolution);
  return fit ? Math.max(width / fit[0], height / fit[1]) : undefined;
}

/** Default send cap for a camera of the given capture size, bits per second. */
export function cameraBitrate(width: number, height: number): number {
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return 8_000_000;
  if (pixels >= 1920 * 1080) return 2_500_000;
  if (pixels >= 1280 * 720) return 1_500_000;
  if (pixels >= 640 * 360) return 800_000;
  return 400_000;
}

/** Default send cap for a screen share of the given size, bits per second. */
export function screenBitrate(width: number, height: number): number {
  const pixels = width * height;
  if (pixels >= 3840 * 2160) return 5_000_000;
  return pixels > 1920 * 1080 ? 2_500_000 : 1_500_000;
}

/** Capture size of a video track, falling back to what was asked for. */
export function trackSize(track: MediaStreamTrack, fallbackWidth: number, fallbackHeight: number): [number, number] {
  try {
    const s = track.getSettings?.();
    if (s && typeof s.width === 'number' && typeof s.height === 'number' && s.width > 0 && s.height > 0) return [s.width, s.height];
  } catch {
    // Fall through to the requested size.
  }
  return [fallbackWidth, fallbackHeight];
}
