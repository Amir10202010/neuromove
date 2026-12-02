// A simulated course of intelligence sessions for one virtual child — the demo workspace and the longitudinal tests.
// Every session is produced by the REAL engine from simulated raw frames; only the child's performance style per day is
// scripted (amplitude growing over the course with day-to-day noise). Everything is flagged simulated.

import type { Workspace } from '../../data/models';
import { createRng } from '../../lib/random';
import { MovementIntelligenceEngine } from '../engine/engine';
import type { LibraryExercise } from '../recognition/recognizer';
import type { ChallengeLimits } from '../coach/coach';
import type { IntelSessionRecord } from '../store/records';
import { INTEL_SCHEMA } from '../store/records';
import { prototypeKit, recordScript, type ScriptItem } from './choreography';

export interface SessionMeta {
  id: string;
  participantId: string;
  workspace: Workspace;
  startedAt: string;
  createdBy: string;
  simulated: boolean;
  library: { exerciseId: string; referenceId: string; referenceVersion: string }[];
}

export function sessionRecordFromEngine(engine: MovementIntelligenceEngine, meta: SessionMeta): IntelSessionRecord {
  const r = engine.result();
  return {
    id: meta.id,
    kind: 'isession',
    schema: INTEL_SCHEMA,
    workspace: meta.workspace,
    participantId: meta.participantId,
    createdAt: new Date(Date.parse(meta.startedAt) + Math.round(r.duration * 1000)).toISOString(),
    createdBy: meta.createdBy,
    startedAt: meta.startedAt,
    duration: r.duration,
    simulated: meta.simulated,
    engineVersion: r.engineVersion,
    library: meta.library,
    layout: r.layout,
    reps: r.reps,
    unknowns: r.unknowns,
    transitions: r.transitions,
    decisions: r.decisions,
    feedback: r.feedback,
    coach: r.coach,
    health: r.health,
    note: '',
    annotations: [],
  };
}

export interface CourseOptions {
  participantId: string;
  workspace: Workspace;
  sessions: number;
  /** Amplitude multiplier on the first and last day. */
  from: number;
  to: number;
  repsPerExercise: number;
  start: Date;
  daysBetween: number;
  seed: number;
  limits?: ReadonlyMap<string, Partial<ChallengeLimits>>;
  /** Day index (0-based) on which the child tires noticeably. */
  tiredDay?: number;
  /** Simulator movement performed for a library exercise (default: the exercise id itself). */
  movementOf?: (exerciseId: string) => string;
  /** Reference record id per exercise (provenance in the session record). */
  referenceIdOf?: (exerciseId: string) => string;
  idPrefix?: string;
}

export function simulateCourse(library: readonly LibraryExercise[], o: CourseOptions): IntelSessionRecord[] {
  const out: IntelSessionRecord[] = [];
  const rng = createRng(o.seed);
  for (let d = 0; d < o.sessions; d++) {
    const u = o.sessions === 1 ? 1 : d / (o.sessions - 1);
    const amp = Math.min(1.05, o.from + (o.to - o.from) * u + rng.normal(0, 0.03));
    const tired = d === o.tiredDay;
    const items: ScriptItem[] = library.map((e) => ({
      movement: o.movementOf ? o.movementOf(e.id) : e.id,
      reps: o.repsPerExercise,
      side: 'right' as const,
      restBetween: rng.range(0.8, 1.3),
      style: { amplitude: amp, amplitudeSd: 0.05, tempo: 1.1 - 0.1 * u, fatigue: tired ? 0.04 : 0.005, slowing: tired ? 0.05 : 0, trunkCompensation: Math.max(0, 0.08 * (1 - u)) },
    }));
    // A movement that is not in the library now and then
    if (rng.chance(0.6)) items.splice(rng.int(0, items.length), 0, { movement: 'wave', reps: 1, side: 'right', restBetween: 1.2 });
    const rec = recordScript(items, o.seed * 100 + d, { placements: prototypeKit('right'), mountSeed: o.seed * 7 + d });
    const engine = new MovementIntelligenceEngine({ rateHz: rec.rateHz, expectedPlacements: prototypeKit('right'), library, limits: o.limits });
    for (let i = 0; i < rec.frames.length; i += 25) engine.push(rec.frames.slice(i, i + 25));
    const startedAt = new Date(o.start.getTime() + d * o.daysBetween * 86_400_000 + 10 * 3_600_000).toISOString();
    out.push(
      sessionRecordFromEngine(engine, {
        id: `${o.idPrefix ?? 'is'}_${o.participantId}_${d + 1}`,
        participantId: o.participantId,
        workspace: o.workspace,
        startedAt,
        createdBy: 'simulator',
        simulated: true,
        library: library.map((e) => ({ exerciseId: e.id, referenceId: o.referenceIdOf ? o.referenceIdOf(e.id) : `ref_${e.id}_1`, referenceVersion: e.model.version })),
      }),
    );
  }
  return out;
}
