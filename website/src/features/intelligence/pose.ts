// Heading-free representation → a display skeleton. Only what the sensors observe is drawn as measured:
//   trunk, upper arm  inclination and tilt direction from their own tilt vectors (estimated orientation, drift-free)
//   forearm           from the elbow-hinge estimate when both arm segments are present (ESTIMATED — drawn dashed),
//                     else from its own tilt vector (direction approximate: mixes swing with forearm rotation)
//   heading           not observable (no magnetometer): the figure always faces the viewer; rotation about the vertical
//                     axis is never shown as if measured.
// Body frame: x forward, y to the child's left, z up (as simulation/kinematics.ts).

import type { Side } from '../../devices/types';
import type { ChannelId } from '../../intelligence/signal/features';

export type V3 = [number, number, number];

export interface SkeletonPose {
  side: Side;
  /** Unit direction of the spine (pelvis → neck). */
  spine: V3;
  /** Unit direction shoulder → elbow of the measured arm. */
  upper: V3;
  /** Unit direction elbow → wrist. */
  fore: V3;
  /** How the forearm was obtained. */
  foreSource: 'hinge' | 'tilt' | 'none';
  /** Which segments were available. */
  has: { trunk: boolean; upper: boolean; fore: boolean };
}

const norm = (v: V3): V3 => {
  const n = Math.hypot(...v) || 1;
  return [v[0] / n, v[1] / n, v[2] / n];
};

/** Rodrigues rotation of v about unit axis k by angle a (radians). */
export function rotate(v: V3, k: V3, a: number): V3 {
  const c = Math.cos(a);
  const s = Math.sin(a);
  const d = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
  const x: V3 = [k[1] * v[2] - k[2] * v[1], k[2] * v[0] - k[0] * v[2], k[0] * v[1] - k[1] * v[0]];
  return [v[0] * c + x[0] * s + k[0] * d * (1 - c), v[1] * c + x[1] * s + k[1] * d * (1 - c), v[2] * c + x[2] * s + k[2] * d * (1 - c)];
}

/** Minimal rotation taking unit a to unit b, applied to v. */
function swing(a: V3, b: V3, v: V3): V3 {
  const axis: V3 = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const s = Math.hypot(...axis);
  const c = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  if (s < 1e-9) return c > 0 ? v : rotate(v, [0, 1, 0], Math.PI);
  return rotate(v, [axis[0] / s, axis[1] / s, axis[2] / s], Math.atan2(s, c));
}

const D = Math.PI / 180;

function armDir(ant: number, lat: number, side: Side): V3 {
  const e = Math.hypot(ant, lat) * D;
  const a = Math.atan2(lat, ant);
  const out = side === 'right' ? -1 : 1;
  return norm([Math.sin(e) * Math.cos(a), out * Math.sin(e) * Math.sin(a), -Math.cos(e)]);
}

export function skeletonFromShape(channels: readonly ChannelId[], values: readonly number[], side: Side): SkeletonPose {
  const get = (c: string) => {
    const i = channels.indexOf(c as ChannelId);
    const v = i >= 0 ? (values[i] as number) : NaN;
    return Number.isFinite(v) ? v : null;
  };
  const s = side === 'right' ? 'r' : 'l';
  const ta = get('trunk.ant');
  const tl = get('trunk.lat');
  const ua = get(`upper_${s}.ant`);
  const ul = get(`upper_${s}.lat`);
  const fa = get(`fore_${s}.ant`);
  const fl = get(`fore_${s}.lat`);
  const flex = get(`elbow_${s}.flex`);
  let spine: V3 = [0, 0, 1];
  if (ta !== null && tl !== null) {
    const e = Math.hypot(ta, tl) * D;
    const a = Math.atan2(tl, ta);
    spine = norm([Math.sin(e) * Math.cos(a), Math.sin(e) * Math.sin(a), Math.cos(e)]);
  }
  const upper: V3 = ua !== null && ul !== null ? armDir(ua, ul, side) : [0, 0, -1];
  let fore: V3 = upper;
  let foreSource: SkeletonPose['foreSource'] = 'none';
  if (flex !== null) {
    // Hinge axis = the body's right direction carried along with the upper arm; flexion brings the forearm forward
    const hinge = norm(swing([0, 0, -1], upper, [0, -1, 0]));
    fore = norm(rotate(upper, hinge, flex * D));
    foreSource = 'hinge';
  } else if (fa !== null && fl !== null) {
    fore = armDir(fa, fl, side);
    foreSource = 'tilt';
  }
  return { side, spine, upper, fore, foreSource, has: { trunk: ta !== null, upper: ua !== null, fore: fa !== null || flex !== null } };
}
