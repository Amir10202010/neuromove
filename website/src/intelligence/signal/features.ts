// Heading-free movement representation — the standard intermediate representation every learned exercise,
// recogniser, analysis and game consumes.
//
// WHAT THE HARDWARE CAN OBSERVE. Each MPU-6050 gives specific force (accelerometer) and angular velocity (gyroscope).
// Without a magnetometer the rotation about the VERTICAL axis (heading) is not observable: gyro integration drifts and
// nothing corrects it. What IS observable per segment, without drift: the direction of gravity in the sensor's axes
// (2 degrees of freedom: how far the segment is inclined from its calibration pose, and towards which side of the
// segment) and the instantaneous angular velocity (3 degrees of freedom). This module uses ONLY those quantities.
//
// CHANNELS (per calibrated placement p; ° = degrees, °/s = degrees per second):
//   p.elev   inclination of the segment from its calibration pose, ° (angle between "up" now and "up" at calibration).
//            Mount-invariant (exact for any strap misalignment — core/pipeline.ts). ESTIMATED orientation
//            (complementary filter), not a direct measurement.
//   p.ant    p.lat  the inclination as a 2-D "tilt vector": elev · (cos α, sin α), where α is the direction towards
//            which the segment has swung, expressed in the segment's mounted axes (anterior / outward-lateral by the
//            mounting convention: X along the bone towards the hand, Z out of the skin on the outer side; trunk: X
//            down the sternum). Continuous through 0 (no angle wrapping). ESTIMATED. Limitations: depends on the
//            mounting convention (a strap rotated by δ about the bone rotates α by δ) and mixes swing plane with
//            axial rotation of the segment (pronation of the forearm changes α).
//   p.speed  |ω|, °/s — MEASURED (gyroscope, bias from calibration removed). Rotation-invariant.
//   p.twist  ω · bone axis, °/s — MEASURED rotation rate about the segment's long axis (bone axis known exactly from
//            calibration, where the segments hang vertically).
// JOINT CHANNELS (when both segments of an arm are calibrated):
//   elbow_s.flex  elbow flexion, °, ESTIMATED under the hinge-joint assumption (core/pipeline.ts elbowFlexion).
//                 Not observable when the hinge axis is near vertical (arm far out to the side) — then a fallback
//                 (difference of inclinations) is used and the channel is marked low-observability.
//
// Shape matching uses the POSITION-LIKE channels (ant, lat, flex): they are smooth, drift-free and in degrees, so a
// DTW distance on them is an RMS angle difference. Velocity channels feed activity detection and dynamics metrics.

import { Calibrator, MotionPipeline, STALE_SEC, elbowFlexion, newElbowTrack, type CalibrationResult, type ElbowTrack } from '../../core/pipeline';
import { angleBetween } from '../../core/orientation';
import type { AccCalibration } from '../../core/imu';
import { PLACEMENTS, type Placement, type RawFrame, type Side } from '../../devices/types';
import { cross, dot, normalize, scale, sub, type Vec3 } from '../../lib/vec3';

export type SegmentKind = 'ant' | 'lat' | 'elev' | 'speed' | 'twist';
export type JointId = 'elbow_l' | 'elbow_r';
export type ChannelId = `${Placement}.${SegmentKind}` | `${JointId}.flex`;

export interface ChannelDef {
  id: ChannelId;
  placement: Placement | null;
  joint: JointId | null;
  kind: SegmentKind | 'flex';
  unit: '°' | '°/s';
  /** measured = a sensor output after unit conversion and bias removal; estimated = model-based. */
  status: 'measured' | 'estimated';
  /** Position-like channel used for shape matching (DTW). */
  shape: boolean;
}

export const SEGMENT_KINDS: readonly SegmentKind[] = ['ant', 'lat', 'elev', 'speed', 'twist'];

export function channelDef(id: ChannelId): ChannelDef {
  const [a, b] = id.split('.') as [string, string];
  if (b === 'flex') return { id, placement: null, joint: a as JointId, kind: 'flex', unit: '°', status: 'estimated', shape: true };
  const kind = b as SegmentKind;
  return {
    id,
    placement: a as Placement,
    joint: null,
    kind,
    unit: kind === 'speed' || kind === 'twist' ? '°/s' : '°',
    status: kind === 'speed' || kind === 'twist' ? 'measured' : 'estimated',
    shape: kind === 'ant' || kind === 'lat',
  };
}

/** Channel order of a feature stream, fixed when the stream is created. */
export interface ChannelLayout {
  channels: ChannelId[];
  placements: Placement[];
  /** Arms with both segments calibrated (elbow channel present). */
  joints: JointId[];
}

export function layoutFor(placements: readonly Placement[]): ChannelLayout {
  const ps = PLACEMENTS.filter((p) => placements.includes(p));
  const channels: ChannelId[] = [];
  for (const p of ps) for (const k of SEGMENT_KINDS) channels.push(`${p}.${k}`);
  const joints: JointId[] = [];
  if (ps.includes('upper_l') && ps.includes('fore_l')) joints.push('elbow_l');
  if (ps.includes('upper_r') && ps.includes('fore_r')) joints.push('elbow_r');
  for (const j of joints) channels.push(`${j}.flex`);
  return { channels, placements: ps, joints };
}

export function shapeChannels(layout: ChannelLayout): ChannelId[] {
  return layout.channels.filter((c) => channelDef(c).shape);
}

/** A feature stream at the output rate. Missing values are NaN (sensor stale or not delivered). */
export interface FeatureStream {
  layout: ChannelLayout;
  rateHz: number;
  t: number[];
  x: number[][];
}

/** Mounting convention: the anterior and outward-lateral directions of each segment in its sensor axes (COORDINATES.md). */
const MOUNT_AXES: Record<Placement, { ant: Vec3; lat: Vec3 }> = {
  // Trunk: X down the sternum; forward lean moves "up" towards −Z, lean to the child's left towards −Y
  trunk: { ant: [0, 0, -1], lat: [0, -1, 0] },
  upper_r: { ant: [0, 1, 0], lat: [0, 0, 1] },
  fore_r: { ant: [0, 1, 0], lat: [0, 0, 1] },
  upper_l: { ant: [0, -1, 0], lat: [0, 0, 1] },
  fore_l: { ant: [0, -1, 0], lat: [0, 0, 1] },
};

/** Orthonormal segment frame from calibration: bone axis b (exact), anterior and lateral axes ⟂ b. */
export interface SegmentFrame {
  bone: Vec3;
  ant: Vec3;
  lat: Vec3;
  /** Angle between the calibration "up" and the expected −X of the mounting convention, °. Large = sensor not along the bone. */
  mountDeviation: number;
}

export function segmentFrame(p: Placement, upCal: Vec3): SegmentFrame {
  const bone = normalize(scale(upCal, -1));
  const ax = MOUNT_AXES[p];
  let ant = sub(ax.ant, scale(bone, dot(ax.ant, bone)));
  if (Math.hypot(...ant) < 1e-6) ant = sub(ax.lat, scale(bone, dot(ax.lat, bone)));
  ant = normalize(ant);
  // Right-handed completion keeps the sign of the conventional lateral axis
  let lat = normalize(cross(bone, ant));
  if (dot(lat, ax.lat) < 0) lat = scale(lat, -1);
  return { bone, ant, lat, mountDeviation: angleBetween(upCal, [-1, 0, 0]) };
}

/** Tilt vector of one segment: elevation from calibration and its direction in the segment's mounted axes. */
export function tiltVector(up: Vec3, upCal: Vec3, f: SegmentFrame): { elev: number; ant: number; lat: number } {
  const elev = angleBetween(up, upCal);
  const ua = dot(up, f.ant);
  const ul = dot(up, f.lat);
  const r = Math.hypot(ua, ul);
  if (r < 1e-9) return { elev, ant: 0, lat: 0 };
  return { elev, ant: (elev * ua) / r, lat: (elev * ul) / r };
}

export interface FeatureExtractorOptions {
  rateHz: number;
  calibration: CalibrationResult;
  accCal?: Partial<Record<Placement, AccCalibration>>;
  /** Output rate; the input is block-averaged (anti-alias by averaging). Default 25 Hz. */
  outputHz?: number;
}

/**
 * Streaming feature extractor: raw frames in, feature frames out at the output rate. Uses the existing
 * MotionPipeline (complementary filter) so the orientation estimate is identical to the clinical test.
 */
export class FeatureExtractor {
  readonly layout: ChannelLayout;
  readonly frames: Partial<Record<Placement, SegmentFrame>> = {};
  readonly outputHz: number;
  private readonly pipe = new MotionPipeline();
  private readonly block: number;
  private readonly acc: number[];
  private readonly cnt: number[];
  private n = 0;
  private tSum = 0;
  private readonly tracks: Record<JointId, ElbowTrack> = { elbow_l: newElbowTrack(), elbow_r: newElbowTrack() };
  private readonly index = new Map<ChannelId, number>();

  constructor(private readonly opts: FeatureExtractorOptions) {
    const cal = opts.calibration;
    this.layout = layoutFor(Object.keys(cal.up) as Placement[]);
    this.layout.channels.forEach((c, i) => this.index.set(c, i));
    for (const p of this.layout.placements) this.frames[p] = segmentFrame(p, cal.up[p] as Vec3);
    this.pipe.setBias(cal.bias);
    if (opts.accCal) this.pipe.setAccCal(opts.accCal);
    this.pipe.seedUp(cal.up);
    this.outputHz = opts.outputHz ?? 25;
    this.block = Math.max(1, Math.round(opts.rateHz / this.outputHz));
    this.acc = new Array<number>(this.layout.channels.length).fill(0);
    this.cnt = new Array<number>(this.layout.channels.length).fill(0);
  }

  /** Instantaneous values at the input rate (NaN = not available). Also used by the live avatar. */
  instant(tNow: number): number[] {
    const cal = this.opts.calibration;
    const out = new Array<number>(this.layout.channels.length).fill(NaN);
    const fresh = (p: Placement) => {
      const r = this.pipe.latest[p];
      return r && tNow - r.t <= STALE_SEC ? r : undefined;
    };
    for (const p of this.layout.placements) {
      const r = fresh(p);
      if (!r) continue;
      const f = this.frames[p] as SegmentFrame;
      const tv = tiltVector(r.up, cal.up[p] as Vec3, f);
      const base = this.index.get(`${p}.ant`) as number;
      out[base] = tv.ant;
      out[base + 1] = tv.lat;
      out[base + 2] = tv.elev;
      out[base + 3] = Math.hypot(r.gyro[0], r.gyro[1], r.gyro[2]);
      out[base + 4] = dot(r.gyro, f.bone);
    }
    for (const j of this.layout.joints) {
      const side: Side = j === 'elbow_l' ? 'left' : 'right';
      const up = fresh(side === 'left' ? 'upper_l' : 'upper_r');
      const fo = fresh(side === 'left' ? 'fore_l' : 'fore_r');
      const upCal = cal.up[side === 'left' ? 'upper_l' : 'upper_r'] as Vec3;
      const foCal = cal.up[side === 'left' ? 'fore_l' : 'fore_r'] as Vec3;
      if (!up || !fo) continue;
      const eu = angleBetween(up.up, upCal);
      const ef = angleBetween(fo.up, foCal);
      out[this.index.get(`${j}.flex`) as number] = elbowFlexion(side, up.up, upCal, ef, Math.hypot(...fo.gyro), ef - eu, fo.t, this.tracks[j]);
    }
    return out;
  }

  /** Feed raw frames; returns the feature frames completed by this batch. */
  push(frames: readonly RawFrame[]): { t: number; x: number[] }[] {
    const out: { t: number; x: number[] }[] = [];
    for (const f of frames) {
      this.pipe.process(f, this.opts.rateHz);
      const v = this.instant(f.t);
      for (let i = 0; i < v.length; i++) {
        const x = v[i] as number;
        if (Number.isFinite(x)) {
          this.acc[i] = (this.acc[i] as number) + x;
          this.cnt[i] = (this.cnt[i] as number) + 1;
        }
      }
      this.n += 1;
      this.tSum += f.t;
      if (this.n >= this.block) {
        out.push({ t: this.tSum / this.n, x: this.acc.map((s, i) => ((this.cnt[i] as number) > 0 ? s / (this.cnt[i] as number) : NaN)) });
        this.acc.fill(0);
        this.cnt.fill(0);
        this.n = 0;
        this.tSum = 0;
      }
    }
    return out;
  }

  /** Latest per-placement orientation (for the avatar): "up" in sensor axes and calibration frame. */
  latestUp(p: Placement): Vec3 | null {
    return this.pipe.latest[p]?.up ?? null;
  }

  channelIndex(c: ChannelId): number {
    return this.index.get(c) ?? -1;
  }
}

/** Offline extraction of a whole recording. */
export function extractFeatures(frames: readonly RawFrame[], opts: FeatureExtractorOptions): FeatureStream {
  const fx = new FeatureExtractor(opts);
  const res = fx.push(frames);
  return { layout: fx.layout, rateHz: fx.outputHz, t: res.map((r) => r.t), x: res.map((r) => r.x) };
}

/**
 * Calibration from a recording: the earliest window of `sec` seconds in which every placement present is still
 * (same criteria as the live calibration: gyro range ≤ 16 °/s, |acc| within 0.15 g of 1 g). Returns null when the
 * recording has no such window — the caller must then ask for a new calibration rather than guess.
 */
export function calibrateFromFrames(
  frames: readonly RawFrame[],
  rateHz: number,
  opts: { sec?: number; searchSec?: number; accCal?: Partial<Record<Placement, AccCalibration>> } = {},
): { calibration: CalibrationResult; start: number; end: number } | null {
  const sec = opts.sec ?? 2;
  const n = Math.round(sec * rateHz);
  const limit = Math.min(frames.length, Math.round((opts.searchSec ?? 15) * rateHz));
  const step = Math.max(1, Math.round(rateHz / 4));
  for (let s = 0; s + n <= limit; s += step) {
    const cal = new Calibrator(sec);
    if (opts.accCal) cal.withAccCal(opts.accCal);
    let state: 'collecting' | 'moved' | 'done' = 'collecting';
    for (let i = s; i < s + n && state !== 'moved'; i++) state = cal.push(frames[i] as RawFrame);
    if (state === 'moved' || cal.moved) continue;
    return { calibration: cal.result(), start: s, end: s + n };
  }
  return null;
}

/** Column of a stream as an array. */
export function column(stream: FeatureStream, c: ChannelId): number[] {
  const i = stream.layout.channels.indexOf(c);
  return i < 0 ? [] : stream.x.map((r) => r[i] as number);
}

/** Rows restricted to a channel subset (in the given order). Missing channel → NaN column. */
export function project(rows: readonly (readonly number[])[], from: ChannelLayout, channels: readonly ChannelId[]): number[][] {
  const idx = channels.map((c) => from.channels.indexOf(c));
  return rows.map((r) => idx.map((i) => (i < 0 ? NaN : (r[i] as number))));
}
