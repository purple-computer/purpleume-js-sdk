/** Room placement inside a location: the same weights and order as every SDK. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { placementWeight, rankEdges } from '../src/placement.js';

const here = dirname(fileURLToPath(import.meta.url));
const copy = join(here, 'testdata', 'edge_placement_vectors.json');
const source = join(here, '..', '..', 'go', 'testdata', 'edge_placement_vectors.json');

interface Vectors {
  weights: { room: string; edge: string; weight: number }[];
  orders: { room: string; edges: { id: string; pop: string; score: number }[]; order: string[] }[];
}
const vectors = JSON.parse(readFileSync(copy, 'utf8')) as Vectors;

describe('placement', () => {
  it('computes the shared weights', () => {
    expect(vectors.weights.length).toBeGreaterThan(0);
    for (const w of vectors.weights) expect(placementWeight(w.room, w.edge), `${w.room} ${w.edge}`).toBe(w.weight);
  });

  it('orders edges as every SDK does', () => {
    expect(vectors.orders.length).toBeGreaterThan(0);
    for (const o of vectors.orders) expect(rankEdges(o.edges, o.room).map((e) => e.id), o.room).toEqual(o.order);
  });

  it('spreads the rooms of a location over its edges', () => {
    const edges = [
      { id: 'nrt1', pop: 'nrt', score: 10 },
      { id: 'nrt2', pop: 'nrt', score: 11 },
      { id: 'nrt3', pop: 'nrt', score: 10.5 },
    ];
    const count: Record<string, number> = {};
    for (let i = 0; i < 3000; i++) {
      const id = rankEdges(edges, `room-${i}`)[0]!.id;
      count[id] = (count[id] ?? 0) + 1;
    }
    for (const e of edges) expect(count[e.id] ?? 0, JSON.stringify(count)).toBeGreaterThan(700);
  });

  it.skipIf(!existsSync(source))('keeps its copy of the vectors equal to the source', () => {
    expect(readFileSync(copy, 'utf8') === readFileSync(source, 'utf8'), `test/testdata/edge_placement_vectors.json differs from ${source}: copy it again`).toBe(true);
  });
});
