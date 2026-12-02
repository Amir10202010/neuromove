// AI-assisted clinical planning — SUGGESTIONS for the clinician, inside clinician-defined limits. Never a prescription,
// never applied automatically, never produced by a language model.
//
// A transparent rule system over the twin (observed facts + estimates) and the latest sessions. Each rule states its
// evidence, how confident it is (by how much data supports it), what it cannot tell, and which alternative was
// considered and why it was not preferred. When the data cannot support any suggestion, the engine says exactly that.
//
// Rules (exercise level unless noted):
//   check_sensors        last session's median signal quality < 0.8 → check placement before trusting new numbers
//   raise_start_target   success rate > 0.85 in each of the last 2 usable sessions, no possible-fatigue, quality ≥ 0.8,
//                        start target < clinician max → raise the starting target by one step
//   lower_start_target   success rate < 0.5 in each of the last 2 usable sessions → lower the starting target by one step
//   shorter_sets         possible-fatigue trend in ≥ 2 of the last 3 sessions → fewer repetitions per set / longer rests
//   rerecord_reference   amplitude ratio > 1.15 in each of the last 2 sessions (the child exceeds the demonstration) or
//                        the reference is provisional → record a new demonstration
//   clarify_exercises    ≥ 30 % of the exercise's repetitions ambiguous over the last 2 sessions → the library holds
//                        exercises the sensors cannot tell apart
//   insufficient_evidence (participant level) fewer than 2 usable sessions of any exercise

import type { ChallengeLimits } from '../coach/coach';
import type { TwinExercise, TwinSnapshot } from '../twin/twin';
import { INTELLIGENCE_VERSIONS } from '../version';

export type RecommendationKind = 'check_sensors' | 'raise_start_target' | 'lower_start_target' | 'shorter_sets' | 'rerecord_reference' | 'clarify_exercises' | 'insufficient_evidence';

export interface Evidence {
  label: string;
  value: string | number;
  /** Session id, exercise id or twin field the value comes from. */
  ref: string;
}

export interface Recommendation {
  version: string;
  kind: RecommendationKind;
  exerciseId: string | null;
  /** Machine-readable change, e.g. { from: 0.7, to: 0.75 }. */
  change: Record<string, number | string> | null;
  evidence: Evidence[];
  confidence: 'low' | 'moderate' | 'high';
  limitations: string[];
  alternatives: { kind: RecommendationKind | 'no_change'; whyNot: string }[];
}

export interface PlanningInput {
  twin: TwinSnapshot;
  limits: ReadonlyMap<string, ChallengeLimits>;
  provisional: ReadonlySet<string>;
}

const conf = (n: number): Recommendation['confidence'] => (n >= 4 ? 'high' : n >= 2 ? 'moderate' : 'low');

export function recommend(input: PlanningInput): Recommendation[] {
  const out: Recommendation[] = [];
  const base = { version: INTELLIGENCE_VERSIONS.planning };
  const usableAny = input.twin.exercises.some((e) => e.reliability.usableSessions >= 2);
  if (!usableAny) {
    out.push({
      ...base,
      kind: 'insufficient_evidence',
      exerciseId: null,
      change: null,
      evidence: input.twin.exercises.map((e) => ({ label: 'usable_sessions', value: e.reliability.usableSessions, ref: e.exerciseId })),
      confidence: 'low',
      limitations: ['needs_two_sessions'],
      alternatives: [],
    });
    return out;
  }
  for (const e of input.twin.exercises) out.push(...forExercise(e, input));
  return out;
}

function forExercise(e: TwinExercise, input: PlanningInput): Recommendation[] {
  const out: Recommendation[] = [];
  const base = { version: INTELLIGENCE_VERSIONS.planning, exerciseId: e.exerciseId };
  const obs = e.observed;
  const last = obs.at(-1);
  if (!last) return out;
  const usable = obs.filter((o) => o.signalQuality >= 0.6 && o.counted > 0);
  const last2 = usable.slice(-2);
  const last3 = obs.slice(-3);
  const l = input.limits.get(e.exerciseId);
  const simNote = obs.some((o) => o.simulated) ? ['includes_simulated_sessions'] : [];

  if (last.signalQuality < 0.8)
    out.push({
      ...base,
      kind: 'check_sensors',
      change: null,
      evidence: [{ label: 'signal_quality', value: round2(last.signalQuality), ref: last.sessionId }],
      confidence: 'high',
      limitations: ['quality_is_device_level', ...simNote],
      alternatives: [{ kind: 'no_change', whyNot: 'measurements_from_poor_signal_would_mislead' }],
    });

  const fatigueSessions = last3.filter((o) => o.fatigue === 'possible_fatigue');
  if (fatigueSessions.length >= 2)
    out.push({
      ...base,
      kind: 'shorter_sets',
      change: null,
      evidence: fatigueSessions.map((o) => ({ label: 'possible_fatigue', value: o.date.slice(0, 10), ref: o.sessionId })),
      confidence: conf(fatigueSessions.length),
      limitations: ['fatigue_trend_not_diagnosis', ...simNote],
      alternatives: [{ kind: 'lower_start_target', whyNot: 'trend_is_within_session_so_volume_first' }],
    });

  if (last2.length === 2 && l) {
    const high = last2.every((o) => o.successRate > 0.85);
    const low = last2.every((o) => o.successRate < 0.5);
    const tired = last2.some((o) => o.fatigue === 'possible_fatigue');
    const good = last2.every((o) => o.signalQuality >= 0.8);
    if (high && !tired && good && l.start < l.max)
      out.push({
        ...base,
        kind: 'raise_start_target',
        change: { from: l.start, to: Math.min(l.max, round2(l.start + l.step)) },
        evidence: last2.map((o) => ({ label: 'success_rate', value: round2(o.successRate), ref: o.sessionId })),
        confidence: conf(usable.length),
        limitations: ['success_is_relative_to_reference', 'not_a_measure_of_function', ...simNote],
        alternatives: [{ kind: 'no_change', whyNot: 'success_above_zone_in_consecutive_sessions' }],
      });
    else if (high && tired)
      out.push({
        ...base,
        kind: 'shorter_sets',
        change: null,
        evidence: last2.map((o) => ({ label: 'fatigue', value: o.fatigue, ref: o.sessionId })),
        confidence: 'low',
        limitations: ['fatigue_trend_not_diagnosis', ...simNote],
        alternatives: [{ kind: 'raise_start_target', whyNot: 'possible_fatigue_present' }],
      });
    if (low && l.start > l.min)
      out.push({
        ...base,
        kind: 'lower_start_target',
        change: { from: l.start, to: Math.max(l.min, round2(l.start - l.step)) },
        evidence: last2.map((o) => ({ label: 'success_rate', value: round2(o.successRate), ref: o.sessionId })),
        confidence: conf(usable.length),
        limitations: ['low_success_may_reflect_day_variation', ...simNote],
        alternatives: [{ kind: 'rerecord_reference', whyNot: 'reference_may_still_fit_shape' }],
      });
    if (last2.every((o) => o.amplitudeRatio > 1.15) || input.provisional.has(e.exerciseId))
      out.push({
        ...base,
        kind: 'rerecord_reference',
        change: null,
        evidence: [
          ...last2.map((o) => ({ label: 'amplitude_ratio', value: round2(o.amplitudeRatio), ref: o.sessionId })),
          ...(input.provisional.has(e.exerciseId) ? [{ label: 'reference_status', value: 'provisional', ref: e.exerciseId }] : []),
        ],
        confidence: input.provisional.has(e.exerciseId) ? 'moderate' : conf(usable.length),
        limitations: ['new_reference_resets_comparability', ...simNote],
        alternatives: [{ kind: 'raise_start_target', whyNot: 'target_is_capped_by_reference_size' }],
      });
    const amb = last2.reduce((s, o) => s + o.ambiguous, 0);
    const reps = last2.reduce((s, o) => s + o.reps, 0);
    if (reps > 0 && amb / reps >= 0.3)
      out.push({
        ...base,
        kind: 'clarify_exercises',
        change: null,
        evidence: [{ label: 'ambiguous_share', value: round2(amb / reps), ref: e.exerciseId }],
        confidence: conf(reps >= 10 ? 4 : 2),
        limitations: ['sensors_cannot_separate_similar_patterns'],
        alternatives: [{ kind: 'no_change', whyNot: 'ambiguous_repetitions_get_no_corrections' }],
      });
  }
  return out;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
