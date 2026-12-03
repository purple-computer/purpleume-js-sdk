import { describe, expect, it, vi } from 'vitest';
import type { PurpleumeErrorCode } from '../src/api.js';
import { fromWireError, publicCode, PurpleumeErrorImpl } from '../src/errors.js';

describe('PurpleumeError across copies of the SDK', () => {
  it('is recognised by instanceof whichever self-contained entry point created it', async () => {
    // `@purpleume/rtc` and `@purpleume/rtc/rtt` each carry their own copy of the class.
    vi.resetModules();
    const other = await import('../src/errors.js');
    expect(other.PurpleumeErrorImpl).not.toBe(PurpleumeErrorImpl);
    const mine = new PurpleumeErrorImpl('timeout', 'mine');
    const theirs = new other.PurpleumeErrorImpl('timeout', 'theirs');
    expect(theirs instanceof PurpleumeErrorImpl).toBe(true);
    expect(mine instanceof other.PurpleumeErrorImpl).toBe(true);
    expect(mine instanceof Error).toBe(true);
    // Nothing else passes for one, and the mark does not show up on the error.
    expect(new Error('plain') instanceof PurpleumeErrorImpl).toBe(false);
    expect(({ code: 'timeout' } as unknown) instanceof PurpleumeErrorImpl).toBe(false);
    expect((null as unknown) instanceof PurpleumeErrorImpl).toBe(false);
    expect(Object.keys(mine)).toEqual(['name', 'code', 'retryable']);
    expect(Object.getOwnPropertySymbols(mine).every((s) => !Object.prototype.propertyIsEnumerable.call(mine, s))).toBe(true);
  });

  it('passes the constructor check of classes compiled to functions (Babel, React Native Metro)', () => {
    // Babel's _classCallCheck runs `this instanceof Class` on the fresh
    // object, before the constructor has set anything on it.
    const fresh = Object.create(PurpleumeErrorImpl.prototype) as unknown;
    expect(fresh instanceof PurpleumeErrorImpl).toBe(true);
  });
});

describe('error codes', () => {
  it('names every REST error code of the platform', () => {
    // Type-level: each REST code is a member of the public union.
    const rest: PurpleumeErrorCode[] = [
      'invalid_request',
      'unauthorized',
      'forbidden',
      'account_suspended',
      'not_found',
      'rate_limited',
      'limit_exceeded',
      'region_unknown',
      'region_at_capacity',
      'moderation_unavailable_in_region',
      'payment_method_required',
      'webhook_disabled',
      'internal',
    ];
    for (const code of rest.filter((c) => c !== 'not_found')) expect(publicCode(code)).toBe(code);
  });

  it('keeps the established mappings', () => {
    expect(publicCode('not_found')).toBe('not_connected');
    expect(publicCode('token_expired')).toBe('unauthorized');
    expect(publicCode('banned')).toBe('forbidden');
    expect(publicCode('negotiation_failed')).toBe('connection_failed');
    // The moderation refusal of the media hosts stays a `forbidden` with a reason.
    const e = fromWireError({ code: 'forbidden', message: 'no moderation here', reason: 'moderation_unavailable_in_region' });
    expect([e.code, e.reason]).toEqual(['forbidden', 'moderation_unavailable_in_region']);
  });

  it('passes an unknown code through and uses `unknown` only without one', () => {
    expect(publicCode('a_code_from_the_future')).toBe('a_code_from_the_future');
    expect(fromWireError({ code: 'a_code_from_the_future', message: 'new' }).code).toBe('a_code_from_the_future');
    expect(publicCode(undefined)).toBe('unknown');
    expect(publicCode('')).toBe('unknown');
    expect(publicCode('Not A Code')).toBe('unknown');
    expect(fromWireError({ message: 'no code' }).code).toBe('unknown');
  });
});
