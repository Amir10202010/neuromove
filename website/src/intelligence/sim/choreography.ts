// Scripted movements for the simulator — ground truth for testing, threshold calibration and the demo.
//
// The existing VirtualPatient performs only the four clinical test movements. Learned exercises can be anything a
// clinician demonstrates, so this module describes movements declaratively (a base posture and a sequence of target
// postures, each reached with a minimum-jerk transition) and performs scripts of them with realistic per-repetition
// variability, optional fatigue, trunk compensation and segmented (less smooth) motion. The body model
// (simulation/kinematics.ts) and the MPU-6050 model (simulation/imuModel.ts) are the SAME ones the rest of the app is
// verified against, so raw numbers are produced exactly as a real kit would deliver them.
//
// Every recording carries its ground truth (which movement, which repetition, when) so that segmentation and
// recognition can be evaluated, never assumed. Simulated data is always labelled as such by the callers.

import type { Placement, RawFrame, Side } from '../../devices/types';
import { createRng, type Rng } from '../../lib/random';
import { ImuSimulator } from '../../simulation/imuModel';
import { restingPose, type ArmPose, type Pose } from '../../simulation/kinematics';
import { minJerk } from '../../simulation/motion';

export interface PoseTarget {
  flexion?: number;
  abduction?: number;
  elbow?: number;
  rotation?: number;
  trunkPitch?: number;
  trunkRoll?: number;
}

export interface MovementSpec {
  id: string;
  /** English label (tests, logs); UI text lives in i18n. */
  label: string;
  /** Posture held between repetitions (default: arms hanging, trunk upright). */
  base?: PoseTarget;
  /** Targets visited in order within one repetition; the repetition returns to the base at the end. */
  path: { to: PoseTarget; /** seconds to reach this target */ dur: number; /** seconds held there */ hold?: number }[];
  /** Seconds to return to the base. */
  back: number;
}

/** The movement library used by the demo and the tests. Amplitudes are typical for a school-age child. */
export const MOVEMENTS: Record<string, MovementSpec> = {
  raise_forward: { id: 'raise_forward', label: 'Arm raise forward', path: [{ to: { flexion: 115 }, dur: 1.3, hold: 0.3 }], back: 1.2 },
  raise_side: { id: 'raise_side', label: 'Arm raise to the side', path: [{ to: { abduction: 100 }, dur: 1.3, hold: 0.3 }], back: 1.2 },
  elbow_curl: { id: 'elbow_curl', label: 'Elbow bend', path: [{ to: { elbow: 120, rotation: 40 }, dur: 1.1, hold: 0.25 }], back: 1.0 },
  hand_to_mouth: { id: 'hand_to_mouth', label: 'Hand to mouth', path: [{ to: { flexion: 35, elbow: 135, rotation: 55 }, dur: 1.4, hold: 0.5 }], back: 1.2 },
  forearm_turn: {
    id: 'forearm_turn',
    label: 'Turn the palm up and down',
    base: { elbow: 90 },
    path: [
      { to: { elbow: 90, rotation: 65 }, dur: 0.8, hold: 0.15 },
      { to: { elbow: 90, rotation: -55 }, dur: 1.1, hold: 0.15 },
    ],
    back: 0.7,
  },
  reach_forward: {
    id: 'reach_forward',
    label: 'Reach forward',
    base: { elbow: 70, flexion: 10 },
    path: [{ to: { flexion: 80, elbow: 10 }, dur: 1.2, hold: 0.3 }],
    back: 1.1,
  },
  // Movements the library does NOT teach — used as "unknown" in open-set tests
  wave: {
    id: 'wave',
    label: 'Waving (unknown)',
    path: [
      { to: { abduction: 80, elbow: 100, rotation: 20 }, dur: 0.9 },
      { to: { abduction: 70, elbow: 70, rotation: -10 }, dur: 0.35 },
      { to: { abduction: 80, elbow: 110, rotation: 20 }, dur: 0.35 },
      { to: { abduction: 70, elbow: 70, rotation: -10 }, dur: 0.35 },
    ],
    back: 0.9,
  },
  scratch_head: { id: 'scratch_head', label: 'Hand to head (unknown)', path: [{ to: { flexion: 140, abduction: 30, elbow: 140 }, dur: 1.5, hold: 0.6 }], back: 1.3 },
  trunk_lean: { id: 'trunk_lean', label: 'Lean forward (unknown)', path: [{ to: { trunkPitch: 28 }, dur: 1.2, hold: 0.4 }], back: 1.1 },
};

export interface PerformanceStyle {
  /** Multiplier of all target amplitudes (1 = as specified; 0.6 = a child reaching 60 %). */
  amplitude: number;
  /** Repetition-to-repetition SD of the amplitude multiplier. */
  amplitudeSd: number;
  /** Multiplier of all durations (1.4 = slower). */
  tempo: number;
  tempoSd: number;
  /** Fraction of amplitude lost per repetition (0.03 = −3 % each repetition). */
  fatigue: number;
  /** Fraction of duration gained per repetition (0.04 = each repetition 4 % slower than the first). */
  slowing: number;
  /** Trunk forward lean added per degree of shoulder elevation (0.1 → 10° lean at 100°). */
  trunkCompensation: number;
  /** Extra stops inside each transition (0 = smooth minimum-jerk). */
  segmented: number;
  /** Small postural sway amplitude, °. */
  sway: number;
}

export const NORMAL_STYLE: PerformanceStyle = { amplitude: 1, amplitudeSd: 0.05, tempo: 1, tempoSd: 0.07, fatigue: 0, slowing: 0, trunkCompensation: 0, segmented: 0, sway: 0.6 };

export interface ScriptItem {
  movement: string;
  reps: number;
  side: Side;
  /** Seconds of rest at the base posture between repetitions (0 = continuous cycles). */
  restBetween: number;
  style?: Partial<PerformanceStyle>;
}

export interface TruthRep {
  movement: string;
  side: Side;
  rep: number;
  /** Seconds from the start of the recording. */
  start: number;
  end: number;
  /** Peak amplitude multiplier actually used for this repetition. */
  amplitude: number;
}

interface Seg {
  t0: number;
  t1: number;
  from: Pose;
  to: Pose;
  /** Fractions of the transition at which the motion briefly pauses (segmented movement). */
  stops: number[];
}

function clonePose(p: Pose): Pose {
  return { trunkPitch: p.trunkPitch, trunkRoll: p.trunkRoll, left: { ...p.left }, right: { ...p.right } };
}

function applyTarget(base: Pose, target: PoseTarget, side: Side, k: number): Pose {
  const p = clonePose(base);
  const arm: ArmPose = side === 'left' ? p.left : p.right;
  if (target.flexion !== undefined) arm.flexion = target.flexion * k;
  if (target.abduction !== undefined) arm.abduction = target.abduction * k;
  if (target.elbow !== undefined) arm.elbow = target.elbow * (target.elbow > 0 ? Math.min(1, 0.4 + 0.6 * k) : 1);
  if (target.rotation !== undefined) arm.rotation = target.rotation * k;
  if (target.trunkPitch !== undefined) p.trunkPitch = target.trunkPitch * k;
  if (target.trunkRoll !== undefined) p.trunkRoll = target.trunkRoll * k;
  return p;
}

function basePose(spec: MovementSpec, side: Side): Pose {
  return applyTarget(restingPose(), spec.base ?? {}, side, 1);
}

/** Builds a timeline of transitions for a whole script and answers poseAt(t). */
export class ScriptedPerformer {
  readonly truth: TruthRep[] = [];
  readonly duration: number;
  private readonly segs: Seg[] = [];
  private readonly rng: Rng;
  private readonly phase: number;
  private readonly swayAmp: number;
  private readonly comp: { t0: number; t1: number; k: number; side: Side }[] = [];

  constructor(script: readonly ScriptItem[], seed: number, opts: { leadIn?: number; tail?: number; restBetweenItems?: number; /** The caller adds its own continuous sway. */ noSway?: boolean } = {}) {
    this.rng = createRng(seed);
    this.phase = this.rng.range(0, Math.PI * 2);
    let t = opts.leadIn ?? 3.5;
    let current = restingPose();
    let sway = NORMAL_STYLE.sway;
    for (const item of script) {
      const spec = MOVEMENTS[item.movement];
      if (!spec) throw new Error(`unknown movement ${item.movement}`);
      const st: PerformanceStyle = { ...NORMAL_STYLE, ...item.style };
      sway = st.sway;
      const base = basePose(spec, item.side);
      // Positioning into the base posture
      if (!posesEqual(current, base)) {
        t = this.move(t, current, base, 1.0, 0);
        t += 0.6;
        current = base;
      }
      for (let r = 0; r < item.reps; r++) {
        const k = Math.max(0.02, st.amplitude * (1 - st.fatigue * r) * (1 + this.rng.normal(0, st.amplitudeSd)));
        const tempo = Math.max(0.4, st.tempo * (1 + st.slowing * r) * (1 + this.rng.normal(0, st.tempoSd)));
        const start = t;
        let from = base;
        for (const step of spec.path) {
          const to = applyTarget(base, step.to, item.side, k);
          t = this.move(t, from, to, step.dur * tempo, st.segmented);
          if (step.hold) t += step.hold * tempo;
          from = to;
        }
        t = this.move(t, from, base, spec.back * tempo, st.segmented);
        if (st.trunkCompensation > 0) this.comp.push({ t0: start, t1: t, k: st.trunkCompensation, side: item.side });
        this.truth.push({ movement: spec.id, side: item.side, rep: r, start, end: t, amplitude: k });
        t += Math.max(0, item.restBetween + (item.restBetween > 0 ? this.rng.range(-0.2, 0.3) : 0));
      }
      current = base;
      // Back to rest between items
      const rest = restingPose();
      if (!posesEqual(current, rest)) {
        t = this.move(t + 0.3, current, rest, 1.0, 0);
        current = rest;
      }
      t += opts.restBetweenItems ?? 2.0;
    }
    this.swayAmp = opts.noSway ? 0 : sway;
    this.duration = t + (opts.tail ?? 1.5);
  }

  private move(t: number, from: Pose, to: Pose, dur: number, segmented: number): number {
    const stops: number[] = [];
    for (let i = 0; i < Math.round(segmented); i++) stops.push(this.rng.range(0.25, 0.8));
    stops.sort((a, b) => a - b);
    const total = dur * (1 + 0.25 * stops.length);
    this.segs.push({ t0: t, t1: t + total, from: clonePose(from), to: clonePose(to), stops });
    return t + total;
  }

  poseAt(t: number): Pose {
    let pose: Pose | null = null;
    // Binary search would be faster; scripts are short and this runs at 100 Hz offline only
    let last: Seg | null = null;
    for (const s of this.segs) {
      if (t < s.t0) break;
      last = s;
      if (t <= s.t1) {
        pose = interp(s, (t - s.t0) / (s.t1 - s.t0));
        break;
      }
    }
    if (!pose) pose = last ? clonePose(last.to) : restingPose();
    // Trunk compensation: forward lean proportional to the arm's elevation during the repetition
    for (const c of this.comp) {
      if (t >= c.t0 && t <= c.t1) {
        const arm = c.side === 'left' ? pose.left : pose.right;
        pose.trunkPitch += c.k * Math.max(arm.flexion, arm.abduction, 0);
      }
    }
    pose.trunkPitch += this.swayAmp * Math.sin(0.9 * t + this.phase);
    pose.trunkRoll += 0.6 * this.swayAmp * Math.sin(0.55 * t + 2 * this.phase);
    return pose;
  }
}

function interp(s: Seg, u: number): Pose {
  // Segmented movement: progress pauses briefly at each stop (velocity drops, several velocity peaks)
  let g: number;
  if (s.stops.length === 0) g = minJerk(u);
  else {
    const knots = [0, ...s.stops, 1];
    const n = knots.length - 1;
    const seg = Math.min(n - 1, Math.floor(u * n));
    const local = u * n - seg;
    const a = knots[seg] as number;
    const b = knots[seg + 1] as number;
    g = a + (b - a) * minJerk(local);
  }
  const l = (x: number, y: number) => x + (y - x) * g;
  const arm = (a: ArmPose, b: ArmPose): ArmPose => ({ flexion: l(a.flexion, b.flexion), abduction: l(a.abduction, b.abduction), elbow: l(a.elbow, b.elbow), rotation: l(a.rotation, b.rotation) });
  return { trunkPitch: l(s.from.trunkPitch, s.to.trunkPitch), trunkRoll: l(s.from.trunkRoll, s.to.trunkRoll), left: arm(s.from.left, s.to.left), right: arm(s.from.right, s.to.right) };
}

function posesEqual(a: Pose, b: Pose): boolean {
  const arm = (x: ArmPose, y: ArmPose) => Math.abs(x.flexion - y.flexion) + Math.abs(x.abduction - y.abduction) + Math.abs(x.elbow - y.elbow) + Math.abs(x.rotation - y.rotation) < 0.5;
  return Math.abs(a.trunkPitch - b.trunkPitch) + Math.abs(a.trunkRoll - b.trunkRoll) < 0.5 && arm(a.left, b.left) && arm(a.right, b.right);
}

export interface SimRecording {
  frames: RawFrame[];
  truth: TruthRep[];
  rateHz: number;
  /** Seconds of stillness at the start (calibration). */
  leadIn: number;
}

/**
 * Perform a script and record what the sensors would deliver. `placements` restricts the kit (the real prototype has
 * three: trunk, upper arm and forearm of one side); `mountSeed` changes how the straps sit (a "new wearing").
 */
export function recordScript(
  script: readonly ScriptItem[],
  seed: number,
  opts: { placements?: readonly Placement[]; rateHz?: number; mountSeed?: number; leadIn?: number; lossRate?: number } = {},
): SimRecording {
  const rate = opts.rateHz ?? 100;
  const leadIn = opts.leadIn ?? 3.5;
  const perf = new ScriptedPerformer(script, seed, { leadIn });
  const imu = new ImuSimulator(opts.mountSeed ?? seed ^ 0x9e3779b9, rate);
  const rng = createRng(seed ^ 0x51ed27);
  const frames: RawFrame[] = [];
  const n = Math.ceil(perf.duration * rate);
  for (let seq = 0; seq < n; seq++) {
    const f = imu.frame(perf.poseAt(seq / rate), seq);
    if (opts.placements) {
      const data: RawFrame['data'] = {};
      for (const p of opts.placements) if (f.data[p]) data[p] = f.data[p];
      f.data = data;
    }
    if (opts.lossRate && rng.chance(opts.lossRate)) continue;
    frames.push(f);
  }
  return { frames, truth: perf.truth, rateHz: rate, leadIn };
}

/** Placements of the real three-sensor prototype on one side. */
export function prototypeKit(side: Side): Placement[] {
  return side === 'left' ? ['trunk', 'upper_l', 'fore_l'] : ['trunk', 'upper_r', 'fore_r'];
}
