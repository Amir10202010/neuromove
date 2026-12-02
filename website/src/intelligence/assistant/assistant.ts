// NeuroMove clinician assistant — GROUNDED question answering over recorded data.
//
//   QUESTION → INTENT (keyword patterns, en / ru / kk) → AUTHORISED CONTEXT (one participant, filtered here again)
//            → APPROVED OPERATION (one deterministic function per intent) → FACTS with source references
//            → RESPONSE (templates per locale) → optional rephrasing (external LLM, off by default)
//
// The deterministic engine is the only source of numbers. Every fact names the sessions / exercises / records it comes
// from. When the data cannot answer, the answer says so and what would be needed. A language model, if configured, may
// only receive `evidencePacket()` (no names, no dates of birth, no raw signals) and may only rephrase it; numbers in its
// output are checked against the packet by `checkRephrase` and the text is rejected if any number is not in the packet.

import type { Locale } from '../../data/models';
import type { IntelSessionRecord, RecommendationRecord } from '../store/records';
import type { TwinSnapshot } from '../twin/twin';
import { median } from '../math/robust';

export const INTENTS = ['change_over_time', 'last_session', 'coach_reasons', 'consistency_ranking', 'reliability', 'recommendation_evidence', 'unknown_movements', 'fatigue'] as const;
export type Intent = (typeof INTENTS)[number];

const PATTERNS: Record<Intent, RegExp[]> = {
  change_over_time: [/\bchang|progress|improv|over time|trend/i, /измени|динамик|прогресс|улучш|за курс|тренд/i, /өзгер|динамика|жақсар|прогресс/i],
  last_session: [/last session|latest session|previous session|yesterday|today/i, /последн|прошл|сегодня|вчера/i, /соңғы|өткен|бүгін|кеше/i],
  coach_reasons: [/why.*(coach|target|difficult|reduc|lower|rais|increas)|difficulty/i, /почему.*(цель|сложн|сниз|повыс|тренер)|сложност/i, /неге.*(мақсат|күрдел|төмен|жоғар)/i],
  consistency_ranking: [/consisten|stable|steady|variab|repeatab/i, /стабильн|постоянн|устойчив|разброс|повторяем/i, /тұрақты|біркелкі|ауытқу/i],
  reliability: [/reliab|trust|quality|sensor|accura/i, /надёжн|довер|качеств|датчик|точн/i, /сенімд|сапа|датчик|дәлдік/i],
  recommendation_evidence: [/recommend|suggest|evidence|plan/i, /рекоменд|предлож|доказ|основан|план/i, /ұсын|дәлел|жоспар/i],
  unknown_movements: [/unknown|unrecogni|other movement|not recogni/i, /неизвестн|не распозн|друг.*движен/i, /белгісіз|танылмаған/i],
  fatigue: [/fatigue|tired|tiring|break/i, /утомл|устал|перерыв/i, /шаршау|шаршад|үзіліс/i],
};

export function detectIntent(question: string): Intent | null {
  let best: { intent: Intent; hits: number } | null = null;
  for (const intent of INTENTS) {
    const hits = PATTERNS[intent].filter((p) => p.test(question)).length;
    if (hits > 0 && (!best || hits > best.hits)) best = { intent, hits };
  }
  // "why" questions about the coach take precedence over generic change words
  if (PATTERNS.coach_reasons.some((p) => p.test(question))) return 'coach_reasons';
  // "last / latest" is a time qualifier: when a topic is also named ("are the latest measurements reliable?"), the
  // topic decides; the answer is still about the latest session
  if (best?.intent === 'last_session') {
    const topic = INTENTS.find((i) => i !== 'last_session' && PATTERNS[i].some((p) => p.test(question)));
    if (topic) return topic;
  }
  return best?.intent ?? null;
}

export interface Fact {
  /** Template key. */
  key: string;
  values: Record<string, string | number>;
  /** Source record ids (sessions, exercises, recommendations). */
  refs: string[];
}

export interface Answer {
  intent: Intent | null;
  status: 'answered' | 'insufficient_data' | 'not_understood' | 'not_authorised';
  facts: Fact[];
  /** What these data cannot establish — always shown. */
  cannotConclude: string[];
}

export interface AssistantContext {
  participantId: string;
  sessions: readonly IntelSessionRecord[];
  twin: TwinSnapshot | null;
  recommendations: readonly RecommendationRecord[];
  exerciseName: (id: string) => string;
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const r0 = (x: number) => Math.round(x);
const pct = (x: number) => Math.round(100 * x);

export function answerQuestion(question: string, ctx: AssistantContext): Answer {
  const intent = detectIntent(question);
  // Authorisation boundary: only this participant's records, whatever the caller passed
  const sessions = ctx.sessions.filter((s) => s.participantId === ctx.participantId).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  if (ctx.twin && ctx.twin.participantId !== ctx.participantId) return { intent, status: 'not_authorised', facts: [], cannotConclude: [] };
  const recs = ctx.recommendations.filter((r) => r.participantId === ctx.participantId);
  if (!intent) return { intent: null, status: 'not_understood', facts: INTENTS.map((i) => ({ key: `help.${i}`, values: {}, refs: [] })), cannotConclude: [] };
  if (sessions.length === 0) return { intent, status: 'insufficient_data', facts: [{ key: 'no_sessions', values: {}, refs: [] }], cannotConclude: ['needs_recorded_sessions'] };
  const name = ctx.exerciseName;
  const facts: Fact[] = [];
  const cannot: string[] = ['not_a_clinical_assessment'];
  if (sessions.some((s) => s.simulated)) cannot.push('includes_simulated_sessions');

  switch (intent) {
    case 'change_over_time': {
      const twin = ctx.twin;
      if (!twin || twin.exercises.every((e) => e.estimates.amplitude.status !== 'available')) {
        for (const e of twin?.exercises ?? []) facts.push({ key: 'trend_insufficient', values: { exercise: name(e.exerciseId), n: e.reliability.usableSessions }, refs: e.observed.map((o) => o.sessionId) });
        return { intent, status: 'insufficient_data', facts, cannotConclude: [...cannot, 'needs_three_sessions_for_trend'] };
      }
      for (const e of twin.exercises) {
        const t = e.estimates.amplitude;
        const first = e.observed[0];
        const last = e.observed.at(-1);
        if (t.status !== 'available' || !first || !last) {
          facts.push({ key: 'trend_insufficient', values: { exercise: name(e.exerciseId), n: e.reliability.usableSessions }, refs: e.observed.map((o) => o.sessionId) });
          continue;
        }
        const direction = t.lo > 0 ? 'up' : t.hi < 0 ? 'down' : 'flat';
        facts.push({
          key: `trend_${direction}`,
          values: { exercise: name(e.exerciseId), first: pct(first.amplitudeRatio), last: pct(last.amplitudeRatio), slope: r2(100 * t.slope), lo: r2(100 * t.lo), hi: r2(100 * t.hi), n: t.n },
          refs: e.observed.map((o) => o.sessionId),
        });
      }
      cannot.push('forecast_not_recovery');
      break;
    }
    case 'last_session': {
      const s = sessions.at(-1) as IntelSessionRecord;
      const byEx = new Map<string, number>();
      for (const r of s.reps) byEx.set(r.exerciseId, (byEx.get(r.exerciseId) ?? 0) + 1);
      facts.push({ key: 'session_overview', values: { date: s.startedAt.slice(0, 10), minutes: r2(s.duration / 60), reps: s.reps.length, unknown: s.unknowns.length }, refs: [s.id] });
      for (const [id, n] of byEx) {
        const c = s.coach.find((x) => x.exerciseId === id);
        const amps = s.reps.filter((r) => r.exerciseId === id && r.counted).map((r) => r.analysis.amplitudeRatio);
        facts.push({ key: 'session_exercise', values: { exercise: name(id), n, success: c ? c.successes : 0, counted: c ? c.counted : 0, amp: amps.length ? pct(median(amps)) : '—', target: c ? pct(c.target) : '—' }, refs: [s.id] });
      }
      break;
    }
    case 'coach_reasons': {
      const last = sessions.at(-1) as IntelSessionRecord;
      // The latest session with a change; if it is not the latest session, say so first
      const s = [...sessions].reverse().find((x) => x.decisions.length > 0);
      if (!s || s !== last) facts.push({ key: 'no_decisions', values: { date: last.startedAt.slice(0, 10) }, refs: [last.id] });
      if (!s) break;
      if (s !== last) facts.push({ key: 'decisions_from', values: { date: s.startedAt.slice(0, 10) }, refs: [s.id] });
      for (const d of s.decisions)
        facts.push({
          key: `decision_${d.reason}`,
          values: { exercise: name(d.exerciseId), from: pct(d.from), to: pct(d.to), rate: pct(d.evidence.rate), successes: d.evidence.successes, window: d.evidence.window, low: pct(d.evidence.zone[0]), high: pct(d.evidence.zone[1]), fatigue: d.evidence.fatigue },
          refs: [s.id],
        });
      cannot.push('zone_is_hypothesis');
      break;
    }
    case 'consistency_ranking': {
      const twin = ctx.twin;
      const rows = (twin?.exercises ?? []).map((e) => ({ e, t: e.estimates.consistency })).filter((x) => x.t.status === 'available');
      if (rows.length === 0) return { intent, status: 'insufficient_data', facts: [{ key: 'consistency_insufficient', values: {}, refs: [] }], cannotConclude: [...cannot, 'needs_three_sessions_for_trend'] };
      // Lower CV = more consistent → most negative slope = strongest improvement in consistency
      rows.sort((a, b) => a.t.slope - b.t.slope);
      for (const { e, t } of rows)
        facts.push({
          key: t.hi < 0 ? 'consistency_improving' : t.lo > 0 ? 'consistency_worsening' : 'consistency_unclear',
          values: { exercise: name(e.exerciseId), slope: r2(t.slope), lo: r2(t.lo), hi: r2(t.hi), last: r0(e.observed.at(-1)?.consistency ?? NaN) },
          refs: e.observed.map((o) => o.sessionId),
        });
      break;
    }
    case 'reliability': {
      const s = sessions.at(-1) as IntelSessionRecord;
      for (const p of s.health?.placements ?? [])
        facts.push({ key: p.usable ? 'sensor_ok' : 'sensor_problem', values: { placement: p.placement, score: r2(p.score), issues: p.issues.join(', ') || '—' }, refs: [s.id] });
      const amb = s.reps.filter((r) => r.recognition.status === 'ambiguous').length;
      const notCounted = s.reps.filter((r) => !r.counted).length;
      facts.push({ key: 'recognition_quality', values: { reps: s.reps.length, ambiguous: amb, notCounted, unknown: s.unknowns.length }, refs: [s.id] });
      cannot.push('simulated_validation_only');
      break;
    }
    case 'recommendation_evidence': {
      const open = recs.filter((r) => r.status === 'suggested');
      if (open.length === 0) return { intent, status: 'answered', facts: [{ key: 'no_recommendations', values: {}, refs: [] }], cannotConclude: cannot };
      for (const r of open)
        facts.push({
          key: `rec_${r.rec.kind}`,
          values: { exercise: r.rec.exerciseId ? name(r.rec.exerciseId) : '—', confidence: r.rec.confidence, evidence: r.rec.evidence.map((e) => `${e.label}=${e.value}`).join('; ') },
          refs: [r.id, ...r.rec.evidence.map((e) => e.ref)],
        });
      cannot.push('suggestions_not_prescriptions');
      break;
    }
    case 'unknown_movements': {
      const s = sessions.at(-1) as IntelSessionRecord;
      facts.push({ key: 'unknown_count', values: { n: s.unknowns.length, total: s.reps.length + s.unknowns.length }, refs: [s.id] });
      for (const u of s.unknowns.slice(0, 5))
        facts.push({ key: u.incomplete ? 'unknown_incomplete' : 'unknown_item', values: { t: r0(u.tStart), dur: r2(u.tEnd - u.tStart), nearest: u.nearest ? name(u.nearest) : '—', exercise: u.incomplete ? name(u.incomplete) : '—' }, refs: [s.id] });
      cannot.push('unknown_not_classified');
      break;
    }
    case 'fatigue': {
      const s = sessions.at(-1) as IntelSessionRecord;
      for (const c of s.coach)
        facts.push({ key: `fatigue_${c.fatigue.state}`, values: { exercise: name(c.exerciseId), indicators: c.fatigue.indicators.map((i) => i.code).join(', ') || '—', reps: c.fatigue.reps }, refs: [s.id] });
      cannot.push('fatigue_trend_not_diagnosis');
      break;
    }
  }
  return { intent, status: facts.length ? 'answered' : 'insufficient_data', facts, cannotConclude: cannot };
}

// ── Rendering ───────────────────────────────────────────────────────────────────────────────────────────────────────

type T = Record<Locale, string>;
const TEMPLATES: Record<string, T> = {
  'help.change_over_time': { en: 'How has the movement changed over the sessions?', ru: 'Как изменилось движение за сеансы?', kk: 'Сеанстар бойы қозғалыс қалай өзгерді?' },
  'help.last_session': { en: 'What happened in the last session?', ru: 'Что было на последнем сеансе?', kk: 'Соңғы сеанста не болды?' },
  'help.coach_reasons': { en: 'Why did the coach change the target?', ru: 'Почему тренер изменил цель?', kk: 'Жаттықтырушы мақсатты неге өзгертті?' },
  'help.consistency_ranking': { en: 'Which exercises became more consistent?', ru: 'Какие упражнения стали стабильнее?', kk: 'Қай жаттығулар тұрақтырақ болды?' },
  'help.reliability': { en: 'Are the latest measurements reliable?', ru: 'Надёжны ли последние измерения?', kk: 'Соңғы өлшемдер сенімді ме?' },
  'help.recommendation_evidence': { en: 'What evidence supports the recommendations?', ru: 'На чём основаны рекомендации?', kk: 'Ұсыныстар неге негізделген?' },
  'help.unknown_movements': { en: 'Which movements were not recognised?', ru: 'Какие движения не распознаны?', kk: 'Қай қозғалыстар танылмады?' },
  'help.fatigue': { en: 'Were there signs of a fatigue-related trend?', ru: 'Был ли тренд, похожий на утомление?', kk: 'Шаршауға ұқсас тренд болды ма?' },
  no_sessions: { en: 'There are no recorded intelligence sessions for this child yet.', ru: 'Для этого ребёнка ещё нет записанных сеансов.', kk: 'Бұл бала үшін әлі жазылған сеанс жоқ.' },
  trend_insufficient: { en: '{exercise}: {n} usable session(s) — at least 3 are needed for a trend.', ru: '{exercise}: сеансов с пригодными данными — {n}; для тренда нужно не меньше 3.', kk: '{exercise}: жарамды сеанс саны — {n}; тренд үшін кемінде 3 керек.' },
  trend_up: { en: '{exercise}: range rose from {first}% to {last}% of the demonstration; trend +{slope} pp per session (90% CI {lo} … {hi}), {n} sessions.', ru: '{exercise}: размах вырос с {first}% до {last}% от показа; тренд +{slope} п.п. за сеанс (90% ДИ {lo} … {hi}), сеансов: {n}.', kk: '{exercise}: ауқым көрсетілімнің {first}%-нан {last}%-на өсті; тренд сеансына +{slope} п.п. (90% СА {lo} … {hi}), сеанс: {n}.' },
  trend_down: { en: '{exercise}: range fell from {first}% to {last}% of the demonstration; trend {slope} pp per session (90% CI {lo} … {hi}), {n} sessions.', ru: '{exercise}: размах снизился с {first}% до {last}% от показа; тренд {slope} п.п. за сеанс (90% ДИ {lo} … {hi}), сеансов: {n}.', kk: '{exercise}: ауқым {first}%-дан {last}%-ға төмендеді; тренд сеансына {slope} п.п. (90% СА {lo} … {hi}), сеанс: {n}.' },
  trend_flat: { en: '{exercise}: no clear change ({first}% → {last}% of the demonstration; trend CI {lo} … {hi} pp per session includes 0), {n} sessions.', ru: '{exercise}: явного изменения нет ({first}% → {last}% от показа; ДИ тренда {lo} … {hi} п.п. включает 0), сеансов: {n}.', kk: '{exercise}: айқын өзгеріс жоқ ({first}% → {last}%; тренд СА {lo} … {hi} 0-ді қамтиды), сеанс: {n}.' },
  session_overview: { en: 'Session {date}: {minutes} min, {reps} recognised repetitions, {unknown} unknown movements.', ru: 'Сеанс {date}: {minutes} мин, распознанных повторов — {reps}, неизвестных движений — {unknown}.', kk: '{date} сеансы: {minutes} мин, танылған қайталау — {reps}, белгісіз қозғалыс — {unknown}.' },
  session_exercise: { en: '{exercise}: {n} repetitions, {success} of {counted} counted reached the target ({target}%); median range {amp}% of the demonstration.', ru: '{exercise}: повторов — {n}, цели ({target}%) достигли {success} из {counted} засчитанных; медианный размах — {amp}% от показа.', kk: '{exercise}: қайталау — {n}, мақсатқа ({target}%) есептелген {counted}-ның {success}-ы жетті; медиана ауқым — {amp}%.' },
  decisions_from: { en: 'Most recent changes, session of {date}:', ru: 'Последние изменения — сеанс {date}:', kk: 'Соңғы өзгерістер — {date} сеансы:' },
  no_decisions: { en: 'The coach did not change any target in the session of {date}.', ru: 'На сеансе {date} тренер не менял цель.', kk: '{date} сеансында жаттықтырушы мақсатты өзгертпеді.' },
  decision_high_success: { en: '{exercise}: target raised {from}% → {to}% because {successes} of the last {window} repetitions succeeded ({rate}% > {high}%).', ru: '{exercise}: цель повышена {from}% → {to}%: успешны {successes} из последних {window} повторов ({rate}% > {high}%).', kk: '{exercise}: мақсат {from}% → {to}% көтерілді: соңғы {window} қайталаудың {successes}-ы сәтті ({rate}% > {high}%).' },
  decision_low_success: { en: '{exercise}: target lowered {from}% → {to}% because only {successes} of the last {window} repetitions succeeded ({rate}% < {low}%).', ru: '{exercise}: цель снижена {from}% → {to}%: успешны только {successes} из последних {window} повторов ({rate}% < {low}%).', kk: '{exercise}: мақсат {from}% → {to}% төмендеді: соңғы {window}-ның тек {successes}-ы сәтті ({rate}% < {low}%).' },
  decision_possible_fatigue: { en: '{exercise}: target lowered {from}% → {to}% because a possible fatigue-related trend appeared.', ru: '{exercise}: цель снижена {from}% → {to}%: появился тренд, похожий на утомление.', kk: '{exercise}: мақсат {from}% → {to}% төмендеді: шаршауға ұқсас тренд пайда болды.' },
  decision_at_limit: { en: '{exercise}: target stays at the clinician limit ({to}%).', ru: '{exercise}: цель на пределе, заданном специалистом ({to}%).', kk: '{exercise}: мақсат маман белгілеген шекте ({to}%).' },
  consistency_insufficient: { en: 'Consistency trends need at least 3 usable sessions per exercise.', ru: 'Для тренда стабильности нужно не меньше 3 пригодных сеансов на упражнение.', kk: 'Тұрақтылық трендіне әр жаттығуға кемінде 3 жарамды сеанс керек.' },
  consistency_improving: { en: '{exercise}: more consistent — range variability falls by {slope} %-points per session (CI {lo} … {hi}); now CV {last}%.', ru: '{exercise}: стабильнее — разброс размаха снижается на {slope} п.п. за сеанс (ДИ {lo} … {hi}); сейчас CV {last}%.', kk: '{exercise}: тұрақтырақ — ауқым ауытқуы сеансына {slope} п.п. азаяды (СА {lo} … {hi}); қазір CV {last}%.' },
  consistency_worsening: { en: '{exercise}: less consistent — variability rises by {slope} %-points per session (CI {lo} … {hi}); now CV {last}%.', ru: '{exercise}: менее стабильно — разброс растёт на {slope} п.п. за сеанс (ДИ {lo} … {hi}); сейчас CV {last}%.', kk: '{exercise}: тұрақсыздау — ауытқу сеансына {slope} п.п. өседі (СА {lo} … {hi}); қазір CV {last}%.' },
  consistency_unclear: { en: '{exercise}: no clear change in consistency (CI {lo} … {hi} includes 0); now CV {last}%.', ru: '{exercise}: явного изменения стабильности нет (ДИ {lo} … {hi} включает 0); сейчас CV {last}%.', kk: '{exercise}: тұрақтылықта айқын өзгеріс жоқ (СА {lo} … {hi}); қазір CV {last}%.' },
  sensor_ok: { en: 'Sensor {placement}: usable (score {score}).', ru: 'Датчик {placement}: в порядке (оценка {score}).', kk: '{placement} датчигі: жарамды (баға {score}).' },
  sensor_problem: { en: 'Sensor {placement}: NOT usable (score {score}; {issues}).', ru: 'Датчик {placement}: НЕ пригоден (оценка {score}; {issues}).', kk: '{placement} датчигі: жарамсыз (баға {score}; {issues}).' },
  recognition_quality: { en: '{reps} repetitions: {ambiguous} ambiguous, {notCounted} not counted (data quality); {unknown} unknown movements.', ru: 'Повторов {reps}: неоднозначных {ambiguous}, не засчитано {notCounted} (качество данных); неизвестных движений {unknown}.', kk: '{reps} қайталау: екіұшты {ambiguous}, есептелмеген {notCounted}; белгісіз қозғалыс {unknown}.' },
  no_recommendations: { en: 'There are no open recommendations.', ru: 'Открытых рекомендаций нет.', kk: 'Ашық ұсыныстар жоқ.' },
  unknown_count: { en: '{n} of {total} movements were not recognised as a learned exercise.', ru: '{n} из {total} движений не распознаны как выученное упражнение.', kk: '{total} қозғалыстың {n}-ы үйренілген жаттығу ретінде танылмады.' },
  unknown_item: { en: 'At {t} s: {dur} s of unknown movement (closest, not chosen: {nearest}).', ru: 'На {t} с: {dur} с неизвестного движения (ближе всего, но не выбрано: {nearest}).', kk: '{t} с: {dur} с белгісіз қозғалыс (ең жақыны, бірақ таңдалмады: {nearest}).' },
  unknown_incomplete: { en: 'At {t} s: possibly an incomplete attempt of {exercise} ({dur} s).', ru: 'На {t} с: возможно, незавершённая попытка «{exercise}» ({dur} с).', kk: '{t} с: «{exercise}» жаттығуының аяқталмаған әрекеті болуы мүмкін ({dur} с).' },
  fatigue_stable: { en: '{exercise}: no fatigue-related trend ({reps} repetitions).', ru: '{exercise}: тренда утомления нет (повторов {reps}).', kk: '{exercise}: шаршау тренді жоқ ({reps} қайталау).' },
  fatigue_watch: { en: '{exercise}: one indicator to watch ({indicators}).', ru: '{exercise}: один признак под наблюдением ({indicators}).', kk: '{exercise}: бақылаудағы бір белгі ({indicators}).' },
  fatigue_possible_fatigue: { en: '{exercise}: possible fatigue-related trend ({indicators}) — a break was suggested.', ru: '{exercise}: возможный тренд утомления ({indicators}) — предложен перерыв.', kk: '{exercise}: шаршауға ұқсас тренд ({indicators}) — үзіліс ұсынылды.' },
  fatigue_measurement_degradation: { en: '{exercise}: the change is attributed to falling signal quality, not to the child.', ru: '{exercise}: изменение связано с ухудшением сигнала, а не с ребёнком.', kk: '{exercise}: өзгеріс сигнал сапасының төмендеуіне байланысты.' },
  fatigue_insufficient_data: { en: '{exercise}: too few repetitions ({reps}) to judge a trend.', ru: '{exercise}: слишком мало повторов ({reps}) для оценки тренда.', kk: '{exercise}: трендке қайталау аз ({reps}).' },
  rec_check_sensors: { en: '{exercise}: check sensor placement ({evidence}).', ru: '{exercise}: проверить датчики ({evidence}).', kk: '{exercise}: датчиктерді тексеру ({evidence}).' },
  rec_raise_start_target: { en: '{exercise}: consider a higher starting target — {evidence} (confidence: {confidence}).', ru: '{exercise}: возможно, повысить стартовую цель — {evidence} (уверенность: {confidence}).', kk: '{exercise}: бастапқы мақсатты көтеру мүмкін — {evidence} ({confidence}).' },
  rec_lower_start_target: { en: '{exercise}: consider a lower starting target — {evidence} (confidence: {confidence}).', ru: '{exercise}: возможно, снизить стартовую цель — {evidence} (уверенность: {confidence}).', kk: '{exercise}: бастапқы мақсатты төмендету мүмкін — {evidence} ({confidence}).' },
  rec_shorter_sets: { en: '{exercise}: consider shorter sets or longer rests — {evidence}.', ru: '{exercise}: возможно, короче подходы или дольше отдых — {evidence}.', kk: '{exercise}: қысқарақ сет не ұзағырақ демалыс — {evidence}.' },
  rec_rerecord_reference: { en: '{exercise}: consider recording a new demonstration — {evidence}.', ru: '{exercise}: возможно, записать новый показ — {evidence}.', kk: '{exercise}: жаңа көрсетілім жазу — {evidence}.' },
  rec_clarify_exercises: { en: '{exercise}: often ambiguous with another exercise — {evidence}.', ru: '{exercise}: часто неотличимо от другого упражнения — {evidence}.', kk: '{exercise}: басқа жаттығумен жиі шатасады — {evidence}.' },
  rec_insufficient_evidence: { en: 'Not enough recorded sessions to suggest any change.', ru: 'Записанных сеансов недостаточно, чтобы что-то предлагать.', kk: 'Өзгеріс ұсынуға сеанс жеткіліксіз.' },
};

const CANNOT: Record<string, T> = {
  not_a_clinical_assessment: { en: 'These are IMU-derived movement measurements, not a clinical assessment.', ru: 'Это измерения движения по датчикам, а не клиническая оценка.', kk: 'Бұл датчиктен алынған қозғалыс өлшемдері, клиникалық баға емес.' },
  includes_simulated_sessions: { en: 'Some sessions are SIMULATED.', ru: 'Часть сеансов СМОДЕЛИРОВАНА.', kk: 'Кейбір сеанстар МОДЕЛЬДЕНГЕН.' },
  needs_recorded_sessions: { en: 'Record at least one session first.', ru: 'Сначала нужен хотя бы один сеанс.', kk: 'Алдымен кемінде бір сеанс керек.' },
  needs_three_sessions_for_trend: { en: 'A trend needs at least 3 sessions with usable data.', ru: 'Для тренда нужно не меньше 3 сеансов с пригодными данными.', kk: 'Тренд үшін кемінде 3 жарамды сеанс керек.' },
  forecast_not_recovery: { en: 'A change in movement measurements is not proof of clinical improvement.', ru: 'Изменение показателей движения не доказывает клинического улучшения.', kk: 'Өлшемдердің өзгеруі клиникалық жақсаруды дәлелдемейді.' },
  zone_is_hypothesis: { en: 'The 70–80 % challenge zone is a configurable research hypothesis.', ru: 'Зона 70–80 % — настраиваемая исследовательская гипотеза.', kk: '70–80 % аймағы — зерттеу гипотезасы.' },
  simulated_validation_only: { en: 'Recognition thresholds are calibrated on simulated data only.', ru: 'Пороги распознавания откалиброваны только на смоделированных данных.', kk: 'Тану шектері тек модельденген деректерде калибрленген.' },
  suggestions_not_prescriptions: { en: 'Suggestions for the clinician, not prescriptions.', ru: 'Это предложения специалисту, а не назначения.', kk: 'Бұл маманға ұсыныс, тағайындау емес.' },
  unknown_not_classified: { en: 'Unknown movements are not assigned to any exercise.', ru: 'Неизвестные движения ни к какому упражнению не относятся.', kk: 'Белгісіз қозғалыстар жаттығуға жатқызылмайды.' },
  fatigue_trend_not_diagnosis: { en: 'A fatigue-related trend is not a diagnosis of fatigue or pain.', ru: 'Тренд утомления — не диагноз утомления или боли.', kk: 'Шаршау тренді — шаршау не ауырсыну диагнозы емес.' },
};

export function renderFact(f: Fact, locale: Locale): string {
  const t = TEMPLATES[f.key]?.[locale] ?? TEMPLATES[f.key]?.en ?? f.key;
  return t.replace(/\{(\w+)\}/g, (m, k: string) => (k in f.values ? String(f.values[k]) : m));
}

export function renderCannot(key: string, locale: Locale): string {
  return CANNOT[key]?.[locale] ?? CANNOT[key]?.en ?? key;
}

// ── Optional language-model boundary ───────────────────────────────────────────────────────────────────────────────

/** De-identified packet for an external rephraser: rendered facts (no names of the child, no dates of birth, no raw data). */
export function evidencePacket(a: Answer, locale: Locale): { intent: string | null; facts: string[]; cannotConclude: string[] } {
  return { intent: a.intent, facts: a.facts.map((f) => renderFact(f, locale)), cannotConclude: a.cannotConclude.map((k) => renderCannot(k, locale)) };
}

/** Reject a rephrased text that contains any number not present in the packet (an LLM must not compute or invent). */
export function checkRephrase(text: string, packet: ReturnType<typeof evidencePacket>): boolean {
  const allowed = new Set((packet.facts.join(' ') + ' ' + packet.cannotConclude.join(' ')).match(/-?\d+(?:[.,]\d+)?/g) ?? []);
  const used = text.match(/-?\d+(?:[.,]\d+)?/g) ?? [];
  return used.every((n) => allowed.has(n));
}

export interface Rephraser {
  rephrase(packet: ReturnType<typeof evidencePacket>, locale: Locale): Promise<string>;
}
