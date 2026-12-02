// Personalised computational movement twin — a structured, versioned representation of MEASURED movement capability
// over time. Not a body model, not a recovery predictor.
//
// Three layers, never mixed:
//   observed     per exercise and session: what was measured (repetitions, amplitude, consistency, tempo, smoothness,
//                trunk, success at the coach's target, data quality). Facts with their session ids.
//   estimates    trends across sessions with uncertainty (Theil–Sen slope per session and its 90 % CI) — only when ≥ 3
//                sessions with usable data exist; otherwise 'insufficient_data'.
//   predictions  next-session amplitude ratio with an 80 % interval from a linear trend — only with ≥ 4 sessions; it is
//                VALIDATED by rolling-origin one-step-ahead forecasts over the history (≥ 6 sessions) and compared with
//                the naive "same as last session" forecast. If the trend does not beat the naive forecast, the twin says
//                so and offers the naive value instead. A forecast of a movement measurement is not evidence of
//                clinical improvement.
//
// Snapshots are immutable and carry provenance (sessions, engine and reference versions); `diffSnapshots` explains what
// changed between two snapshots and why.

import { mean, median, ols, quantile, sd, tQuantile, theilSen } from '../math/robust';
import type { IntelSessionRecord } from '../store/records';
import { INTELLIGENCE_VERSIONS } from '../version';

export interface SessionObservation {
  sessionId: string;
  date: string;
  simulated: boolean;
  reps: number;
  counted: number;
  amplitudeRatio: number;
  amplitudeIqr: [number, number];
  /** CV of amplitude ratio across counted repetitions, %. */
  consistency: number;
  duration: number;
  smoothness: number;
  trunkExcess: number | null;
  successRate: number;
  target: number;
  signalQuality: number;
  ambiguous: number;
  fatigue: string;
  referenceVersion: string;
}

export interface Trend {
  status: 'available' | 'insufficient_data';
  slope: number;
  lo: number;
  hi: number;
  n: number;
}

export interface Prediction {
  status: 'insufficient_data' | 'unvalidated' | 'validated' | 'naive_better';
  value: number | null;
  interval: [number, number] | null;
  validation: { n: number; maeTrend: number; maeNaive: number; coverage80: number } | null;
}

export interface TwinExercise {
  exerciseId: string;
  observed: SessionObservation[];
  estimates: { amplitude: Trend; consistency: Trend; successRate: Trend; duration: Trend };
  prediction: Prediction;
  reliability: { sessions: number; usableSessions: number; medianSignalQuality: number; simulatedSessions: number; referenceVersions: string[] };
}

export interface TwinSnapshot {
  version: string;
  participantId: string;
  createdAt: string;
  basedOn: string[];
  exercises: TwinExercise[];
}

const USABLE_QUALITY = 0.6;

export function observe(session: IntelSessionRecord, exerciseId: string): SessionObservation | null {
  const reps = session.reps.filter((r) => r.exerciseId === exerciseId);
  if (reps.length === 0) return null;
  const counted = reps.filter((r) => r.counted);
  const amps = counted.map((r) => r.analysis.amplitudeRatio);
  const coach = session.coach.find((c) => c.exerciseId === exerciseId);
  const lib = session.library.find((l) => l.exerciseId === exerciseId);
  const trunk = counted.map((r) => r.analysis.trunkExcess).filter((v): v is number => v !== null && Number.isFinite(v));
  return {
    sessionId: session.id,
    date: session.startedAt,
    simulated: session.simulated,
    reps: reps.length,
    counted: counted.length,
    amplitudeRatio: median(amps),
    amplitudeIqr: [quantile(amps, 0.25), quantile(amps, 0.75)],
    consistency: amps.length >= 2 ? (100 * sd(amps)) / Math.max(1e-6, mean(amps)) : NaN,
    duration: median(counted.map((r) => r.analysis.duration)),
    smoothness: median(counted.map((r) => r.analysis.smoothness).filter(Number.isFinite)),
    trunkExcess: trunk.length ? median(trunk) : null,
    successRate: counted.length ? counted.filter((r) => r.success).length / counted.length : NaN,
    target: coach?.target ?? NaN,
    signalQuality: median(reps.map((r) => r.analysis.signalQuality)),
    ambiguous: reps.filter((r) => r.recognition.status === 'ambiguous').length,
    fatigue: coach?.fatigue.state ?? 'insufficient_data',
    referenceVersion: lib?.referenceId ?? '',
  };
}

function trend(ys: readonly number[]): Trend {
  const pts = ys.map((y, i) => [i, y] as const).filter(([, y]) => Number.isFinite(y));
  if (pts.length < 3) return { status: 'insufficient_data', slope: NaN, lo: NaN, hi: NaN, n: pts.length };
  const r = theilSen(
    pts.map((p) => p[0]),
    pts.map((p) => p[1]),
  );
  return { status: 'available', slope: r.slope, lo: r.lo, hi: r.hi, n: pts.length };
}

/** OLS one-step forecast with an 80 % prediction interval. */
function forecast(ys: readonly number[]): { value: number; lo: number; hi: number } | null {
  const n = ys.length;
  if (n < 3) return null;
  const xs = ys.map((_, i) => i);
  const f = ols(xs, ys);
  const x0 = n;
  const mx = mean(xs);
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const se = f.residSd * Math.sqrt(1 + 1 / n + (x0 - mx) ** 2 / sxx);
  const t = tQuantile(0.9, Math.max(1, n - 2));
  const value = f.a + f.b * x0;
  const half = Number.isFinite(se) ? t * se : NaN;
  return { value, lo: value - half, hi: value + half };
}

export function predict(ys: readonly number[]): Prediction {
  const n = ys.length;
  if (n < 4) return { status: 'insufficient_data', value: null, interval: null, validation: null };
  const fc = forecast(ys);
  if (!fc || !Number.isFinite(fc.hi)) return { status: 'insufficient_data', value: null, interval: null, validation: null };
  if (n < 6) return { status: 'unvalidated', value: fc.value, interval: [fc.lo, fc.hi], validation: null };
  // Rolling-origin: fit on the first k, predict k+1
  const errT: number[] = [];
  const errN: number[] = [];
  let covered = 0;
  for (let k = 3; k < n; k++) {
    const f = forecast(ys.slice(0, k));
    if (!f) continue;
    const y = ys[k] as number;
    errT.push(Math.abs(f.value - y));
    errN.push(Math.abs((ys[k - 1] as number) - y));
    if (y >= f.lo && y <= f.hi) covered += 1;
  }
  const validation = { n: errT.length, maeTrend: mean(errT), maeNaive: mean(errN), coverage80: errT.length ? covered / errT.length : NaN };
  if (validation.maeTrend >= validation.maeNaive) {
    const last = ys[n - 1] as number;
    const spread = quantile(errN, 0.8);
    return { status: 'naive_better', value: last, interval: [last - spread, last + spread], validation };
  }
  return { status: 'validated', value: fc.value, interval: [fc.lo, fc.hi], validation };
}

export function buildTwin(participantId: string, sessions: readonly IntelSessionRecord[], now = new Date().toISOString()): TwinSnapshot {
  const ordered = [...sessions].filter((s) => s.participantId === participantId).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const ids = [...new Set(ordered.flatMap((s) => s.reps.map((r) => r.exerciseId)))].sort();
  const exercises: TwinExercise[] = ids.map((exerciseId) => {
    const observed = ordered.map((s) => observe(s, exerciseId)).filter((o): o is SessionObservation => o !== null);
    const usable = observed.filter((o) => o.signalQuality >= USABLE_QUALITY && o.counted > 0);
    return {
      exerciseId,
      observed,
      estimates: {
        amplitude: trend(usable.map((o) => o.amplitudeRatio)),
        consistency: trend(usable.map((o) => o.consistency)),
        successRate: trend(usable.map((o) => o.successRate)),
        duration: trend(usable.map((o) => o.duration)),
      },
      prediction: predict(usable.map((o) => o.amplitudeRatio).filter(Number.isFinite)),
      reliability: {
        sessions: observed.length,
        usableSessions: usable.length,
        medianSignalQuality: median(observed.map((o) => o.signalQuality)),
        simulatedSessions: observed.filter((o) => o.simulated).length,
        referenceVersions: [...new Set(observed.map((o) => o.referenceVersion))],
      },
    };
  });
  return { version: INTELLIGENCE_VERSIONS.twin, participantId, createdAt: now, basedOn: ordered.map((s) => s.id), exercises };
}

export type TwinChange =
  | { kind: 'new_sessions'; sessions: string[] }
  | { kind: 'new_exercise'; exerciseId: string }
  | { kind: 'reference_changed'; exerciseId: string; versions: string[] }
  | { kind: 'trend_changed'; exerciseId: string; from: Trend['status']; to: Trend['status'] }
  | { kind: 'prediction_changed'; exerciseId: string; from: Prediction['status']; to: Prediction['status'] }
  | { kind: 'version_changed'; from: string; to: string };

/** Why the twin changed between two snapshots. */
export function diffSnapshots(prev: TwinSnapshot | null, next: TwinSnapshot): TwinChange[] {
  if (!prev) return next.basedOn.length ? [{ kind: 'new_sessions', sessions: next.basedOn }] : [];
  const out: TwinChange[] = [];
  if (prev.version !== next.version) out.push({ kind: 'version_changed', from: prev.version, to: next.version });
  const added = next.basedOn.filter((s) => !prev.basedOn.includes(s));
  if (added.length) out.push({ kind: 'new_sessions', sessions: added });
  for (const e of next.exercises) {
    const p = prev.exercises.find((x) => x.exerciseId === e.exerciseId);
    if (!p) {
      out.push({ kind: 'new_exercise', exerciseId: e.exerciseId });
      continue;
    }
    const nv = e.reliability.referenceVersions.filter((v) => !p.reliability.referenceVersions.includes(v));
    if (nv.length) out.push({ kind: 'reference_changed', exerciseId: e.exerciseId, versions: nv });
    if (p.estimates.amplitude.status !== e.estimates.amplitude.status) out.push({ kind: 'trend_changed', exerciseId: e.exerciseId, from: p.estimates.amplitude.status, to: e.estimates.amplitude.status });
    if (p.prediction.status !== e.prediction.status) out.push({ kind: 'prediction_changed', exerciseId: e.exerciseId, from: p.prediction.status, to: e.prediction.status });
  }
  return out;
}
