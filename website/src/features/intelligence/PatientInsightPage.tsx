// Insights for one child: the longitudinal movement twin (observed → estimated → forecast, each labelled), suggestions
// for the clinician with their evidence and decision, the grounded assistant, recurring unrecognised movement patterns,
// and the consent-gated research export.

import { Check, Download, MessageSquareText, Send, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { href } from '../../app/router';
import { downloadText } from '../../data/export';
import { PageHeader } from '../../layout/PageHeader';
import { useWorkspaceData } from '../../state/appStore';
import { Button } from '../../ui/Button';
import { useRehabStore, ofKind as rehabOfKind } from '../../rehab/store';
import { answerQuestion, INTENTS, renderCannot, renderFact, type Answer } from '../../intelligence/assistant/assistant';
import { buildTwin, diffSnapshots, type TwinExercise } from '../../intelligence/twin/twin';
import { discoverPatterns } from '../../intelligence/discovery/signatures';
import { exportDataset } from '../../intelligence/store/export';
import type { ChannelId } from '../../intelligence/signal/features';
import type { ExerciseRecord, RecommendationRecord } from '../../intelligence/store/records';
import { SessionTrend } from './charts';
import { pct, SimBadge, useActorName, useCode, useIT } from './common';
import { audit, exercisesOf, recsOf, sessionsOf, twinsOf, useIntelStore } from './store';

export function PatientInsightPage({ id }: { id: string }) {
  const { t, locale } = useIT();
  const code = useCode();
  const actor = useActorName();
  const { ws, patients } = useWorkspaceData();
  const patient = patients.find((p) => p.id === id) ?? null;
  const records = useIntelStore((s) => s.records);
  const save = useIntelStore((s) => s.save);
  const rehab = useRehabStore((s) => s.records);
  const sessions = useMemo(() => sessionsOf(records, ws, id), [records, ws, id]);
  const exercises = useMemo(() => exercisesOf(records, ws, id), [records, ws, id]);
  const twins = twinsOf(records, ws, id);
  const twin = useMemo(() => twins.at(-1)?.snapshot ?? buildTwin(id, sessions), [twins, id, sessions]);
  const changes = useMemo(() => (twins.length >= 2 ? diffSnapshots((twins.at(-2) as (typeof twins)[number]).snapshot, (twins.at(-1) as (typeof twins)[number]).snapshot) : []), [twins]);
  const recs = recsOf(records, ws, id);
  // Suggestions replaced by a newer one of the same kind are kept in the database for provenance, not shown
  const shownRecs = recs.filter((r) => r.decidedBy !== 'system');
  const nameOf = (x: string | null) => (x ? (exercises.find((e) => e.id === x)?.name ?? x) : '—');
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<Answer | null>(null);

  const ask = (q: string) => {
    setQuestion(q);
    const a = answerQuestion(q, { participantId: id, sessions, twin, recommendations: recs, exerciseName: (x) => nameOf(x) });
    setAnswer(a);
    void save([audit(ws, id, actor, 'assistant_query', a.intent, a.status)]);
  };

  const patterns = useMemo(() => {
    const layout = sessions.find((s) => s.layout)?.layout;
    if (!layout) return [];
    const channels = layout.channels.filter((c) => c.endsWith('.ant') || c.endsWith('.lat') || c.endsWith('.flex')) as ChannelId[];
    return discoverPatterns(
      sessions.flatMap((s) => s.unknowns.map((u) => ({ sessionId: s.id, tStart: u.tStart, tEnd: u.tEnd, rows: u.rows }))),
      channels,
    );
  }, [sessions]);

  const decide = async (r: RecommendationRecord, status: 'accepted' | 'dismissed') => {
    const updated: RecommendationRecord = { ...r, status, decidedBy: actor, decidedAt: new Date().toISOString() };
    const extra: ExerciseRecord[] = [];
    // Accepting a target change applies it to the exercise's starting target — inside the clinician limits
    if (status === 'accepted' && r.rec.exerciseId && (r.rec.kind === 'raise_start_target' || r.rec.kind === 'lower_start_target') && r.rec.change) {
      const ex = exercises.find((e) => e.id === r.rec.exerciseId);
      if (ex) extra.push({ ...ex, limits: { ...ex.limits, start: Math.min(ex.limits.max, Math.max(ex.limits.min, Number(r.rec.change.to))) } });
    }
    await save([updated, ...extra, audit(ws, id, actor, 'decide_recommendation', r.id, status)]);
  };

  const doExport = () => {
    const consents = rehabOfKind(rehab, 'consent', ws, undefined).filter((c) => c.participantId === id);
    const res = exportDataset(sessions, consents);
    if (res.included.length === 0) {
      setAnswer({ intent: null, status: 'insufficient_data', facts: [], cannotConclude: [] });
      alert(t('No active consent that allows export for this child. Nothing was exported.'));
      return;
    }
    downloadText(`neuromove-intelligence-${res.included[0]}.json`, res.json, 'application/json');
    downloadText(`neuromove-intelligence-${res.included[0]}.csv`, res.csv, 'text/csv;charset=utf-8');
    void save([audit(ws, id, actor, 'export_dataset', null, res.included.join(','))]);
  };

  if (!patient) return <div className="page">{t('No patients yet')}</div>;
  return (
    <div className="page">
      <PageHeader title={`${patient.code} · ${t('Movement insights')}`} lead={t('Observed facts, estimated trends and forecasts are shown separately. A change in movement measurements is not proof of clinical improvement.')} back={{ href: href({ name: 'intel', patient: id }), label: t('Movement intelligence') }} />
      {sessions.some((s) => s.simulated) && <div className="callout callout--demo">{t('Some sessions are SIMULATED. Their numbers verify the algorithms, not a child.')}</div>}

      <section className="card">
        <div className="card__header">
          <h2 className="card__title">{t('Movement twin')}</h2>
          <span className="muted">
            {t('{n} sessions', { n: twin.basedOn.length })} · {twin.version}
          </span>
        </div>
        <div className="card__body iv-twin">
          {twin.exercises.length === 0 && <p className="muted">{t('No sessions yet.')}</p>}
          {twin.exercises.map((e) => (
            <TwinCard key={e.exerciseId} e={e} name={nameOf(e.exerciseId)} />
          ))}
        </div>
        {changes.length > 0 && (
          <div className="card__body iv-small muted">
            {t('Changed since the previous snapshot')}: {changes.map((c) => (c.kind === 'new_sessions' ? t('{n} new sessions', { n: c.sessions.length }) : c.kind === 'prediction_changed' ? `${nameOf(c.exerciseId)}: ${t('forecast')} ${code(`pred.${c.from}`)} → ${code(`pred.${c.to}`)}` : c.kind === 'trend_changed' ? `${nameOf(c.exerciseId)}: ${t('trend')} ${c.to}` : c.kind)).join(' · ')}
          </div>
        )}
      </section>

      <div className="grid grid--main-side">
        <section className="card">
          <div className="card__header">
            <h2 className="card__title">{t('Suggestions for the clinician')}</h2>
            <span className="muted">{t('Never applied automatically')}</span>
          </div>
          <div className="card__body stack">
            {shownRecs.length === 0 && <p className="muted">{t('No suggestions yet.')}</p>}
            {shownRecs.map((r) => (
              <article key={r.id} className={`iv-rec iv-rec--${r.status}`}>
                <div className="row row--between">
                  <strong>
                    {code(`reck.${r.rec.kind}`)}
                    {r.rec.exerciseId && ` · ${nameOf(r.rec.exerciseId)}`}
                    {r.rec.change && ` · ${pct(Number(r.rec.change.from))} → ${pct(Number(r.rec.change.to))}`}
                  </strong>
                  <span className="badge badge--outline">
                    {t('confidence')}: {code(`conf.${r.rec.confidence}`)}
                  </span>
                </div>
                <ul className="iv-notes iv-small">
                  {r.rec.evidence.map((ev, i) => (
                    <li key={i}>
                      {code(`ev.${ev.label}`)}: <strong>{formatEvidence(ev.label, ev.value)}</strong>{' '}
                      {sessions.some((s) => s.id === ev.ref) && (
                        <a href={href({ name: 'intelSession', id: ev.ref })} className="muted">
                          [{t('session')} {sessions.findIndex((s) => s.id === ev.ref) + 1}]
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="muted iv-small">
                  {t('Limitations')}: {r.rec.limitations.map((l) => code(`limit.${l}`)).join('; ') || '—'}
                  {r.rec.alternatives.length > 0 && (
                    <>
                      {' '}
                      · {t('Alternative considered')}: {r.rec.alternatives.map((a) => `${a.kind === 'no_change' ? t('no change') : code(`reck.${a.kind}`)} (${code(`why.${a.whyNot}`)})`).join('; ')}
                    </>
                  )}
                </div>
                {r.status === 'suggested' ? (
                  <div className="row">
                    <Button size="sm" icon={<Check />} onClick={() => void decide(r, 'accepted')}>
                      {t('Accept')}
                    </Button>
                    <Button size="sm" variant="ghost" icon={<X />} onClick={() => void decide(r, 'dismissed')}>
                      {t('Dismiss')}
                    </Button>
                  </div>
                ) : (
                  <div className="muted iv-small">
                    {t(r.status === 'accepted' ? 'Accepted' : 'Dismissed')} · {r.decidedBy} · {r.decidedAt?.slice(0, 10)}
                  </div>
                )}
              </article>
            ))}
          </div>
        </section>

        <aside className="stack">
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">
                <MessageSquareText aria-hidden size={16} /> {t('Ask about this child')}
              </h2>
            </div>
            <div className="card__body stack">
              <form
                className="row"
                onSubmit={(ev) => {
                  ev.preventDefault();
                  if (question.trim()) ask(question.trim());
                }}
              >
                <input className="input" value={question} onChange={(ev) => setQuestion(ev.target.value)} placeholder={t('e.g. How has the movement changed?')} aria-label={t('Question')} />
                <Button type="submit" iconOnly aria-label={t('Ask')} icon={<Send />} />
              </form>
              <div className="row row--wrap">
                {INTENTS.map((i) => (
                  <button key={i} type="button" className="chip" onClick={() => ask(renderFact({ key: `help.${i}`, values: {}, refs: [] }, locale))}>
                    {renderFact({ key: `help.${i}`, values: {}, refs: [] }, locale)}
                  </button>
                ))}
              </div>
              {answer && (
                <div className="iv-answer iv-small">
                  {answer.status === 'not_understood' && <p>{t('I can answer these questions from the recorded data:')}</p>}
                  {answer.status === 'not_authorised' && <p>{t('Not available.')}</p>}
                  <ul className="iv-notes">
                    {answer.facts.map((f, i) => (
                      <li key={i}>
                        {renderFact(f, locale)}{' '}
                        {f.refs
                          .filter((r) => sessions.some((s) => s.id === r))
                          .slice(-2)
                          .map((r) => (
                            <a key={r} href={href({ name: 'intelSession', id: r })} className="muted">
                              [{t('source')}]
                            </a>
                          ))}
                      </li>
                    ))}
                  </ul>
                  {answer.cannotConclude.length > 0 && <p className="muted">{answer.cannotConclude.map((k) => renderCannot(k, locale)).join(' ')}</p>}
                  <p className="muted">{t('Answers are computed from recorded data by fixed rules; no language model is used.')}</p>
                </div>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">{t('Recurring unrecognised movements')}</h2>
            </div>
            <div className="card__body iv-small stack">
              {patterns.length === 0 ? (
                <p className="muted">{t('No recurring pattern among the unknown movements.')}</p>
              ) : (
                patterns.map((p, i) => (
                  <div key={i}>
                    <strong>{t('Pattern {n}', { n: i + 1 })}</strong>: {t('{n} times in {s} sessions', { n: p.members.length, s: new Set(p.members.map((m) => m.sessionId)).size })} · {p.duration.median.toFixed(1)} s ·{' '}
                    <a href={href({ name: 'intelSession', id: (p.members[p.medoid] as (typeof p.members)[number]).sessionId })}>{t('see an example')}</a>
                    <div className="muted">{t('Not interpreted by the system. It may be a habit, a compensation, or an exercise worth teaching.')}</div>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="card">
            <div className="card__body stack iv-small">
              <Button icon={<Download />} onClick={doExport}>
                {t('Research export (consented only)')}
              </Button>
              <p className="muted">{t('Pseudonym from the consent record, days instead of dates, derived metrics only — no raw data, names or notes.')}</p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function TwinCard({ e, name }: { e: TwinExercise; name: string }) {
  const { t } = useIT();
  const code = useCode();
  const pts = e.observed.map((o) => ({ y: o.amplitudeRatio, lo: o.amplitudeIqr[0], hi: o.amplitudeIqr[1], tag: o.date.slice(0, 10) }));
  const p = e.prediction;
  const tr = e.estimates.amplitude;
  const lastTarget = e.observed.at(-1)?.target;
  return (
    <article className="iv-twin__card">
      <header className="row row--between">
        <strong>{name}</strong>
        {e.reliability.simulatedSessions > 0 && <SimBadge />}
      </header>
      <SessionTrend points={pts} forecast={p.value !== null && p.interval ? { y: p.value, lo: p.interval[0], hi: p.interval[1], dashed: p.status === 'naive_better' } : null} target={lastTarget ?? null} label={t('Range per session as a share of the demonstration')} format={(v) => `${Math.round(100 * v)}%`} />
      <dl className="kv iv-small">
        <dt>{t('Observed')}</dt>
        <dd>
          {t('{n} sessions', { n: e.observed.length })} · {t('last')}: {pct(e.observed.at(-1)?.amplitudeRatio)} · {t('success')} {pct(e.observed.at(-1)?.successRate)}
        </dd>
        <dt>{t('Estimated trend')}</dt>
        <dd>{tr.status === 'available' ? `${(100 * tr.slope).toFixed(1)} ${t('pp per session')} (90% CI ${(100 * tr.lo).toFixed(1)} … ${(100 * tr.hi).toFixed(1)})` : t('insufficient data (needs 3 sessions)')}</dd>
        <dt>{t('Consistency trend')}</dt>
        <dd>{e.estimates.consistency.status === 'available' ? `${e.estimates.consistency.slope.toFixed(1)} ${t('CV points per session')}` : '—'}</dd>
        <dt>{t('Forecast, next session')}</dt>
        <dd>
          {p.value !== null && p.interval ? `${pct(p.value)} (${pct(p.interval[0])}–${pct(p.interval[1])})` : '—'} · {code(`pred.${p.status}`)}
          {p.validation && (
            <span className="muted">
              {' '}
              · MAE {(100 * p.validation.maeTrend).toFixed(1)} {t('vs')} {(100 * p.validation.maeNaive).toFixed(1)} {t('(naive)')}
            </span>
          )}
        </dd>
        <dt>{t('Data')}</dt>
        <dd>
          {t('{u} of {n} sessions usable', { u: e.reliability.usableSessions, n: e.reliability.sessions })} · {t('signal')} {pct(e.reliability.medianSignalQuality)}
        </dd>
      </dl>
    </article>
  );
}

function formatEvidence(label: string, value: string | number): string {
  if (typeof value !== 'number') return value;
  if (['success_rate', 'amplitude_ratio', 'ambiguous_share', 'signal_quality'].includes(label)) return `${Math.round(100 * value)}%`;
  return String(value);
}
