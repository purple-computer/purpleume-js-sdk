import type { ConnectionQuality, ConnectionType, RoomStats } from './api.js';

/** Counters kept between two `getStats()` calls to turn totals into rates. */
export interface StatsSample {
  timestamp: number;
  bytesSent: number;
  bytesReceived: number;
  packetsSent: number;
  packetsReceived: number;
  /** Packets lost on the way in (our own receivers). */
  lostInbound: number;
  /** Packets the server reported lost of what we sent. */
  lostOutbound: number;
}

type Stat = Record<string, unknown>;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function entries(report: RTCStatsReport): Stat[] {
  const out: Stat[] = [];
  report.forEach((value: unknown) => {
    if (value !== null && typeof value === 'object') out.push(value as Stat);
  });
  return out;
}

function selectedPair(all: Stat[]): Stat | undefined {
  const byId = new Map(all.map((s) => [s['id'], s]));
  const transport = all.find((s) => s['type'] === 'transport' && typeof s['selectedCandidatePairId'] === 'string');
  const viaTransport = transport ? byId.get(transport['selectedCandidatePairId']) : undefined;
  if (viaTransport) return viaTransport;
  const pairs = all.filter((s) => s['type'] === 'candidate-pair');
  // Firefox has no transport stats; it marks the pair in use with `selected`.
  return (
    pairs.find((p) => p['selected'] === true) ??
    pairs.find((p) => p['nominated'] === true && p['state'] === 'succeeded') ??
    undefined
  );
}

function connectionType(all: Stat[], pair: Stat | undefined): ConnectionType | null {
  if (!pair) return null;
  const local = all.find((s) => s['id'] === pair['localCandidateId']);
  if (!local) return null;
  if (local['candidateType'] === 'relay') return 'relay';
  const protocol = typeof local['protocol'] === 'string' ? local['protocol'].toLowerCase() : '';
  return protocol === 'tcp' ? 'tcp' : 'udp';
}

/**
 * Normalise an `RTCStatsReport`.
 *
 * Bitrates and the receive-side loss are differences against `previous`, so
 * the first call reports `0` / `null` for them.
 */
export function normalizeStats(
  report: RTCStatsReport,
  previous: StatsSample | undefined,
  now: number = Date.now(),
): { stats: RoomStats; sample: StatsSample } {
  const all = entries(report);
  const pair = selectedPair(all);

  const sample: StatsSample = {
    timestamp: now,
    bytesSent: 0,
    bytesReceived: 0,
    packetsSent: 0,
    packetsReceived: 0,
    lostInbound: 0,
    lostOutbound: 0,
  };
  let remoteRtt: number | undefined;
  let fractionLost: number | undefined;
  for (const s of all) {
    switch (s['type']) {
      case 'outbound-rtp':
        sample.bytesSent += num(s['bytesSent']) ?? 0;
        sample.packetsSent += num(s['packetsSent']) ?? 0;
        break;
      case 'inbound-rtp':
        sample.bytesReceived += num(s['bytesReceived']) ?? 0;
        sample.packetsReceived += num(s['packetsReceived']) ?? 0;
        sample.lostInbound += Math.max(0, num(s['packetsLost']) ?? 0);
        break;
      case 'remote-inbound-rtp': {
        sample.lostOutbound += Math.max(0, num(s['packetsLost']) ?? 0);
        const rtt = num(s['roundTripTime']);
        if (rtt !== undefined) remoteRtt = Math.max(remoteRtt ?? 0, rtt);
        const fl = num(s['fractionLost']);
        if (fl !== undefined) fractionLost = Math.max(fractionLost ?? 0, fl);
        break;
      }
      default:
        break;
    }
  }

  const pairRtt = pair ? num(pair['currentRoundTripTime']) : undefined;
  const rttSeconds = pairRtt ?? remoteRtt;

  let bitrateUp = 0;
  let bitrateDown = 0;
  let lossIn: number | undefined;
  let lossOut: number | undefined = fractionLost;
  const dt = previous ? now - previous.timestamp : 0;
  if (previous && dt > 0) {
    bitrateUp = Math.max(0, Math.round(((sample.bytesSent - previous.bytesSent) * 8000) / dt));
    bitrateDown = Math.max(0, Math.round(((sample.bytesReceived - previous.bytesReceived) * 8000) / dt));
    const lost = sample.lostInbound - previous.lostInbound;
    const received = sample.packetsReceived - previous.packetsReceived;
    if (lost >= 0 && received >= 0 && lost + received > 0) lossIn = lost / (lost + received);
    if (lossOut === undefined) {
      const lostOut = sample.lostOutbound - previous.lostOutbound;
      const sent = sample.packetsSent - previous.packetsSent;
      if (lostOut >= 0 && sent > 0) lossOut = Math.min(1, lostOut / sent);
    }
  }
  const packetLoss = lossIn === undefined && lossOut === undefined ? null : Math.min(1, Math.max(lossIn ?? 0, lossOut ?? 0));

  return {
    sample,
    stats: {
      rttMs: rttSeconds === undefined ? null : Math.round(rttSeconds * 1000 * 10) / 10,
      packetLoss,
      bitrateUp,
      bitrateDown,
      connectionType: connectionType(all, pair),
      timestamp: now,
    },
  };
}

/** Coarse quality from a stats summary. `lost` is decided from the ICE state, not here. */
export function qualityOf(stats: RoomStats): ConnectionQuality {
  const rtt = stats.rttMs ?? 0;
  const loss = stats.packetLoss ?? 0;
  if (rtt > 400 || loss > 0.05) return 'poor';
  if (rtt > 150 || loss > 0.01) return 'good';
  return 'excellent';
}
