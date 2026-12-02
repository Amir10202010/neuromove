// Open-set recognition of a candidate movement against the learned exercise library.
//
// The system must know when it does not know. A candidate is assigned to an exercise only when it lies inside that
// exercise's ACCEPTANCE RADIUS; otherwise it is unknown — it is never forced into the nearest class.
//
//   δ_e            shape deviation of the candidate from exercise e after amplitude scaling and DTW alignment, as a
//                  fraction of the movement's size (reference/match.ts).
//   τ_e            acceptance radius of e: max(floor, median δ_LOO,e + k · max(MAD δ_LOO,e, 0.03)) where δ_LOO are the
//                  leave-one-out deviations of the demonstrations themselves. k and floor are CALIBRATED on labelled
//                  held-out data (calibrate.ts) — defaults below come from the simulated benchmark; they are not
//                  clinical values.
//   gates          scale s ∈ [0.3, 1.5]; start-posture offset ≤ max(25°, 0.5 × template excursion); end posture
//                  (relative to the start) within max(12°, 0.35 × scaled template excursion) of the template's; no
//                  non-trunk channel that the reference keeps still (range < 10°) moving more than max(30°, 0.25 ×
//                  scaled template excursion); duration within
//                  [0.35, 3] × the demonstration median; candidate excursion ≥ 10°. Failing a gate = not this exercise.
//   decision       accepted set A = {e : δ_e ≤ τ_e and gates pass}.
//                    |A| = 0 → 'unknown' (with the nearest exercise reported, never selected)
//                    two members of A with ratio (δ/τ)₂ / (δ/τ)₁ < 1.25 → 'ambiguous' (both reported)
//                    two members of A whose EXERCISES are similar (discovery/similarity.ts, mutual distance D) and
//                    δ₂ − δ₁ < θ · D → 'ambiguous': the candidate lies too close to the boundary between two exercises
//                    the sensors can hardly separate (similarity-aware ambiguity; θ calibrated)
//                    else → 'recognized'
//                  'insufficient' when the candidate is too small/short or no exercise is observable with the sensors.
//   margin         1 − (δ/τ) of the winner: how deep inside its acceptance region (0 = on the border).
//   separation     1 − (δ/τ)₁ / (δ/τ)₂: how much better it fits than the runner-up (1 = no competitor accepted).
// These two are reported instead of a single invented "confidence %".

import { exerciseDistance } from '../discovery/similarity';
import { mad, median } from '../math/robust';
import type { ChannelLayout } from '../signal/features';
import type { ReferenceModel } from '../reference/build';
import { matchCandidate, SCALE_MAX, SCALE_MIN, type MatchResult } from '../reference/match';
import { INTELLIGENCE_VERSIONS } from '../version';

export interface LibraryExercise {
  id: string;
  name: string;
  model: ReferenceModel;
}

export interface RecognizerConfig {
  k: number;
  floor: number;
  ambiguityRatio: number;
  minExcursion: number;
  durationRange: [number, number];
  maxStartOffsetFrac: number;
  /** Similarity-aware ambiguity: required δ gap as a fraction of the two exercises' mutual distance. */
  theta: number;
}

/**
 * Calibrated on the SIMULATED benchmark (recognition/calibrate.ts; sim/benchmark.ts: 6 taught + 3 untaught movements,
 * 6 calibration children; re-run 2 Dec 2026 after adding the end-posture and extra-movement gates). Held-out result on
 * 8 other simulated children (144 movements): known movements 85 % recognised correctly, 10 % ambiguous with the right
 * exercise among the two, 3 % wrong exercise, 1 % rejected; untaught movements 100 % rejected. Simulated data verifies
 * the algorithm only — thresholds must be re-calibrated on recordings of children before clinical use.
 */
export const DEFAULT_RECOGNIZER: RecognizerConfig = { k: 2, floor: 0.4, ambiguityRatio: 1.25, minExcursion: 10, durationRange: [0.35, 3], maxStartOffsetFrac: 0.5, theta: 0.35 };

export function acceptanceRadius(model: ReferenceModel, cfg: RecognizerConfig = DEFAULT_RECOGNIZER): number {
  const rel = model.variability.looRel.filter(Number.isFinite);
  const med = rel.length ? median(rel) : 0.1;
  const spread = Math.max(rel.length >= 3 ? mad(rel) : 0.05, 0.03);
  return Math.max(cfg.floor, med + cfg.k * spread);
}

export type GateFailure = 'scale' | 'start_posture' | 'end_posture' | 'extra_movement' | 'duration' | 'unobservable';

export interface ExerciseScore {
  id: string;
  delta: number;
  tau: number;
  /** δ / τ (≤ 1 inside the acceptance region). */
  ratio: number;
  scale: number;
  startOffset: number;
  gate: GateFailure | null;
  accepted: boolean;
  match: MatchResult | null;
}

export type RecognitionStatus = 'recognized' | 'ambiguous' | 'unknown' | 'insufficient';

export interface Recognition {
  version: string;
  status: RecognitionStatus;
  /** Winner (recognized), best of the ambiguous pair, or nearest exercise (unknown — informational only). */
  best: ExerciseScore | null;
  second: ExerciseScore | null;
  scores: ExerciseScore[];
  margin: number | null;
  separation: number | null;
  /** Duration of the candidate, s. */
  duration: number;
  excursion: number;
  reason: null | 'too_small' | 'too_short' | 'unobservable';
}

export function recognize(
  rows: readonly (readonly number[])[],
  layout: ChannelLayout,
  duration: number,
  library: readonly LibraryExercise[],
  cfg: RecognizerConfig = DEFAULT_RECOGNIZER,
): Recognition {
  const base = { version: INTELLIGENCE_VERSIONS.recognition, duration };
  const scores: ExerciseScore[] = [];
  let excursion = 0;
  for (const ex of library) {
    const m = matchCandidate(rows, layout, ex.model);
    if (!m) continue;
    excursion = Math.max(excursion, m.excursion);
    const tau = acceptanceRadius(ex.model, cfg);
    let gate: GateFailure | null = null;
    if (m.missing.length) gate = 'unobservable';
    else if (m.scale <= SCALE_MIN + 1e-6 || m.scale >= SCALE_MAX - 1e-6) gate = 'scale';
    else if (m.startOffset > Math.max(25, cfg.maxStartOffsetFrac * ex.model.templateExcursion)) gate = 'start_posture';
    else if (m.endOffset > Math.max(12, 0.35 * m.scale * ex.model.templateExcursion)) gate = 'end_posture';
    else if (m.extraMovement.range > Math.max(30, 0.25 * m.scale * ex.model.templateExcursion)) gate = 'extra_movement';
    else {
      const r = duration / Math.max(0.2, ex.model.duration.median);
      if (r < cfg.durationRange[0] || r > cfg.durationRange[1]) gate = 'duration';
    }
    const ratio = m.delta / tau;
    scores.push({ id: ex.id, delta: m.delta, tau, ratio, scale: m.scale, startOffset: m.startOffset, gate, accepted: gate === null && ratio <= 1, match: m });
  }
  scores.sort((a, b) => (a.gate === 'unobservable' ? 1 : 0) - (b.gate === 'unobservable' ? 1 : 0) || a.ratio - b.ratio);
  if (scores.length === 0 || scores.every((s) => s.gate === 'unobservable'))
    return { ...base, status: 'insufficient', best: null, second: null, scores, margin: null, separation: null, excursion, reason: 'unobservable' };
  if (excursion < cfg.minExcursion) return { ...base, status: 'insufficient', best: null, second: null, scores, margin: null, separation: null, excursion, reason: 'too_small' };
  if (duration < 0.3) return { ...base, status: 'insufficient', best: null, second: null, scores, margin: null, separation: null, excursion, reason: 'too_short' };
  const accepted = scores.filter((s) => s.accepted);
  if (accepted.length === 0) {
    const nearest = scores.find((s) => s.gate !== 'unobservable') ?? null;
    return { ...base, status: 'unknown', best: nearest, second: null, scores, margin: null, separation: null, excursion, reason: null };
  }
  const [a, b] = accepted as [ExerciseScore, ExerciseScore | undefined];
  const margin = 1 - a.ratio;
  const separation = b ? 1 - a.ratio / b.ratio : 1;
  if (b && b.ratio / Math.max(1e-9, a.ratio) < cfg.ambiguityRatio) return { ...base, status: 'ambiguous', best: a, second: b, scores, margin, separation, excursion, reason: null };
  if (b) {
    const ma = library.find((e) => e.id === a.id)?.model;
    const mb = library.find((e) => e.id === b.id)?.model;
    const D = ma && mb ? exerciseDistance(ma, mb) : Infinity;
    if (Number.isFinite(D) && b.delta - a.delta < cfg.theta * D) return { ...base, status: 'ambiguous', best: a, second: b, scores, margin, separation, excursion, reason: null };
  }
  return { ...base, status: 'recognized', best: a, second: b ?? null, scores, margin, separation, excursion, reason: null };
}

/**
 * Temporal stabilisation of "which exercise is the child doing now" (for display and the coach), so the label does not
 * flicker: a new exercise becomes current after 2 consecutive recognitions of it, or 1 with margin ≥ 0.5; two unknown
 * movements in a row clear it. Ambiguous results never switch.
 */
export class RecognitionStabilizer {
  current: string | null = null;
  private pending: { id: string; n: number } | null = null;
  private unknownRun = 0;

  push(r: Recognition): { current: string | null; switched: boolean } {
    const before = this.current;
    if (r.status === 'recognized' && r.best) {
      this.unknownRun = 0;
      const id = r.best.id;
      if (id === this.current) this.pending = null;
      else {
        this.pending = this.pending?.id === id ? { id, n: this.pending.n + 1 } : { id, n: 1 };
        if (this.pending.n >= 2 || (r.margin ?? 0) >= 0.5) {
          this.current = id;
          this.pending = null;
        }
      }
    } else if (r.status === 'unknown') {
      this.unknownRun += 1;
      if (this.unknownRun >= 2) this.current = null;
    }
    return { current: this.current, switched: before !== this.current };
  }
}
