// Movement Intelligence Engine — the streaming orchestrator.
//
//   RAW FRAMES ─► sensor health ─► calibration ─► heading-free features (25 Hz) ─► movement units + landmarks
//              ─► open-set live recognition ─► repetition analysis vs reference ─► adaptive coach ─► events
//
// Framework-free and deterministic: the same frames always give the same events. The UI reads `snapshot()` and the
// event stream; persistence stores `sessionRecord()`. Each stage has its own module and tests; this file only wires them
// and enforces the cross-stage rules (no analysis on unusable sensors, no correction on untrustworthy data).

import { Calibrator, type CalibrationResult } from '../../core/pipeline';
import type { AccCalibration } from '../../core/imu';
import type { Placement, RawFrame } from '../../devices/types';
import { analyzeRepetition, type RepAnalysis } from '../analysis/rep';
import { AdaptiveCoach, DEFAULT_COACH, type ChallengeLimits, type CoachConfig, type CoachDecision, type FatigueAssessment, type FeedbackEvent } from '../coach/coach';
import { LiveRecognizer } from '../recognition/live';
import { DEFAULT_RECOGNIZER, RecognitionStabilizer, type LibraryExercise, type Recognition, type RecognizerConfig } from '../recognition/recognizer';
import { channelDef, FeatureExtractor, type ChannelLayout } from '../signal/features';
import { SensorHealthMonitor, type HealthReport } from '../signal/health';
import { INTELLIGENCE_ENGINE_VERSION } from '../version';

export interface EngineOptions {
  rateHz: number;
  expectedPlacements: readonly Placement[];
  library: readonly LibraryExercise[];
  accCal?: Partial<Record<Placement, AccCalibration>>;
  coach?: CoachConfig;
  limits?: ReadonlyMap<string, Partial<ChallengeLimits>>;
  recognizer?: RecognizerConfig;
  /** Seconds of stillness for calibration. */
  calibrationSec?: number;
}

export type EnginePhase = 'calibrating' | 'running' | 'stopped';

export interface RepEntry {
  index: number;
  exerciseId: string;
  tStart: number;
  tEnd: number;
  recognition: Recognition;
  analysis: RepAnalysis;
  counted: boolean;
  success: boolean | null;
  target: number;
  /** Shape rows (reference shape-channel order of the layout) for replay, 25 Hz. */
  rows: number[][];
}

export interface UnknownEntry {
  tStart: number;
  tEnd: number;
  nearest: string | null;
  nearestRatio: number | null;
  incomplete: string | null;
  rows: number[][];
}

export type EngineEvent =
  | { kind: 'calibration_moved'; t: number }
  | { kind: 'calibrated'; t: number; calibration: CalibrationResult }
  | { kind: 'repetition'; t: number; rep: RepEntry; decision: CoachDecision | null; feedback: FeedbackEvent | null; fatigue: FatigueAssessment }
  | { kind: 'unknown'; t: number; entry: UnknownEntry; feedback: FeedbackEvent | null }
  | { kind: 'transition'; t: number; tStart: number; tEnd: number; change: number }
  | { kind: 'current_exercise'; t: number; exerciseId: string | null }
  | { kind: 'health'; t: number; report: HealthReport };

export interface EngineSnapshot {
  phase: EnginePhase;
  calibrationProgress: number;
  t: number;
  health: HealthReport | null;
  currentExercise: string | null;
  lastRecognition: Recognition | null;
  reps: RepEntry[];
  unknowns: UnknownEntry[];
  lastFeedback: FeedbackEvent | null;
  coach: ReturnType<AdaptiveCoach['summary']>;
  /** Latest feature row (25 Hz) and its layout, for live displays. */
  latest: number[] | null;
  layout: ChannelLayout | null;
  moving: boolean;
  /** Current distance of the posture from the posture held before the movement, ° (display only). */
  excursion: number;
}

export class MovementIntelligenceEngine {
  private phase: EnginePhase = 'calibrating';
  private calibrator: Calibrator;
  private calibration: CalibrationResult | null = null;
  private fx: FeatureExtractor | null = null;
  private live: LiveRecognizer | null = null;
  private readonly health: SensorHealthMonitor;
  private healthReport: HealthReport | null = null;
  private lastHealthT = -Infinity;
  private readonly stabilizer = new RecognitionStabilizer();
  private readonly coach: AdaptiveCoach;
  private readonly reps: RepEntry[] = [];
  private readonly unknowns: UnknownEntry[] = [];
  private readonly transitions: { tStart: number; tEnd: number; change: number }[] = [];
  private lastRecognition: Recognition | null = null;
  private lastFeedback: FeedbackEvent | null = null;
  private latest: number[] | null = null;
  private t = 0;
  private startedAt: number | null = null;
  private library: LibraryExercise[];

  constructor(private readonly opts: EngineOptions) {
    this.calibrator = this.newCalibrator();
    this.health = new SensorHealthMonitor(opts.rateHz, opts.expectedPlacements);
    this.library = [...opts.library];
    this.coach = new AdaptiveCoach(new Map(opts.library.map((e) => [e.id, e.model])), opts.coach ?? DEFAULT_COACH, opts.limits ?? new Map());
  }

  private newCalibrator(): Calibrator {
    const c = new Calibrator(this.opts.calibrationSec ?? 3);
    if (this.opts.accCal) c.withAccCal(this.opts.accCal);
    return c;
  }

  get calibrationResult(): CalibrationResult | null {
    return this.calibration;
  }

  get features(): FeatureExtractor | null {
    return this.fx;
  }

  /** Recalibrate (e.g. after a sensor was re-strapped). Keeps the session's repetitions and coach state. */
  recalibrate(): void {
    this.phase = 'calibrating';
    this.calibrator = this.newCalibrator();
  }

  /** Use an existing calibration (e.g. offline analysis of a recording). */
  useCalibration(cal: CalibrationResult, t = 0): EngineEvent[] {
    this.calibration = cal;
    this.health.setCalibration(cal);
    this.fx = new FeatureExtractor({ rateHz: this.opts.rateHz, calibration: cal, accCal: this.opts.accCal });
    const prev = this.live;
    this.live = new LiveRecognizer(this.fx.layout, this.fx.outputHz, this.library, this.opts.recognizer ?? DEFAULT_RECOGNIZER);
    void prev;
    this.phase = 'running';
    this.startedAt ??= t;
    return [{ kind: 'calibrated', t, calibration: cal }];
  }

  stop(): void {
    this.phase = 'stopped';
  }

  push(frames: readonly RawFrame[]): EngineEvent[] {
    if (this.phase === 'stopped' || frames.length === 0) return [];
    const events: EngineEvent[] = [];
    this.health.push(frames);
    this.t = (frames.at(-1) as RawFrame).t;
    if (this.t - this.lastHealthT >= 0.5) {
      this.lastHealthT = this.t;
      const prev = this.healthReport?.usable.join(',');
      this.healthReport = this.health.report();
      if (this.healthReport.usable.join(',') !== prev) {
        events.push({ kind: 'health', t: this.t, report: this.healthReport });
        this.applyUsable();
      }
    }
    if (this.phase === 'calibrating') {
      for (const f of frames) {
        const s = this.calibrator.push(f);
        if (s === 'moved') {
          events.push({ kind: 'calibration_moved', t: f.t });
          this.calibrator = this.newCalibrator();
        } else if (s === 'done') {
          events.push(...this.useCalibration(this.calibrator.result(), f.t));
          this.applyUsable();
          break;
        }
      }
      return events;
    }
    const fx = this.fx as FeatureExtractor;
    const live = this.live as LiveRecognizer;
    for (const row of fx.push(frames)) {
      this.latest = row.x;
      for (const ev of live.push(row.t, row.x)) {
        if (ev.kind === 'repetition') events.push(...this.onRepetition(ev.tStart, ev.tEnd, ev.recognition, ev.rows));
        else if (ev.kind === 'unknown') {
          const entry: UnknownEntry = {
            tStart: ev.tStart,
            tEnd: ev.tEnd,
            nearest: ev.recognition.best?.id ?? null,
            nearestRatio: ev.recognition.best?.ratio ?? null,
            incomplete: ev.incomplete?.id ?? null,
            rows: this.shapeRows(ev.rows),
          };
          this.unknowns.push(entry);
          this.lastRecognition = ev.recognition;
          const st = this.stabilizer.push(ev.recognition);
          const feedback = this.coach.onUnknown(ev.tEnd);
          if (feedback) this.lastFeedback = feedback;
          events.push({ kind: 'unknown', t: ev.tEnd, entry, feedback });
          if (st.switched) events.push({ kind: 'current_exercise', t: ev.tEnd, exerciseId: st.current });
        } else {
          this.transitions.push({ tStart: ev.tStart, tEnd: ev.tEnd, change: ev.change });
          events.push({ kind: 'transition', t: ev.tEnd, tStart: ev.tStart, tEnd: ev.tEnd, change: ev.change });
        }
      }
    }
    return events;
  }

  private onRepetition(tStart: number, tEnd: number, rec: Recognition, rows: number[][]): EngineEvent[] {
    const best = rec.best;
    const ex = best ? this.library.find((e) => e.id === best.id) : undefined;
    if (!best || !ex || !best.match || !this.fx) return [];
    const analysis = analyzeRepetition(ex.id, rows, this.fx.layout, this.fx.outputHz, tEnd - tStart, ex.model, best.match, this.healthReport, this.opts.recognizer);
    const res = this.coach.onRepetition(tEnd, rec, analysis);
    const entry: RepEntry = {
      index: this.reps.length,
      exerciseId: ex.id,
      tStart,
      tEnd,
      recognition: stripMatch(rec),
      analysis,
      counted: res.counted,
      success: res.success,
      target: res.target,
      rows: this.shapeRows(rows),
    };
    this.reps.push(entry);
    this.lastRecognition = rec;
    if (res.feedback) this.lastFeedback = res.feedback;
    const events: EngineEvent[] = [{ kind: 'repetition', t: tEnd, rep: entry, decision: res.decision, feedback: res.feedback, fatigue: res.fatigue }];
    const st = this.stabilizer.push(rec);
    if (st.switched) events.push({ kind: 'current_exercise', t: tEnd, exerciseId: st.current });
    return events;
  }

  private shapeRows(rows: readonly (readonly number[])[]): number[][] {
    if (!this.fx) return [];
    const idx = this.fx.layout.channels.map((c, i) => (channelDef(c).shape ? i : -1)).filter((i) => i >= 0);
    return rows.map((r) => idx.map((k) => round1(r[k] as number)));
  }

  private applyUsable(): void {
    if (!this.live || !this.fx || !this.healthReport) return;
    const usable = new Set(this.healthReport.usable);
    const idx = this.fx.layout.channels.map((c, i) => (channelDef(c).kind === 'speed' && usable.has(channelDef(c).placement as Placement) ? i : -1)).filter((i) => i >= 0);
    this.live.setActivityChannels(idx.length ? idx : null);
  }

  get calibrationProgress(): number {
    return this.phase === 'calibrating' ? this.calibrator.progress : 1;
  }

  snapshot(): EngineSnapshot {
    return {
      phase: this.phase,
      calibrationProgress: this.calibrationProgress,
      t: this.t,
      health: this.healthReport,
      currentExercise: this.stabilizer.current,
      lastRecognition: this.lastRecognition,
      reps: this.reps,
      unknowns: this.unknowns,
      lastFeedback: this.lastFeedback,
      coach: this.coach.summary(),
      latest: this.latest,
      layout: this.fx?.layout ?? null,
      moving: this.live?.moving ?? false,
      excursion: this.live?.segmenter.excursion ?? 0,
    };
  }

  /** Everything a session record needs (persistence layer adds ids, patient and provenance). */
  result(): {
    engineVersion: string;
    layout: ChannelLayout | null;
    calibration: CalibrationResult | null;
    reps: RepEntry[];
    unknowns: UnknownEntry[];
    transitions: { tStart: number; tEnd: number; change: number }[];
    decisions: CoachDecision[];
    feedback: FeedbackEvent[];
    coach: ReturnType<AdaptiveCoach['summary']>;
    health: HealthReport | null;
    duration: number;
  } {
    return {
      engineVersion: INTELLIGENCE_ENGINE_VERSION,
      layout: this.fx?.layout ?? null,
      calibration: this.calibration,
      reps: this.reps,
      unknowns: this.unknowns,
      transitions: this.transitions,
      decisions: this.coach.decisions,
      feedback: this.coach.feedback,
      coach: this.coach.summary(),
      health: this.health.report(),
      duration: this.startedAt === null ? 0 : this.t - this.startedAt,
    };
  }
}

function round1(x: number): number {
  return Number.isFinite(x) ? Math.round(x * 10) / 10 : NaN;
}

/** Recognition without the heavy match paths (for storage and the UI). */
export function stripMatch(r: Recognition): Recognition {
  const strip = <T extends { match: unknown }>(s: T | null): T | null => (s ? { ...s, match: null } : null);
  return { ...r, best: strip(r.best), second: strip(r.second), scores: r.scores.map((s) => ({ ...s, match: null })) };
}
