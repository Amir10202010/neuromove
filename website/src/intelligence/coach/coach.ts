// Real-time adaptive coach — consumes analysed repetitions and produces BOUNDED, EXPLAINED decisions.
//
// 1. Challenge controller (per exercise)
//    Difficulty variable: the TARGET AMPLITUDE f — the fraction of the demonstrated excursion a repetition should reach.
//    A counted repetition (recognised, signal quality ≥ 0.6) is a SUCCESS when amplitudeRatio ≥ f and it shows none of
//    incomplete / possible trunk compensation / too fast. After every WINDOW (default 8) counted repetitions since the
//    last change, the success rate r of the last WINDOW repetitions is compared with the challenge zone:
//       r > zone.high (0.8) and no fatigue signal and f < max  → f + step   ('high_success')
//       r < zone.low (0.7)                                     → f − step   ('low_success')
//    A confirmed possible-fatigue trend lowers f immediately by one step ('possible_fatigue') and blocks increases.
//    f never leaves the clinician's [min, max]; one unusual repetition never changes it (window + hysteresis).
//    The 70–80 % zone is a CONFIGURABLE RESEARCH HYPOTHESIS from the project concept, not an established clinical target.
//
// 2. Fatigue-trend analysis (per exercise, within the session) — see fatigueTrend().
//
// 3. Feedback policy — at most one short message per repetition, highest priority first, with cooldowns (3 s between
//    any messages, 8 s before repeating one) and NEVER a correction when the measurement or the recognition is not
//    trustworthy (ambiguous, signal quality < 0.6, margin < 0.1). Messages are keys; the UI renders kk / ru / en.

import { median, theilSen } from '../math/robust';
import type { RepAnalysis } from '../analysis/rep';
import type { ReferenceModel } from '../reference/build';
import type { Recognition } from '../recognition/recognizer';
import { INTELLIGENCE_VERSIONS } from '../version';

export interface ChallengeLimits {
  min: number;
  max: number;
  step: number;
  start: number;
}

export interface CoachConfig {
  limits: ChallengeLimits;
  zone: { low: number; high: number };
  window: number;
  /** Minimum counted repetitions before fatigue trends are evaluated. */
  fatigueMinReps: number;
}

export const DEFAULT_COACH: CoachConfig = {
  limits: { min: 0.5, max: 1.0, step: 0.05, start: 0.7 },
  zone: { low: 0.7, high: 0.8 },
  window: 8,
  fatigueMinReps: 6,
};

export type DecisionReason = 'high_success' | 'low_success' | 'possible_fatigue' | 'at_limit';

export interface CoachDecision {
  version: string;
  t: number;
  exerciseId: string;
  from: number;
  to: number;
  reason: DecisionReason;
  evidence: { window: number; successes: number; rate: number; zone: [number, number]; fatigue: FatigueState; repsSinceChange: number };
}

export type FatigueState = 'insufficient_data' | 'stable' | 'watch' | 'possible_fatigue' | 'measurement_degradation';

export type FatigueIndicator = 'amplitude_decline' | 'duration_increase' | 'smoothness_decline' | 'trunk_increase' | 'variability_increase';

export interface FatigueAssessment {
  state: FatigueState;
  indicators: { code: FatigueIndicator; early: number; late: number; slope: number; slopeLo: number; slopeHi: number }[];
  reps: number;
}

export type FeedbackKey =
  | 'take_break'
  | 'check_sensors'
  | 'keep_trunk_steady'
  | 'a_little_higher'
  | 'move_slower'
  | 'one_smooth_motion'
  | 'great_same_again'
  | 'thats_it'
  | 'level_up'
  | 'level_down'
  | 'do_practised_exercise';

export interface FeedbackEvent {
  t: number;
  key: FeedbackKey;
  priority: number;
  audience: 'child' | 'adult';
  /** What triggered it — shown to the clinician, never to the child. */
  because: string;
}

export interface CoachRepResult {
  counted: boolean;
  success: boolean | null;
  target: number;
  decision: CoachDecision | null;
  feedback: FeedbackEvent | null;
  fatigue: FatigueAssessment;
}

interface RepRecord {
  t: number;
  success: boolean;
  a: RepAnalysis;
}

interface ExerciseState {
  target: number;
  reps: RepRecord[];
  sinceChange: number;
  fatigueRun: number;
  fatigue: FatigueAssessment;
}

const PRIORITY: Record<FeedbackKey, number> = {
  take_break: 0,
  check_sensors: 0,
  level_down: 1,
  level_up: 1,
  keep_trunk_steady: 2,
  a_little_higher: 3,
  move_slower: 3,
  one_smooth_motion: 4,
  do_practised_exercise: 4,
  thats_it: 5,
  great_same_again: 5,
};

export class AdaptiveCoach {
  private readonly ex = new Map<string, ExerciseState>();
  private lastMsgT = -Infinity;
  private readonly lastByKey = new Map<FeedbackKey, number>();
  private unknownRun = 0;
  private lastCorrection: { exerciseId: string; key: FeedbackKey } | null = null;
  private successStreak = 0;
  readonly decisions: CoachDecision[] = [];
  readonly feedback: FeedbackEvent[] = [];

  constructor(
    private readonly models: ReadonlyMap<string, ReferenceModel>,
    private readonly cfg: CoachConfig = DEFAULT_COACH,
    private readonly perExercise: ReadonlyMap<string, Partial<ChallengeLimits>> = new Map(),
  ) {}

  limitsFor(id: string): ChallengeLimits {
    return { ...this.cfg.limits, ...this.perExercise.get(id) };
  }

  private state(id: string): ExerciseState {
    let s = this.ex.get(id);
    if (!s) {
      const l = this.limitsFor(id);
      s = { target: clampTo(l.start, l), reps: [], sinceChange: 0, fatigueRun: 0, fatigue: { state: 'insufficient_data', indicators: [], reps: 0 } };
      this.ex.set(id, s);
    }
    return s;
  }

  target(id: string): number {
    return this.state(id).target;
  }

  fatigueOf(id: string): FatigueAssessment {
    return this.state(id).fatigue;
  }

  onRepetition(t: number, rec: Recognition, a: RepAnalysis): CoachRepResult {
    this.unknownRun = 0;
    const id = a.exerciseId;
    const st = this.state(id);
    const trustworthy = rec.status === 'recognized' && a.signalQuality >= 0.6;
    if (!trustworthy) {
      const fb = a.signalQuality < 0.6 ? this.say(t, 'check_sensors', 'adult', 'signal_quality') : null;
      return { counted: false, success: null, target: st.target, decision: null, feedback: fb, fatigue: st.fatigue };
    }
    const codes = new Set(a.deviations.map((d) => d.code));
    const success = a.amplitudeRatio >= st.target && !codes.has('incomplete') && !codes.has('trunk_compensation') && !codes.has('too_fast');
    st.reps.push({ t, success, a });
    st.sinceChange += 1;
    st.fatigue = fatigueTrend(st.reps.map((r) => r.a), this.models.get(id) ?? null, this.cfg.fatigueMinReps);
    st.fatigueRun = st.fatigue.state === 'possible_fatigue' ? st.fatigueRun + 1 : 0;

    // Difficulty
    let decision: CoachDecision | null = null;
    const l = this.limitsFor(id);
    const win = st.reps.slice(-this.cfg.window);
    const successes = win.filter((r) => r.success).length;
    const rate = win.length ? successes / win.length : NaN;
    const evidence = { window: win.length, successes, rate, zone: [this.cfg.zone.low, this.cfg.zone.high] as [number, number], fatigue: st.fatigue.state, repsSinceChange: st.sinceChange };
    if (st.fatigue.state === 'possible_fatigue' && st.fatigueRun === 1 && st.target > l.min) {
      decision = this.change(t, id, st, clampTo(st.target - l.step, l), 'possible_fatigue', evidence);
    } else if (win.length >= this.cfg.window && st.sinceChange >= this.cfg.window) {
      if (rate > this.cfg.zone.high && st.fatigue.state !== 'possible_fatigue' && st.fatigue.state !== 'watch') {
        if (st.target < l.max) decision = this.change(t, id, st, clampTo(st.target + l.step, l), 'high_success', evidence);
      } else if (rate < this.cfg.zone.low && st.target > l.min) decision = this.change(t, id, st, clampTo(st.target - l.step, l), 'low_success', evidence);
    }

    // Feedback: one message, highest priority, only on trustworthy data
    let fb: FeedbackEvent | null = null;
    if (st.fatigue.state === 'possible_fatigue' && st.fatigueRun <= 2) fb = this.say(t, 'take_break', 'child', 'possible_fatigue');
    else if (decision?.reason === 'high_success') fb = this.say(t, 'level_up', 'child', 'difficulty_raised');
    else if (decision && decision.reason !== 'at_limit') fb = this.say(t, 'level_down', 'child', `difficulty_lowered:${decision.reason}`);
    else if ((rec.margin ?? 0) >= 0.1) {
      const correction = codes.has('trunk_compensation')
        ? ('keep_trunk_steady' as const)
        : codes.has('incomplete') || a.amplitudeRatio < st.target
          ? ('a_little_higher' as const)
          : codes.has('too_fast')
            ? ('move_slower' as const)
            : codes.has('irregular')
              ? ('one_smooth_motion' as const)
              : null;
      if (correction) {
        fb = this.say(t, correction, 'child', correction === 'a_little_higher' ? `amplitude ${a.amplitudeRatio.toFixed(2)} < target ${st.target.toFixed(2)}` : [...codes].join(','));
        if (fb) this.lastCorrection = { exerciseId: id, key: correction };
        this.successStreak = 0;
      } else if (success) {
        this.successStreak += 1;
        if (this.lastCorrection?.exerciseId === id) {
          fb = this.say(t, 'thats_it', 'child', `success after ${this.lastCorrection.key}`);
          this.lastCorrection = null;
        } else if (this.successStreak % 3 === 1) fb = this.say(t, 'great_same_again', 'child', 'success');
      }
    }
    return { counted: true, success, target: st.target, decision, feedback: fb, fatigue: st.fatigue };
  }

  onUnknown(t: number): FeedbackEvent | null {
    this.unknownRun += 1;
    return this.unknownRun >= 2 ? this.say(t, 'do_practised_exercise', 'child', 'two_unknown_movements') : null;
  }

  private change(t: number, id: string, st: ExerciseState, to: number, reason: DecisionReason, evidence: CoachDecision['evidence']): CoachDecision | null {
    if (Math.abs(to - st.target) < 1e-9) return null;
    const d: CoachDecision = { version: INTELLIGENCE_VERSIONS.coach, t, exerciseId: id, from: st.target, to, reason, evidence };
    st.target = to;
    st.sinceChange = 0;
    this.decisions.push(d);
    return d;
  }

  private say(t: number, key: FeedbackKey, audience: 'child' | 'adult', because: string): FeedbackEvent | null {
    const pr = PRIORITY[key];
    // Priority-0 messages (break, sensors) bypass the global cooldown but not their own
    if (pr > 0 && t - this.lastMsgT < 3) return null;
    if (t - (this.lastByKey.get(key) ?? -Infinity) < 8) return null;
    const ev: FeedbackEvent = { t, key, priority: pr, audience, because };
    this.lastMsgT = t;
    this.lastByKey.set(key, t);
    this.feedback.push(ev);
    return ev;
  }

  /** Snapshot of every exercise's state, for the UI and the session record. */
  summary(): { exerciseId: string; target: number; counted: number; successes: number; fatigue: FatigueAssessment }[] {
    return [...this.ex.entries()].map(([exerciseId, s]) => ({ exerciseId, target: s.target, counted: s.reps.length, successes: s.reps.filter((r) => r.success).length, fatigue: s.fatigue }));
  }
}

function clampTo(x: number, l: ChallengeLimits): number {
  return Math.round(Math.min(l.max, Math.max(l.min, x)) * 1000) / 1000;
}

/**
 * Fatigue-related TREND analysis within a session (never a diagnosis of fatigue or pain):
 *   needs ≥ minReps counted repetitions; early = median of the first 3, late = median of the last 3, slope = Theil–Sen
 *   over the last ≤ 12 repetitions with a 90 % CI. An indicator fires when the early→late change exceeds the
 *   demonstrations' natural variability AND the slope CI excludes 0 in the same direction:
 *     amplitude_decline     late − early < −max(0.10, 2 × CV of demonstrated excursion)   (amplitude ratio)
 *     duration_increase     late / early > 1.25                                            (s)
 *     smoothness_decline    late − early < −max(0.5, 2 × SD of demonstrated SPARC)
 *     trunk_increase        late − early > max(5°, 2 × SD of demonstrated trunk peak)
 *     variability_increase  SD of the last 4 amplitude ratios > 1.8 × SD of the first 4 (and > 0.06)
 *   Measurement degradation first: if signal quality fell by > 0.15 (late vs early) the trend is attributed to the
 *   measurement, not the child. ≥ 2 indicators → possible_fatigue; 1 → watch; 0 → stable.
 */
export function fatigueTrend(reps: readonly RepAnalysis[], model: ReferenceModel | null, minReps = 6): FatigueAssessment {
  const n = reps.length;
  if (n < minReps) return { state: 'insufficient_data', indicators: [], reps: n };
  const recent = reps.slice(-12);
  const idx = recent.map((_, i) => i);
  const early = (f: (a: RepAnalysis) => number) => median(reps.slice(0, 3).map(f).filter(Number.isFinite));
  const late = (f: (a: RepAnalysis) => number) => median(reps.slice(-3).map(f).filter(Number.isFinite));
  const q0 = early((a) => a.signalQuality);
  const q1 = late((a) => a.signalQuality);
  if (q0 - q1 > 0.15) return { state: 'measurement_degradation', indicators: [], reps: n };
  const excCv = model ? model.excursion.sd / Math.max(1, model.excursion.median) : 0.05;
  const smSd = model && Number.isFinite(model.smoothness.sd) ? model.smoothness.sd : 0.2;
  const trSd = model?.trunk && Number.isFinite(model.trunk.sd) ? model.trunk.sd : 2;
  const indicators: FatigueAssessment['indicators'] = [];
  const test = (code: FatigueIndicator, f: (a: RepAnalysis) => number, fires: (e: number, l: number) => boolean, dir: 1 | -1) => {
    const e = early(f);
    const l = late(f);
    const ys = recent.map(f);
    const ok = ys.every(Number.isFinite);
    const ts = ok ? theilSen(idx, ys) : { slope: NaN, lo: NaN, hi: NaN };
    const sig = dir > 0 ? ts.lo > 0 : ts.hi < 0;
    if (Number.isFinite(e) && Number.isFinite(l) && fires(e, l) && sig) indicators.push({ code, early: e, late: l, slope: ts.slope, slopeLo: ts.lo, slopeHi: ts.hi });
  };
  test('amplitude_decline', (a) => a.amplitudeRatio, (e, l) => l - e < -Math.max(0.1, 2 * excCv), -1);
  test('duration_increase', (a) => a.duration, (e, l) => l / Math.max(0.1, e) > 1.25, 1);
  test('smoothness_decline', (a) => a.smoothness, (e, l) => l - e < -Math.max(0.5, 2 * smSd), -1);
  if (reps.every((a) => a.trunkPeak !== null)) test('trunk_increase', (a) => a.trunkPeak as number, (e, l) => l - e > Math.max(5, 2 * trSd), 1);
  if (n >= 8) {
    const sdOf = (xs: number[]) => {
      const m = xs.reduce((s, v) => s + v, 0) / xs.length;
      return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, xs.length - 1));
    };
    const s0 = sdOf(reps.slice(0, 4).map((a) => a.amplitudeRatio));
    const s1 = sdOf(reps.slice(-4).map((a) => a.amplitudeRatio));
    if (s1 > 1.8 * s0 && s1 > 0.06) indicators.push({ code: 'variability_increase', early: s0, late: s1, slope: NaN, slopeLo: NaN, slopeHi: NaN });
  }
  return { state: indicators.length >= 2 ? 'possible_fatigue' : indicators.length === 1 ? 'watch' : 'stable', indicators, reps: n };
}
