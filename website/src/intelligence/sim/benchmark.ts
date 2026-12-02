// Simulated benchmark for the movement-intelligence engine: a "clinician" demonstrates exercises, simulated children
// (different strap fits, amplitudes, tempi, smoothness, compensation) perform them in mixed order together with
// movements the library does not contain. Everything here is SIMULATED and must be labelled as such wherever its
// numbers are shown: it verifies algorithms against known ground truth, it does not validate them on children.

import type { Placement, Side } from '../../devices/types';
import { createRng } from '../../lib/random';
import { buildReference, type ReferenceModel } from '../reference/build';
import type { LabeledCandidate } from '../recognition/calibrate';
import type { LibraryExercise } from '../recognition/recognizer';
import { segmentDemonstration, type DemoSegmentation } from '../segmentation/demo';
import { recordingHealth, type HealthReport } from '../signal/health';
import type { CalibrationResult } from '../../core/pipeline';
import { calibrateFromFrames, extractFeatures, type FeatureStream } from '../signal/features';
import { prototypeKit, recordScript, type PerformanceStyle, type ScriptItem, type SimRecording } from './choreography';

export const TAUGHT = ['raise_forward', 'raise_side', 'elbow_curl', 'hand_to_mouth', 'forearm_turn', 'reach_forward'] as const;
export const UNTAUGHT = ['wave', 'scratch_head', 'trunk_lean'] as const;

export interface LearnedDemo {
  movement: string;
  recording: SimRecording;
  calibration: CalibrationResult;
  health: HealthReport;
  features: FeatureStream;
  segmentation: DemoSegmentation;
  model: ReferenceModel | null;
}

/** Record and learn one demonstration (clinician style: normal, 5 repetitions with pauses unless stated). */
export function simulateDemonstration(movement: string, seed: number, opts: { side?: Side; placements?: readonly Placement[]; reps?: number; restBetween?: number; mountSeed?: number; style?: Partial<PerformanceStyle> } = {}): LearnedDemo {
  const side = opts.side ?? 'right';
  const recording = recordScript([{ movement, reps: opts.reps ?? 5, side, restBetween: opts.restBetween ?? 1, style: opts.style }], seed, {
    placements: opts.placements ?? prototypeKit(side),
    mountSeed: opts.mountSeed,
  });
  const cal = calibrateFromFrames(recording.frames, recording.rateHz);
  if (!cal) throw new Error('simulated demonstration has no still period');
  const features = extractFeatures(recording.frames, { rateHz: recording.rateHz, calibration: cal.calibration });
  const fromIndex = Math.ceil(cal.end / Math.round(recording.rateHz / features.rateHz));
  const segmentation = segmentDemonstration(features, { fromIndex });
  const health = recordingHealth(recording.frames, recording.rateHz, opts.placements ?? prototypeKit(side), cal.calibration);
  return { movement, recording, calibration: cal.calibration, health, features, segmentation, model: buildReference(features, segmentation, health) };
}

export function simulatedLibrary(seed = 100, mountSeed = 11, movements: readonly string[] = TAUGHT): LibraryExercise[] {
  return movements.map((m, i) => {
    const d = simulateDemonstration(m, seed + i, { mountSeed });
    if (!d.model) throw new Error(`no model for ${m}`);
    return { id: m, name: m, model: d.model };
  });
}

/** A random child style within plausible bounds. */
export function randomStyle(seed: number): Partial<PerformanceStyle> {
  const r = createRng(seed);
  return {
    amplitude: r.range(0.6, 1.0),
    amplitudeSd: r.range(0.04, 0.1),
    tempo: r.range(0.9, 1.5),
    tempoSd: r.range(0.05, 0.12),
    segmented: r.chance(0.3) ? 1 : 0,
    trunkCompensation: r.chance(0.3) ? r.range(0.05, 0.15) : 0,
  };
}

/**
 * Labelled candidates from simulated children: every repetition cut at its TRUE boundaries (± 0.1 s), so recognition is
 * evaluated independently of segmentation. Known movements get their label, untaught ones null.
 */
export function labeledCandidates(children: readonly number[], opts: { placements?: readonly Placement[]; reps?: number } = {}): LabeledCandidate[] {
  const out: LabeledCandidate[] = [];
  for (const child of children) {
    const r = createRng(child);
    const style = randomStyle(child * 7 + 1);
    const items: ScriptItem[] = [...TAUGHT, ...UNTAUGHT]
      .map((m) => ({ m, k: r.next() }))
      .sort((a, b) => a.k - b.k)
      .map(({ m }) => ({ movement: m, reps: opts.reps ?? 2, side: 'right' as const, restBetween: r.range(0.6, 1.4), style }));
    const rec = recordScript(items, child, { placements: opts.placements ?? prototypeKit('right'), mountSeed: child * 13 + 5 });
    const cal = calibrateFromFrames(rec.frames, rec.rateHz);
    if (!cal) continue;
    const fs = extractFeatures(rec.frames, { rateHz: rec.rateHz, calibration: cal.calibration });
    for (const tr of rec.truth) {
      const a = fs.t.findIndex((t) => t >= tr.start - 0.1);
      let b = fs.t.findIndex((t) => t > tr.end + 0.1);
      if (b < 0) b = fs.t.length;
      if (a < 0 || b - a < 5) continue;
      out.push({ rows: fs.x.slice(a, b), layout: fs.layout, duration: (fs.t[b - 1] as number) - (fs.t[a] as number), label: (TAUGHT as readonly string[]).includes(tr.movement) ? tr.movement : null });
    }
  }
  return out;
}
