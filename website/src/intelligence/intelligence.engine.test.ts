// End-to-end verification of the streaming engine on SIMULATED sessions with known ground truth.

import { beforeAll, describe, expect, it } from 'vitest';
import type { RawFrame } from '../devices/types';
import { MovementIntelligenceEngine, type EngineEvent } from './engine/engine';
import { fatigueTrend, AdaptiveCoach, DEFAULT_COACH } from './coach/coach';
import { prototypeKit, recordScript, type PerformanceStyle, type ScriptItem, type SimRecording } from './sim/choreography';
import { simulatedLibrary } from './sim/benchmark';
import type { LibraryExercise, Recognition } from './recognition/recognizer';
import type { RepAnalysis } from './analysis/rep';

let lib: LibraryExercise[];
beforeAll(() => {
  lib = simulatedLibrary();
});

function run(rec: SimRecording, library: readonly LibraryExercise[], opts: Partial<ConstructorParameters<typeof MovementIntelligenceEngine>[0]> = {}) {
  const engine = new MovementIntelligenceEngine({ rateHz: 100, expectedPlacements: prototypeKit('right'), library, ...opts });
  const events: EngineEvent[] = [];
  for (let i = 0; i < rec.frames.length; i += 4) events.push(...engine.push(rec.frames.slice(i, i + 4)));
  return { engine, events };
}

const overlapTruth = (rec: SimRecording, a: number, b: number) => rec.truth.find((r) => Math.min(r.end, b) - Math.max(r.start, a) > 0.5 * (r.end - r.start));

describe('streaming engine', () => {
  it('mixed known and unknown movements in arbitrary order: correct labels, unknowns never named', () => {
    const style: Partial<PerformanceStyle> = { amplitude: 0.8, tempo: 1.2 };
    const script: ScriptItem[] = [
      { movement: 'raise_side', reps: 3, side: 'right', restBetween: 1, style },
      { movement: 'wave', reps: 2, side: 'right', restBetween: 1.3, style },
      { movement: 'reach_forward', reps: 3, side: 'right', restBetween: 1, style },
      { movement: 'trunk_lean', reps: 2, side: 'right', restBetween: 1.5, style },
      { movement: 'raise_forward', reps: 3, side: 'right', restBetween: 0, style },
      { movement: 'forearm_turn', reps: 3, side: 'right', restBetween: 0.8, style },
    ];
    const rec = recordScript(script, 555, { placements: prototypeKit('right'), mountSeed: 91 });
    const { events } = run(rec, lib);
    expect(events.some((e) => e.kind === 'calibrated')).toBe(true);
    const reps = events.filter((e): e is Extract<EngineEvent, { kind: 'repetition' }> => e.kind === 'repetition');
    let right = 0;
    let wrong = 0;
    for (const e of reps) {
      const truth = overlapTruth(rec, e.rep.tStart, e.rep.tEnd);
      const r = e.rep.recognition;
      const ids = [r.best?.id, r.status === 'ambiguous' ? r.second?.id : undefined];
      if (truth && ids.includes(truth.movement)) right += 1;
      else wrong += 1;
    }
    const known = rec.truth.filter((r) => !['wave', 'trunk_lean'].includes(r.movement)).length;
    expect(right / known).toBeGreaterThanOrEqual(0.8);
    expect(wrong).toBeLessThanOrEqual(1);
    // Untaught movements are never reported as a recognised exercise
    for (const e of reps) expect(['wave', 'trunk_lean']).not.toContain(overlapTruth(rec, e.rep.tStart, e.rep.tEnd)?.movement);
    expect(events.filter((e) => e.kind === 'unknown').length).toBeGreaterThanOrEqual(2);
  });

  it('a recording where the child moves during calibration waits for stillness', () => {
    const rec = recordScript([{ movement: 'raise_forward', reps: 2, side: 'right', restBetween: 1 }], 9, { placements: prototypeKit('right'), leadIn: 0.5 });
    const still = recordScript([], 9, { placements: prototypeKit('right'), leadIn: 4 });
    const frames: RawFrame[] = [...rec.frames, ...still.frames.map((f) => ({ ...f, t: f.t + (rec.frames.at(-1) as RawFrame).t + 0.01, seq: f.seq + rec.frames.length }))];
    const { events } = run({ ...rec, frames }, lib);
    expect(events.findIndex((e) => e.kind === 'calibration_moved')).toBeGreaterThanOrEqual(0);
    // Calibration completes only after 3 s of stillness following the last movement
    const cal = events.find((e) => e.kind === 'calibrated');
    expect(cal?.t).toBeGreaterThan((rec.truth.at(-1) as { end: number }).end + 2.9);
  });
});

describe('repetition analysis', () => {
  const analysesFor = (movement: string, style: Partial<PerformanceStyle>, reps = 4) => {
    const rec = recordScript([{ movement, reps, side: 'right', restBetween: 1.2, style }], 77, { placements: prototypeKit('right'), mountSeed: 31 });
    const { engine } = run(rec, lib);
    return engine.snapshot().reps.filter((r) => r.exerciseId === movement).map((r) => r.analysis);
  };
  const codes = (as: RepAnalysis[]) => as.flatMap((a) => a.deviations.map((d) => d.code));

  it('a performance like the demonstration is mostly clean and typical', () => {
    const as = analysesFor('raise_forward', {});
    expect(as.length).toBeGreaterThanOrEqual(3);
    expect(as.filter((a) => a.clean).length / as.length).toBeGreaterThanOrEqual(0.75);
    for (const a of as) {
      expect(a.amplitudeRatio).toBeGreaterThan(0.85);
      expect(a.amplitudeRatio).toBeLessThan(1.15);
    }
  });

  it('a child reaching ~55 % of the demonstrated range: reduced amplitude or incomplete, located at the far end', () => {
    const as = analysesFor('raise_side', { amplitude: 0.55, amplitudeSd: 0.03 });
    expect(as.length).toBeGreaterThanOrEqual(3);
    for (const a of as) {
      expect(a.amplitudeRatio).toBeLessThan(0.7);
      const d = a.deviations.find((x) => x.code === 'reduced_amplitude' || x.code === 'incomplete');
      expect(d).toBeDefined();
    }
  });

  it('trunk lean during the raise is flagged as POSSIBLE trunk compensation', () => {
    const as = analysesFor('raise_forward', { trunkCompensation: 0.18 });
    expect(as.length).toBeGreaterThanOrEqual(3);
    expect(codes(as).filter((c) => c === 'trunk_compensation').length).toBeGreaterThanOrEqual(as.length - 1);
    expect(as.every((a) => (a.trunkExcess ?? 0) > 10)).toBe(true);
  });

  it('much slower movement is flagged too_slow; segmented movement is flagged irregular', () => {
    expect(codes(analysesFor('elbow_curl', { tempo: 1.9, tempoSd: 0.03 }))).toContain('too_slow');
    const seg = analysesFor('raise_forward', { segmented: 2 });
    expect(seg.some((a) => a.deviations.some((d) => d.code === 'irregular'))).toBe(true);
  });
});

describe('adaptive coach', () => {
  it('consistent success raises the target in bounded steps, with the evidence recorded', () => {
    const rec = recordScript([{ movement: 'raise_forward', reps: 20, side: 'right', restBetween: 1, style: { amplitude: 1 } }], 12, { placements: prototypeKit('right'), mountSeed: 13 });
    const { engine } = run(rec, lib);
    const res = engine.result();
    const ups = res.decisions.filter((d) => d.reason === 'high_success');
    expect(ups.length).toBeGreaterThanOrEqual(1);
    for (const d of res.decisions) {
      expect(Math.abs(d.to - d.from)).toBeCloseTo(DEFAULT_COACH.limits.step, 6);
      expect(d.to).toBeLessThanOrEqual(DEFAULT_COACH.limits.max);
      expect(d.evidence.window).toBe(DEFAULT_COACH.window);
    }
    // Never two changes closer than one full window of counted repetitions
    expect(res.decisions.every((d) => d.evidence.repsSinceChange >= DEFAULT_COACH.window || d.reason === 'possible_fatigue')).toBe(true);
  });

  it('low success lowers the target, never below the clinician minimum', () => {
    const rec = recordScript([{ movement: 'raise_side', reps: 26, side: 'right', restBetween: 0.9, style: { amplitude: 0.58, amplitudeSd: 0.03 } }], 14, { placements: prototypeKit('right'), mountSeed: 15 });
    const { engine } = run(rec, lib, { limits: new Map([['raise_side', { start: 0.75, min: 0.6 }]]) });
    const res = engine.result();
    const downs = res.decisions.filter((d) => d.reason === 'low_success');
    expect(downs.length).toBeGreaterThanOrEqual(1);
    expect(Math.min(...res.decisions.map((d) => d.to))).toBeGreaterThanOrEqual(0.6);
  });

  it('a progressive decline in range and speed is a possible-fatigue trend → break suggested, target lowered', () => {
    const rec = recordScript([{ movement: 'raise_forward', reps: 14, side: 'right', restBetween: 1, style: { fatigue: 0.04, slowing: 0.05, amplitudeSd: 0.02 } }], 16, { placements: prototypeKit('right'), mountSeed: 17 });
    const { engine, events } = run(rec, lib);
    const fat = engine.snapshot().coach.find((c) => c.exerciseId === 'raise_forward')?.fatigue;
    expect(fat?.state).toBe('possible_fatigue');
    expect(fat?.indicators.map((i) => i.code)).toContain('amplitude_decline');
    expect(events.some((e) => e.kind === 'repetition' && e.feedback?.key === 'take_break')).toBe(true);
    expect(engine.result().decisions.some((d) => d.reason === 'possible_fatigue')).toBe(true);
  });

  it('fatigue analysis needs enough repetitions and attributes falling signal quality to the measurement', () => {
    const base = (q: number, amp: number) => ({ amplitudeRatio: amp, duration: 3, smoothness: -1.6, trunkPeak: 2, signalQuality: q }) as unknown as RepAnalysis;
    expect(fatigueTrend([base(1, 1), base(1, 0.9)], null).state).toBe('insufficient_data');
    const degrading = [1, 1, 1, 0.9, 0.7, 0.6, 0.6, 0.6].map((q, i) => base(q, 1 - 0.05 * i));
    expect(fatigueTrend(degrading, null).state).toBe('measurement_degradation');
  });

  it('feedback: never a correction on untrustworthy data; at most one message per 3 s (except breaks/sensors)', () => {
    const coach = new AdaptiveCoach(new Map(lib.map((e) => [e.id, e.model])));
    const rec = (status: Recognition['status']) => ({ status, margin: 0.5 }) as unknown as Recognition;
    const a = (q: number, amp: number) => ({ exerciseId: 'raise_forward', amplitudeRatio: amp, signalQuality: q, deviations: [], duration: 3, smoothness: -1.5, trunkPeak: 2 }) as unknown as RepAnalysis;
    const bad = coach.onRepetition(10, rec('recognized'), a(0.3, 0.2));
    expect(bad.counted).toBe(false);
    expect(bad.feedback?.key).toBe('check_sensors');
    expect(coach.onRepetition(11, rec('ambiguous'), a(1, 0.2)).feedback).toBeNull();
    const first = coach.onRepetition(20, rec('recognized'), a(1, 0.3));
    expect(first.feedback?.key).toBe('a_little_higher');
    expect(coach.onRepetition(21.5, rec('recognized'), a(1, 0.3)).feedback).toBeNull();
    const times = coach.feedback.filter((f) => f.priority > 0).map((f) => f.t);
    for (let i = 1; i < times.length; i++) expect((times[i] as number) - (times[i - 1] as number)).toBeGreaterThanOrEqual(3);
  });
});
