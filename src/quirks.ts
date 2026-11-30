/**
 * Browser quirks, all of them, in one place.
 *
 * The rest of the SDK is written against the WebRTC and HTML specifications.
 * Whatever a real browser does differently is answered here, by feature
 * detection where the feature can be detected and by engine version only
 * where it cannot. Nothing in this file touches SDP: the SDK never rewrites
 * what the browser produces.
 */

/** Rendering engine, which is what decides WebRTC behaviour (not the brand). */
export interface Engine {
  name: 'chromium' | 'firefox' | 'webkit' | 'unknown';
  /** Major version of the engine's browser (iOS: the OS version). `0` when unknown. */
  major: number;
}

/** Read the engine from a user-agent string. */
export function engineOf(ua: string): Engine {
  // Every browser on iOS and iPadOS is WebKit, whatever it calls itself
  // (CriOS, FxiOS, EdgiOS), and follows the OS version.
  const ios = /\b(?:iPhone|iPad|iPod)\b.*? OS (\d+)[_.]/.exec(ua);
  if (ios) return { name: 'webkit', major: Number(ios[1]) };
  const firefox = /\bFirefox\/(\d+)/.exec(ua);
  if (firefox) return { name: 'firefox', major: Number(firefox[1]) };
  // Chrome, Edge, Opera, Samsung Internet and friends all carry `Chrome/`.
  const chromium = /\b(?:Chrome|Chromium)\/(\d+)/.exec(ua);
  if (chromium) return { name: 'chromium', major: Number(chromium[1]) };
  const safari = /\bVersion\/(\d+)[.\d]* .*Safari\//.exec(ua);
  if (safari) return { name: 'webkit', major: Number(safari[1]) };
  return { name: 'unknown', major: 0 };
}

function currentEngine(): Engine {
  const ua = typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  return engineOf(ua);
}

/**
 * Whether this browser sends simulcast when `addTransceiver` is given two or
 * three `sendEncodings` with rids.
 *
 * Detected by feature first: without `RTCRtpSender.getParameters` /
 * `setParameters` there are no per-encoding parameters at all. Two cases
 * have the API and still do not work, and cannot be told apart by feature:
 *
 * - Firefox before 110 ignored `sendEncodings` passed to `addTransceiver`
 *   (rids had to be installed with `setParameters` before the first offer,
 *   which the SDK does not do: one code path, one behaviour).
 * - Safari before 15 (and iOS before 15) negotiated the rids but its
 *   simulcast was unreliable, H.264 in particular. Conservative: off.
 *
 * {@link simulcastTookEffect} checks the outcome again after the transceiver
 * exists, so a wrong "yes" here still ends in a correct single-encoding
 * publication.
 */
export function simulcastSupported(): boolean {
  if (typeof RTCRtpSender === 'undefined' || typeof RTCPeerConnection === 'undefined') return false;
  const sender = RTCRtpSender.prototype as Partial<RTCRtpSender> | undefined;
  if (typeof sender?.getParameters !== 'function' || typeof sender.setParameters !== 'function') return false;
  if (typeof (RTCPeerConnection.prototype as Partial<RTCPeerConnection> | undefined)?.addTransceiver !== 'function') return false;
  const { name, major } = currentEngine();
  if (name === 'firefox' && major < 110) return false;
  if (name === 'webkit' && major > 0 && major < 15) return false;
  return true;
}

/**
 * Whether a transceiver created with `wanted` send encodings really has
 * them. A browser that does not know `sendEncodings` drops the member
 * silently and sends one stream; announcing layers for it would be a lie.
 */
export function simulcastTookEffect(transceiver: RTCRtpTransceiver, wanted: number): boolean {
  try {
    const encodings = transceiver.sender.getParameters().encodings;
    return Array.isArray(encodings) && encodings.length >= wanted;
  } catch {
    // Some engines throw before the first negotiation; trust what was asked.
    return true;
  }
}

/*
 * Order of the simulcast encodings (see simulcast.ts): lowest resolution
 * first, for every engine.
 *
 * This is what the specification says, what Chromium and Safari have always
 * done, and what Firefox does since it accepts `sendEncodings` at all (110).
 * Older Firefox wanted them highest first; those versions get no simulcast
 * (see {@link simulcastSupported}), so no reordering is needed. Firefox also
 * refuses `scaleResolutionDownBy` below 1 and a later change of the number
 * of encodings; the SDK does neither.
 */

/**
 * Whether a rejected `HTMLMediaElement.play()` means "blocked", as opposed
 * to "superseded".
 *
 * `AbortError` is what every browser reports when a newer `load()` or
 * `srcObject` assignment interrupted the call; the element is fine.
 * Everything else is treated as the autoplay policy saying no:
 * `NotAllowedError` in all current browsers, and whatever a future one
 * invents.
 */
export function isPlaybackBlocked(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name !== 'AbortError';
}

/**
 * Whether the page is in the background.
 *
 * `document.hidden` covers tab switches and, on mobile, leaving the browser.
 * Safari on iOS additionally fires `pagehide` without a `visibilitychange`
 * in some transitions (the tab overview, the back-forward cache), which is
 * why the room tracks that pair of events as well and ORs the two.
 */
export function documentHidden(): boolean {
  return typeof document !== 'undefined' && (document as Partial<Document>).hidden === true;
}
