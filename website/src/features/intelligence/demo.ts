// Demo builder: for one demo child, teach four exercises from SIMULATED demonstrations and run a simulated six-session
// course through the real engine, then build the twin and the recommendations. Every record is flagged simulated or
// lives in the demo workspace; nothing is invented outside the algorithms.

import type { Locale, Patient } from '../../data/models';
import { newId } from '../../lib/ids';
import { useAppStore } from '../../state/appStore';
import { simulateDemonstration } from '../../intelligence/sim/benchmark';
import { simulateCourse } from '../../intelligence/sim/course';
import { describeExercise } from '../../intelligence/reference/describe';
import { generateGameSpec } from '../../intelligence/games/spec';
import { DEFAULT_COACH } from '../../intelligence/coach/coach';
import { buildTwin } from '../../intelligence/twin/twin';
import { recommend } from '../../intelligence/planning/recommend';
import type { LibraryExercise } from '../../intelligence/recognition/recognizer';
import { type DemonstrationRecord, type ExerciseRecord, type IntelRecord, type RecommendationRecord, type ReferenceRecord, type TwinRecord } from '../../intelligence/store/records';
import { audit, base, useIntelStore } from './store';

export const DEMO_MOVEMENTS: { movement: string; name: Record<Locale, string> }[] = [
  { movement: 'raise_forward', name: { en: 'Arm raise forward', ru: 'Подъём руки вперёд', kk: 'Қолды алға көтеру' } },
  { movement: 'raise_side', name: { en: 'Arm raise to the side', ru: 'Подъём руки в сторону', kk: 'Қолды бүйірге көтеру' } },
  { movement: 'forearm_turn', name: { en: 'Palm up and down', ru: 'Ладонь вверх и вниз', kk: 'Алақан жоғары-төмен' } },
  { movement: 'reach_forward', name: { en: 'Reach forward', ru: 'Тянуться вперёд', kk: 'Алға созылу' } },
];

const pause = () => new Promise((r) => setTimeout(r, 0));

export async function buildDemoIntelligence(patient: Patient, locale: Locale, actor: string, onStep: (k: number, n: number) => void): Promise<boolean> {
  const ws = patient.workspace;
  const pid = patient.id;
  const side = patient.affectedSide === 'left' ? 'left' : 'right';
  const storage = useAppStore.getState().storage();
  const records: IntelRecord[] = [];
  const lib: LibraryExercise[] = [];
  const movementOf = new Map<string, string>();
  const refOf = new Map<string, string>();
  const n = DEMO_MOVEMENTS.length + 2;
  for (const [i, m] of DEMO_MOVEMENTS.entries()) {
    onStep(i, n);
    await pause();
    const d = simulateDemonstration(m.movement, 500 + i, { mountSeed: 41, side: 'right' });
    if (!d.model) continue;
    const exId = newId('ix');
    const demoId = newId('id');
    const refId = newId('ir');
    const limits = { ...DEFAULT_COACH.limits };
    const desc = describeExercise(d.model, side);
    const exercise: ExerciseRecord = {
      ...base(ws, pid, actor, 'ix'),
      id: exId,
      kind: 'exercise',
      name: m.name[locale],
      side,
      referenceId: refId,
      description: desc,
      limits,
      game: generateGameSpec(exId, d.model, desc, limits),
      note: '',
      archived: false,
    };
    const demo: DemonstrationRecord = {
      ...base(ws, pid, actor, 'id'),
      id: demoId,
      kind: 'demonstration',
      exerciseId: exId,
      rateHz: d.recording.rateHz,
      placements: d.features.layout.placements,
      simulated: true,
      calibration: d.calibration,
      segmentation: { method: d.segmentation.method, confidence: d.segmentation.confidence, notes: d.segmentation.notes, reps: d.segmentation.reps.map((r) => ({ tStart: r.tStart, tEnd: r.tEnd, excursion: r.excursion, excluded: r.excluded })) },
      health: d.health,
      frames: d.recording.frames.length,
    };
    const ref: ReferenceRecord = { ...base(ws, pid, actor, 'ir'), id: refId, kind: 'reference', exerciseId: exId, demonstrationId: demoId, version: 1, model: d.model, acceptedBy: actor, acceptedAt: new Date().toISOString() };
    records.push(exercise, demo, ref, audit(ws, pid, actor, 'teach_exercise', exId, 'simulated demonstration'));
    if (storage) await storage.putRaw(demoId, d.recording.frames).catch(() => undefined);
    lib.push({ id: exId, name: exercise.name, model: d.model });
    movementOf.set(exId, m.movement);
    refOf.set(exId, refId);
  }
  onStep(DEMO_MOVEMENTS.length, n);
  await pause();
  const start = new Date(Date.now() - 18 * 86_400_000);
  const sessions = simulateCourse(lib, {
    participantId: pid,
    workspace: ws,
    sessions: 6,
    from: 0.62,
    to: 0.93,
    repsPerExercise: 9,
    start,
    daysBetween: 3,
    seed: 77,
    tiredDay: 4,
    movementOf: (id) => movementOf.get(id) ?? id,
    referenceIdOf: (id) => refOf.get(id) ?? '',
    idPrefix: newId('is'),
  }).map((s) => ({ ...s, createdBy: actor }));
  records.push(...sessions);
  onStep(DEMO_MOVEMENTS.length + 1, n);
  await pause();
  const snapshot = buildTwin(pid, sessions);
  const twin: TwinRecord = { ...base(ws, pid, actor, 'it'), kind: 'twin', snapshot };
  const recs = recommend({ twin: snapshot, limits: new Map(lib.map((e) => [e.id, { ...DEFAULT_COACH.limits }])), provisional: new Set() });
  const recRecords: RecommendationRecord[] = recs.map((rec) => ({ ...base(ws, pid, actor, 'ic'), kind: 'recommendation', rec, status: 'suggested', decidedBy: null, decidedAt: null, decisionNote: '' }));
  records.push(twin, ...recRecords);
  return useIntelStore.getState().save(records);
}
