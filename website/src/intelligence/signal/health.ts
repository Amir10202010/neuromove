// Sensor health monitoring — runs on the RAW stream before any movement algorithm, so that downstream analysis can
// refuse to produce numbers from a sensor that is not delivering trustworthy data.
//
// Every check is a physical consistency test with a documented threshold; none uses movement labels:
//   delivery     effective sample rate per placement over the last 2 s vs the device's nominal rate (loss fraction).
//   gaps         time between consecutive samples of a placement > 3 nominal periods.
//   saturation   any axis at the int16 limit (±32767 / −32768): the true value is unknown.
//   stuck        the same 6 raw numbers ≥ 25 samples in a row. A working MEMS sensor always shows noise
//                (MPU-6050 accelerometer noise ≈ 4 mg ≈ 33 LSB at ±4 g), so identical samples mean a frozen bus.
//   acc scale    at rest (|ω| < 5 °/s for ≥ 0.5 s) |acc| must be ≈ 1 g; > 0.08 g off means a scale/offset problem.
//   rest residual at rest a slow gravity tracker (gyro propagation, accelerometer correction τ ≈ 5 s) and the
//                accelerometer must agree; a sustained disagreement > 6° means gyro bias drift since calibration or the
//                sensor slipping on the strap (orientation changed without being measured as a rotation). Evaluated
//                only after calibration (before it the gyro bias is unknown).
//   mount        at calibration the bone hangs vertically, so "up" must be ≈ −X of the sensor. > 35° off = the sensor
//                is not aligned along the segment; ≈ +X = upside down along the bone.
// The score is a product of penalties (1 = no issue). A placement is USABLE when it is online, not stuck, and
// scores ≥ 0.6; downstream algorithms ignore unusable placements and say why.

import { ACC_LSB_PER_G, GYRO_LSB_PER_DPS, INT16_MAX } from '../../core/imu';
import { angleBetween } from '../../core/orientation';
import type { CalibrationResult } from '../../core/pipeline';
import type { Placement, RawFrame } from '../../devices/types';
import type { Vec3 } from '../../lib/vec3';

export type HealthIssue =
  | 'offline'
  | 'low_rate'
  | 'gaps'
  | 'saturation'
  | 'stuck'
  | 'acc_scale'
  | 'orientation_inconsistent'
  | 'mount_misaligned'
  | 'mount_inverted';

export interface PlacementHealth {
  placement: Placement;
  online: boolean;
  /** Effective delivered rate over the last window, Hz. */
  rateHz: number;
  expectedHz: number;
  /** 1 − delivered / expected over the last window (0 = nothing lost). */
  loss: number;
  /** Fraction of samples with a saturated axis over the last window. */
  saturation: number;
  stuck: boolean;
  /** Median |acc| − 1 g at rest, g; null = no rest seen yet. */
  accDev: number | null;
  /** Median angle between filter gravity and accelerometer at rest, °; null = no rest seen yet. */
  restResidual: number | null;
  /** Angle of the calibration "up" from the expected −X, °; null = not calibrated. */
  mountDeviation: number | null;
  issues: HealthIssue[];
  /** 0 … 1 (product of penalties). */
  score: number;
  usable: boolean;
}

export interface HealthReport {
  t: number;
  placements: PlacementHealth[];
  /** Largest time offset between the newest samples of different placements, s (wired kits: ~0). */
  desync: number;
  /** Placements that downstream algorithms may use. */
  usable: Placement[];
}

const WINDOW_SEC = 2;
const STUCK_RUN = 25;
const REST_DPS = 5;

interface Track {
  times: number[];
  sat: number[];
  lastRaw: string;
  run: number;
  stuck: boolean;
  lastT: number | null;
  gapCount: number;
  restN: number;
  accDevs: number[];
  residuals: number[];
  /** Simple gravity tracker for the rest-consistency residual (independent of the analysis pipeline). */
  up: Vec3 | null;
}

export class SensorHealthMonitor {
  private readonly tracks = new Map<Placement, Track>();
  private lastT = 0;
  private mount: Partial<Record<Placement, number>> = {};

  constructor(
    private readonly expectedHz: number,
    private readonly expected: readonly Placement[],
  ) {}

  /** Record the calibration so the mount check and the bias-corrected rest checks can run. */
  setCalibration(cal: CalibrationResult): void {
    this.mount = {};
    for (const [p, up] of Object.entries(cal.up) as [Placement, Vec3][]) this.mount[p] = angleBetween(up, [-1, 0, 0]);
    this.bias = { ...cal.bias };
    this.calibrated = true;
    // Rest statistics before calibration used an uncorrected gyro bias — start them again
    for (const tr of this.tracks.values()) {
      tr.accDevs = [];
      tr.residuals = [];
      tr.up = null;
    }
  }

  private calibrated = false;

  private bias: Partial<Record<Placement, Vec3>> = {};

  private track(p: Placement): Track {
    let tr = this.tracks.get(p);
    if (!tr) {
      tr = { times: [], sat: [], lastRaw: '', run: 0, stuck: false, lastT: null, gapCount: 0, restN: 0, accDevs: [], residuals: [], up: null };
      this.tracks.set(p, tr);
    }
    return tr;
  }

  push(frames: readonly RawFrame[]): void {
    for (const f of frames) {
      this.lastT = Math.max(this.lastT, f.t);
      for (const [p, raw] of Object.entries(f.data) as [Placement, Int16Array][]) {
        const tr = this.track(p);
        tr.times.push(f.t);
        let saturated = 0;
        for (let i = 0; i < 6; i++) {
          const v = raw[i] as number;
          if (v >= INT16_MAX || v <= -INT16_MAX - 1) saturated = 1;
        }
        tr.sat.push(saturated);
        if (tr.lastT !== null && f.t - tr.lastT > 3 / this.expectedHz) tr.gapCount += 1;
        const dt = tr.lastT === null ? 1 / this.expectedHz : Math.min(0.5, Math.max(1e-4, f.t - tr.lastT));
        tr.lastT = f.t;
        const key = `${raw[0]},${raw[1]},${raw[2]},${raw[3]},${raw[4]},${raw[5]}`;
        tr.run = key === tr.lastRaw ? tr.run + 1 : 1;
        tr.lastRaw = key;
        if (tr.run >= STUCK_RUN) tr.stuck = true;
        else if (tr.run === 1 && tr.stuck && tr.times.length > STUCK_RUN * 4) tr.stuck = false;
        // Rest checks (bias-corrected gyro)
        const b = this.bias[p] ?? [0, 0, 0];
        const acc: Vec3 = [(raw[0] as number) / ACC_LSB_PER_G, (raw[1] as number) / ACC_LSB_PER_G, (raw[2] as number) / ACC_LSB_PER_G];
        const gyro: Vec3 = [(raw[3] as number) / GYRO_LSB_PER_DPS - b[0], (raw[4] as number) / GYRO_LSB_PER_DPS - b[1], (raw[5] as number) / GYRO_LSB_PER_DPS - b[2]];
        const an = Math.hypot(...acc);
        tr.up = propagate(tr.up, acc, gyro, dt);
        const w = Math.hypot(...gyro);
        tr.restN = w < REST_DPS ? tr.restN + 1 : 0;
        if (tr.restN >= this.expectedHz * 0.5 && an > 0.5) {
          tr.accDevs.push(an - 1);
          // The residual is meaningful only once the gyro bias is known (calibration)
          if (this.calibrated) tr.residuals.push(angleBetween(tr.up, [acc[0] / an, acc[1] / an, acc[2] / an]));
          if (tr.accDevs.length > 400) tr.accDevs.shift();
          if (tr.residuals.length > 400) tr.residuals.shift();
        }
      }
    }
    // Trim windows
    const cut = this.lastT - WINDOW_SEC;
    for (const tr of this.tracks.values()) {
      let k = 0;
      while (k < tr.times.length && (tr.times[k] as number) < cut) k++;
      if (k > 0) {
        tr.times.splice(0, k);
        tr.sat.splice(0, k);
      }
    }
  }

  report(): HealthReport {
    const placements: PlacementHealth[] = [];
    const newest: number[] = [];
    const all = new Set<Placement>([...this.expected, ...this.tracks.keys()]);
    for (const p of all) {
      const tr = this.tracks.get(p);
      const issues: HealthIssue[] = [];
      let score = 1;
      const online = !!tr && tr.lastT !== null && this.lastT - tr.lastT <= 0.5;
      const span = Math.min(WINDOW_SEC, Math.max(1e-3, this.lastT - (tr?.times[0] ?? this.lastT)));
      const rateHz = tr && tr.times.length > 1 ? (tr.times.length - 1) / Math.max(1e-3, (tr.times.at(-1) as number) - (tr.times[0] as number)) : 0;
      const loss = tr && span > 0.5 ? Math.max(0, 1 - rateHz / this.expectedHz) : 0;
      const saturation = tr && tr.sat.length ? tr.sat.reduce((a, b) => a + b, 0) / tr.sat.length : 0;
      const accDev = tr && tr.accDevs.length >= 20 ? medianOf(tr.accDevs) : null;
      const restResidual = tr && tr.residuals.length >= 20 ? medianOf(tr.residuals) : null;
      const mountDeviation = this.mount[p] ?? null;
      if (!online) {
        issues.push('offline');
        score = 0;
      } else {
        newest.push(tr!.lastT as number);
        if (loss > 0.1) {
          issues.push('low_rate');
          score *= Math.max(0, 1 - loss);
        }
        if (tr!.gapCount > 0 && loss > 0.02) issues.push('gaps');
        if (saturation > 0.01) {
          issues.push('saturation');
          score *= Math.max(0.2, 1 - 5 * saturation);
        }
        if (tr!.stuck) {
          issues.push('stuck');
          score = 0;
        }
        if (accDev !== null && Math.abs(accDev) > 0.08) {
          issues.push('acc_scale');
          score *= 0.7;
        }
        if (restResidual !== null && restResidual > 6) {
          issues.push('orientation_inconsistent');
          score *= 0.6;
        }
      }
      if (mountDeviation !== null) {
        if (mountDeviation > 145) {
          issues.push('mount_inverted');
          score *= 0.3;
        } else if (mountDeviation > 35) {
          issues.push('mount_misaligned');
          score *= 0.7;
        }
      }
      placements.push({
        placement: p,
        online,
        rateHz,
        expectedHz: this.expectedHz,
        loss,
        saturation,
        stuck: !!tr?.stuck,
        accDev,
        restResidual,
        mountDeviation,
        issues,
        score,
        usable: online && !tr?.stuck && score >= 0.6,
      });
    }
    const desync = newest.length > 1 ? Math.max(...newest) - Math.min(...newest) : 0;
    return { t: this.lastT, placements, desync, usable: placements.filter((x) => x.usable).map((x) => x.placement) };
  }
}

function propagate(up: Vec3 | null, acc: Vec3, gyro: Vec3, dt: number): Vec3 {
  const an = Math.hypot(...acc) || 1;
  if (!up) return [acc[0] / an, acc[1] / an, acc[2] / an];
  const k = Math.PI / 180;
  const [w0, w1, w2] = [gyro[0] * k, gyro[1] * k, gyro[2] * k];
  const p: Vec3 = [up[0] - (w1 * up[2] - w2 * up[1]) * dt, up[1] - (w2 * up[0] - w0 * up[2]) * dt, up[2] - (w0 * up[1] - w1 * up[0]) * dt];
  // Slow accelerometer correction (τ ≈ 5 s at 100 Hz) so that a slip shows up as a residual instead of being absorbed
  const a = 0.998;
  const x: Vec3 = [a * p[0] + (1 - a) * (acc[0] / an), a * p[1] + (1 - a) * (acc[1] / an), a * p[2] + (1 - a) * (acc[2] / an)];
  const n = Math.hypot(...x) || 1;
  return [x[0] / n, x[1] / n, x[2] / n];
}

function medianOf(xs: readonly number[]): number {
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? (v[m] as number) : ((v[m - 1] as number) + (v[m] as number)) / 2;
}

/** Offline health of a whole recording (same checks, one report at the end). */
export function recordingHealth(frames: readonly RawFrame[], rateHz: number, expected: readonly Placement[], cal?: CalibrationResult): HealthReport {
  const m = new SensorHealthMonitor(rateHz, expected);
  if (cal) m.setCalibration(cal);
  // Feed in chunks so the windowed checks behave as in streaming
  for (let i = 0; i < frames.length; i += 50) m.push(frames.slice(i, i + 50));
  return m.report();
}
