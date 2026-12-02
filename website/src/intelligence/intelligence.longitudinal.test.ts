// Longitudinal layers, planning, assistant, games, descriptions, discovery, export and record validation.

import { beforeAll, describe, expect, it } from 'vitest';
import { simulatedLibrary } from './sim/benchmark';
import { simulateCourse } from './sim/course';
import { buildTwin, diffSnapshots, predict } from './twin/twin';
import { recommend } from './planning/recommend';
import { answerQuestion, checkRephrase, detectIntent, evidencePacket, renderFact } from './assistant/assistant';
import { describeExercise, childExplanation } from './reference/describe';
import { gameProgress, gameReducer, generateGameSpec, initialGame } from './games/spec';
import { discoverPatterns } from './discovery/signatures';
import { exportDataset } from './store/export';
import { intelRecordProblem, intelTransitionProblem, INTEL_SCHEMA, type IntelSessionRecord, type RecommendationRecord } from './store/records';
import { DEFAULT_COACH, type ChallengeLimits } from './coach/coach';
import type { LibraryExercise } from './recognition/recognizer';
import type { ConsentRecord } from '../rehab/model';
import { MovementIntelligenceEngine } from './engine/engine';
import { prototypeKit, recordScript } from './sim/choreography';

let lib: LibraryExercise[];
let course: IntelSessionRecord[];
beforeAll(() => {
  lib = simulatedLibrary().filter((e) => ['raise_forward', 'raise_side', 'forearm_turn'].includes(e.id));
  course = simulateCourse(lib, { participantId: 'p1', workspace: 'demo', sessions: 6, from: 0.62, to: 0.95, repsPerExercise: 5, start: new Date('2026-10-01'), daysBetween: 3, seed: 5 });
}, 120_000);

describe('movement twin', () => {
  it('observes every session, estimates an upward amplitude trend with a CI above 0, and keeps provenance', () => {
    const twin = buildTwin('p1', course, '2026-11-01T00:00:00Z');
    expect(twin.basedOn).toHaveLength(6);
    const e = twin.exercises.find((x) => x.exerciseId === 'raise_forward')!;
    expect(e.observed).toHaveLength(6);
    expect(e.estimates.amplitude.status).toBe('available');
    expect(e.estimates.amplitude.lo).toBeGreaterThan(0);
    expect(e.reliability.simulatedSessions).toBe(6);
    expect(['validated', 'naive_better']).toContain(e.prediction.status);
    expect(e.prediction.validation?.n).toBeGreaterThanOrEqual(2);
  });

  it('refuses trends and forecasts with too few sessions', () => {
    const twin = buildTwin('p1', course.slice(0, 2));
    for (const e of twin.exercises) {
      expect(e.estimates.amplitude.status).toBe('insufficient_data');
      expect(e.prediction.status).toBe('insufficient_data');
    }
    expect(predict([0.6, 0.7, 0.8, 0.85]).status).toBe('unvalidated');
  });

  it('a level shift (no linear trend): the naive forecast wins and the twin says so', () => {
    const p = predict([0.5, 0.5, 0.51, 0.5, 0.8, 0.8, 0.81, 0.8]);
    expect(p.status).toBe('naive_better');
    expect(p.value).toBeCloseTo(0.8, 6);
  });

  it('explains what changed between snapshots', () => {
    const a = buildTwin('p1', course.slice(0, 3));
    const b = buildTwin('p1', course);
    const ch = diffSnapshots(a, b);
    expect(ch.find((c) => c.kind === 'new_sessions')).toMatchObject({ sessions: course.slice(3).map((s) => s.id) });
  });
});

describe('planning', () => {
  it('fewer than 2 usable sessions → an explicit insufficient-evidence result only', () => {
    const recs = recommend({ twin: buildTwin('p1', course.slice(0, 1)), limits: new Map(), provisional: new Set() });
    expect(recs).toHaveLength(1);
    expect(recs[0]?.kind).toBe('insufficient_evidence');
  });

  it('consistent high success suggests a higher START target within the clinician limit, with evidence and alternatives', () => {
    const limits = new Map<string, ChallengeLimits>(lib.map((e) => [e.id, { ...DEFAULT_COACH.limits, start: 0.6 }]));
    const recs = recommend({ twin: buildTwin('p1', course), limits, provisional: new Set() });
    const raise = recs.filter((r) => r.kind === 'raise_start_target');
    expect(raise.length).toBeGreaterThanOrEqual(1);
    for (const r of raise) {
      expect(r.change?.to).toBeLessThanOrEqual(DEFAULT_COACH.limits.max);
      expect(r.evidence.length).toBeGreaterThanOrEqual(2);
      expect(r.alternatives.length).toBeGreaterThanOrEqual(1);
      expect(r.limitations).toContain('includes_simulated_sessions');
    }
  });
});

describe('clinician assistant', () => {
  const ctx = () => ({ participantId: 'p1', sessions: course, twin: buildTwin('p1', course), recommendations: [] as RecommendationRecord[], exerciseName: (id: string) => id });

  it('detects intents in English, Russian and Kazakh', () => {
    expect(detectIntent('How has this patient’s movement changed?')).toBe('change_over_time');
    expect(detectIntent('Что было на последнем сеансе?')).toBe('last_session');
    expect(detectIntent('Почему тренер снизил цель?')).toBe('coach_reasons');
    expect(detectIntent('Соңғы өлшемдер сенімді ме?')).toBe('reliability');
    expect(detectIntent('tell me a joke')).toBeNull();
  });

  it('answers only from recorded data, with source references for every fact', () => {
    const a = answerQuestion('How has the movement changed over time?', ctx());
    expect(a.status).toBe('answered');
    for (const f of a.facts) expect(f.refs.length).toBeGreaterThan(0);
    expect(a.cannotConclude).toContain('forecast_not_recovery');
    expect(a.cannotConclude).toContain('includes_simulated_sessions');
    const text = a.facts.map((f) => renderFact(f, 'ru')).join(' ');
    expect(text).toMatch(/raise_forward/);
  });

  it('never leaks another participant’s data and says when it cannot answer', () => {
    // A twin of p1 handed to a p2 context is refused outright
    expect(answerQuestion('What happened in the last session?', { ...ctx(), participantId: 'p2' }).status).toBe('not_authorised');
    // p1's sessions are filtered out of a p2 context: nothing to answer from
    const a = answerQuestion('What happened in the last session?', { ...ctx(), participantId: 'p2', twin: null });
    expect(a.status).toBe('insufficient_data');
    expect(a.facts.flatMap((f) => f.refs)).toEqual([]);
    expect(answerQuestion('xyz', ctx()).status).toBe('not_understood');
  });

  it('an external rephrasing that introduces a number not in the evidence is rejected', () => {
    const a = answerQuestion('What happened in the last session?', ctx());
    const packet = evidencePacket(a, 'en');
    expect(checkRephrase(packet.facts.join(' '), packet)).toBe(true);
    expect(checkRephrase('The child improved by 37 % this week.', packet)).toBe(false);
  });
});

describe('exercise understanding and games', () => {
  it('description and child explanations come from the model (forward raise vs palm turn)', () => {
    const raise = lib.find((e) => e.id === 'raise_forward')!;
    const turn = lib.find((e) => e.id === 'forearm_turn')!;
    const dr = describeExercise(raise.model, 'right');
    expect(dr.segments.find((s) => s.role === 'primary')?.placement).toMatch(/upper_r|fore_r/);
    expect(dr.segments.find((s) => s.placement === 'upper_r')?.direction).toBe('forward');
    expect(dr.limitations).toContain('heading_unobservable');
    expect(childExplanation(dr, 'en')).toMatch(/Lift your right arm forward/);
    expect(childExplanation(dr, 'ru')).toMatch(/Подними правую руку вперёд/);
    expect(childExplanation(dr, 'kk')).toMatch(/Оң қолыңды алға көтер/);
    const dt = describeExercise(turn.model, 'right');
    expect(dt.segments.find((s) => s.placement === 'fore_r')!.axialRotation).toBeGreaterThan(60);
    expect(childExplanation(dt, 'en')).toMatch(/turn your palm/i);
  });

  it('game mapping: mechanic from structure, goal line never beyond the clinician maximum, rewards only from validated reps', () => {
    const raise = lib.find((e) => e.id === 'raise_forward')!;
    const spec = generateGameSpec(raise.id, raise.model, describeExercise(raise.model, 'right'), { min: 0.5, max: 0.8, step: 0.05, start: 0.9 });
    expect(spec.target).toBeLessThanOrEqual(0.8);
    expect(['balloon', 'lantern', 'garden']).toContain(spec.mechanic);
    expect(gameProgress(spec, spec.excursion * 2, 1.5)).toBe(1);
    let s = initialGame(spec);
    s = gameReducer(s, { kind: 'progress', value: 1, dt: 1, t: 1 });
    expect(s.rewards).toBe(0);
    s = gameReducer(s, { kind: 'repetition', success: false, counted: true, t: 2 });
    expect(s.rewards).toBe(0);
    s = gameReducer(s, { kind: 'repetition', success: true, counted: false, t: 3 });
    expect(s.rewards).toBe(0);
    s = gameReducer(s, { kind: 'repetition', success: true, counted: true, t: 4 });
    expect(s.rewards).toBe(1);
  });
});

describe('signature discovery', () => {
  it('recurring unknown movements form patterns for review; different untaught movements are not merged', () => {
    const sessions = simulateCourse(lib, { participantId: 'p9', workspace: 'demo', sessions: 1, from: 0.9, to: 0.9, repsPerExercise: 1, start: new Date('2026-10-01'), daysBetween: 1, seed: 8 });
    void sessions;
    const rec = recordScript(
      [
        { movement: 'wave', reps: 4, side: 'right', restBetween: 1.3 },
        { movement: 'raise_forward', reps: 2, side: 'right', restBetween: 1 },
        { movement: 'scratch_head', reps: 4, side: 'right', restBetween: 1.3 },
      ],
      61,
      { placements: prototypeKit('right'), mountSeed: 62 },
    );
    const engine = new MovementIntelligenceEngine({ rateHz: 100, expectedPlacements: prototypeKit('right'), library: lib });
    for (let i = 0; i < rec.frames.length; i += 20) engine.push(rec.frames.slice(i, i + 20));
    const unknowns = engine.result().unknowns;
    const members = unknowns.map((u) => ({ sessionId: 's', tStart: u.tStart, tEnd: u.tEnd, rows: u.rows }));
    const channels = engine.result().layout!.channels.filter((c) => c.endsWith('.ant') || c.endsWith('.lat') || c.endsWith('.flex'));
    const patterns = discoverPatterns(members, channels);
    expect(patterns.length).toBe(2);
    for (const p of patterns) {
      const kinds = new Set(p.members.map((m) => rec.truth.find((t) => Math.min(t.end, m.tEnd) - Math.max(t.start, m.tStart) > 0.5)?.movement));
      expect(kinds.size).toBe(1);
      expect(p.members.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('records and export', () => {
  it('validates records at the boundary and enforces immutability', () => {
    const s = course[0]!;
    expect(intelRecordProblem(s)).toBeNull();
    expect(intelRecordProblem({ ...s, participantId: '' })).toBe('participantId');
    expect(intelRecordProblem({ id: 'x', kind: 'exercise', schema: INTEL_SCHEMA, workspace: 'clinic', participantId: 'p', createdAt: '2026-01-01T00:00:00Z', createdBy: 'a', name: 'n', side: 'right', limits: { min: 0.9, max: 0.5, step: 0.05, start: 0.7 } })).toBe('limits_range');
    expect(intelTransitionProblem(s, { ...s, note: 'ok' })).toBeNull();
    expect(intelTransitionProblem(s, { ...s, reps: [] })).toBe('immutable_measurements');
  });

  it('exports consented participants only, pseudonymised, without dates', () => {
    const consent = (pid: string, over: Partial<ConsentRecord>): ConsentRecord =>
      ({ id: `c_${pid}`, kind: 'consent', workspace: 'demo', participantId: pid, createdAt: '2026-09-01T00:00:00Z', createdBy: 'x', createdByRole: 'admin', studyId: 's', pseudonym: `NM1-00${pid.slice(1)}`, guardianPermission: { obtained: true, date: '2026-09-01', formVersion: '1' }, childAssent: 'obtained', exportAllowed: true, status: 'active', withdrawnAt: null, withdrawalScope: null, ...over }) as ConsentRecord;
    const other = course.slice(0, 2).map((s) => ({ ...s, id: s.id + 'b', participantId: 'p2' }));
    const r = exportDataset([...course, ...other], [consent('p1', {}), consent('p2', { status: 'withdrawn' })]);
    expect(r.included).toEqual(['NM1-001']);
    expect(r.excluded).toEqual([{ participantId: 'p2', reason: 'withdrawn' }]);
    expect(r.csv).not.toMatch(/2026-10/);
    expect(r.csv).not.toMatch(/\bp1\b/);
    expect(r.csv.split('\n')[0]).toContain('amplitude_ratio');
  });
});
