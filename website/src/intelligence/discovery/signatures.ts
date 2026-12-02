// Movement signature discovery — recurring movement patterns that are NOT in the exercise library.
//
// Unknown movements from one or more sessions are compared pairwise with the same amplitude-tolerant matching used for
// recognition (δ, fraction of movement size) and grouped by average-linkage agglomerative clustering, merging while the
// average δ between groups is ≤ 0.35 (the calibrated acceptance floor: "as alike as a repetition and its exercise").
// Groups with ≥ 3 members are reported as RECURRING PATTERNS for a clinician to interpret — e.g. a compensatory
// strategy, a habitual movement, or an exercise worth teaching. The system does not name or interpret them.

import type { ReferenceModel } from '../reference/build';
import { matchCandidate } from '../reference/match';
import type { ChannelId, ChannelLayout } from '../signal/features';

export interface PatternMember {
  sessionId: string;
  tStart: number;
  tEnd: number;
  rows: number[][];
}

export interface RecurringPattern {
  members: PatternMember[];
  /** Average within-group δ. */
  cohesion: number;
  /** Most central member (smallest average δ to the others) — the one to show. */
  medoid: number;
  duration: { median: number; min: number; max: number };
}

function pseudoModel(rows: number[][], channels: ChannelId[]): ReferenceModel {
  const s0 = rows[0] as number[];
  const exc = Math.max(1, ...rows.map((f) => Math.hypot(...f.map((v, k) => v - (s0[k] as number)))));
  const ranges = channels.map((_, k) => Math.max(...rows.map((r) => r[k] as number)) - Math.min(...rows.map((r) => r[k] as number)));
  return { template: rows, shapeChannels: channels, activeChannels: channels.filter((_, k) => (ranges[k] as number) >= 10), templateExcursion: exc } as unknown as ReferenceModel;
}

/** Symmetric amplitude-tolerant distance between two movements given as shape rows in the same channel order. */
export function patternDistance(a: number[][], b: number[][], channels: ChannelId[]): number {
  const layout: ChannelLayout = { channels, placements: [], joints: [] };
  const ab = matchCandidate(a, layout, pseudoModel(b, channels));
  const ba = matchCandidate(b, layout, pseudoModel(a, channels));
  if (!ab || !ba) return Infinity;
  return 0.5 * (ab.delta + ba.delta);
}

export function discoverPatterns(members: readonly PatternMember[], channels: ChannelId[], opts: { maxDelta?: number; minSize?: number; maxMembers?: number } = {}): RecurringPattern[] {
  const maxDelta = opts.maxDelta ?? 0.35;
  const minSize = opts.minSize ?? 3;
  const ms = members.filter((m) => m.rows.length >= 5).slice(-(opts.maxMembers ?? 60));
  const n = ms.length;
  if (n < minSize) return [];
  const D: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const d = patternDistance((ms[i] as PatternMember).rows, (ms[j] as PatternMember).rows, channels);
      (D[i] as number[])[j] = d;
      (D[j] as number[])[i] = d;
    }
  let groups: number[][] = ms.map((_, i) => [i]);
  const link = (a: number[], b: number[]) => {
    let s = 0;
    for (const i of a) for (const j of b) s += (D[i] as number[])[j] as number;
    return s / (a.length * b.length);
  };
  for (;;) {
    let best: [number, number, number] | null = null;
    for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++) {
        const d = link(groups[i] as number[], groups[j] as number[]);
        if (d <= maxDelta && (!best || d < best[2])) best = [i, j, d];
      }
    if (!best) break;
    const [i, j] = best;
    const merged = [...(groups[i] as number[]), ...(groups[j] as number[])];
    groups = groups.filter((_, k) => k !== i && k !== j);
    groups.push(merged);
  }
  return groups
    .filter((g) => g.length >= minSize)
    .map((g) => {
      const avg = g.map((i) => g.reduce((s, j) => s + (i === j ? 0 : ((D[i] as number[])[j] as number)), 0) / Math.max(1, g.length - 1));
      const medoidLocal = avg.indexOf(Math.min(...avg));
      const durs = g.map((i) => (ms[i] as PatternMember).tEnd - (ms[i] as PatternMember).tStart).sort((a, b) => a - b);
      return {
        members: g.map((i) => ms[i] as PatternMember),
        cohesion: avg.reduce((s, v) => s + v, 0) / avg.length,
        medoid: medoidLocal,
        duration: { median: durs[Math.floor(durs.length / 2)] as number, min: durs[0] as number, max: durs.at(-1) as number },
      };
    })
    .sort((a, b) => b.members.length - a.members.length);
}
