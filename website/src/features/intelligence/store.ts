// Movement-intelligence records in the app: load, validate, write (local only), and the selectors screens need.
//
// Write path: (1) a pure function builds the record, (2) `intelRecordProblem` checks its shape and
// `intelTransitionProblem` the allowed change, (3) it is written to IndexedDB ('intel' store, no outbox op — never
// synced), (4) only then the in-memory state changes. Records that fail the check on load stay in the database but are
// not shown (counted in `unreadable`).

import { create } from 'zustand';
import type { Workspace } from '../../data/models';
import { newId } from '../../lib/ids';
import { useAppStore } from '../../state/appStore';
import type { LibraryExercise } from '../../intelligence/recognition/recognizer';
import {
  INTEL_SCHEMA,
  intelRecordProblem,
  intelTransitionProblem,
  isIntelRecord,
  type AuditRecord,
  type ExerciseRecord,
  type IntelRecord,
  type IntelSessionRecord,
  type RecommendationRecord,
  type ReferenceRecord,
  type TwinRecord,
} from '../../intelligence/store/records';

interface IntelState {
  loaded: boolean;
  records: IntelRecord[];
  unreadable: number;
  error: string | null;
  load(): Promise<void>;
  /** Validate and write records (all or nothing). Returns false when refused or not written. */
  save(recs: readonly IntelRecord[]): Promise<boolean>;
  /** Demo workspace only: remove every demo intelligence record and the demonstrations' raw samples. */
  clearDemo(): Promise<void>;
}

const storage = () => useAppStore.getState().storage();

export const useIntelStore = create<IntelState>((set, get) => ({
  loaded: false,
  records: [],
  unreadable: 0,
  error: null,
  async load() {
    const s = storage();
    if (!s) return;
    try {
      const all = await s.getAllResearch('intel');
      const ok = all.filter(isIntelRecord);
      set({ records: ok, unreadable: all.length - ok.length, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: e instanceof Error ? e.message : String(e) });
    }
  },
  async save(recs) {
    const s = storage();
    if (!s || recs.length === 0) return false;
    for (const r of recs) {
      const p = intelRecordProblem(r);
      if (p) {
        set({ error: `invalid_record:${r.kind}:${p}` });
        return false;
      }
      const prev = get().records.find((x) => x.id === r.id);
      if (prev) {
        const t = intelTransitionProblem(prev, r);
        if (t) {
          set({ error: `refused:${r.kind}:${t}` });
          return false;
        }
      }
    }
    try {
      await s.putResearchBatch('intel', recs, []);
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
      return false;
    }
    const ids = new Set(recs.map((r) => r.id));
    set({ records: [...get().records.filter((r) => !ids.has(r.id)), ...recs], error: null });
    return true;
  },
  async clearDemo() {
    const s = storage();
    if (!s) return;
    const demo = get().records.filter((r) => r.workspace === 'demo');
    for (const d of demo) if (d.kind === 'demonstration') await s.removeRaw(d.id).catch(() => undefined);
    await s.removeResearch('intel', demo.map((r) => r.id));
    set({ records: get().records.filter((r) => r.workspace !== 'demo') });
  },
}));

export function base(workspace: Workspace, participantId: string, actor: string, prefix: string) {
  return { id: newId(prefix), schema: INTEL_SCHEMA, workspace, participantId, createdAt: new Date().toISOString(), createdBy: actor };
}

export function audit(workspace: Workspace, participantId: string, actor: string, action: AuditRecord['action'], target: string | null, detail = ''): AuditRecord {
  return { ...base(workspace, participantId, actor, 'ia'), kind: 'audit', action, target, detail };
}

export const ofKind = <K extends IntelRecord['kind']>(records: readonly IntelRecord[], kind: K, ws: Workspace, pid?: string) =>
  records.filter((r): r is Extract<IntelRecord, { kind: K }> => r.kind === kind && r.workspace === ws && (pid === undefined || r.participantId === pid));

export function exercisesOf(records: readonly IntelRecord[], ws: Workspace, pid: string): ExerciseRecord[] {
  return ofKind(records, 'exercise', ws, pid)
    .filter((e) => !e.archived)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function referenceOf(records: readonly IntelRecord[], e: ExerciseRecord): ReferenceRecord | null {
  return (e.referenceId && (records.find((r) => r.id === e.referenceId && r.kind === 'reference') as ReferenceRecord | undefined)) || null;
}

/** Exercises usable for recognition: a reference that is not rejected (provisional ones only when accepted by a clinician). */
export function libraryOf(records: readonly IntelRecord[], ws: Workspace, pid: string): { lib: LibraryExercise[]; refs: Map<string, ReferenceRecord>; exercises: ExerciseRecord[] } {
  const exercises = exercisesOf(records, ws, pid);
  const refs = new Map<string, ReferenceRecord>();
  const lib: LibraryExercise[] = [];
  for (const e of exercises) {
    const ref = referenceOf(records, e);
    if (!ref) continue;
    const st = ref.model.quality.status;
    if (st === 'rejected' || (st === 'provisional' && !ref.acceptedAt)) continue;
    refs.set(e.id, ref);
    lib.push({ id: e.id, name: e.name, model: ref.model });
  }
  return { lib, refs, exercises };
}

export const sessionsOf = (records: readonly IntelRecord[], ws: Workspace, pid: string): IntelSessionRecord[] => ofKind(records, 'isession', ws, pid).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
export const twinsOf = (records: readonly IntelRecord[], ws: Workspace, pid: string): TwinRecord[] => ofKind(records, 'twin', ws, pid).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
export const recsOf = (records: readonly IntelRecord[], ws: Workspace, pid: string): RecommendationRecord[] => ofKind(records, 'recommendation', ws, pid).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
