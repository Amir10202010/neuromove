// Demonstration segmentation — split a recording of 3–5 repetitions of ONE unknown exercise into repetitions,
// without exercise-specific thresholds.
//
// The key question is where a repetition starts. Exercises start and end in a START POSTURE ("home"); the algorithm
// finds it from the data and places boundaries where the body is at home:
//
//   A  rest-delimited   Interior rests (between the first onset and the last offset) are clustered by posture
//                       (radius 15°, at most 30 % of the typical unit excursion). If the cluster with the most total rest time has a median rest ≥ 0.5 s and at
//                       least 2 rests, it is home: repetitions run from leaving one home rest to arriving at the next.
//                       Short holds at the end of the range lose this vote by total time.
//   B  through start    No clear home rest (continuous repetitions): home = the posture held just before the first
//                       movement; boundaries at local minima of the distance to it (≤ max(6°, 25 % of the largest
//                       excursion), ≥ 0.4 s apart).
//   C  hold-delimited   Neither works: the most visited rest posture of any duration is used and the segmentation is
//                       flagged as ambiguous (the start posture could not be identified). The clinician is asked to
//                       pause briefly in the start posture between repetitions.
//
// After the split, an ALTERNATION test checks whether consecutive spans are two halves of one repetition (palm up /
// palm down both pass through neutral): if consecutive spans differ substantially (median DTW distance ≥ 15 % of the
// excursion) and spans i and i+2 are much more alike than spans i and i+1 (ratio ≥ 1.8), pairs are merged. Every decision is recorded in `notes` so the clinician can see how the recording was split.

import { dtw } from '../math/dtw';
import { cv, median } from '../math/robust';
import type { FeatureStream } from '../signal/features';
import { movementSpan, postureDistance, segmentStream, type MovementUnit } from './units';

export type DemoMethod = 'rest' | 'through_start' | 'holds';

export interface DemoRep {
  /** Sample indices in the feature stream (inclusive). */
  start: number;
  end: number;
  tStart: number;
  tEnd: number;
  /** Largest distance from home within the repetition, °. */
  excursion: number;
  /** Excluded repetitions are kept for review with the reason. */
  excluded: null | 'too_small' | 'too_short' | 'too_long';
}

export type SegmentationNote =
  | 'no_movement'
  | 'continuous_without_pause'
  | 'start_posture_ambiguous'
  | 'alternating_merged'
  | 'positioning_detected'
  | 'excluded_small'
  | 'excluded_duration'
  | 'few_repetitions';

export interface DemoSegmentation {
  method: DemoMethod | null;
  home: number[] | null;
  reps: DemoRep[];
  /** Movement units found (for display). */
  units: MovementUnit[];
  /** 0 … 1 with its components, documented in `confidenceParts`. */
  confidence: number;
  confidenceParts: { method: number; durationConsistency: number; count: number };
  notes: SegmentationNote[];
}

interface RestSpan {
  s: number;
  e: number;
  dur: number;
  posture: number[];
}

/** Posture-cluster radius: 15°, but at most 30 % of the typical unit excursion so small movements keep start and end apart. */
function clusterRadius(units: readonly MovementUnit[]): number {
  const med = units.length ? median(units.map((u) => u.peak)) : 50;
  return Math.min(15, Math.max(4, 0.3 * med));
}

export function segmentDemonstration(fs: FeatureStream, opts: { fromIndex?: number } = {}): DemoSegmentation {
  const from = opts.fromIndex ?? 0;
  const t = fs.t.slice(from);
  const x = fs.x.slice(from);
  const seg = segmentStream(t, x, { layout: fs.layout, rateHz: fs.rateHz });
  const shapeIdx = fs.layout.channels.map((c, i) => (c.endsWith('.ant') || c.endsWith('.lat') || c.endsWith('.flex') ? i : -1)).filter((i) => i >= 0);
  const posture = (i: number) => shapeIdx.map((k) => (x[i] as number[])[k] as number);
  const notes: SegmentationNote[] = [];
  const shift = (r: DemoRep): DemoRep => ({ ...r, start: r.start + from, end: r.end + from });
  const empty = (): DemoSegmentation => ({ method: null, home: null, reps: [], units: seg.units, confidence: 0, confidenceParts: { method: 0, durationConsistency: 0, count: 0 }, notes });

  const onsets = seg.boundaries.filter((b) => b.kind === 'onset');
  const offsets = seg.boundaries.filter((b) => b.kind === 'offset');
  if (seg.units.length === 0 || onsets.length === 0) {
    notes.push('no_movement');
    return empty();
  }
  const firstOn = (onsets[0] as { index: number }).index;
  const lastOff = offsets.length ? (offsets.at(-1) as { index: number }).index : x.length - 1;

  // Rest spans from the moving flags
  const rests: RestSpan[] = [];
  let k = 0;
  while (k < x.length) {
    if (seg.moving[k]) {
      k++;
      continue;
    }
    let e = k;
    while (e + 1 < x.length && !seg.moving[e + 1]) e++;
    const ps: number[][] = [];
    for (let i = k; i <= e; i++) ps.push(posture(i));
    rests.push({ s: k, e, dur: (t[e] as number) - (t[k] as number), posture: meanPosture(ps) });
    k = e + 1;
  }
  const radius = clusterRadius(seg.units);
  const interior = rests.filter((r) => r.s > firstOn && r.e < lastOff);
  const before = rests.filter((r) => r.e <= firstOn).at(-1) ?? null;
  const after = rests.find((r) => r.s >= lastOff) ?? null;

  let method: DemoMethod | null = null;
  let home: number[] | null = null;
  const bounds: [number, number][] = [];

  // A — rest-delimited
  const clusters = clusterRests(interior, radius);
  const best = clusters[0];
  if (best && best.members.length >= 2 && median(best.members.map((m) => m.dur)) >= 0.5) {
    method = 'rest';
    home = best.centroid;
    const homeRests = rests.filter((r) => (r.s > firstOn && r.e < lastOff ? best.members.includes(r) : postureDistance(r.posture, best.centroid) <= radius)).sort((a, b) => a.s - b.s);
    for (let i = 0; i + 1 < homeRests.length; i++) bounds.push([Math.max(0, (homeRests[i] as RestSpan).e - 1), Math.min(x.length - 1, (homeRests[i + 1] as RestSpan).s + 1)]);
    if (before && postureDistance(before.posture, best.centroid) > radius) notes.push('positioning_detected');
  }

  // B — continuous through the start posture. Candidate homes: the posture before the first movement and every
  // interior rest posture (after positioning the forearm, the start posture is the positioned one). The candidate
  // giving ≥ 3 spans with the most consistent durations wins.
  if (!method) {
    const candidates: { home: number[]; from: number; positioned: boolean }[] = [];
    if (before) candidates.push({ home: before.posture, from: firstOn, positioned: false });
    for (const c of clusters) {
      const first = [...c.members].sort((a, b) => a.s - b.s)[0] as RestSpan;
      candidates.push({ home: c.centroid, from: first.e, positioned: true });
    }
    const minGap = Math.round(0.4 * fs.rateHz);
    let bestB: { marks: number[]; home: number[]; score: number; positioned: boolean } | null = null;
    for (const cand of candidates) {
      const d: number[] = [];
      for (let i = cand.from; i <= lastOff; i++) d.push(postureDistance(posture(i), cand.home));
      if (d.length < 3) continue;
      const peak = Math.max(...d);
      const thr = Math.max(6, 0.25 * peak);
      if ((d[0] as number) > thr) continue;
      const marks = [cand.from];
      for (let j = 1; j + 1 < d.length; j++) {
        const v = d[j] as number;
        if (v <= thr && v < (d[j - 1] as number) && v <= (d[j + 1] as number) && cand.from + j - (marks.at(-1) as number) >= minGap) marks.push(cand.from + j);
      }
      if ((d.at(-1) as number) <= thr && lastOff - (marks.at(-1) as number) >= minGap) marks.push(lastOff);
      // A short first or last span is a transition into or out of the exercise, not a repetition
      const spanDur = (i: number) => (t[marks[i + 1] as number] as number) - (t[marks[i] as number] as number);
      while (marks.length >= 3) {
        const ds = marks.slice(0, -1).map((_, i) => spanDur(i));
        const med = median(ds);
        if (spanDur(marks.length - 2) < 0.5 * med) marks.pop();
        else if (spanDur(0) < 0.5 * med) marks.shift();
        else break;
      }
      if (marks.length < 4) continue;
      const durs: number[] = [];
      for (let i = 0; i + 1 < marks.length; i++) durs.push((t[marks[i + 1] as number] as number) - (t[marks[i] as number] as number));
      // Regular spans (duration CV ≤ 25 %) that cover most of the active period win; ties → more regular.
      // An even split into halves is resolved by the alternation test below.
      const durCv = Number.isFinite(cv(durs)) ? cv(durs) : 100;
      const coverage = ((marks.at(-1) as number) - (marks[0] as number)) / Math.max(1, lastOff - firstOn);
      const score = (durCv <= 25 ? 0 : 10) - coverage + durCv / 1000;
      if (!bestB || score < bestB.score) bestB = { marks, home: cand.home, score, positioned: cand.positioned };
    }
    if (bestB) {
      method = 'through_start';
      home = bestB.home;
      notes.push('continuous_without_pause');
      if (bestB.positioned) notes.push('positioning_detected');
      for (let i = 0; i + 1 < bestB.marks.length; i++) bounds.push([bestB.marks[i] as number, bestB.marks[i + 1] as number]);
    }
  }

  // C — hold-delimited (ambiguous start posture)
  if (!method && best && best.members.length >= 2) {
    method = 'holds';
    home = best.centroid;
    notes.push('start_posture_ambiguous');
    const hs = [...best.members].sort((a, b) => a.s - b.s);
    for (let i = 0; i + 1 < hs.length; i++) bounds.push([(hs[i] as RestSpan).e, (hs[i + 1] as RestSpan).s]);
  }

  if (!method || !home) {
    notes.push('few_repetitions');
    return empty();
  }

  let reps: DemoRep[] = bounds.map(([s, e]) => {
    let exc = 0;
    for (let i = s; i <= e; i++) exc = Math.max(exc, postureDistance(posture(i), home as number[]));
    return { start: s, end: e, tStart: t[s] as number, tEnd: t[e] as number, excursion: exc, excluded: null };
  });

  // Alternation test: are consecutive spans two halves of one repetition?
  const valid0 = reps.filter((r) => r.excursion >= 10);
  if (valid0.length >= 4) {
    const seqOf = (r: DemoRep) => x.slice(r.start, r.end + 1).map((row) => shapeIdx.map((q) => row[q] as number)).map((f) => f.map((v) => (Number.isFinite(v) ? v : 0)));
    const adj: number[] = [];
    const alt: number[] = [];
    for (let i = 0; i + 1 < valid0.length; i++) adj.push(dtw(seqOf(valid0[i] as DemoRep), seqOf(valid0[i + 1] as DemoRep), { path: false }).distance);
    for (let i = 0; i + 2 < valid0.length; i++) alt.push(dtw(seqOf(valid0[i] as DemoRep), seqOf(valid0[i + 2] as DemoRep), { path: false }).distance);
    // Halves of one repetition differ substantially (≥ 15 % of the excursion) AND every second span is much more alike
    if (median(adj) >= 0.15 * median(valid0.map((r) => r.excursion)) && median(adj) >= 1.8 * Math.max(1, median(alt))) {
      const merged: DemoRep[] = [];
      for (let i = 0; i + 1 < valid0.length; i += 2) {
        const a = valid0[i] as DemoRep;
        const b = valid0[i + 1] as DemoRep;
        merged.push({ start: a.start, end: b.end, tStart: a.tStart, tEnd: b.tEnd, excursion: Math.max(a.excursion, b.excursion), excluded: null });
      }
      reps = merged;
      notes.push('alternating_merged');
    }
  }

  // Movement onset / offset by the same peak-speed convention as live recognition (comparable durations)
  const speedIdx = fs.layout.channels.map((c, i) => (c.endsWith('.speed') ? i : -1)).filter((i) => i >= 0);
  reps = reps.map((r) => {
    const [a, b] = movementSpan(x.slice(r.start, r.end + 1), speedIdx);
    const s0 = r.start + a;
    const e0 = r.start + b;
    return { ...r, start: s0, end: e0, tStart: t[s0] as number, tEnd: t[e0] as number };
  });

  // Exclusions — kept for review, never silently dropped
  const medExc = median(reps.map((r) => r.excursion));
  for (const r of reps) {
    const dur = r.tEnd - r.tStart;
    if (r.excursion < Math.max(10, 0.4 * medExc)) r.excluded = 'too_small';
    else if (dur < 0.4) r.excluded = 'too_short';
    else if (dur > 15) r.excluded = 'too_long';
  }
  if (reps.some((r) => r.excluded === 'too_small')) notes.push('excluded_small');
  if (reps.some((r) => r.excluded === 'too_short' || r.excluded === 'too_long')) notes.push('excluded_duration');

  const valid = reps.filter((r) => !r.excluded);
  if (valid.length < 3) notes.push('few_repetitions');
  const durCv = valid.length >= 2 ? cv(valid.map((r) => r.tEnd - r.tStart)) : NaN;
  const parts = {
    method: method === 'rest' ? 0.95 : method === 'through_start' ? 0.8 : 0.5,
    durationConsistency: Number.isFinite(durCv) ? Math.exp(-durCv / 40) : 0.5,
    count: Math.min(1, valid.length / 3),
  };
  void after;
  return {
    method,
    home,
    reps: reps.map(shift),
    units: seg.units.map((u) => ({ ...u, start: u.start + from, end: u.end + from })),
    confidence: parts.method * parts.durationConsistency * parts.count,
    confidenceParts: parts,
    notes,
  };
}

function meanPosture(ps: readonly number[][]): number[] {
  if (ps.length === 0) return [];
  const D = (ps[0] as number[]).length;
  const m = new Array<number>(D).fill(0);
  const n = new Array<number>(D).fill(0);
  for (const p of ps)
    for (let k = 0; k < D; k++) {
      const v = p[k] as number;
      if (Number.isFinite(v)) {
        m[k] = (m[k] as number) + v;
        n[k] = (n[k] as number) + 1;
      }
    }
  return m.map((s, k) => ((n[k] as number) > 0 ? s / (n[k] as number) : NaN));
}

function clusterRests(rests: readonly RestSpan[], radius: number): { centroid: number[]; members: RestSpan[]; total: number }[] {
  const clusters: { centroid: number[]; members: RestSpan[]; total: number }[] = [];
  for (const r of [...rests].sort((a, b) => b.dur - a.dur)) {
    const c = clusters.find((q) => postureDistance(q.centroid, r.posture) <= radius);
    if (c) {
      c.members.push(r);
      c.total += r.dur;
      c.centroid = meanPosture(c.members.map((m) => m.posture));
    } else clusters.push({ centroid: r.posture.slice(), members: [r], total: r.dur });
  }
  return clusters.sort((a, b) => b.total - a.total);
}
