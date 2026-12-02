// Per-repetition movement metrics shared by the reference model and the repetition analysis. Each function documents
// its definition and unit; all operate on feature-stream rows (signal/features.ts) at the feature rate.

import { sparc } from '../../core/sparc';
import { channelDef, type ChannelId } from '../signal/features';

/** Σ |ω| over all placements present, °/s, per sample (missing → 0). The movement's overall angular speed. */
export function summedSpeed(rows: readonly (readonly number[])[], channels: readonly ChannelId[]): number[] {
  const idx = channels.map((c, i) => (channelDef(c).kind === 'speed' ? i : -1)).filter((i) => i >= 0);
  return rows.map((r) => idx.reduce((s, k) => s + (Number.isFinite(r[k] as number) ? (r[k] as number) : 0), 0));
}

/** Largest Euclidean distance of the shape posture from the first sample, °. */
export function excursion(shape: readonly (readonly number[])[]): number {
  const s0 = shape[0];
  if (!s0) return 0;
  let m = 0;
  for (const f of shape) m = Math.max(m, Math.hypot(...f.map((v, k) => v - (s0[k] as number))));
  return m;
}

/**
 * High-frequency residual RMS, °: posture minus its centred 0.28 s moving average, RMS over samples and channels.
 * Smooth voluntary movement leaves little residual; tremor-like oscillation (≈ 3–8 Hz, within the 12.5 Hz Nyquist of the
 * 25 Hz feature stream) and jerky corrections increase it. Not a tremor diagnosis.
 */
export function hfResidualRms(shape: readonly (readonly number[])[], rateHz: number): number {
  const n = shape.length;
  if (n < 5) return NaN;
  const h = Math.max(1, Math.round((0.28 * rateHz) / 2));
  let s = 0;
  let c = 0;
  for (let i = h; i < n - h; i++) {
    const f = shape[i] as number[];
    for (let k = 0; k < f.length; k++) {
      let m = 0;
      for (let j = i - h; j <= i + h; j++) m += (shape[j] as number[])[k] as number;
      m /= 2 * h + 1;
      s += ((f[k] as number) - m) ** 2;
      c++;
    }
  }
  return c ? Math.sqrt(s / c) : NaN;
}

/**
 * Number of velocity peaks (submovements) in a speed profile: local maxima above 20 % of the peak, separated by a dip
 * below 70 % of the smaller neighbouring peak. A smooth reach has 1–2 (out and back); segmented movement has more.
 */
export function submovements(speed: readonly number[]): number {
  const n = speed.length;
  if (n < 3) return 0;
  const peak = Math.max(...speed);
  if (!(peak > 0)) return 0;
  const peaks: number[] = [];
  for (let i = 1; i + 1 < n; i++) if ((speed[i] as number) >= 0.2 * peak && (speed[i] as number) >= (speed[i - 1] as number) && (speed[i] as number) > (speed[i + 1] as number)) peaks.push(i);
  // Merge peaks without a sufficient dip between them
  const kept: number[] = [];
  for (const p of peaks) {
    const last = kept.at(-1);
    if (last === undefined) {
      kept.push(p);
      continue;
    }
    let dip = Infinity;
    for (let j = last; j <= p; j++) dip = Math.min(dip, speed[j] as number);
    if (dip < 0.7 * Math.min(speed[last] as number, speed[p] as number)) kept.push(p);
    else if ((speed[p] as number) > (speed[last] as number)) kept[kept.length - 1] = p;
  }
  return kept.length;
}

/** SPARC smoothness of the summed speed (Balasubramanian et al. 2015); closer to 0 = smoother. */
export function smoothness(speed: readonly number[], rateHz: number): number {
  return sparc(speed, rateHz);
}
