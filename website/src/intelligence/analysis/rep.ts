// Individual repetition intelligence — a structured, explainable result for every recognised repetition.
//
// Every metric has a definition and a unit; every judgement compares the child with the REFERENCE INCLUDING ITS
// NATURAL VARIABILITY (the spread of the demonstrations), so harmless variation is not penalised. Nothing here is a
// clinical quality score: "similarity" says how close the movement pattern is to the demonstrated one, nothing more.
//
// Metrics
//   shapeDeviation δ      RMS deviation after amplitude scaling and time alignment, fraction of movement size.
//   typicality            share of demonstration repetitions whose own δ_LOO was ≥ this δ (1 = as typical as the most
//                         typical demonstration, 0 = less typical than all of them). Small samples: indicative only.
//   amplitudeRatio        candidate excursion / median demonstrated excursion (1 = same size).
//   withinEnvelope        share of aligned samples where every active channel lies within the demonstrations' envelope
//                         (mean ± max(2 SD, 6°)) — unscaled, so reduced range shows here.
//   duration, tempoRatio  s; duration / median demonstrated duration.
//   peakSpeed             max of Σ|ω|, °/s; ratio to the demonstrations.
//   smoothness            SPARC of Σ|ω| (closer to 0 = smoother); difference to the demonstration median.
//   submovements          velocity peaks (analysis/metrics.ts).
//   trunkPeak             max trunk inclination during the repetition, °; excess over the demonstrations.
//   elevationPeak         per placement, °.
//   phaseDeviation        RMS deviation per template phase, ° — where in the movement the difference is.
//   signalQuality         min health score of the placements used, × share of samples without missing values.
//
// Deviation model (rule-based on the metrics above; thresholds are the demonstrations' spread, with stated floors):
//   insufficient_observability  signalQuality < 0.6 → every other deviation is suppressed (no correction on bad data)
//   incomplete                  amplitudeRatio < 0.5
//   reduced_amplitude           amplitudeRatio < 1 − max(0.15, 2 · CV of demonstrated excursions)
//   too_fast / too_slow         tempoRatio < 1 − max(0.25, 2 · CV dur) / > 1 + max(0.35, 2 · CV dur)
//   irregular                   SPARC below the demonstration median by > max(0.5, 2 SD), or ≥ 2 more velocity peaks
//   trunk_compensation          trunkPeak > demonstrated median + max(6°, 2 SD)  — POSSIBLE compensation, not a diagnosis
//   unstable                    high-frequency residual > max(2 × demonstration median, demonstration median + 1.5°)
//   pattern_deviation           δ above the acceptance radius' inner 70 % (recognised but atypical shape)
// Each deviation carries the phase where it is located when that is meaningful.

import type { Placement } from '../../devices/types';
import { channelDef, type ChannelLayout } from '../signal/features';
import type { HealthReport } from '../signal/health';
import { fillNaN, phaseAt, type PhaseKind, type ReferenceModel } from '../reference/build';
import { localDeviation, type MatchResult } from '../reference/match';
import { project } from '../signal/features';
import { acceptanceRadius, DEFAULT_RECOGNIZER, type RecognizerConfig } from '../recognition/recognizer';
import { excursion, hfResidualRms, smoothness, submovements, summedSpeed } from './metrics';
import { INTELLIGENCE_VERSIONS } from '../version';

export type DeviationCode =
  | 'insufficient_observability'
  | 'incomplete'
  | 'reduced_amplitude'
  | 'too_fast'
  | 'too_slow'
  | 'irregular'
  | 'trunk_compensation'
  | 'unstable'
  | 'pattern_deviation';

export interface Deviation {
  code: DeviationCode;
  /** Measured value and the threshold it crossed (units per code: ratio, s, SPARC, °). */
  value: number;
  threshold: number;
  phase: PhaseKind | null;
}

export interface RepAnalysis {
  version: string;
  exerciseId: string;
  duration: number;
  tempoRatio: number;
  shapeDeviation: number;
  typicality: number;
  amplitudeRatio: number;
  scale: number;
  excursion: number;
  withinEnvelope: number;
  peakSpeed: number;
  peakSpeedRatio: number;
  smoothness: number;
  smoothnessDelta: number;
  submovements: number;
  trunkPeak: number | null;
  trunkExcess: number | null;
  elevationPeak: Partial<Record<Placement, number>>;
  hfResidual: number;
  phaseDeviation: { kind: PhaseKind; from: number; to: number; rms: number }[];
  signalQuality: number;
  deviations: Deviation[];
  /** True when no deviation (other than amplitude handled by the coach's target) and the data are trustworthy. */
  clean: boolean;
}

export function analyzeRepetition(
  exerciseId: string,
  rows: readonly (readonly number[])[],
  layout: ChannelLayout,
  rateHz: number,
  duration: number,
  model: ReferenceModel,
  match: MatchResult,
  health: HealthReport | null,
  cfg: RecognizerConfig = DEFAULT_RECOGNIZER,
): RepAnalysis {
  const ch = layout.channels;
  // Shape rows in the reference's active channels
  const active = model.activeChannels.filter((c) => ch.includes(c));
  const shapeAct = fillNaN(project(rows, layout, active));
  const exc = excursion(fillNaN(project(rows, layout, match.channels)));
  const amplitudeRatio = exc / Math.max(1, model.excursion.median);
  const speed = summedSpeed(rows, ch);
  const peakSpeed = Math.max(0, ...speed);
  const sm = smoothness(speed, rateHz);
  const subs = submovements(speed);
  const hf = hfResidualRms(shapeAct, rateHz);
  const trunkIdx = ch.indexOf('trunk.elev');
  const trunkPeak = trunkIdx >= 0 ? Math.max(...rows.map((r) => r[trunkIdx] as number).filter(Number.isFinite)) : null;
  const elevationPeak: Partial<Record<Placement, number>> = {};
  for (const p of layout.placements) {
    const k = ch.indexOf(`${p}.elev`);
    const v = rows.map((r) => r[k] as number).filter(Number.isFinite);
    if (v.length) elevationPeak[p] = Math.max(...v);
  }

  // Envelope check (unscaled), along the match path
  const candShape = fillNaN(project(rows, layout, match.channels));
  const tIdx = match.channels.map((c) => model.shapeChannels.indexOf(c));
  let inside = 0;
  for (const [i, j] of match.path) {
    const tmpl = model.template[j] as number[];
    const env = model.envelopeSd[j] as number[];
    let ok = true;
    for (let q = 0; q < match.channels.length; q++) {
      const c = match.channels[q];
      if (!c || !active.includes(c)) continue;
      const k = tIdx[q] as number;
      const lim = Math.max(2 * (env[k] as number), 6);
      if (Math.abs(((candShape[i] as number[])[q] as number) - (tmpl[k] as number)) > lim) ok = false;
    }
    if (ok) inside += 1;
  }
  const withinEnvelope = match.path.length ? inside / match.path.length : 0;

  // Phase-wise deviation
  const local = localDeviation(rows, layout, model, match);
  const n = Math.max(1, model.template.length - 1);
  const phaseDeviation = model.phases.map((p) => {
    const xs = local.filter((_, j) => j / n >= p.from && j / n <= p.to);
    return { kind: p.kind, from: p.from, to: p.to, rms: xs.length ? Math.sqrt(xs.reduce((s, v) => s + v * v, 0) / xs.length) : 0 };
  });
  const worstPhase = [...phaseDeviation].sort((a, b) => b.rms - a.rms)[0]?.kind ?? null;

  // Quality
  const usedPlacements = layout.placements.filter((p) => match.channels.some((c) => channelDef(c).placement === p) || active.some((c) => c.startsWith(`${p}.`)));
  const healthScore = health ? Math.min(1, ...health.placements.filter((p) => usedPlacements.includes(p.placement)).map((p) => (p.usable ? p.score : 0))) : 1;
  const missingShare = rows.length ? rows.filter((r) => match.channels.some((c) => !Number.isFinite(r[ch.indexOf(c)] as number))).length / rows.length : 1;
  const signalQuality = healthScore * (1 - missingShare);

  const tempoRatio = duration / Math.max(0.2, model.duration.median);
  const looRel = model.variability.looRel.filter(Number.isFinite);
  const typicality = looRel.length ? looRel.filter((v) => v >= match.delta).length / looRel.length : NaN;
  const tau = acceptanceRadius(model, cfg);

  const deviations: Deviation[] = [];
  // Phase of the farthest point = where amplitude is judged
  const farU = farthestFraction(model.template);
  const farPhase = phaseAt(model.phases, farU)?.kind ?? null;
  if (signalQuality < 0.6) deviations.push({ code: 'insufficient_observability', value: signalQuality, threshold: 0.6, phase: null });
  else {
    // Coefficient of variation of the demonstrated excursions (fraction)
    const excCv = model.excursion.sd / Math.max(1, model.excursion.median);
    if (amplitudeRatio < 0.5) deviations.push({ code: 'incomplete', value: amplitudeRatio, threshold: 0.5, phase: farPhase });
    else {
      const lo = 1 - Math.max(0.15, 2 * excCv);
      if (amplitudeRatio < lo) deviations.push({ code: 'reduced_amplitude', value: amplitudeRatio, threshold: lo, phase: farPhase });
    }
    const durCv = model.duration.sd / Math.max(0.2, model.duration.median);
    const fast = 1 - Math.max(0.25, 2 * durCv);
    const slow = 1 + Math.max(0.35, 2 * durCv);
    if (tempoRatio < fast) deviations.push({ code: 'too_fast', value: tempoRatio, threshold: fast, phase: null });
    if (tempoRatio > slow) deviations.push({ code: 'too_slow', value: tempoRatio, threshold: slow, phase: null });
    const smLim = model.smoothness.median - Math.max(0.5, 2 * model.smoothness.sd);
    if ((Number.isFinite(sm) && sm < smLim) || subs >= model.submovements.max + 2)
      deviations.push({ code: 'irregular', value: Number.isFinite(sm) ? sm : subs, threshold: Number.isFinite(sm) ? smLim : model.submovements.max + 2, phase: worstPhase });
    if (trunkPeak !== null && model.trunk && Number.isFinite(model.trunk.median)) {
      const lim = model.trunk.median + Math.max(6, 2 * model.trunk.sd);
      if (trunkPeak > lim) deviations.push({ code: 'trunk_compensation', value: trunkPeak, threshold: lim, phase: trunkPhase(rows, trunkIdx, model, match) });
    }
    if (Number.isFinite(hf) && Number.isFinite(model.hfResidual.median)) {
      const lim = Math.max(2 * model.hfResidual.median, model.hfResidual.median + 1.5);
      if (hf > lim) deviations.push({ code: 'unstable', value: hf, threshold: lim, phase: worstPhase });
    }
    if (match.delta > 0.7 * tau) deviations.push({ code: 'pattern_deviation', value: match.delta, threshold: 0.7 * tau, phase: worstPhase });
  }
  const clean = signalQuality >= 0.6 && deviations.every((d) => d.code === 'reduced_amplitude');
  return {
    version: INTELLIGENCE_VERSIONS.analysis,
    exerciseId,
    duration,
    tempoRatio,
    shapeDeviation: match.delta,
    typicality,
    amplitudeRatio,
    scale: match.scale,
    excursion: exc,
    withinEnvelope,
    peakSpeed,
    peakSpeedRatio: peakSpeed / Math.max(1, model.peakSpeed.median),
    smoothness: sm,
    smoothnessDelta: sm - model.smoothness.median,
    submovements: subs,
    trunkPeak,
    trunkExcess: trunkPeak !== null && model.trunk ? trunkPeak - model.trunk.median : null,
    elevationPeak,
    hfResidual: hf,
    phaseDeviation,
    signalQuality,
    deviations,
    clean,
  };
}

function farthestFraction(template: readonly number[][]): number {
  const s0 = template[0] as number[];
  let far = 0;
  let best = -1;
  template.forEach((f, i) => {
    const d = Math.hypot(...f.map((v, k) => v - (s0[k] as number)));
    if (d > best) {
      best = d;
      far = i;
    }
  });
  return far / Math.max(1, template.length - 1);
}

function trunkPhase(rows: readonly (readonly number[])[], trunkIdx: number, model: ReferenceModel, m: MatchResult): PhaseKind | null {
  let iMax = 0;
  rows.forEach((r, i) => {
    if ((r[trunkIdx] as number) > ((rows[iMax] as number[])[trunkIdx] as number)) iMax = i;
  });
  const pair = m.path.find(([i]) => i === iMax);
  if (!pair) return null;
  return phaseAt(model.phases, pair[1] / Math.max(1, model.template.length - 1))?.kind ?? null;
}
