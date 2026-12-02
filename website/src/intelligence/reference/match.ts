// Amplitude-tolerant shape matching of a candidate movement against a reference.
//
// A child often performs the right movement with a smaller range than the demonstration. Recognition must still
// recognise it, while analysis must still MEASURE the reduction. Matching therefore separates three quantities:
//
//   scale s        amplitude ratio candidate / reference, optimised jointly with the alignment: the template's
//                  excursion pattern (template − its start posture) is scaled by s, the candidate's excursion pattern
//                  (candidate − its start posture) is DTW-aligned to it, s is re-estimated by least squares along the
//                  path (s = Σ⟨x_i, T_j⟩ / Σ⟨T_j, T_j⟩), and the alignment is repeated (2 rounds). s ∈ [0.3, 1.5].
//   shape distance the RMS deviation after scaling and alignment, °; δ = distance / (s · template excursion), the
//                  deviation as a fraction of the movement's own size (dimensionless, comparable across exercises).
//   start offset   distance between the candidate's and the template's start postures, °. A movement performed from a
//                  very different posture (e.g. palm turns with the arm hanging instead of the elbow bent) is not the
//                  same exercise even if its excursion pattern is similar.
//   extra movement the largest range in a non-trunk channel the reference keeps still. An exercise is defined by the
//                  joints that move AND those that stay still: bending the elbow 100° is not "raising the straight arm".
//   end offset     distance between where the candidate ENDS relative to its start and where the (scaled) template
//                  ends relative to its start, °. A span that stops half-way (e.g. at the top of a raise) has not
//                  completed the demonstrated movement, however well its first half fits.
//
// Channels: the template's shape channels. A channel absent from the candidate is tolerated only if it does not move
// in the reference (inactive); a missing ACTIVE channel makes the exercise unobservable with the current sensors.

import { dtw } from '../math/dtw';
import { clamp } from '../math/robust';
import { project, type ChannelId, type ChannelLayout } from '../signal/features';
import { fillNaN, type ReferenceModel } from './build';

export interface MatchResult {
  distance: number;
  delta: number;
  scale: number;
  startOffset: number;
  endOffset: number;
  /** Warping path between candidate (first) and template (second) indices. */
  path: [number, number][];
  /** Shape channels compared. */
  channels: ChannelId[];
  /** Active reference channels the candidate lacks (non-empty → not matchable). */
  missing: ChannelId[];
  /** Candidate excursion, °. */
  excursion: number;
  /**
   * Largest range, °, in a channel the reference keeps STILL (median demonstrated range < 10°), excluding the trunk
   * (trunk motion during an exercise is a possible compensation, analysed as a deviation, not a different exercise).
   */
  extraMovement: { channel: ChannelId | null; range: number };
}

const BAND = 0.4;
export const SCALE_MIN = 0.3;
export const SCALE_MAX = 1.5;

function rel(seq: readonly number[][]): number[][] {
  const s0 = seq[0] as number[];
  return seq.map((f) => f.map((v, k) => v - (s0[k] as number)));
}

function exc(seq: readonly number[][]): number {
  let m = 0;
  for (const f of seq) m = Math.max(m, Math.hypot(...f));
  return m;
}

/**
 * Match candidate rows (any layout) against a reference. Returns null when the candidate is empty; a result with
 * `missing` non-empty and δ = ∞ when an active channel is not observed.
 */
export function matchCandidate(rows: readonly (readonly number[])[], layout: ChannelLayout, model: ReferenceModel): MatchResult | null {
  if (rows.length < 3) return null;
  const present = model.shapeChannels.filter((c) => layout.channels.includes(c));
  const missing = model.activeChannels.filter((c) => !layout.channels.includes(c));
  const projected = project(rows, layout, present);
  // A channel that is NaN throughout counts as missing
  const deadIdx = present.map((_, k) => projected.every((r) => !Number.isFinite(r[k] as number)));
  const channels = present.filter((_, k) => !deadIdx[k]);
  for (const c of present.filter((_, k) => deadIdx[k])) if (model.activeChannels.includes(c)) missing.push(c);
  const candAbs = fillNaN(projected.map((r) => r.filter((_, k) => !deadIdx[k])));
  const tIdx = channels.map((c) => model.shapeChannels.indexOf(c));
  const tmplAbs = model.template.map((f) => tIdx.map((k) => f[k] as number));
  const startOffset = Math.hypot(...(candAbs[0] as number[]).map((v, k) => v - ((tmplAbs[0] as number[])[k] as number)));
  const X = rel(candAbs);
  const T = rel(tmplAbs);
  const excursion = exc(X);
  // Movement in degrees of freedom the exercise keeps still
  let extraMovement: MatchResult['extraMovement'] = { channel: null, range: 0 };
  channels.forEach((c, k) => {
    if (model.activeChannels.includes(c) || c.startsWith('trunk.')) return;
    const v = candAbs.map((f) => f[k] as number);
    const range = Math.max(...v) - Math.min(...v);
    if (range > extraMovement.range) extraMovement = { channel: c, range };
  });
  if (missing.length > 0) return { distance: Infinity, delta: Infinity, scale: NaN, startOffset, endOffset: Infinity, path: [], channels, missing, excursion, extraMovement };
  const tExc = Math.max(1, exc(T));
  let s = clamp(excursion / tExc, SCALE_MIN, SCALE_MAX);
  let r = dtw(X, T.map((f) => f.map((v) => s * v)), { band: BAND });
  for (let round = 0; round < 2 && r.path.length; round++) {
    let num = 0;
    let den = 0;
    for (const [i, j] of r.path) {
      const x = X[i] as number[];
      const t = T[j] as number[];
      for (let k = 0; k < x.length; k++) {
        num += (x[k] as number) * (t[k] as number);
        den += (t[k] as number) ** 2;
      }
    }
    if (den > 0) s = clamp(num / den, SCALE_MIN, SCALE_MAX);
    r = dtw(X, T.map((f) => f.map((v) => s * v)), { band: BAND });
  }
  const xe = X.at(-1) as number[];
  const te = T.at(-1) as number[];
  const endOffset = Math.hypot(...xe.map((v, k) => v - s * (te[k] as number)));
  return { distance: r.distance, delta: r.distance / Math.max(5, s * tExc), scale: s, startOffset, endOffset, path: r.path, channels, missing, excursion, extraMovement };
}

/** Per template sample: RMS deviation of the aligned candidate after scaling (for phase-wise localisation), °. */
export function localDeviation(rows: readonly (readonly number[])[], layout: ChannelLayout, model: ReferenceModel, m: MatchResult): number[] {
  const cand = rel(fillNaN(project(rows, layout, m.channels)));
  const tIdx = m.channels.map((c) => model.shapeChannels.indexOf(c));
  const T = rel(model.template.map((f) => tIdx.map((k) => f[k] as number)));
  const sum = new Array<number>(T.length).fill(0);
  const cnt = new Array<number>(T.length).fill(0);
  for (const [i, j] of m.path) {
    const x = cand[i] as number[];
    const t = T[j] as number[];
    let d = 0;
    for (let k = 0; k < x.length; k++) d += ((x[k] as number) - m.scale * (t[k] as number)) ** 2;
    sum[j] = (sum[j] as number) + d;
    cnt[j] = (cnt[j] as number) + 1;
  }
  return sum.map((s, j) => ((cnt[j] as number) ? Math.sqrt(s / (cnt[j] as number)) : 0));
}
