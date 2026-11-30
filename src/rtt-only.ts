/**
 * `@purpleume/rtc/rtt`: only the standalone helpers, for pages that measure
 * round-trip time and never join a room. Nothing of the room implementation
 * is reachable from here.
 */
import type * as api from './api.js';
import { PurpleumeErrorImpl } from './errors.js';
import { listRegions as listRegionsImpl, measureRtt as measureRttImpl } from './rtt.js';

export type {
  EdgeInfo,
  ListRegionsOptions,
  MeasureRttOptions,
  PurpleumeErrorCode,
  RegionCore,
  RegionId,
  RegionInfo,
  RttResult,
} from './api.js';

export const PurpleumeError = PurpleumeErrorImpl as unknown as typeof api.PurpleumeError;
export type PurpleumeError = api.PurpleumeError;

export const listRegions: typeof api.listRegions = listRegionsImpl;
export const measureRtt: typeof api.measureRtt = measureRttImpl;
