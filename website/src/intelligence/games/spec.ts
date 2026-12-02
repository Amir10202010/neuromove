// Automatic game generation — a declarative mapping from a learned exercise to a game mechanic.
//
// Games never read sensors. They consume two signals from the engine:
//   progress    display-only: how far the current movement has gone towards the TARGET (current excursion from the
//               start posture / (target fraction × demonstrated excursion)), clamped to [0, 1]. It animates the scene;
//               it never awards anything. The target never exceeds the clinician's maximum, so the game never invites
//               more range than allowed.
//   repetition  VALIDATED events: a recognised repetition of this exercise and the coach's success judgement. Only
//               these earn rewards. Unknown movements earn nothing and cost nothing. Nothing is ever taken away.
//
// Mechanic chosen from the exercise structure (reference/describe.ts):
//   with_hold     → 'lantern'  hold the lantern up to keep it lit; a validated repetition lights a window in the house
//   multi_phase   → 'garden'   each phase opens a petal; a validated repetition grows a flower
//   out_and_back  → 'balloon'  lift the balloon to the star line; a validated repetition releases a star

import type { ChallengeLimits } from '../coach/coach';
import type { ExerciseDescription } from '../reference/describe';
import type { ReferenceModel } from '../reference/build';

export type Mechanic = 'balloon' | 'lantern' | 'garden';

export interface GameSpec {
  version: 'game-1.0';
  exerciseId: string;
  mechanic: Mechanic;
  /** Target as a fraction of the demonstrated excursion (start of the session; the coach may adapt it within limits). */
  target: number;
  /** Clinician maximum — the game's visual goal line never goes beyond it. */
  maxTarget: number;
  /** Repetitions in one round. */
  goal: number;
  /** Seconds of hold that keep the lantern lit (lantern only). */
  holdSeconds: number;
  /** Phases of the movement (garden petals). */
  phases: number;
  /** Demonstrated excursion, ° — the scale of `progress`. */
  excursion: number;
}

export function generateGameSpec(exerciseId: string, model: ReferenceModel, desc: ExerciseDescription, limits: ChallengeLimits, goal = 8): GameSpec {
  const mechanic: Mechanic = desc.movementType === 'with_hold' ? 'lantern' : desc.movementType === 'multi_phase' ? 'garden' : 'balloon';
  return {
    version: 'game-1.0',
    exerciseId,
    mechanic,
    target: Math.min(limits.start, limits.max),
    maxTarget: limits.max,
    goal: Math.max(3, Math.min(20, Math.round(goal))),
    holdSeconds: Math.max(0.3, Math.min(3, Math.round(desc.holdSeconds * 10) / 10)),
    phases: Math.max(1, model.phases.filter((p) => p.kind !== 'hold').length),
    excursion: model.excursion.median,
  };
}

/** Display progress towards the target (0 … 1). */
export function gameProgress(spec: GameSpec, excursionNow: number, target: number): number {
  const goalDeg = Math.min(target, spec.maxTarget) * spec.excursion;
  if (!(goalDeg > 0)) return 0;
  return Math.max(0, Math.min(1, excursionNow / goalDeg));
}

export interface GameState {
  spec: GameSpec;
  /** Smoothed display progress. */
  progress: number;
  rewards: number;
  attempts: number;
  /** Seconds the progress has stayed ≥ 0.9 (lantern). */
  held: number;
  lit: boolean;
  done: boolean;
  /** Last reward/encouragement moment for the renderer's animation. */
  pulse: { kind: 'reward' | 'try_again'; t: number } | null;
}

export type GameInput =
  | { kind: 'progress'; value: number; dt: number; t: number }
  | { kind: 'repetition'; success: boolean; counted: boolean; t: number }
  | { kind: 'reset' };

export function initialGame(spec: GameSpec): GameState {
  return { spec, progress: 0, rewards: 0, attempts: 0, held: 0, lit: false, done: false, pulse: null };
}

/** Pure reducer: (state, validated input) → state. */
export function gameReducer(s: GameState, e: GameInput): GameState {
  switch (e.kind) {
    case 'reset':
      return initialGame(s.spec);
    case 'progress': {
      const p = s.progress + Math.min(1, e.dt * 8) * (Math.max(0, Math.min(1, e.value)) - s.progress);
      const held = p >= 0.9 ? s.held + e.dt : 0;
      return { ...s, progress: p, held, lit: s.spec.mechanic === 'lantern' ? held >= s.spec.holdSeconds || (s.lit && p >= 0.8) : s.lit };
    }
    case 'repetition': {
      if (s.done || !e.counted) return s;
      const rewards = s.rewards + (e.success ? 1 : 0);
      return { ...s, rewards, attempts: s.attempts + 1, done: rewards >= s.spec.goal, pulse: { kind: e.success ? 'reward' : 'try_again', t: e.t } };
    }
  }
}
