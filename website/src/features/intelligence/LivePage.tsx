// Live intelligent session. The child does not pick the exercise: NeuroMove recognises learned exercises in any order,
// says when a movement is unknown or ambiguous, analyses every repetition against its reference, and the adaptive coach
// gives at most one short message per repetition — never on untrustworthy data. The clinician sees why.

import { Maximize2, Minimize2, Play, PlugZap, RotateCcw, Save, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { href, navigate } from '../../app/router';
import type { Side } from '../../devices/types';
import { PageHeader } from '../../layout/PageHeader';
import { useAppStore, useWorkspaceData } from '../../state/appStore';
import { Button, LinkButton } from '../../ui/Button';
import { newId } from '../../lib/ids';
import type { GameSpec } from '../../intelligence/games/spec';
import type { ChallengeLimits } from '../../intelligence/coach/coach';
import { MOVEMENTS } from '../../intelligence/sim/choreography';
import { sessionRecordFromEngine } from '../../intelligence/sim/course';
import { buildTwin } from '../../intelligence/twin/twin';
import { recommend } from '../../intelligence/planning/recommend';
import type { RecommendationRecord, TwinRecord } from '../../intelligence/store/records';
import { DeviceLink, LiveSession, useControllerSnapshot, type SourceKind } from './controller';
import { MovementView3D } from './MovementView3D';
import { skeletonFromShape } from './pose';
import { GameStage } from './GameStage';
import { FEEDBACK, pct, SimBadge, sec, useActorName, useCode, useIT } from './common';
import { audit, base, libraryOf, recsOf, sessionsOf, useIntelStore } from './store';

export function LivePage({ patientId }: { patientId: string | null }) {
  const { t } = useIT();
  const { ws, patients } = useWorkspaceData();
  const patient = patients.find((p) => p.id === patientId) ?? patients[0] ?? null;
  const records = useIntelStore((s) => s.records);
  const loaded = useIntelStore((s) => s.loaded);
  const lib = useMemo(() => (patient ? libraryOf(records, ws, patient.id) : null), [records, ws, patient]);
  const [source, setSource] = useState<SourceKind>(ws === 'demo' ? 'simulator' : useAppStore.getState().settings.preferredDevice === 'ble' ? 'ble' : 'usb');
  const [link, setLink] = useState<DeviceLink | null>(null);
  useEffect(() => () => void link?.dispose(), [link]);
  if (!patient) return <div className="page">{t('No patients yet')}</div>;
  const side: Side = lib?.exercises[0]?.side ?? (patient.affectedSide === 'left' ? 'left' : 'right');

  return (
    <div className="page">
      <PageHeader title={t('Intelligent session')} lead={t('No exercise needs to be chosen: learned exercises are recognised as the child performs them, in any order.')} back={{ href: href({ name: 'intel', patient: patient.id }), label: t('Movement intelligence') }} />
      {!loaded ? (
        <p className="muted">{t('Loading…')}</p>
      ) : !lib || lib.lib.length === 0 ? (
        <div className="callout callout--info">
          <div>
            {t('This child has no learned exercise with a usable reference yet.')}{' '}
            <a href={href({ name: 'intelTeach', patient: patient.id })}>{t('Teach an exercise')}</a>
          </div>
        </div>
      ) : !link ? (
        <section className="card iv-narrow">
          <div className="card__body stack">
            <div>
              <div className="iv-label">{t('Exercises the system will look for')}</div>
              <ul className="iv-notes">
                {lib.lib.map((e) => (
                  <li key={e.id}>{e.name}</li>
                ))}
              </ul>
            </div>
            <label className="iv-field">
              <span>{t('Sensors')}</span>
              <select className="select" value={source} onChange={(e) => setSource(e.target.value as SourceKind)}>
                <option value="usb">USB</option>
                <option value="ble">Bluetooth</option>
                <option value="simulator">{t('Simulator (recordings are labelled simulated)')}</option>
              </select>
            </label>
            <Button
              variant="primary"
              icon={<PlugZap />}
              onClick={() => {
                const l = new DeviceLink(source, side);
                setLink(l);
                void l.connect();
              }}
            >
              {t('Connect sensors')}
            </Button>
          </div>
        </section>
      ) : (
        <Running link={link} patientId={patient.id} lib={lib} />
      )}
    </div>
  );
}

function Running({ link, patientId, lib }: { link: DeviceLink; patientId: string; lib: NonNullable<ReturnType<typeof libraryOf>> }) {
  const { t, locale } = useIT();
  const code = useCode();
  const actor = useActorName();
  const ws = useAppStore((s) => s.settings.workspace);
  const reduceMotion = typeof window !== 'undefined' && (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const records = useIntelStore((s) => s.records);
  const save = useIntelStore((s) => s.save);
  const dev = useControllerSnapshot(link);
  const limits = useMemo(() => new Map<string, Partial<ChallengeLimits>>(lib.exercises.map((e) => [e.id, e.limits])), [lib]);
  const games = useMemo(() => new Map<string, GameSpec>(lib.exercises.filter((e) => e.game).map((e) => [e.id, e.game as GameSpec])), [lib]);
  const [session, setSession] = useState<LiveSession | null>(null);
  useEffect(() => () => session?.dispose(), [session]);
  const streaming = dev.status.phase === 'streaming';
  const nameOf = (id: string | null | undefined) => (id ? (lib.exercises.find((e) => e.id === id)?.name ?? id) : '—');

  if (!session)
    return (
      <section className="card">
        <div className="card__body row row--wrap row--between">
          <div className="row row--wrap">
            <span className={`badge ${streaming ? 'badge--good' : 'badge--outline'}`}>{code(`device.${dev.status.phase}`)}</span>
            {dev.simulated && <SimBadge />}
          </div>
          <Button
            variant="primary"
            icon={<Play />}
            disabled={!streaming}
            onClick={() => {
              const s = new LiveSession(link, lib.lib, limits, games);
              setSession(s);
              s.start();
            }}
          >
            {t('Start: calibrate, then move freely')}
          </Button>
        </div>
      </section>
    );
  return <Live session={session} link={link} patientId={patientId} nameOf={nameOf} simulated={dev.simulated} reduceMotion={reduceMotion} save={save} records={records} ws={ws} actor={actor} lib={lib} locale={locale} t={t} code={code} />;
}

function Live(props: {
  session: LiveSession;
  link: DeviceLink;
  patientId: string;
  nameOf: (id: string | null | undefined) => string;
  simulated: boolean;
  reduceMotion: boolean;
  save: ReturnType<typeof useIntelStore.getState>['save'];
  records: ReturnType<typeof useIntelStore.getState>['records'];
  ws: 'demo' | 'clinic';
  actor: string;
  lib: NonNullable<ReturnType<typeof libraryOf>>;
  locale: 'ru' | 'kk' | 'en';
  t: ReturnType<typeof useIT>['t'];
  code: (k: string) => string;
}) {
  const { session, link, patientId, nameOf, simulated, t, code, locale, lib, ws, actor } = props;
  const snap = useControllerSnapshot(session);
  const e = snap.engine;
  const [childView, setChildView] = useState(false);
  const [saving, setSaving] = useState(false);
  const [movement, setMovement] = useState('raise_forward');
  const [amp, setAmp] = useState(0.8);
  const [comp, setComp] = useState(false);
  const [tired, setTired] = useState(false);
  const choreo = link.choreography;
  const side = lib.exercises[0]?.side ?? 'right';

  const live = useMemo(() => (e?.latest && e.layout ? skeletonFromShape(e.layout.channels, e.latest, side) : null), [e?.latest, e?.layout, side]);
  const ghost = useMemo(() => {
    const cur = e?.currentExercise;
    const ref = cur ? lib.refs.get(cur)?.model : undefined;
    if (!ref || !e) return null;
    const target = e.coach.find((c) => c.exerciseId === cur)?.target ?? 0.7;
    const s0 = ref.template[0] as number[];
    let far = 0;
    let best = -1;
    ref.template.forEach((f, i) => {
      const d = Math.hypot(...f.map((v, k) => v - (s0[k] as number)));
      if (d > best) {
        best = d;
        far = i;
      }
    });
    const pose = (ref.template[far] as number[]).map((v, k) => (s0[k] as number) + target * (v - (s0[k] as number)));
    return skeletonFromShape(ref.shapeChannels, pose, side);
  }, [e, lib, side]);

  const lastFb = e?.lastFeedback ?? null;
  const fbChild = lastFb && lastFb.audience === 'child' && (e?.t ?? 0) - lastFb.t < 5 ? FEEDBACK[lastFb.key][locale] : null;
  const fbAdult = lastFb && lastFb.audience === 'adult' && (e?.t ?? 0) - lastFb.t < 8 ? FEEDBACK[lastFb.key][locale] : null;
  const rec = e?.lastRecognition ?? null;

  const onSave = async () => {
    setSaving(true);
    session.stop();
    const started = snap.started ?? new Date().toISOString();
    const record = sessionRecordFromEngine(session.engine, {
      id: newId('is'),
      participantId: patientId,
      workspace: ws,
      startedAt: started,
      createdBy: actor,
      simulated,
      library: lib.lib.map((x) => ({ exerciseId: x.id, referenceId: lib.refs.get(x.id)?.id ?? '', referenceVersion: x.model.version })),
    });
    const sessions = [...sessionsOf(props.records, ws, patientId), record];
    const snapshot = buildTwin(patientId, sessions);
    const twin: TwinRecord = { ...base(ws, patientId, actor, 'it'), kind: 'twin', snapshot };
    const open = recsOf(props.records, ws, patientId).filter((r) => r.status === 'suggested');
    const recs = recommend({ twin: snapshot, limits: new Map(lib.exercises.map((x) => [x.id, x.limits])), provisional: new Set(lib.exercises.filter((x) => lib.refs.get(x.id)?.model.quality.status === 'provisional').map((x) => x.id)) });
    // New suggestions replace open ones of the same kind and exercise (old ones stay, marked dismissed by the system)
    const superseded = open.filter((o) => recs.some((r) => r.kind === o.rec.kind && r.exerciseId === o.rec.exerciseId)).map((o) => ({ ...o, status: 'dismissed' as const, decidedBy: 'system', decidedAt: new Date().toISOString(), decisionNote: 'superseded' }));
    const fresh: RecommendationRecord[] = recs.map((r) => ({ ...base(ws, patientId, actor, 'ic'), kind: 'recommendation', rec: r, status: 'suggested', decidedBy: null, decidedAt: null, decisionNote: '' }));
    const ok = await props.save([record, twin, ...superseded, ...fresh, audit(ws, patientId, actor, 'save_session', record.id, simulated ? 'simulated' : '')]);
    setSaving(false);
    if (ok) navigate({ name: 'intelSession', id: record.id });
  };

  if (!e) return null;
  if (e.phase === 'calibrating')
    return (
      <section className="card">
        <div className="card__body stack">
          <strong>{t('Sit upright, arms hanging relaxed, and keep still for 3 seconds.')}</strong>
          <div className="progress">
            <div className="progress__bar" style={{ width: `${Math.round(100 * e.calibrationProgress)}%` }} />
          </div>
          {snap.events.some((x) => x.kind === 'calibration_moved') && <p className="muted">{t('Movement detected — calibration restarted. Please keep still.')}</p>}
        </div>
      </section>
    );

  const childPanel = (
    <section className={`card iv-child ${childView ? 'iv-child--full' : ''}`} aria-live="polite">
      <div className="iv-child__top">
        <span className="iv-child__exercise">{e.currentExercise ? nameOf(e.currentExercise) : t('Show me an exercise!')}</span>
        <Button size="sm" variant="ghost" icon={childView ? <Minimize2 /> : <Maximize2 />} onClick={() => setChildView(!childView)}>
          {childView ? t('Clinician view') : t('Child view')}
        </Button>
      </div>
      {snap.game && snap.gameExercise === e.currentExercise ? <GameStage game={snap.game} label={code(`game.${snap.game.spec.mechanic}`)} reduceMotion={props.reduceMotion} /> : <div className="iv-game iv-game--idle" />}
      <div className="iv-child__msg">{fbChild ?? ' '}</div>
    </section>
  );

  return (
    <div className="stack">
      {fbAdult && <div className="callout callout--warn">{fbAdult}</div>}
      {childView ? (
        childPanel
      ) : (
        <div className="grid grid--main-side">
          <div className="stack">
            {childPanel}
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Repetitions')}</h2>
                <span className="muted">
                  {t('{n} recognised', { n: e.reps.length })} · {t('{n} unknown', { n: e.unknowns.length })}
                </span>
              </div>
              <div className="table-wrap">
                <table className="table iv-table">
                  <thead>
                    <tr>
                      <th>{t('Time')}</th>
                      <th>{t('Exercise')}</th>
                      <th>{t('Recognition')}</th>
                      <th className="num">{t('Range')}</th>
                      <th className="num">{t('Tempo')}</th>
                      <th>{t('Notes')}</th>
                      <th className="num">{t('Target')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...e.reps].reverse().slice(0, 14).map((r) => (
                      <tr key={r.index}>
                        <td className="num">{sec(r.tEnd)}</td>
                        <td>{nameOf(r.exerciseId)}</td>
                        <td>
                          <span className={`badge ${r.recognition.status === 'recognized' ? 'badge--outline' : 'badge--warn'}`}>{code(`rec.${r.recognition.status}`)}</span>
                          {r.recognition.status === 'ambiguous' && <span className="muted iv-small"> / {nameOf(r.recognition.second?.id)}</span>}
                        </td>
                        <td className="num">{pct(r.analysis.amplitudeRatio)}</td>
                        <td className="num">{r.analysis.tempoRatio.toFixed(2)}×</td>
                        <td className="iv-small">{r.analysis.deviations.map((d) => code(`dev.${d.code}`)).join('; ') || '—'}</td>
                        <td className="num">{r.counted ? (r.success ? `✓ ${pct(r.target)}` : `· ${pct(r.target)}`) : t('not counted')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          <aside className="stack">
            <MovementView3D
              live={live}
              ghost={ghost}
              label={t('Live movement and the target from the reference')}
              legend={{ measured: t('measured'), estimated: t('estimated (elbow hinge model)'), reference: t('target from the reference'), heading: t('heading not measured') }}
              height={280}
            />
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Recognition')}</h2>
              </div>
              <div className="card__body iv-small stack">
                <div>
                  <span className="iv-label">{t('Now')}:</span> <strong>{e.currentExercise ? nameOf(e.currentExercise) : t('no exercise yet')}</strong>
                </div>
                {rec && (
                  <div>
                    <span className="iv-label">{t('Last movement')}:</span> {code(`rec.${rec.status}`)}
                    {rec.best && (
                      <>
                        {' '}
                        — {nameOf(rec.best.id)} {rec.status === 'unknown' ? `(${t('nearest, not chosen')})` : ''}
                        {rec.margin !== null && (
                          <span className="muted">
                            {' '}
                            · {t('margin')} {pct(rec.margin)} · {t('separation')} {pct(rec.separation)}
                          </span>
                        )}
                        {rec.best.gate && <span className="muted"> · {code(`gate.${rec.best.gate}`)}</span>}
                      </>
                    )}
                  </div>
                )}
              </div>
            </section>
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Adaptive coach')}</h2>
              </div>
              <div className="card__body iv-small stack">
                {e.coach.length === 0 && <p className="muted">{t('Waiting for the first recognised repetition.')}</p>}
                {e.coach.map((c) => (
                  <div key={c.exerciseId}>
                    <strong>{nameOf(c.exerciseId)}</strong>: {t('target')} {pct(c.target)} · {t('{a} of {b} reached', { a: c.successes, b: c.counted })} · {code(`fatigue.${c.fatigue.state}`)}
                    {c.fatigue.indicators.length > 0 && <span className="muted"> ({c.fatigue.indicators.map((i) => code(`ind.${i.code}`)).join(', ')})</span>}
                  </div>
                ))}
                {snap.events
                  .filter((x): x is Extract<typeof x, { kind: 'repetition' }> => x.kind === 'repetition' && !!x.decision)
                  .slice(-4)
                  .map((x, i) => (
                    <div key={i} className="muted">
                      {sec(x.t)} · {nameOf(x.decision!.exerciseId)}: {pct(x.decision!.from)} → {pct(x.decision!.to)} — {code(`reason.${x.decision!.reason}`)} ({t('{s} of {w} succeeded', { s: x.decision!.evidence.successes, w: x.decision!.evidence.window })})
                    </div>
                  ))}
                <p className="muted">{t('Challenge zone {lo}–{hi} % is a configurable research hypothesis, not a clinical target.', { lo: 70, hi: 80 })}</p>
              </div>
            </section>
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Sensors')}</h2>
              </div>
              <div className="card__body iv-small">
                {e.health?.placements.map((p) => (
                  <div key={p.placement}>
                    {code(`place.${p.placement}`)}: <span className={p.usable ? '' : 'iv-bad'}>{p.usable ? t('usable') : t('not usable')}</span> · {pct(p.score)}
                    {p.issues.length > 0 && <span className="muted"> · {p.issues.map((i) => code(`health.${i}`)).join(', ')}</span>}
                  </div>
                )) ?? <span className="muted">—</span>}
              </div>
            </section>
            {choreo && (
              <section className="card">
                <div className="card__header">
                  <h2 className="card__title">{t('Simulated child')}</h2>
                  <SimBadge />
                </div>
                <div className="card__body stack iv-small">
                  <select className="select" value={movement} onChange={(ev) => setMovement(ev.target.value)}>
                    {Object.values(MOVEMENTS).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <label className="iv-field">
                    <span>
                      {t('Range')} {pct(amp)}
                    </span>
                    <input type="range" min={0.4} max={1.1} step={0.05} value={amp} onChange={(ev) => setAmp(Number(ev.target.value))} />
                  </label>
                  <label className="row">
                    <input type="checkbox" checked={comp} onChange={(ev) => setComp(ev.target.checked)} /> {t('leans with the trunk')}
                  </label>
                  <label className="row">
                    <input type="checkbox" checked={tired} onChange={(ev) => setTired(ev.target.checked)} /> {t('gets tired')}
                  </label>
                  <Button icon={<Wand2 />} disabled={choreo.busy} onClick={() => choreo.perform(movement, tired ? 10 : 4, { restBetween: 1, style: { amplitude: amp, trunkCompensation: comp ? 0.15 : 0, fatigue: tired ? 0.04 : 0, slowing: tired ? 0.05 : 0 } })}>
                    {t('Perform {n} repetitions', { n: tired ? 10 : 4 })}
                  </Button>
                </div>
              </section>
            )}
            <section className="card">
              <div className="card__body row row--wrap">
                <Button icon={<RotateCcw />} onClick={() => session.recalibrate()}>
                  {t('Recalibrate')}
                </Button>
                <Button variant="primary" icon={<Save />} loading={saving} onClick={() => void onSave()}>
                  {t('Finish and save')}
                </Button>
                <LinkButton variant="ghost" href={href({ name: 'intel', patient: patientId })}>
                  {t('Leave without saving')}
                </LinkButton>
              </div>
            </section>
          </aside>
        </div>
      )}
    </div>
  );
}
