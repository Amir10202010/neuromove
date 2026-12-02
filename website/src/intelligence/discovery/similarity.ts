// Exercise similarity — how distinguishable two learned exercises are WITH THESE SENSORS.
//
// D(A, B) = ½ (δ of A's template matched against B + δ of B's template matched against A), using the same amplitude-
// tolerant matching as recognition (reference/match.ts). D is in units of "fraction of the movement's size":
//   D < 0.25   practically indistinguishable for the sensors (same pattern up to amplitude)
//   D < 0.5    similar — recognition may report ambiguity between them
//   otherwise  distinct.
// The recogniser uses D to require a larger margin between two similar exercises before naming one (similarity-aware
// ambiguity); the library view shows the matrix so a clinician can organise exercises and knows which pairs the
// system cannot reliably tell apart.

import type { ReferenceModel } from '../reference/build';
import { matchCandidate } from '../reference/match';
import type { ChannelLayout } from '../signal/features';

const cache = new WeakMap<ReferenceModel, WeakMap<ReferenceModel, number>>();

function templateLayout(m: ReferenceModel): ChannelLayout {
  return { channels: [...m.shapeChannels], placements: [...m.placements], joints: [] };
}

function oneWay(a: ReferenceModel, b: ReferenceModel): number {
  const r = matchCandidate(a.template, templateLayout(a), b);
  if (!r || r.missing.length) return Infinity;
  // A very different start posture makes them different exercises regardless of shape
  if (r.startOffset > Math.max(25, 0.5 * b.templateExcursion)) return Math.max(r.delta, 1);
  return r.delta;
}

export function exerciseDistance(a: ReferenceModel, b: ReferenceModel): number {
  if (a === b) return 0;
  const hit = cache.get(a)?.get(b);
  if (hit !== undefined) return hit;
  const d = 0.5 * (oneWay(a, b) + oneWay(b, a));
  if (!cache.has(a)) cache.set(a, new WeakMap());
  if (!cache.has(b)) cache.set(b, new WeakMap());
  cache.get(a)!.set(b, d);
  cache.get(b)!.set(a, d);
  return d;
}

export type SimilarityLevel = 'indistinguishable' | 'similar' | 'distinct';

export function similarityLevel(d: number): SimilarityLevel {
  return d < 0.25 ? 'indistinguishable' : d < 0.5 ? 'similar' : 'distinct';
}

export interface SimilarityMatrix {
  ids: string[];
  d: number[][];
  /** Pairs below 0.5, closest first. */
  closePairs: { a: string; b: string; d: number; level: SimilarityLevel }[];
}

export function similarityMatrix(items: readonly { id: string; model: ReferenceModel }[]): SimilarityMatrix {
  const ids = items.map((i) => i.id);
  const d = items.map((a) => items.map((b) => exerciseDistance(a.model, b.model)));
  const closePairs: SimilarityMatrix['closePairs'] = [];
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++) {
      const v = (d[i] as number[])[j] as number;
      if (v < 0.5) closePairs.push({ a: ids[i] as string, b: ids[j] as string, d: v, level: similarityLevel(v) });
    }
  closePairs.sort((x, y) => x.d - y.d);
  return { ids, d, closePairs };
}
