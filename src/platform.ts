/**
 * Everything the SDK reads from the host environment, in one place: the
 * WebRTC constructors, capture devices, the user agent, and whether the app
 * is in the foreground.
 *
 * This file is the browser implementation. A build for another runtime (the
 * React Native SDK, docs/internal/plans/react-native-sdk.md) replaces this
 * module as a whole with its own file exporting the same names; nothing else
 * in the SDK touches `navigator`, `document`, `window` or the WebRTC globals
 * for these purposes. (Rendering into `<video>` elements, `track.ts`, and the
 * element observers of `adaptive.ts` are browser features of their own.)
 *
 * Globals are read when a function is called, never at import, so tests can
 * install fakes and a runtime without them can still load the module.
 */

/** `client.sdk` in the join message. */
export const SDK_NAME = 'js';

/** The browser's user-agent string, or `''`. */
export function userAgent(): string {
  return typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
}

/** Whether the runtime has what a room needs: WebSocket and RTCPeerConnection. */
export function webrtcAvailable(): boolean {
  return typeof WebSocket !== 'undefined' && typeof RTCPeerConnection !== 'undefined';
}

/** A new PeerConnection. */
export function newPeerConnection(config: RTCConfiguration): RTCPeerConnection {
  return new RTCPeerConnection(config);
}

/**
 * Whether senders have per-encoding parameters (`getParameters` /
 * `setParameters`) and PeerConnections have `addTransceiver`: the API that
 * simulcast needs at all (quirks.ts decides the rest by engine).
 */
export function encodingParametersAvailable(): boolean {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCPeerConnection === 'undefined') return false;
  const sender = RTCRtpSender.prototype as Partial<RTCRtpSender> | undefined;
  if (typeof sender?.getParameters !== 'function' || typeof sender.setParameters !== 'function') return false;
  return typeof (RTCPeerConnection.prototype as Partial<RTCPeerConnection> | undefined)?.addTransceiver === 'function';
}

/** The capture devices, or `undefined` (insecure context, no support). */
export function mediaDevices(): MediaDevices | undefined {
  return typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
}

/**
 * Whether the page is in the background.
 *
 * `document.hidden` covers tab switches and, on mobile, leaving the browser.
 * Safari on iOS additionally fires `pagehide` without a `visibilitychange`
 * in some transitions (the tab overview, the back-forward cache), which is
 * why {@link watchPage} reports that pair of events as well and the room ORs
 * the two.
 */
export function pageHidden(): boolean {
  return typeof document !== 'undefined' && (document as Partial<Document>).hidden === true;
}

/**
 * Whether the system always stops a capture of this kind while the app is in
 * the background, so that the room captures again on the return. Browsers
 * keep a capture through the background, or end or mute its track, which the
 * room watches.
 */
export function captureStopsInBackground(_kind: string): boolean {
  return false;
}

/** What {@link watchPage} reports. */
export interface PageHandlers {
  /**
   * The page went away without becoming hidden (`pagehide`). `unloading` is
   * true when the page is being discarded (closed, reloaded, navigated away
   * from) rather than kept in the back/forward cache (`persisted`).
   */
  hidden(unloading?: boolean): void;
  /** The page is visible again (`visibilitychange` to visible, `pageshow`). */
  shown(): void;
  /** A capture device was plugged in or removed. */
  devicesChanged(): void;
}

/** Follow the page between foreground and background, and device changes. Returns the unsubscribe functions. */
export function watchPage(h: PageHandlers): Array<() => void> {
  const off: Array<() => void> = [];
  const listen = (target: unknown, type: string, listener: (ev: Event) => void): void => {
    const t = target as Partial<EventTarget> | null | undefined;
    if (!t || typeof t.addEventListener !== 'function' || typeof t.removeEventListener !== 'function') return;
    t.addEventListener(type, listener);
    off.push(() => t.removeEventListener?.(type, listener));
  };
  listen(typeof document !== 'undefined' ? document : undefined, 'visibilitychange', () => {
    if (!pageHidden()) h.shown();
  });
  const win = typeof window !== 'undefined' ? window : undefined;
  listen(win, 'pagehide', (ev) => h.hidden((ev as Partial<PageTransitionEvent> | undefined)?.persisted === false));
  listen(win, 'pageshow', () => h.shown());
  listen(mediaDevices(), 'devicechange', () => h.devicesChanged());
  return off;
}

/** The UTF-8 text in a base64url segment (a JWT part); throws when it is not valid base64 or UTF-8. */
export function decodeBase64Url(segment: string): string {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** `client.platform` in the join message: the browser and its major version, when known. */
export function clientPlatform(): string | undefined {
  const ua = userAgent();
  const m = /(Edg|OPR|Firefox|Chrome)\/(\d+)/.exec(ua);
  if (m) return `${(m[1] ?? '').toLowerCase()}/${m[2] ?? ''}`;
  const safari = /Version\/(\d+).*Safari/.exec(ua);
  if (safari) return `safari/${safari[1] ?? ''}`;
  return undefined;
}
