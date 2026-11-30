import { err } from './errors.js';

/** The claims the client reads. Nothing is verified here: only the server can. */
export interface TokenClaims {
  region: string;
  room: string | undefined;
  /** Expiry in ms since the epoch, when the token has one. */
  expiresAtMs: number | undefined;
}

const REGION = /^([a-z]{3}[0-9]?|global)$/;

function base64UrlDecode(segment: string): string {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Read the claims of a connection token.
 * @throws `invalid_token` when it is not a JWT or carries no valid region.
 */
export function decodeToken(token: unknown): TokenClaims {
  if (typeof token !== 'string' || token === '') throw err('invalid_token', 'the connection token must be a non-empty string');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[1] === undefined || parts[1] === '') {
    throw err('invalid_token', 'the connection token is not a JWT');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(base64UrlDecode(parts[1]));
  } catch (e) {
    // The cause is a parse error about the payload, never the token itself.
    throw err('invalid_token', 'the connection token payload cannot be decoded', { cause: e });
  }
  if (payload === null || typeof payload !== 'object') throw err('invalid_token', 'the connection token payload is not an object');
  const claims = payload as Record<string, unknown>;
  const region = claims['region'];
  if (typeof region !== 'string' || !REGION.test(region)) throw err('invalid_token', 'the connection token carries no region');
  const exp = claims['exp'];
  const room = claims['room'];
  return {
    region,
    room: typeof room === 'string' ? room : undefined,
    expiresAtMs: typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined,
  };
}

/** Server URL for a region (protocol section 1). */
export function regionUrl(region: string): string {
  return `wss://${region}.rtc.purpleume.com/rtc?v=1`;
}

/**
 * Normalise a `ConnectOptions.rtcUrl` override: http(s) becomes ws(s), a bare
 * origin gets the `/rtc` path, and the protocol version is always `v=1`.
 */
export function overrideUrl(rtcUrl: string): string {
  let url: URL;
  try {
    url = new URL(rtcUrl);
  } catch (e) {
    throw err('invalid_request', 'rtcUrl is not a valid URL', { cause: e });
  }
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw err('invalid_request', 'rtcUrl must be a ws(s) or http(s) URL');
  if (url.pathname === '' || url.pathname === '/') url.pathname = '/rtc';
  url.searchParams.set('v', '1');
  url.hash = '';
  return url.toString();
}

/** Where to connect for `token`, honouring an override. */
export function resolveUrl(claims: TokenClaims, rtcUrl: string | undefined): string {
  return rtcUrl !== undefined && rtcUrl !== '' ? overrideUrl(rtcUrl) : regionUrl(claims.region);
}

/**
 * True when the token is past its expiry by the local clock. The server
 * allows 30 s of skew, so only a clearly expired token is reported.
 */
export function isExpired(claims: TokenClaims, nowMs: number = Date.now()): boolean {
  return claims.expiresAtMs !== undefined && nowMs >= claims.expiresAtMs;
}
