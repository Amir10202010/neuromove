// Movement intelligence — home: choose the child, see their learned exercise library (with reference quality and the
// similarity map), teach a new exercise, start an intelligent session, open insights. In the demo workspace a single
// button builds a simulated library and course with the real engine.

import { BrainCircuit, GraduationCap, Play, Sparkles, LineChart, Archive, RotateCcw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { href, navigate } from '../../app/router';
import { PageHeader } from '../../layout/PageHeader';
import { useWorkspaceData } from '../../state/appStore';
import { Button, LinkButton } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { similarityMatrix } from '../../intelligence/discovery/similarity';
import { childExplanation } from '../../intelligence/reference/describe';
import { DEFAULT_RECOGNIZER } from '../../intelligence/recognition/recognizer';
import { INTELLIGENCE_ENGINE_VERSION } from '../../intelligence/version';
import { audit, exercisesOf, libraryOf, referenceOf, sessionsOf, useIntelStore } from './store';
import { pct, sec, StatusBadge, useActorName, useCode, useIT } from './common';
import { buildDemoIntelligence } from './demo';

export function HomePage({ patientId }: { patientId: string | null }) {
  const { t, locale } = useIT();
  const code = useCode();
  const actor = useActorName();
  const { ws, patients } = useWorkspaceData();
  const records = useIntelStore((s) => s.records);
  const loaded = useIntelStore((s) => s.loaded);
  const save = useIntelStore((s) => s.save);
  const active = patients.filter((p) => p.status !== 'discharged');
  const patient = active.find((p) => p.id === patientId) ?? active[0] ?? null;
  const [building, setBuilding] = useState<{ k: number; n: number } | null>(null);

  const data = useMemo(() => {
    if (!patient) return null;
    const exercises = exercisesOf(records, ws, patient.id);
    const { lib } = libraryOf(records, ws, patient.id);
    const sim = lib.length >= 2 ? similarityMatrix(lib.map((e) => ({ id: e.id, model: e.model }))) : null;
    const sessions = sessionsOf(records, ws, patient.id);
    return { exercises, lib, sim, sessions };
  }, [records, ws, patient]);

  const nameOf = (id: string) => data?.exercises.find((e) => e.id === id)?.name ?? id;

  const buildDemo = async () => {
    if (!patient) return;
    setBuilding({ k: 0, n: 1 });
    await buildDemoIntelligence(patient, locale, actor, (k, n) => setBuilding({ k, n }));
    setBuilding(null);
  };

  return (
    <div className="page">
      <PageHeader
        title={t('Movement intelligence')}
        lead={t('NeuroMove learns each exercise from a demonstration, recognises it when the child performs it in any order, compares every repetition with the demonstrated movement and its natural variability, and adapts the challenge within your limits. It knows when it does not know.')}
        actions={
          patient && (
            <>
              <LinkButton href={href({ name: 'intelTeach', patient: patient.id })} icon={<GraduationCap />}>
                {t('Teach an exercise')}
              </LinkButton>
              <LinkButton href={href({ name: 'intelLive', patient: patient.id })} variant="primary" icon={<Play />}>
                {t('Start a session')}
              </LinkButton>
            </>
          )
        }
      />
      {ws === 'demo' && <div className="callout callout--demo">{t('Demo workspace: invented children; every recording here comes from the simulator and is labelled simulated.')}</div>}

      {active.length === 0 ? (
        <EmptyState icon={<BrainCircuit />} title={t('No patients yet')} text={t('Add a patient first, then teach their exercises here.')} />
      ) : (
        <>
          <div className="row row--wrap iv-patientbar">
            <label className="iv-field">
              <span>{t('Child')}</span>
              <select className="select" value={patient?.id ?? ''} onChange={(e) => navigate({ name: 'intel', patient: e.target.value }, { replace: true })}>
                {active.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.code}
                  </option>
                ))}
              </select>
            </label>
            {patient && (
              <LinkButton href={href({ name: 'intelPatient', id: patient.id })} icon={<LineChart />}>
                {t('Insights, twin and assistant')}
              </LinkButton>
            )}
            {ws === 'demo' && records.some((r) => r.workspace === 'demo') && (
              <Button variant="ghost" icon={<RotateCcw />} onClick={() => void useIntelStore.getState().clearDemo()}>
                {t('Reset the demo movement data')}
              </Button>
            )}
          </div>

          <div className="grid grid--main-side">
            <section className="card" aria-labelledby="iv-lib">
              <div className="card__header">
                <h2 className="card__title" id="iv-lib">
                  {t('Learned exercises')}
                </h2>
                <span className="muted">{t('Individual references, demonstrated for this child')}</span>
              </div>
              {!loaded ? (
                <div className="card__body muted">{t('Loading…')}</div>
              ) : !data || data.exercises.length === 0 ? (
                <div className="card__body">
                  <EmptyState
                    compact
                    title={t('No exercises learned yet')}
                    text={t('Record 3–5 repetitions of an exercise; NeuroMove finds the repetitions, builds a reference with its natural variability and tells you whether more demonstrations are needed.')}
                    action={
                      ws === 'demo' ? (
                        <Button variant="demo" icon={<Sparkles />} loading={!!building} onClick={() => void buildDemo()}>
                          {building ? t('Building… step {k} of {n}', { k: building.k + 1, n: building.n }) : t('Build a simulated demo library and course')}
                        </Button>
                      ) : (
                        <LinkButton variant="primary" href={href({ name: 'intelTeach', patient: patient?.id ?? null })} icon={<GraduationCap />}>
                          {t('Teach an exercise')}
                        </LinkButton>
                      )
                    }
                  />
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{t('Exercise')}</th>
                        <th>{t('Reference')}</th>
                        <th className="num">{t('Repetitions')}</th>
                        <th className="num">{t('Consistency')}</th>
                        <th className="num">{t('Typical duration')}</th>
                        <th>{t('Game')}</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {data.exercises.map((e) => {
                        const ref = referenceOf(records, e);
                        const m = ref?.model;
                        return (
                          <tr key={e.id}>
                            <td>
                              <strong>{e.name}</strong>
                              {e.description && <div className="muted iv-small">{childExplanation(e.description, locale)}</div>}
                            </td>
                            <td>{m ? <StatusBadge status={m.quality.status} /> : <span className="muted">—</span>}</td>
                            <td className="num">{m ? `${m.quality.used}/${m.quality.found}` : '—'}</td>
                            <td className="num" title={t('Median leave-one-out deviation of the demonstrations, as a share of the movement size')}>
                              {m ? pct(m.variability.medianRel) : '—'}
                            </td>
                            <td className="num">{m ? sec(m.duration.median) : '—'}</td>
                            <td>{e.game ? code(`game.${e.game.mechanic}`) : '—'}</td>
                            <td className="num">
                              <Button
                                size="sm"
                                variant="ghost"
                                iconOnly
                                aria-label={t('Archive')}
                                title={t('Archive')}
                                onClick={() => void save([{ ...e, archived: true }, audit(ws, e.participantId, actor, 'archive_exercise', e.id)])}
                              >
                                <Archive aria-hidden />
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {data?.sim && data.sim.closePairs.length > 0 && (
                <div className="card__body">
                  <div className="callout callout--info">
                    <div>
                      <div className="callout__title">{t('Exercises the sensors can hardly tell apart')}</div>
                      {data.sim.closePairs.map((p) => (
                        <div key={p.a + p.b}>
                          {nameOf(p.a)} ↔ {nameOf(p.b)}: {code(`sim.${p.level}`)} (D = {p.d.toFixed(2)}). {t('Repetitions near the boundary are reported as ambiguous and get no corrections.')}
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </section>

            <aside className="stack">
              <section className="card">
                <div className="card__header">
                  <h2 className="card__title">{t('Recent sessions')}</h2>
                </div>
                <div className="card__body">
                  {!data || data.sessions.length === 0 ? (
                    <p className="muted">{t('No intelligence sessions yet.')}</p>
                  ) : (
                    <ul className="iv-list">
                      {[...data.sessions].reverse().slice(0, 8).map((s) => (
                        <li key={s.id}>
                          <a href={href({ name: 'intelSession', id: s.id })}>{new Date(s.startedAt).toLocaleDateString(locale === 'en' ? 'en-GB' : locale === 'kk' ? 'kk-KZ' : 'ru-RU')}</a>{' '}
                          <span className="muted">
                            · {t('{n} repetitions', { n: s.reps.length })} · {t('{n} unknown', { n: s.unknowns.length })}
                          </span>{' '}
                          {s.simulated && <span className="badge badge--demo">{t('Simulated')}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
              <section className="card">
                <div className="card__header">
                  <h2 className="card__title">{t('What the system can and cannot know')}</h2>
                </div>
                <div className="card__body iv-small stack">
                  <p>{t('Measured: angular velocity of each segment. Estimated without drift: how far each segment is inclined and to which side. Not observable: turning about the vertical axis (the MPU-6050 has no magnetometer).')}</p>
                  <p>{t('Recognition is open-set: a movement is named only inside the learned exercise’s acceptance radius, never forced into the nearest class. Thresholds: k = {k}, floor δ = {floor}, calibrated on simulated children only.', { k: DEFAULT_RECOGNIZER.k, floor: DEFAULT_RECOGNIZER.floor })}</p>
                  <p className="muted">{t('Engine')}: {INTELLIGENCE_ENGINE_VERSION}</p>
                </div>
              </section>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
