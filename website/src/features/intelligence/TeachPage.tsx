// Teach an exercise from a demonstration: connect → calibrate (3 s still) → record 3–5 repetitions → automatic
// analysis → review (repetitions found, reference shape with its natural variability, quality verdict with reasons,
// structured description, child explanations, game) → save or record again. Nothing is saved without the clinician.

import { CircleCheck, GraduationCap, PlugZap, RotateCcw, Save, Square, Wand2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { href, navigate } from '../../app/router';
import type { Locale } from '../../data/models';
import type { Placement, Side } from '../../devices/types';
import { PageHeader } from '../../layout/PageHeader';
import { useAppStore, useWorkspaceData } from '../../state/appStore';
import { Button } from '../../ui/Button';
import { newId } from '../../lib/ids';
import { childExplanation } from '../../intelligence/reference/describe';
import { generateGameSpec } from '../../intelligence/games/spec';
import { DEFAULT_COACH } from '../../intelligence/coach/coach';
import { MOVEMENTS } from '../../intelligence/sim/choreography';
import { column } from '../../intelligence/signal/features';
import type { DemonstrationRecord, ExerciseRecord, ReferenceRecord } from '../../intelligence/store/records';
import { DeviceLink, TeachRecorder, useControllerSnapshot, type SourceKind } from './controller';
import { EnvelopeChart, SERIES, TraceChart, ChartLegend } from './charts';
import { channelLabel, pct, SimBadge, StatusBadge, deg, sec, useActorName, useCode, useIT } from './common';
import { audit, base, exercisesOf, useIntelStore } from './store';

const SIM_MOVEMENTS = Object.keys(MOVEMENTS);

export function TeachPage({ patientId }: { patientId: string | null }) {
  const { t, locale } = useIT();
  const { ws, patients } = useWorkspaceData();
  const patient = patients.find((p) => p.id === patientId) ?? patients[0] ?? null;
  const [name, setName] = useState('');
  const [side, setSide] = useState<Side>(patient?.affectedSide === 'left' ? 'left' : 'right');
  const [source, setSource] = useState<SourceKind>(ws === 'demo' ? 'simulator' : useAppStore.getState().settings.preferredDevice === 'ble' ? 'ble' : 'usb');
  const [link, setLink] = useState<DeviceLink | null>(null);
  useEffect(() => () => void link?.dispose(), [link]);
  if (!patient) return <div className="page">{t('No patients yet')}</div>;

  return (
    <div className="page">
      <PageHeader title={t('Teach an exercise')} lead={t('Demonstrate the exercise 3–5 times with a short pause in the start position between repetitions. NeuroMove finds the repetitions, learns the typical movement and its natural variability, and checks whether the demonstration is good enough.')} back={{ href: href({ name: 'intel', patient: patient.id }), label: t('Movement intelligence') }} />
      {!link ? (
        <section className="card iv-narrow">
          <div className="card__body stack">
            <label className="iv-field">
              <span>{t('Child')}</span>
              <strong>{patient.code}</strong>
            </label>
            <label className="iv-field">
              <span>{t('Exercise name')}</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('e.g. Reach for the cup')} maxLength={80} />
            </label>
            <label className="iv-field">
              <span>{t('Arm with sensors')}</span>
              <select className="select" value={side} onChange={(e) => setSide(e.target.value as Side)}>
                <option value="right">{t('Right')}</option>
                <option value="left">{t('Left')}</option>
              </select>
            </label>
            <label className="iv-field">
              <span>{t('Sensors')}</span>
              <select className="select" value={source} onChange={(e) => setSource(e.target.value as SourceKind)}>
                <option value="usb">USB</option>
                <option value="ble">Bluetooth</option>
                <option value="simulator">{t('Simulator (recordings are labelled simulated)')}</option>
              </select>
            </label>
            <div className="row">
              <Button
                variant="primary"
                icon={<PlugZap />}
                disabled={!name.trim()}
                onClick={() => {
                  const l = new DeviceLink(source, side);
                  setLink(l);
                  void l.connect();
                }}
              >
                {t('Connect sensors')}
              </Button>
            </div>
          </div>
        </section>
      ) : (
        <Recorder link={link} name={name.trim()} side={side} patientId={patient.id} locale={locale} onRestart={() => setLink(null)} />
      )}
    </div>
  );
}

function Recorder({ link, name, side, patientId, locale, onRestart }: { link: DeviceLink; name: string; side: Side; patientId: string; locale: Locale; onRestart: () => void }) {
  const { t } = useIT();
  const dev = useControllerSnapshot(link);
  const rec = useMemo(() => new TeachRecorder(link), [link]);
  useEffect(() => () => rec.dispose(), [rec]);
  const snap = useControllerSnapshot(rec);
  const [movement, setMovement] = useState('raise_forward');
  const [reps, setReps] = useState(5);
  const [continuous, setContinuous] = useState(false);
  const choreo = link.choreography;
  const streaming = dev.status.phase === 'streaming';
  const code = useCode();

  return (
    <div className="stack">
      <section className="card">
        <div className="card__body row row--wrap row--between">
          <div className="row row--wrap">
            <span className={`badge ${streaming ? 'badge--good' : 'badge--outline'}`}>{code(`device.${dev.status.phase}`)}</span>
            {dev.simulated && <SimBadge />}
            {dev.status.sensors.map((s) => (
              <span key={s.placement} className={`badge ${s.online ? 'badge--outline' : 'badge--critical'}`}>
                {code(`place.${s.placement}`)}
              </span>
            ))}
          </div>
          <div className="row">
            {snap.stage === 'idle' && (
              <Button variant="primary" disabled={!streaming} onClick={() => rec.begin()}>
                {t('Calibrate and record')}
              </Button>
            )}
            {snap.stage === 'recording' && (
              <Button variant="primary" icon={<Square />} onClick={() => rec.finish()}>
                {t('Stop and analyse')}
              </Button>
            )}
          </div>
        </div>
      </section>

      {snap.stage === 'calibrating' && (
        <section className="card">
          <div className="card__body stack">
            <strong>{t('Sit upright, arms hanging relaxed, and keep still for 3 seconds.')}</strong>
            <div className="progress">
              <div className="progress__bar" style={{ width: `${Math.round(100 * snap.calibrationProgress)}%` }} />
            </div>
            {snap.moved && <div className="callout callout--warn">{t('Movement detected — calibration restarted. Please keep still.')}</div>}
          </div>
        </section>
      )}

      {snap.stage === 'recording' && (
        <section className="card">
          <div className="card__header">
            <h2 className="card__title">{t('Recording')} · {sec(snap.seconds)}</h2>
            {choreo && (
              <div className="row row--wrap">
                <select className="select" value={movement} onChange={(e) => setMovement(e.target.value)} aria-label={t('Simulated movement')}>
                  {SIM_MOVEMENTS.map((m) => (
                    <option key={m} value={m}>
                      {MOVEMENTS[m]?.label}
                    </option>
                  ))}
                </select>
                <select className="select" value={reps} onChange={(e) => setReps(Number(e.target.value))} aria-label={t('Repetitions')}>
                  {[2, 3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n}×
                    </option>
                  ))}
                </select>
                <label className="row iv-small">
                  <input type="checkbox" checked={continuous} onChange={(e) => setContinuous(e.target.checked)} /> {t('without pauses')}
                </label>
                <Button icon={<Wand2 />} disabled={choreo.busy} onClick={() => choreo.perform(movement, reps, { restBetween: continuous ? 0 : 1.1 })}>
                  {t('Simulated child: perform')}
                </Button>
              </div>
            )}
          </div>
          <div className="card__body">
            <TraceChart
              t={snap.trace.t}
              label={t('Live inclination of each segment')}
              series={(Object.keys(snap.trace.series) as Placement[]).map((p, i) => ({ label: code(`place.${p}`), values: snap.trace.series[p] ?? [], color: SERIES[i] }))}
            />
            <ChartLegend items={(Object.keys(snap.trace.series) as Placement[]).map((p, i) => ({ label: code(`place.${p}`), color: SERIES[i] as string }))} />
            <p className="muted iv-small">{t('Perform the exercise 3–5 times. Pause about one second in the start position between repetitions.')}</p>
          </div>
        </section>
      )}

      {snap.stage === 'analyzing' && <section className="card card__body">{t('Analysing the demonstration…')}</section>}
      {snap.stage === 'failed' && (
        <div className="callout callout--critical">
          {t('The recording could not be analysed ({reason}).', { reason: snap.error ?? '' })}{' '}
          <Button size="sm" icon={<RotateCcw />} onClick={() => rec.begin()}>
            {t('Record again')}
          </Button>
        </div>
      )}
      {snap.stage === 'done' && snap.result && <Review result={snap.result} name={name} side={side} patientId={patientId} simulated={dev.simulated} locale={locale} onRedo={() => rec.begin()} onRestart={onRestart} />}
    </div>
  );
}

function Review({ result, name, side, patientId, simulated, locale, onRedo, onRestart }: { result: NonNullable<ReturnType<TeachRecorder['getSnapshot']>['result']>; name: string; side: Side; patientId: string; simulated: boolean; locale: Locale; onRedo: () => void; onRestart: () => void }) {
  const { t } = useIT();
  const code = useCode();
  const actor = useActorName();
  const ws = useAppStore((s) => s.settings.workspace);
  const records = useIntelStore((s) => s.records);
  const save = useIntelStore((s) => s.save);
  const [acceptWarnings, setAcceptWarnings] = useState(false);
  const [saving, setSaving] = useState(false);
  const { features: fs, segmentation: seg, model, description } = result;
  const placements = fs.layout.placements;
  const status = model?.quality.status ?? 'rejected';
  const canSave = !!model && (status === 'accepted' || (status === 'provisional' && acceptWarnings));

  const onSave = async () => {
    if (!model || !description) return;
    setSaving(true);
    const existing = exercisesOf(records, ws, patientId).find((e) => e.name === name && e.side === side);
    const exId = existing?.id ?? newId('ix');
    const demoId = newId('id');
    const refId = newId('ir');
    const version = existing ? records.filter((r) => r.kind === 'reference' && (r as ReferenceRecord).exerciseId === exId).length + 1 : 1;
    const limits = existing?.limits ?? { ...DEFAULT_COACH.limits };
    const now = new Date().toISOString();
    const ex: ExerciseRecord = existing
      ? { ...existing, referenceId: refId, description, game: generateGameSpec(exId, model, description, limits) }
      : { ...base(ws, patientId, actor, 'ix'), id: exId, kind: 'exercise', name, side, referenceId: refId, description, limits, game: generateGameSpec(exId, model, description, limits), note: '', archived: false };
    const demo: DemonstrationRecord = {
      ...base(ws, patientId, actor, 'id'),
      id: demoId,
      kind: 'demonstration',
      exerciseId: exId,
      rateHz: result.rateHz,
      placements: result.placements,
      simulated,
      calibration: result.calibration,
      segmentation: { method: seg.method, confidence: seg.confidence, notes: seg.notes, reps: seg.reps.map((r) => ({ tStart: r.tStart, tEnd: r.tEnd, excursion: r.excursion, excluded: r.excluded })) },
      health: result.health,
      frames: result.frames.length,
    };
    const ref: ReferenceRecord = { ...base(ws, patientId, actor, 'ir'), id: refId, kind: 'reference', exerciseId: exId, demonstrationId: demoId, version, model, acceptedBy: actor, acceptedAt: now };
    const storage = useAppStore.getState().storage();
    // Raw samples first (chunked raw store), then the records in one batch
    if (storage) await storage.putRaw(demoId, result.frames).catch(() => undefined);
    const ok = await save([ex, demo, ref, audit(ws, patientId, actor, 'teach_exercise', exId, `v${version}${simulated ? ' simulated' : ''}`), audit(ws, patientId, actor, 'accept_reference', refId, status)]);
    setSaving(false);
    if (ok) navigate({ name: 'intel', patient: patientId });
  };

  const spans = seg.reps.map((r) => ({ from: r.tStart, to: r.tEnd, kind: r.excluded ? ('excluded' as const) : ('rep' as const), label: r.excluded ? code(`seg.excluded_small`) : undefined }));
  const activeIdx = model ? model.activeChannels.map((c) => model.shapeChannels.indexOf(c)) : [];

  return (
    <div className="stack">
      <section className="card">
        <div className="card__header">
          <h2 className="card__title">{t('Repetitions found')}</h2>
          <span className="muted">
            {t('{n} repetitions', { n: seg.reps.filter((r) => !r.excluded).length })} · {t('segmentation confidence')} {pct(seg.confidence)}
          </span>
        </div>
        <div className="card__body">
          <TraceChart t={fs.t} spans={spans} label={t('Inclination of each segment with the repetitions found')} series={placements.map((p, i) => ({ label: code(`place.${p}`), values: column(fs, `${p}.elev`), color: SERIES[i] }))} />
          <ChartLegend items={[...placements.map((p, i) => ({ label: code(`place.${p}`), color: SERIES[i] as string })), { label: t('repetition'), color: 'var(--brand-200)' }]} />
          {seg.notes.length > 0 && (
            <ul className="iv-notes">
              {seg.notes.map((n) => (
                <li key={n}>{code(`seg.${n}`)}</li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <div className="grid grid--main-side">
        <section className="card">
          <div className="card__header">
            <h2 className="card__title">{t('Reference movement')}</h2>
            <StatusBadge status={status} />
          </div>
          <div className="card__body stack">
            {!model ? (
              <p>{t('No reference could be built from this recording.')}</p>
            ) : (
              <>
                <p className="muted iv-small">{t('Black line: the typical movement (DTW barycenter of the repetitions). Band: ±2 SD of the demonstrations aligned to it — the natural variability that will not be penalised. Shaded: movement phases.')}</p>
                <div className="iv-envelopes">
                  {activeIdx.map((k) => (
                    <EnvelopeChart key={k} label={channelLabel(model.shapeChannels[k] as string, code)} mean={model.template.map((f) => f[k] as number)} sd={model.envelopeSd.map((f) => f[k] as number)} phases={model.phases} />
                  ))}
                </div>
                <dl className="kv">
                  <dt>{t('Repetitions used')}</dt>
                  <dd>
                    {model.quality.used} / {model.quality.found}
                  </dd>
                  <dt>{t('Typical duration')}</dt>
                  <dd>
                    {sec(model.duration.median)} ({sec(model.duration.min)}–{sec(model.duration.max)})
                  </dd>
                  <dt>{t('Movement size')}</dt>
                  <dd>{deg(model.excursion.median)}</dd>
                  <dt>{t('Consistency between repetitions')}</dt>
                  <dd>{pct(model.variability.medianRel)}</dd>
                  {model.quality.stability !== null && (
                    <>
                      <dt>{t('Reference stability (split-half)')}</dt>
                      <dd>{model.quality.stability.toFixed(2)}</dd>
                    </>
                  )}
                </dl>
                {model.quality.issues.length > 0 && (
                  <div className={`callout ${status === 'rejected' ? 'callout--critical' : 'callout--warn'}`}>
                    <div>
                      <div className="callout__title">{status === 'rejected' ? t('Not usable — please demonstrate again') : t('Usable with warnings')}</div>
                      <ul className="iv-notes">
                        {model.quality.issues.map((i) => (
                          <li key={i.code}>{code(`ref.${i.code}`)}</li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <aside className="stack">
          {description && model && (
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('What NeuroMove understood')}</h2>
              </div>
              <div className="card__body stack iv-small">
                <ul className="iv-notes">
                  {description.segments
                    .filter((s) => s.role !== 'stable')
                    .map((s) => (
                      <li key={s.placement}>
                        {code(`place.${s.placement}`)}: {t(s.role === 'primary' ? 'main mover' : 'also moves')} · {deg(s.range)}
                        {s.direction ? ` · ${code(`dir.${s.direction}`)}` : ''}
                        {s.axialRotation >= 30 ? ` · ${t('turns about its axis')} ${deg(s.axialRotation)}` : ''}
                      </li>
                    ))}
                  {description.elbow && (
                    <li>
                      {t('Elbow')}: {code(`elbow.${description.elbow.direction}`)} {deg(description.elbow.range)} ({t('estimated')})
                    </li>
                  )}
                  <li>
                    {t('Phases')}: {description.phases.map((p) => code(`phase.${p}`)).join(' → ')}
                  </li>
                  {description.holdSeconds >= 0.25 && (
                    <li>
                      {t('Hold')}: {sec(description.holdSeconds)}
                    </li>
                  )}
                </ul>
                <div>
                  <div className="iv-label">{t('For the child')}</div>
                  {(['kk', 'ru', 'en'] as Locale[]).map((l) => (
                    <p key={l} className={l === locale ? '' : 'muted'}>
                      <span className="badge badge--outline">{l.toUpperCase()}</span> {childExplanation(description, l)}
                    </p>
                  ))}
                </div>
                <div>
                  <div className="iv-label">{t('Measurement limitations')}</div>
                  <ul className="iv-notes">
                    {description.limitations.map((l) => (
                      <li key={l}>{code(`lim.${l}`)}</li>
                    ))}
                  </ul>
                </div>
                {model && <div className="muted">{t('Game')}: {code(`game.${generateGameSpec('x', model, description, DEFAULT_COACH.limits).mechanic}`)}</div>}
              </div>
            </section>
          )}
          <section className="card">
            <div className="card__body stack">
              {status === 'provisional' && (
                <label className="row iv-small">
                  <input type="checkbox" checked={acceptWarnings} onChange={(e) => setAcceptWarnings(e.target.checked)} /> {t('I reviewed the warnings and accept this reference as provisional')}
                </label>
              )}
              <Button variant="primary" icon={canSave ? <Save /> : <CircleCheck />} disabled={!canSave} loading={saving} onClick={() => void onSave()}>
                {t('Save exercise')}
              </Button>
              <Button icon={<RotateCcw />} onClick={onRedo}>
                {t('Record again')}
              </Button>
              <Button variant="ghost" icon={<GraduationCap />} onClick={onRestart}>
                {t('Change name or sensors')}
              </Button>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
