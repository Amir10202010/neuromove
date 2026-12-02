// The display skeleton reproduces the simulated body's segment directions from the heading-free channels.

import { describe, expect, it } from 'vitest';
import { applyT } from '../../lib/vec3';
import { bodyKinematics, restingPose, type Pose } from '../../simulation/kinematics';
import { segmentFrame, tiltVector, type ChannelId } from '../../intelligence/signal/features';
import { skeletonFromShape, type V3 } from './pose';
import { elbowFlexion } from '../../core/pipeline';
import { angleBetween } from '../../core/orientation';

function channelsFor(pose: Pose): { ch: ChannelId[]; v: number[] } {
  const rest = bodyKinematics(restingPose());
  const now = bodyKinematics(pose);
  const ch: ChannelId[] = [];
  const v: number[] = [];
  for (const p of ['trunk', 'upper_r', 'fore_r'] as const) {
    const cal = applyT(rest[p].R, [0, 0, 1]);
    const up = applyT(now[p].R, [0, 0, 1]);
    const t = tiltVector(up, cal, segmentFrame(p, cal));
    ch.push(`${p}.ant`, `${p}.lat`);
    v.push(t.ant, t.lat);
  }
  const upCal = applyT(rest.upper_r.R, [0, 0, 1]);
  const foCal = applyT(rest.fore_r.R, [0, 0, 1]);
  const up = applyT(now.upper_r.R, [0, 0, 1]);
  const fo = applyT(now.fore_r.R, [0, 0, 1]);
  const eu = angleBetween(up, upCal);
  const ef = angleBetween(fo, foCal);
  ch.push('elbow_r.flex');
  v.push(elbowFlexion('right', up, upCal, ef, 0, ef - eu, 0));
  return { ch, v };
}

const close = (a: V3, b: V3) => expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeLessThan(0.05);

describe('display skeleton', () => {
  it('forward raise, side raise, elbow bend and trunk lean point where the body points', () => {
    const p1 = restingPose();
    p1.right.flexion = 90;
    let c = channelsFor(p1);
    close(skeletonFromShape(c.ch, c.v, 'right').upper, [1, 0, 0]);

    const p2 = restingPose();
    p2.right.abduction = 90;
    c = channelsFor(p2);
    close(skeletonFromShape(c.ch, c.v, 'right').upper, [0, -1, 0]);

    const p3 = restingPose();
    p3.right.elbow = 90;
    c = channelsFor(p3);
    const s3 = skeletonFromShape(c.ch, c.v, 'right');
    close(s3.upper, [0, 0, -1]);
    close(s3.fore, [1, 0, 0]);
    expect(s3.foreSource).toBe('hinge');

    const p4 = restingPose();
    p4.trunkPitch = 30;
    c = channelsFor(p4);
    close(skeletonFromShape(c.ch, c.v, 'right').spine, [Math.sin(Math.PI / 6), 0, Math.cos(Math.PI / 6)]);
  });
});
