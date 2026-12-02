// Persisted records of the movement-intelligence layer (IndexedDB store 'intel', schema v5).
//
// Separation of concerns, one record kind each:
//   exercise        a learned exercise in the clinic's library: identity, side, structured description, clinician
//                   limits, current reference, game mapping. Individualised: tied to the participant it was taught for.
//   demonstration   one demonstration recording: calibration, segmentation outcome, sensor health. Raw samples live in
//                   the existing chunked raw store under the demonstration id (never inside this record).
//   reference       an immutable reference model version built from a demonstration (versioned; the exercise points to
//                   the current one, older versions stay for provenance).
//   isession        one intelligence session: recognised repetitions with their analyses, unknown movements, coach
//                   decisions, feedback, health — and the algorithm + reference versions that produced them.
//   twin            an immutable snapshot of the longitudinal movement twin (never overwritten).
//   recommendation  a suggestion for the clinician and its decision (accepted / dismissed), with evidence.
//   audit           who did what, when (teach, accept reference, start session, decide recommendation, delete).
//
// LOCAL ONLY. These records are written without an outbox op and never leave the device: raw and derived movement data
// of children are not uploaded anywhere by default. (Team sync of derived summaries would need its own privacy review.)
// Every record is checked by `intelRecordProblem` at the boundary (on write and on load); unreadable records are kept in
// the database but not shown.

import type { Workspace } from '../../data/models';
import type { Placement, Side } from '../../devices/types';
import type { CalibrationResult } from '../../core/pipeline';
import type { CoachDecision, FeedbackEvent, ChallengeLimits, FatigueAssessment } from '../coach/coach';
import type { RepEntry, UnknownEntry } from '../engine/engine';
import type { ReferenceModel } from '../reference/build';
import type { DemoMethod, SegmentationNote } from '../segmentation/demo';
import type { HealthReport } from '../signal/health';
import type { ChannelLayout } from '../signal/features';
import type { ExerciseDescription } from '../reference/describe';
import type { GameSpec } from '../games/spec';
import type { TwinSnapshot } from '../twin/twin';
import type { Recommendation } from '../planning/recommend';

export const INTEL_SCHEMA = 1;

interface Base {
  id: string;
  schema: number;
  workspace: Workspace;
  participantId: string;
  createdAt: string;
  createdBy: string;
}

export interface ExerciseRecord extends Base {
  kind: 'exercise';
  name: string;
  side: Side;
  /** Current reference version id (null until a reference is accepted). */
  referenceId: string | null;
  description: ExerciseDescription | null;
  limits: ChallengeLimits;
  game: GameSpec | null;
  /** Clinician's own note on the exercise. */
  note: string;
  archived: boolean;
}

export interface DemonstrationRecord extends Base {
  kind: 'demonstration';
  exerciseId: string;
  rateHz: number;
  placements: Placement[];
  simulated: boolean;
  calibration: CalibrationResult;
  segmentation: { method: DemoMethod | null; confidence: number; notes: SegmentationNote[]; reps: { tStart: number; tEnd: number; excursion: number; excluded: string | null }[] };
  health: HealthReport | null;
  /** Number of raw frames stored under this id in the raw store. */
  frames: number;
}

export interface ReferenceRecord extends Base {
  kind: 'reference';
  exerciseId: string;
  demonstrationId: string;
  /** 1, 2, … per exercise. */
  version: number;
  model: ReferenceModel;
  /** Clinician decision on a provisional reference: accepted with its warnings, or not. */
  acceptedBy: string | null;
  acceptedAt: string | null;
}

export interface IntelSessionRecord extends Base {
  kind: 'isession';
  startedAt: string;
  duration: number;
  simulated: boolean;
  engineVersion: string;
  /** Exercises in the library during the session, with the reference version used. */
  library: { exerciseId: string; referenceId: string; referenceVersion: string }[];
  layout: ChannelLayout | null;
  reps: RepEntry[];
  unknowns: UnknownEntry[];
  transitions: { tStart: number; tEnd: number; change: number }[];
  decisions: CoachDecision[];
  feedback: FeedbackEvent[];
  coach: { exerciseId: string; target: number; counted: number; successes: number; fatigue: FatigueAssessment }[];
  health: HealthReport | null;
  /** Clinician note and annotations on the timeline. */
  note: string;
  annotations: { t: number; text: string; author: string }[];
}

export interface TwinRecord extends Base {
  kind: 'twin';
  snapshot: TwinSnapshot;
}

export interface RecommendationRecord extends Base {
  kind: 'recommendation';
  rec: Recommendation;
  status: 'suggested' | 'accepted' | 'dismissed';
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string;
}

export interface AuditRecord extends Base {
  kind: 'audit';
  action: 'teach_exercise' | 'accept_reference' | 'start_session' | 'save_session' | 'decide_recommendation' | 'archive_exercise' | 'update_limits' | 'export_dataset' | 'assistant_query';
  target: string | null;
  detail: string;
}

export type IntelRecord = ExerciseRecord | DemonstrationRecord | ReferenceRecord | IntelSessionRecord | TwinRecord | RecommendationRecord | AuditRecord;
export type IntelKind = IntelRecord['kind'];

const KINDS: readonly IntelKind[] = ['exercise', 'demonstration', 'reference', 'isession', 'twin', 'recommendation', 'audit'];

const str = (v: unknown) => typeof v === 'string' && v.length > 0;
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
const arr = (v: unknown) => Array.isArray(v);

/** Structural check at the persistence boundary. Returns null when the record is valid, otherwise the first problem. */
export function intelRecordProblem(x: unknown): string | null {
  if (!x || typeof x !== 'object') return 'not_object';
  const r = x as Record<string, unknown>;
  if (!str(r.id)) return 'id';
  if (!KINDS.includes(r.kind as IntelKind)) return 'kind';
  if (r.workspace !== 'demo' && r.workspace !== 'clinic') return 'workspace';
  if (!str(r.participantId)) return 'participantId';
  if (!str(r.createdAt) || Number.isNaN(Date.parse(r.createdAt as string))) return 'createdAt';
  if (typeof r.createdBy !== 'string') return 'createdBy';
  if (!num(r.schema)) return 'schema';
  switch (r.kind as IntelKind) {
    case 'exercise': {
      if (!str(r.name)) return 'name';
      if (r.side !== 'left' && r.side !== 'right') return 'side';
      const l = r.limits as Record<string, unknown> | undefined;
      if (!l || !num(l.min) || !num(l.max) || !num(l.step) || !num(l.start)) return 'limits';
      if ((l.min as number) <= 0 || (l.max as number) > 1.5 || (l.min as number) > (l.max as number) || (l.step as number) <= 0) return 'limits_range';
      if ((l.start as number) < (l.min as number) || (l.start as number) > (l.max as number)) return 'limits_start';
      return null;
    }
    case 'demonstration':
      if (!str(r.exerciseId)) return 'exerciseId';
      if (!num(r.rateHz) || !arr(r.placements)) return 'stream';
      if (!r.calibration || typeof r.calibration !== 'object') return 'calibration';
      return null;
    case 'reference': {
      if (!str(r.exerciseId) || !str(r.demonstrationId) || !num(r.version)) return 'reference_ids';
      const m = r.model as Record<string, unknown> | undefined;
      if (!m || !arr(m.template) || !arr(m.shapeChannels) || !m.quality) return 'model';
      if ((m.template as unknown[]).length < 3) return 'template_length';
      return null;
    }
    case 'isession':
      if (!str(r.startedAt) || !num(r.duration) || !str(r.engineVersion)) return 'session_meta';
      if (!arr(r.reps) || !arr(r.unknowns) || !arr(r.decisions) || !arr(r.feedback)) return 'session_lists';
      return null;
    case 'twin':
      if (!r.snapshot || typeof r.snapshot !== 'object' || !arr((r.snapshot as Record<string, unknown>).exercises)) return 'snapshot';
      return null;
    case 'recommendation':
      if (!r.rec || typeof r.rec !== 'object') return 'rec';
      if (!['suggested', 'accepted', 'dismissed'].includes(r.status as string)) return 'status';
      return null;
    case 'audit':
      if (!str(r.action)) return 'action';
      return null;
  }
}

export function isIntelRecord(x: unknown): x is IntelRecord {
  return intelRecordProblem(x) === null;
}

/**
 * Immutability rules: references, sessions' measured content, twin snapshots and audit entries are insert-only.
 * Allowed updates: exercise (name, note, limits, game, referenceId, archived, description), reference (acceptance),
 * session (note, annotations), recommendation (decision, once).
 */
export function intelTransitionProblem(prev: IntelRecord, next: IntelRecord): string | null {
  if (prev.kind !== next.kind || prev.id !== next.id) return 'identity';
  if (prev.participantId !== next.participantId || prev.workspace !== next.workspace || prev.createdAt !== next.createdAt) return 'ownership';
  switch (prev.kind) {
    case 'twin':
    case 'audit':
    case 'demonstration':
      return 'immutable';
    case 'reference': {
      const n = next as ReferenceRecord;
      if (JSON.stringify(prev.model) !== JSON.stringify(n.model) || prev.version !== n.version) return 'immutable_model';
      if (prev.acceptedAt && prev.acceptedAt !== n.acceptedAt) return 'already_accepted';
      return null;
    }
    case 'isession': {
      const n = next as IntelSessionRecord;
      if (JSON.stringify(prev.reps) !== JSON.stringify(n.reps) || JSON.stringify(prev.decisions) !== JSON.stringify(n.decisions)) return 'immutable_measurements';
      return null;
    }
    case 'recommendation':
      if (prev.status !== 'suggested') return 'already_decided';
      return null;
    case 'exercise':
      return null;
  }
}
