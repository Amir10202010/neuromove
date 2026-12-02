// Reference model of an exercise, learned from 3–5 accepted demonstration repetitions.
//
// The reference represents BOTH the typical movement and the natural variability seen in the demonstrations:
//
//   template       DTW barycenter (DBA, math/dtw.ts) of the repetitions in the position-like channels — the average
//                  SHAPE, never a sample-wise average of recordings of different length.
//   envelope       per template sample and channel, the SD of the demonstration samples DTW-aligned to it.
//   profile        all channels (incl. angular speeds) averaged along the same alignment, for phase-wise analysis.
//   variability    leave-one-out (LOO) distance of every demonstration to the barycenter of the OTHERS, as a fraction of
//                  its own amplitude (δ, dimensionless). This is the scale against which a child's repetition is judged:
//                  a repetition is "like the demonstrations" when its δ is within the demonstrations' own spread.
//   distributions  duration, excursion, peak speed, smoothness (SPARC), trunk inclination, per-segment inclination peaks.
//   phases         movement / hold phases of the template from its own speed profile (generic: works for one-peak and
//                  multi-phase movements alike).
//   quality        explicit acceptance rules (below); the reference is 'accepted', 'provisional' or 'rejected' with the
//                  reasons, so a clinician knows when more demonstrations are needed.
//
// Quality rules (documented thresholds; provisional = usable with a warning, rejected = not usable):
//   valid repetitions        < 3 rejected; 3–4 at most accepted if everything else is good (5+ recommended)
//   movement amplitude       median excursion < 15° rejected (barely observable with these sensors)
//   consistency              median LOO δ > 0.30 rejected; > 0.18 provisional
//   outlier repetition       robust z of LOO > 3.5, LOO > 1.8 × median and LOO > 10 % of its excursion → excluded once,
//                            model rebuilt
//   tempo                    duration CV > 25 % provisional
//   segmentation confidence  < 0.5 provisional
//   sensors                  a used placement unusable → rejected; health score < 0.8 → provisional
//   stability                split-half barycenter distance > 2 × median LOO (n ≥ 4) → provisional

import type { Placement } from '../../devices/types';
import { hfResidualRms, smoothness as sparcOf, submovements, summedSpeed } from '../analysis/metrics';
import { dba, dtw, type Seq } from '../math/dtw';
import { cv, mad, mean, median, robustZ, sd } from '../math/robust';
import type { HealthReport } from '../signal/health';
import { channelDef, type ChannelId, type FeatureStream } from '../signal/features';
import type { DemoRep, DemoSegmentation } from '../segmentation/demo';
import { INTELLIGENCE_VERSIONS } from '../version';

export interface Stat {
  median: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
  n: number;
}

export function stat(xs: readonly number[]): Stat {
  const v = xs.filter(Number.isFinite);
  if (v.length === 0) return { median: NaN, mean: NaN, sd: NaN, min: NaN, max: NaN, n: 0 };
  return { median: median(v), mean: mean(v), sd: v.length > 1 ? sd(v) : 0, min: Math.min(...v), max: Math.max(...v), n: v.length };
}

export type PhaseKind = 'outbound' | 'hold' | 'transition' | 'return';

export interface Phase {
  kind: PhaseKind;
  /** Fractions of the template length. */
  from: number;
  to: number;
}

export type ReferenceIssue =
  | 'too_few_repetitions'
  | 'movement_too_small'
  | 'inconsistent_repetitions'
  | 'somewhat_inconsistent'
  | 'outlier_excluded'
  | 'tempo_inconsistent'
  | 'segmentation_uncertain'
  | 'sensor_unusable'
  | 'sensor_quality_reduced'
  | 'unstable_reference'
  | 'missing_channels';

export interface ReferenceQuality {
  status: 'accepted' | 'provisional' | 'rejected';
  issues: { code: ReferenceIssue; value?: number }[];
  /** Repetitions used / found. */
  used: number;
  found: number;
  /** Split-half barycenter distance as a multiple of the median LOO distance (n ≥ 4). */
  stability: number | null;
}

export interface ReferenceModel {
  version: string;
  rateHz: number;
  /** All channels of the demonstration stream (profile order). */
  channels: ChannelId[];
  /** Position-like channels used for shape matching (template order). */
  shapeChannels: ChannelId[];
  /** Shape channels that actually move (median range ≥ 10°) — the exercise's relevant degrees of freedom. */
  activeChannels: ChannelId[];
  placements: Placement[];
  template: number[][];
  envelopeSd: number[][];
  profile: { mean: number[][]; sd: number[][] };
  /** Template start posture (= home), shape channels. */
  start: number[];
  /** Largest distance of the template from its start posture, °. */
  templateExcursion: number;
  duration: Stat;
  excursion: Stat;
  /** Range per shape channel (median over repetitions), °. */
  channelRange: Partial<Record<ChannelId, number>>;
  /** Peak inclination per placement, °. */
  elevationPeak: Partial<Record<Placement, Stat>>;
  elbowPeak: Stat | null;
  /** Peak of the summed segment angular speed, °/s. */
  peakSpeed: Stat;
  /** SPARC of the summed segment angular speed (closer to 0 = smoother). */
  smoothness: Stat;
  /** Peak trunk inclination during the repetition, ° (null: no trunk sensor). */
  trunk: Stat | null;
  /** High-frequency residual RMS of the posture, ° (analysis/metrics.ts hfResidualRms). */
  hfResidual: Stat;
  /** Velocity peaks per repetition (analysis/metrics.ts submovements). */
  submovements: Stat;
  variability: {
    /** LOO distance per repetition, ° RMS. */
    loo: number[];
    /** LOO distance as a fraction of the repetition's excursion (δ). */
    looRel: number[];
    medianRel: number;
    madRel: number;
  };
  phases: Phase[];
  /** Placements ordered by how much they move (sum of their channel ranges). */
  dominant: Placement[];
  quality: ReferenceQuality;
  /** Indices (into the segmentation reps) used for the model. */
  usedReps: number[];
}

const BAND = 0.35;

export interface RepData {
  rep: DemoRep;
  index: number;
  rows: number[][];
  shape: number[][];
  t: number[];
}

/** Rows of one repetition and its shape-channel sequence (NaN → previous finite value, then 0). */
export function repData(fs: FeatureStream, rep: DemoRep, index: number, shapeIdx: readonly number[]): RepData {
  const rows = fs.x.slice(rep.start, rep.end + 1).map((r) => [...r]);
  const shape = fillNaN(rows.map((r) => shapeIdx.map((k) => r[k] as number)));
  return { rep, index, rows, shape, t: fs.t.slice(rep.start, rep.end + 1) };
}

export function fillNaN(seq: number[][]): number[][] {
  if (seq.length === 0) return seq;
  const D = (seq[0] as number[]).length;
  const last = new Array<number>(D).fill(NaN);
  const out = seq.map((f) => f.map((v, k) => (Number.isFinite(v) ? ((last[k] = v), v) : (last[k] as number))));
  // Leading NaN: back-fill from the first finite value (0 if none)
  for (let k = 0; k < D; k++) {
    const first = out.find((f) => Number.isFinite(f[k] as number))?.[k] ?? 0;
    for (const f of out) if (!Number.isFinite(f[k] as number)) f[k] = first;
  }
  return out;
}

function excursionOf(shape: readonly number[][]): number {
  const s0 = shape[0] as number[];
  let m = 0;
  for (const f of shape) m = Math.max(m, Math.hypot(...f.map((v, k) => v - (s0[k] as number))));
  return m;
}

export function buildReference(fs: FeatureStream, seg: DemoSegmentation, health: HealthReport | null): ReferenceModel | null {
  const channels = fs.layout.channels;
  const shapeChannels = channels.filter((c) => channelDef(c).shape);
  const shapeIdx = shapeChannels.map((c) => channels.indexOf(c));
  const candidates = seg.reps.map((r, i) => ({ r, i })).filter(({ r }) => !r.excluded);
  const found = candidates.length;
  const issues: ReferenceQuality['issues'] = [];
  if (found === 0) return null;

  // Repetitions with a shape channel missing for > 20 % of samples cannot be compared
  let data = candidates
    .map(({ r, i }) => {
      const rows = fs.x.slice(r.start, r.end + 1);
      const missing = shapeIdx.some((k) => rows.filter((row) => !Number.isFinite(row[k] as number)).length > 0.2 * rows.length);
      return missing ? null : repData(fs, r, i, shapeIdx);
    })
    .filter((d): d is RepData => d !== null);
  if (data.length < found) issues.push({ code: 'missing_channels', value: found - data.length });

  // Outlier screening by leave-one-out distance (one round)
  let loo = leaveOneOut(data);
  if (data.length >= 4) {
    const z = robustZ(loo.abs);
    const med = median(loo.abs);
    const worst = z.reduce((b, v, i) => (v > (z[b] as number) ? i : b), 0);
    // Statistically far AND meaningfully different: ≥ 10 % of its own movement size (a 6° RMS difference on a 160°
    // movement is natural variation, however consistent the other repetitions were)
    const relWorst = (loo.abs[worst] as number) / Math.max(1, excursionOf((data[worst] as RepData).shape));
    if ((z[worst] as number) > 3.5 && (loo.abs[worst] as number) > 1.8 * med && relWorst > 0.1) {
      // value = 1-based repetition number in the demonstration
      issues.push({ code: 'outlier_excluded', value: (data[worst] as RepData).index + 1 });
      data = data.filter((_, i) => i !== worst);
      loo = leaveOneOut(data);
    }
  }

  const seqs = data.map((d) => d.shape as Seq);
  const bary = dba(seqs, { band: BAND, maxIter: 12 });
  const template = bary.average;
  // Profile of every channel along the final alignment
  const profSum = template.map(() => new Array<number>(channels.length).fill(0));
  const profSq = template.map(() => new Array<number>(channels.length).fill(0));
  const profN = template.map(() => new Array<number>(channels.length).fill(0));
  for (const d of data) {
    const r = dtw(template, d.shape, { band: BAND });
    for (const [i, j] of r.path) {
      const row = d.rows[j] as number[];
      for (let k = 0; k < channels.length; k++) {
        const v = row[k] as number;
        if (!Number.isFinite(v)) continue;
        (profSum[i] as number[])[k] = ((profSum[i] as number[])[k] as number) + v;
        (profSq[i] as number[])[k] = ((profSq[i] as number[])[k] as number) + v * v;
        (profN[i] as number[])[k] = ((profN[i] as number[])[k] as number) + 1;
      }
    }
  }
  const profMean = profSum.map((row, i) => row.map((s, k) => ((profN[i] as number[])[k] ? s / ((profN[i] as number[])[k] as number) : NaN)));
  const profSd = profSq.map((row, i) =>
    row.map((s2, k) => {
      const n = (profN[i] as number[])[k] as number;
      if (n < 2) return 0;
      const m = (profMean[i] as number[])[k] as number;
      return Math.sqrt(Math.max(0, s2 / n - m * m) * (n / (n - 1)));
    }),
  );

  // Distributions
  const durations = data.map((d) => (d.t.at(-1) as number) - (d.t[0] as number));
  const excursions = data.map((d) => excursionOf(d.shape));
  const channelRange: Partial<Record<ChannelId, number>> = {};
  shapeChannels.forEach((c, k) => {
    channelRange[c] = median(data.map((d) => Math.max(...d.shape.map((f) => f[k] as number)) - Math.min(...d.shape.map((f) => f[k] as number))));
  });
  const activeChannels = shapeChannels.filter((c) => (channelRange[c] ?? 0) >= 10);
  const speeds = data.map((d) => summedSpeed(d.rows, channels));
  const peakSpeeds = speeds.map((v) => Math.max(...v));
  const smooth = speeds.map((v) => sparcOf(v, fs.rateHz));
  const activeIdx = activeChannels.map((c) => shapeChannels.indexOf(c));
  const hf = data.map((d) => hfResidualRms(d.shape.map((f) => activeIdx.map((k) => f[k] as number)), fs.rateHz));
  const subs = speeds.map((v) => submovements(v));
  const elevationPeak: Partial<Record<Placement, Stat>> = {};
  for (const p of fs.layout.placements) {
    const k = channels.indexOf(`${p}.elev`);
    elevationPeak[p] = stat(data.map((d) => Math.max(...d.rows.map((r) => r[k] as number).filter(Number.isFinite))));
  }
  const elbowIdx = channels.findIndex((c) => c.endsWith('.flex'));
  const elbowPeak = elbowIdx >= 0 ? stat(data.map((d) => Math.max(...d.rows.map((r) => r[elbowIdx] as number).filter(Number.isFinite)))) : null;
  const trunkIdx = channels.indexOf('trunk.elev');
  const trunk = trunkIdx >= 0 ? stat(data.map((d) => Math.max(...d.rows.map((r) => r[trunkIdx] as number).filter(Number.isFinite)))) : null;
  const dominant = [...fs.layout.placements].sort((a, b) => placementRange(b, shapeChannels, channelRange) - placementRange(a, shapeChannels, channelRange));

  // Quality
  const used = data.length;
  const looRel = loo.abs.map((v, i) => v / Math.max(1, excursions[i] as number));
  const medianRel = median(looRel);
  if (used < 3) issues.push({ code: 'too_few_repetitions', value: used });
  if (median(excursions) < 15) issues.push({ code: 'movement_too_small', value: median(excursions) });
  if (medianRel > 0.3) issues.push({ code: 'inconsistent_repetitions', value: medianRel });
  else if (medianRel > 0.18) issues.push({ code: 'somewhat_inconsistent', value: medianRel });
  const durCv = cv(durations);
  if (durCv > 25) issues.push({ code: 'tempo_inconsistent', value: durCv });
  if (seg.confidence < 0.5) issues.push({ code: 'segmentation_uncertain', value: seg.confidence });
  if (health) {
    const used = health.placements.filter((p) => fs.layout.placements.includes(p.placement));
    if (used.some((p) => !p.usable)) issues.push({ code: 'sensor_unusable' });
    else if (used.some((p) => p.score < 0.8)) issues.push({ code: 'sensor_quality_reduced', value: Math.min(...used.map((p) => p.score)) });
  }
  let stability: number | null = null;
  if (used >= 4) {
    const even = dba(seqs.filter((_, i) => i % 2 === 0), { band: BAND, maxIter: 6 }).average;
    const odd = dba(seqs.filter((_, i) => i % 2 === 1), { band: BAND, maxIter: 6 }).average;
    stability = dtw(even, odd, { band: BAND, path: false }).distance / Math.max(1, median(loo.abs));
    if (stability > 2) issues.push({ code: 'unstable_reference', value: stability });
  }
  const rejecting: ReferenceIssue[] = ['too_few_repetitions', 'movement_too_small', 'inconsistent_repetitions', 'sensor_unusable'];
  const status: ReferenceQuality['status'] = issues.some((i) => rejecting.includes(i.code))
    ? 'rejected'
    : issues.some((i) => i.code !== 'outlier_excluded' && i.code !== 'missing_channels')
      ? 'provisional'
      : 'accepted';

  return {
    version: INTELLIGENCE_VERSIONS.reference,
    rateHz: fs.rateHz,
    channels: [...channels],
    shapeChannels,
    activeChannels,
    placements: [...fs.layout.placements],
    template,
    envelopeSd: bary.envelope.sd,
    profile: { mean: profMean, sd: profSd },
    start: [...(template[0] as number[])],
    templateExcursion: excursionOf(template),
    duration: stat(durations),
    excursion: stat(excursions),
    channelRange,
    elevationPeak,
    elbowPeak,
    peakSpeed: stat(peakSpeeds),
    smoothness: stat(smooth),
    trunk,
    hfResidual: stat(hf),
    submovements: stat(subs),
    variability: { loo: loo.abs, looRel, medianRel, madRel: data.length >= 3 ? mad(looRel) : NaN },
    phases: phasesOf(template, fs.rateHz),
    dominant,
    quality: { status, issues, used, found, stability },
    usedReps: data.map((d) => d.index),
  };
}

function placementRange(p: Placement, shape: readonly ChannelId[], range: Partial<Record<ChannelId, number>>): number {
  return shape.filter((c) => c.startsWith(`${p}.`)).reduce((s, c) => s + (range[c] ?? 0), 0);
}

/** Leave-one-out DTW distance of each repetition to the barycenter of the others. */
function leaveOneOut(data: readonly RepData[]): { abs: number[] } {
  if (data.length < 2) return { abs: data.map(() => NaN) };
  const abs = data.map((d, i) => {
    const others = data.filter((_, j) => j !== i).map((o) => o.shape as Seq);
    const avg = others.length === 1 ? (others[0] as number[][]) : dba(others, { band: BAND, maxIter: 6 }).average;
    return dtw(avg, d.shape, { band: BAND, path: false }).distance;
  });
  return { abs };
}

/**
 * Movement/hold phases of the template from its own speed profile: samples moving faster than 20 % of the peak shape
 * speed belong to movement phases; slower stretches longer than 0.12 s between them are holds. First movement phase
 * = outbound, last = return, others = transition.
 */
export function phasesOf(template: readonly number[][], rateHz: number): Phase[] {
  const n = template.length;
  if (n < 3) return [{ kind: 'outbound', from: 0, to: 1 }];
  const v: number[] = [];
  for (let i = 0; i + 1 < n; i++) v.push(Math.hypot(...(template[i + 1] as number[]).map((x, k) => x - ((template[i] as number[])[k] as number))) * rateHz);
  v.push(v.at(-1) as number);
  const peak = Math.max(...v);
  const moving = v.map((x) => x >= 0.2 * peak);
  // Runs
  const runs: { m: boolean; s: number; e: number }[] = [];
  for (let i = 0; i < n; i++) {
    const last = runs.at(-1);
    if (last && last.m === moving[i]) last.e = i;
    else runs.push({ m: moving[i] as boolean, s: i, e: i });
  }
  // Drop the leading/trailing rest of the template and merge short holds into neighbours
  const minHold = Math.max(2, Math.round(0.12 * rateHz));
  const core = runs.filter((r, i) => !(!r.m && (i === 0 || i === runs.length - 1)));
  const merged: { m: boolean; s: number; e: number }[] = [];
  for (const r of core) {
    const last = merged.at(-1);
    if (!r.m && r.e - r.s + 1 < minHold && last) last.e = r.e;
    else if (last && last.m === r.m) last.e = r.e;
    else merged.push({ ...r });
  }
  const moves = merged.filter((r) => r.m);
  if (moves.length === 0) return [{ kind: 'outbound', from: 0, to: 1 }];
  const out: Phase[] = [];
  let mi = 0;
  for (const r of merged) {
    let kind: PhaseKind;
    if (!r.m) kind = 'hold';
    else {
      kind = moves.length === 1 ? 'outbound' : mi === 0 ? 'outbound' : mi === moves.length - 1 ? 'return' : 'transition';
      mi += 1;
    }
    out.push({ kind, from: r.s / (n - 1), to: r.e / (n - 1) });
  }
  // Stretch to cover the whole template
  (out[0] as Phase).from = 0;
  (out.at(-1) as Phase).to = 1;
  // A single movement phase that goes out and comes back: split at the farthest point
  if (moves.length === 1 && out.length === 1) {
    const s0 = template[0] as number[];
    let far = 0;
    let best = 0;
    template.forEach((f, i) => {
      const d = Math.hypot(...f.map((x, k) => x - (s0[k] as number)));
      if (d > best) {
        best = d;
        far = i;
      }
    });
    const u = far / (n - 1);
    if (u > 0.15 && u < 0.85) return [{ kind: 'outbound', from: 0, to: u }, { kind: 'return', from: u, to: 1 }];
  }
  return out;
}

/** Which phase a template position (fraction) belongs to. */
export function phaseAt(phases: readonly Phase[], u: number): Phase | null {
  return phases.find((p) => u >= p.from && u <= p.to) ?? phases.at(-1) ?? null;
}
