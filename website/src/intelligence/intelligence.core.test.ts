// Core verification of the movement-intelligence engine against SIMULATED ground truth.
// Pass criteria are written before the numbers they check; simulated data verifies algorithms, not clinical validity.

import { beforeAll, describe, expect, it } from 'vitest';
import { bodyKinematics, restingPose } from '../simulation/kinematics';
import { applyT } from '../lib/vec3';
import { dba, dtw, subsequenceDtw } from './math/dtw';
import { median, theilSen, quantile } from './math/robust';
import { calibrateFromFrames, extractFeatures, segmentFrame, tiltVector, column, type FeatureStream } from './signal/features';
import { recordingHealth, SensorHealthMonitor } from './signal/health';
import { segmentDemonstration } from './segmentation/demo';
import { buildReference } from './reference/build';
import { prototypeKit, recordScript } from './sim/choreography';
import { labeledCandidates, simulateDemonstration, simulatedLibrary, TAUGHT } from './sim/benchmark';
import { evaluateRecognizer } from './recognition/calibrate';
import { DEFAULT_RECOGNIZER, recognize, RecognitionStabilizer, type LibraryExercise, type Recognition } from './recognition/recognizer';
import { similarityMatrix } from './discovery/similarity';
import type { RawFrame } from '../devices/types';

describe('math', () => {
  it('DTW: identical sequences have distance 0; a time-warped copy stays close; a different shape is far', () => {
    const a = Array.from({ length: 50 }, (_, i) => [Math.sin((i / 49) * Math.PI) * 90]);
    const warped = Array.from({ length: 70 }, (_, i) => [Math.sin(Math.pow(i / 69, 1.4) * Math.PI) * 90]);
    const other = Array.from({ length: 50 }, (_, i) => [(i / 49) * 90]);
    expect(dtw(a, a).distance).toBe(0);
    expect(dtw(a, warped).distance).toBeLessThan(4);
    expect(dtw(a, other).distance).toBeGreaterThan(20);
  });

  it('DBA recovers the common shape of time-shifted copies better than their sample-wise average', () => {
    const base = (shift: number, n: number) => Array.from({ length: n }, (_, i) => [90 * Math.exp(-(((i / (n - 1) - 0.5 - shift) / 0.12) ** 2))]);
    const seqs = [base(-0.08, 60), base(0, 55), base(0.08, 65), base(0.04, 58)];
    const truth = base(0, 60);
    const res = dba(seqs);
    const naive = Array.from({ length: 60 }, (_, i) => [median(seqs.map((s) => (s[Math.round((i / 59) * (s.length - 1))] as number[])[0] as number))]);
    expect(Math.max(...res.average.map((f) => f[0] as number))).toBeGreaterThan(80);
    expect(dtw(res.average, truth).distance).toBeLessThan(dtw(naive, truth).distance + 1e-9);
  });

  it('subsequence DTW finds a pattern inside a longer series', () => {
    const pat = Array.from({ length: 20 }, (_, i) => [Math.sin((i / 19) * Math.PI) * 50]);
    const series = [...Array.from({ length: 30 }, () => [0]), ...pat, ...Array.from({ length: 25 }, () => [0])];
    const m = subsequenceDtw(pat, series, { minLen: 10 });
    expect(m).not.toBeNull();
    expect(Math.abs((m as { start: number }).start - 30)).toBeLessThanOrEqual(2);
    expect(Math.abs((m as { end: number }).end - 49)).toBeLessThanOrEqual(2);
  });

  it('Theil–Sen ignores an outlier and its CI covers the true slope', () => {
    const xs = Array.from({ length: 12 }, (_, i) => i);
    const ys = xs.map((x) => 2 * x + 1 + (x === 5 ? 40 : 0));
    const r = theilSen(xs, ys);
    expect(r.slope).toBeCloseTo(2, 5);
    expect(r.lo).toBeLessThanOrEqual(2);
    expect(r.hi).toBeGreaterThanOrEqual(2);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
  });
});

describe('heading-free representation', () => {
  it('tilt vector: magnitude = inclination; forward raise → anterior, sideways raise → lateral (both arms, trunk)', () => {
    const up0 = (p: 'upper_r' | 'upper_l' | 'trunk', mod: (q: ReturnType<typeof restingPose>) => void) => {
      const q = restingPose();
      mod(q);
      return applyT(bodyKinematics(q)[p].R, [0, 0, 1]);
    };
    for (const p of ['upper_r', 'upper_l'] as const) {
      const cal = up0(p, () => undefined);
      const f = segmentFrame(p, cal);
      const flex = tiltVector(up0(p, (q) => ((p === 'upper_r' ? q.right : q.left).flexion = 60)), cal, f);
      const abd = tiltVector(up0(p, (q) => ((p === 'upper_r' ? q.right : q.left).abduction = 60)), cal, f);
      expect(flex.elev).toBeCloseTo(60, 3);
      expect(flex.ant).toBeCloseTo(60, 3);
      expect(Math.abs(flex.lat)).toBeLessThan(1e-6);
      expect(abd.lat).toBeCloseTo(60, 3);
      expect(Math.abs(abd.ant)).toBeLessThan(1e-6);
    }
    const tcal = up0('trunk', () => undefined);
    const tf = segmentFrame('trunk', tcal);
    expect(tiltVector(up0('trunk', (q) => (q.trunkPitch = 20)), tcal, tf).ant).toBeCloseTo(20, 3);
    expect(tiltVector(up0('trunk', (q) => (q.trunkRoll = 15)), tcal, tf).lat).toBeCloseTo(15, 3);
  });

  it('feature stream from the simulated kit tracks the true shoulder elevation within 3°', () => {
    const rec = recordScript([{ movement: 'raise_forward', reps: 2, side: 'right', restBetween: 1 }], 5, { placements: prototypeKit('right') });
    const cal = calibrateFromFrames(rec.frames, 100);
    expect(cal).not.toBeNull();
    const fs = extractFeatures(rec.frames, { rateHz: 100, calibration: cal!.calibration });
    const elev = column(fs, 'upper_r.elev');
    const peak = Math.max(...elev);
    const truthPeak = 115 * Math.max(...rec.truth.map((r) => r.amplitude));
    expect(Math.abs(peak - truthPeak)).toBeLessThan(3);
    expect(fs.layout.joints).toEqual(['elbow_r']);
  });
});

describe('sensor health', () => {
  const rec = recordScript([{ movement: 'elbow_curl', reps: 2, side: 'right', restBetween: 1 }], 3, { placements: prototypeKit('right') });
  const cal = calibrateFromFrames(rec.frames, 100)!.calibration;

  it('a healthy simulated kit is usable everywhere', () => {
    const h = recordingHealth(rec.frames, 100, prototypeKit('right'), cal);
    expect(h.usable.sort()).toEqual([...prototypeKit('right')].sort());
    expect(h.placements.every((p) => p.issues.length === 0)).toBe(true);
  });

  it('detects a frozen bus, a missing sensor and saturation', () => {
    const stuck: RawFrame[] = rec.frames.map((f, i) => (i > 300 ? { ...f, data: { ...f.data, fore_r: (rec.frames[300] as RawFrame).data.fore_r } } : f));
    const h1 = recordingHealth(stuck, 100, prototypeKit('right'), cal);
    expect(h1.placements.find((p) => p.placement === 'fore_r')?.issues).toContain('stuck');
    expect(h1.usable).not.toContain('fore_r');

    const missing: RawFrame[] = rec.frames.map((f, i) => (i > 300 ? { ...f, data: { trunk: f.data.trunk, upper_r: f.data.upper_r } } : f));
    expect(recordingHealth(missing, 100, prototypeKit('right'), cal).placements.find((p) => p.placement === 'fore_r')?.online).toBe(false);

    const sat: RawFrame[] = rec.frames.map((f, i) => (i % 10 === 0 && f.data.upper_r ? { ...f, data: { ...f.data, upper_r: Int16Array.from([32767, 0, 0, 0, 0, 0]) } } : f));
    expect(recordingHealth(sat, 100, prototypeKit('right'), cal).placements.find((p) => p.placement === 'upper_r')?.issues).toContain('saturation');
  });

  it('flags a sensor worn upside down along the bone', () => {
    const m = new SensorHealthMonitor(100, ['upper_r']);
    m.setCalibration({ bias: { upper_r: [0, 0, 0] }, up: { upper_r: [1, 0, 0] } });
    m.push(rec.frames.slice(0, 200));
    expect(m.report().placements.find((p) => p.placement === 'upper_r')?.issues).toContain('mount_inverted');
  });
});

describe('demonstration segmentation', () => {
  const movements = ['raise_forward', 'raise_side', 'elbow_curl', 'hand_to_mouth', 'forearm_turn', 'reach_forward', 'wave'];
  for (const mv of movements)
    for (const rest of [1.0, 0])
      it(`${mv}, ${rest ? 'with pauses' : 'continuous'}: every repetition found, boundaries within 0.5 s`, () => {
        const rec = recordScript([{ movement: mv, reps: 4, side: 'right', restBetween: rest }], 7, { placements: prototypeKit('right') });
        const cal = calibrateFromFrames(rec.frames, 100)!;
        const fs = extractFeatures(rec.frames, { rateHz: 100, calibration: cal.calibration });
        const seg = segmentDemonstration(fs, { fromIndex: Math.ceil(cal.end / 4) });
        const reps = seg.reps.filter((r) => !r.excluded);
        expect(reps.length).toBe(4);
        reps.forEach((r, i) => {
          expect(Math.abs(r.tStart - (rec.truth[i] as { start: number }).start)).toBeLessThan(0.5);
          expect(Math.abs(r.tEnd - (rec.truth[i] as { end: number }).end)).toBeLessThan(0.5);
        });
        expect(seg.confidence).toBeGreaterThan(0.5);
      });

  it('a recording without movement yields no repetitions and says so', () => {
    const rec = recordScript([], 1, { placements: prototypeKit('right') });
    const cal = calibrateFromFrames(rec.frames, 100)!;
    const fs = extractFeatures(rec.frames, { rateHz: 100, calibration: cal.calibration });
    const seg = segmentDemonstration(fs);
    expect(seg.reps).toHaveLength(0);
    expect(seg.notes).toContain('no_movement');
  });
});

describe('reference model and quality control', () => {
  it('consistent demonstration → accepted, with phases, envelope and distributions', () => {
    const d = simulateDemonstration('raise_forward', 41);
    const m = d.model!;
    expect(m.quality.status).toBe('accepted');
    expect(m.quality.used).toBeGreaterThanOrEqual(4);
    expect(m.template.length).toBeGreaterThan(20);
    expect(m.envelopeSd.length).toBe(m.template.length);
    expect(m.phases.some((p) => p.kind === 'outbound')).toBe(true);
    expect(m.phases.some((p) => p.kind === 'return')).toBe(true);
    expect(m.dominant[0]).not.toBe('trunk');
    expect(m.elevationPeak.upper_r?.median).toBeGreaterThan(100);
    expect(m.variability.medianRel).toBeLessThan(0.1);
  });

  it('two repetitions → rejected (too few)', () => {
    const d = simulateDemonstration('elbow_curl', 42, { reps: 2 });
    expect(d.model?.quality.status).toBe('rejected');
    expect(d.model?.quality.issues.map((i) => i.code)).toContain('too_few_repetitions');
  });

  it('a demonstration mixing different movements is not accepted', () => {
    const rec = recordScript(
      [
        { movement: 'raise_forward', reps: 2, side: 'right', restBetween: 1 },
        { movement: 'raise_side', reps: 2, side: 'right', restBetween: 1 },
      ],
      43,
      { placements: prototypeKit('right'), leadIn: 3.5 },
    );
    const cal = calibrateFromFrames(rec.frames, 100)!;
    const fs: FeatureStream = extractFeatures(rec.frames, { rateHz: 100, calibration: cal.calibration });
    const seg = segmentDemonstration(fs, { fromIndex: Math.ceil(cal.end / 4) });
    const m = buildReference(fs, seg, null);
    expect(m?.quality.status).not.toBe('accepted');
  });

  it('a movement below the observable floor (~6° raise) yields no accepted reference', () => {
    const d = simulateDemonstration('raise_forward', 44, { style: { amplitude: 0.05, amplitudeSd: 0.01 } });
    expect(d.model === null || d.model.quality.status === 'rejected').toBe(true);
  });

  it('an 11° raise is small but observable: segmented, and the reference reports its true size', () => {
    const d = simulateDemonstration('raise_forward', 44, { style: { amplitude: 0.1, amplitudeSd: 0.01 } });
    expect(d.model?.elevationPeak.upper_r?.median).toBeGreaterThan(8);
    expect(d.model?.elevationPeak.upper_r?.median).toBeLessThan(15);
  });
});

describe('open-set recognition', () => {
  let lib: LibraryExercise[];
  beforeAll(() => {
    lib = simulatedLibrary();
  });

  it('every simulated demonstration is accepted and the similarity map flags the curl / hand-to-mouth pair', () => {
    expect(lib.every((e) => e.model.quality.status !== 'rejected')).toBe(true);
    const sim = similarityMatrix(lib);
    expect(sim.closePairs[0]).toMatchObject({ level: 'indistinguishable' });
    expect([sim.closePairs[0]!.a, sim.closePairs[0]!.b].sort()).toEqual(['elbow_curl', 'hand_to_mouth']);
  });

  it('held-out simulated children: ≥ 85 % right (incl. honest ambiguity), ≤ 6 % wrong exercise, ≥ 90 % unknown movements rejected', () => {
    const held = evaluateRecognizer(lib, labeledCandidates([301, 302, 303, 304, 305, 306]), DEFAULT_RECOGNIZER);
    expect(held.knownCorrect + held.knownAmbiguous).toBeGreaterThanOrEqual(0.85);
    expect(held.knownWrong).toBeLessThanOrEqual(0.06);
    expect(held.unknownReject).toBeGreaterThanOrEqual(0.9);
  });

  it('with three sensors missing from the kit an exercise is reported as unobservable, not guessed', () => {
    const cands = labeledCandidates([401], { placements: ['trunk'] });
    const r = recognize(cands[0]!.rows, cands[0]!.layout, cands[0]!.duration, lib);
    expect(r.status).toBe('insufficient');
    expect(r.reason).toBe('unobservable');
  });

  it('stabiliser: switches after two consistent recognitions, clears after two unknowns, ignores ambiguity', () => {
    const s = new RecognitionStabilizer();
    const rec = (status: Recognition['status'], id: string | null, margin = 0.2) =>
      ({ status, best: id ? { id } : null, margin }) as unknown as Recognition;
    expect(s.push(rec('recognized', 'a')).current).toBeNull();
    expect(s.push(rec('recognized', 'a')).current).toBe('a');
    expect(s.push(rec('ambiguous', 'b')).current).toBe('a');
    expect(s.push(rec('recognized', 'b', 0.6)).current).toBe('b');
    s.push(rec('unknown', null));
    expect(s.push(rec('unknown', null)).current).toBeNull();
  });

  it('taught movement list matches the benchmark', () => {
    expect(lib.map((e) => e.id)).toEqual([...TAUGHT]);
  });
});
