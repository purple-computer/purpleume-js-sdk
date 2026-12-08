/**
 * Room placement inside a location.
 *
 * A location (`pop`) may hold several edges with the same round-trip time.
 * Left to RTT and load, the participants of one room would spread over them
 * and the edges would relay the room to each other. Instead every client
 * orders the edges of one location by the same rendezvous weight of the room
 * name, so the participants of a room meet on one edge and the rooms of a
 * location spread over its edges. Every SDK computes the same weight
 * (vectors: sdk/go/testdata/edge_placement_vectors.json).
 */

const encoder = new TextEncoder();

/**
 * The rendezvous weight of an edge for a room: FNV-1a (32 bits) over the
 * UTF-8 bytes of `room`, a line feed and `edgeId`, then the MurmurHash3
 * finaliser. An unsigned 32-bit integer.
 */
export function placementWeight(room: string, edgeId: string): number {
  let h = 0x811c9dc5;
  const add = (b: number): void => {
    h = Math.imul(h ^ b, 0x01000193);
  };
  for (const b of encoder.encode(room)) add(b);
  add(0x0a);
  for (const b of encoder.encode(edgeId)) add(b);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export interface PlacedEdge {
  id: string;
  /** The location; `undefined` or empty: the edge is a location of its own. */
  pop?: string | undefined;
  /** Round-trip time plus load; lower is better. */
  score: number;
}

/**
 * Order edges that answered: locations by their best score, and inside a
 * location the edges by their weight for `room` (highest first, then by id),
 * or by score when `room` is empty. Returns the edges in that order.
 */
export function rankEdges<T extends PlacedEdge>(edges: readonly T[], room: string): T[] {
  const groups: { best: number; members: T[] }[] = [];
  const byPop = new Map<string, { best: number; members: T[] }>();
  for (const e of edges) {
    const pop = e.pop !== undefined && e.pop !== '' ? e.pop : `\u0000${e.id}`;
    let g = byPop.get(pop);
    if (!g) {
      g = { best: e.score, members: [] };
      byPop.set(pop, g);
      groups.push(g);
    }
    g.best = Math.min(g.best, e.score);
    g.members.push(e);
  }
  groups.sort((a, b) => a.best - b.best);
  const out: T[] = [];
  for (const g of groups) {
    if (room === '') {
      g.members.sort((a, b) => a.score - b.score);
    } else {
      const w = new Map(g.members.map((m) => [m, placementWeight(room, m.id)]));
      g.members.sort((a, b) => w.get(b)! - w.get(a)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    out.push(...g.members);
  }
  return out;
}
