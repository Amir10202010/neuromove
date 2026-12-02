// Session replay: every recognised repetition with its analysis; best / most deviated / typical repetitions picked from
// the REAL recorded data; a synchronised replay of the repetition against its reference (DTW-aligned ghost), per-
// channel overlays inside the demonstrated envelope, phase-localised deviations, and annotations on the timeline.

import { Pause, Play, StickyNote } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { href } from '../../app/router';
import { PageHeader } from '../../layout/PageHeader';
import { Button } from '../../ui/Button';
import { matchCandidate } from '../../intelligence/reference/match';
import type { ChannelId, ChannelLayout } from '../../intelligence/signal/features';
import type { IntelSessionRecord, ReferenceRecord } from '../../intelligence/store/records';
import type { RepEntry } from '../../intelligence/engine/engine';
import { MovementView3D } from './MovementView3D';
import { skeletonFromShape } from './pose';
import { EnvelopeChart, PhaseBars } from './charts';
import { channelLabel, pct, sec, SimBadge, useActorName, useCode, useIT } from './common';
import { audit, useIntelStore } from './store';

export function SessionReplayPage({ id }: { id: string }) {
  const { t, locale } = useIT();
  const code = useCode();
  const actor = useActorName();
  const records = useIntelStore((s) => s.records);
  const save = useIntelStore((s) => s.save);
  const session = records.find((r): r is IntelSessionRecord => r.kind === 'isession' && r.id === id) ?? null;
  const [sel, setSel] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const nameOf = (x: string | null | undefined) => (x ? ((records.find((r) => r.id === x && r.kind === 'exercise') as { name?: string } | undefined)?.name ?? x) : '—');

  const picks = useMemo(() => {
    if (!session) return [];
    const out: { label: string; index: number }[] = [];
    const byEx = new Map<string, RepEntry[]>();
    for (const r of session.reps) if (r.counted) byEx.set(r.exerciseId, [...(byEx.get(r.exerciseId) ?? []), r]);
    for (const [ex, reps] of byEx) {
      if (reps.length === 0) continue;
      const best = [...reps].sort((a, b) => a.analysis.shapeDeviation - b.analysis.shapeDeviation)[0] as RepEntry;
      const worst = [...reps].sort((a, b) => b.analysis.shapeDeviation - a.analysis.shapeDeviation)[0] as RepEntry;
      const amps = reps.map((r) => r.analysis.amplitudeRatio).sort((a, b) => a - b);
      const med = amps[Math.floor(amps.length / 2)] as number;
      const typical = [...reps].sort((a, b) => Math.abs(a.analysis.amplitudeRatio - med) - Math.abs(b.analysis.amplitudeRatio - med))[0] as RepEntry;
      out.push({ label: `${nameOf(ex)}: ${t('closest to reference')}`, index: best.index }, { label: `${nameOf(ex)}: ${t('most deviated')}`, index: worst.index }, { label: `${nameOf(ex)}: ${t('typical range')}`, index: typical.index });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, records, locale]);

  if (!session) return <div className="page">{t('Session not found.')}</div>;
  const rep = sel === null ? (session.reps[0] ?? null) : (session.reps.find((r) => r.index === sel) ?? null);
  const refRec = rep ? (records.find((r) => r.kind === 'reference' && r.id === session.library.find((l) => l.exerciseId === rep.exerciseId)?.referenceId) as ReferenceRecord | undefined) : undefined;
  const shapeChannels = (session.layout?.channels ?? []).filter((c) => c.endsWith('.ant') || c.endsWith('.lat') || c.endsWith('.flex')) as ChannelId[];
  const side = shapeChannels.some((c) => c.includes('_l.')) ? 'left' : 'right';

  return (
    <div className="page">
      <PageHeader
        title={`${t('Session')} ${new Date(session.startedAt).toLocaleString(locale === 'en' ? 'en-GB' : locale === 'kk' ? 'kk-KZ' : 'ru-RU')}`}
        lead={`${sec(session.duration)} · ${t('{n} repetitions', { n: session.reps.length })} · ${t('{n} unknown', { n: session.unknowns.length })}`}
        back={{ href: href({ name: 'intelPatient', id: session.participantId }), label: t('Movement insights') }}
        eyebrow={session.simulated ? <SimBadge /> : undefined}
      />
      <div className="grid grid--main-side">
        <div className="stack">
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">{t('Replay')}</h2>
              <div className="row row--wrap">
                {picks.map((p) => (
                  <button key={p.label} type="button" className={`chip ${rep?.index === p.index ? 'is-active' : ''}`} onClick={() => setSel(p.index)}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="card__body">{rep && refRec ? <Replay rep={rep} refRec={refRec} shapeChannels={shapeChannels} side={side} name={nameOf(rep.exerciseId)} /> : <p className="muted">{t('Select a repetition.')}</p>}</div>
          </section>
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">{t('All repetitions')}</h2>
            </div>
            <div className="table-wrap">
              <table className="table iv-table">
                <thead>
                  <tr>
                    <th>{t('Time')}</th>
                    <th>{t('Exercise')}</th>
                    <th>{t('Recognition')}</th>
                    <th className="num">{t('Range')}</th>
                    <th className="num">{t('Shape δ')}</th>
                    <th>{t('Notes')}</th>
                  </tr>
                </thead>
                <tbody>
                  {session.reps.map((r) => (
                    <tr key={r.index} className={`is-clickable ${rep?.index === r.index ? 'is-selected' : ''}`} onClick={() => setSel(r.index)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && setSel(r.index)}>
                      <td className="num">{sec(r.tStart)}</td>
                      <td>{nameOf(r.exerciseId)}</td>
                      <td>{code(`rec.${r.recognition.status}`)}</td>
                      <td className="num">{pct(r.analysis.amplitudeRatio)}</td>
                      <td className="num">{r.analysis.shapeDeviation.toFixed(2)}</td>
                      <td className="iv-small">{r.analysis.deviations.map((d) => code(`dev.${d.code}`) + (d.phase ? ` (${code(`phase.${d.phase}`)})` : '')).join('; ') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
        <aside className="stack">
          {rep && (
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Repetition analysis')}</h2>
              </div>
              <div className="card__body stack iv-small">
                <dl className="kv">
                  <dt>{t('Range vs demonstration')}</dt>
                  <dd>{pct(rep.analysis.amplitudeRatio)}</dd>
                  <dt>{t('Tempo vs demonstration')}</dt>
                  <dd>{rep.analysis.tempoRatio.toFixed(2)}×</dd>
                  <dt>{t('Shape deviation δ')}</dt>
                  <dd>{rep.analysis.shapeDeviation.toFixed(3)}</dd>
                  <dt>{t('Inside the demonstrated envelope')}</dt>
                  <dd>{pct(rep.analysis.withinEnvelope)}</dd>
                  <dt>{t('Smoothness (SPARC), vs reference')}</dt>
                  <dd>
                    {Number.isFinite(rep.analysis.smoothness) ? rep.analysis.smoothness.toFixed(2) : '—'} ({rep.analysis.smoothnessDelta >= 0 ? '+' : ''}
                    {Number.isFinite(rep.analysis.smoothnessDelta) ? rep.analysis.smoothnessDelta.toFixed(2) : '—'})
                  </dd>
                  <dt>{t('Velocity peaks')}</dt>
                  <dd>{rep.analysis.submovements}</dd>
                  <dt>{t('Trunk vs demonstration')}</dt>
                  <dd>{rep.analysis.trunkExcess === null ? '—' : `${rep.analysis.trunkExcess >= 0 ? '+' : ''}${Math.round(rep.analysis.trunkExcess)}°`}</dd>
                  <dt>{t('Signal quality')}</dt>
                  <dd>{pct(rep.analysis.signalQuality)}</dd>
                  <dt>{t('Recognition margin')}</dt>
                  <dd>{pct(rep.recognition.margin)}</dd>
                </dl>
                <PhaseBars phases={rep.analysis.phaseDeviation} label={t('Deviation per phase')} names={(k) => code(`phase.${k}`)} />
                <p className="muted">{t('δ is the RMS difference after time alignment and amplitude scaling, as a share of the movement size. It describes similarity to the demonstrated pattern, not quality of movement.')}</p>
              </div>
            </section>
          )}
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">{t('Coach')}</h2>
            </div>
            <div className="card__body iv-small stack">
              {session.coach.map((c) => (
                <div key={c.exerciseId}>
                  <strong>{nameOf(c.exerciseId)}</strong>: {t('target')} {pct(c.target)} · {t('{a} of {b} reached', { a: c.successes, b: c.counted })} · {code(`fatigue.${c.fatigue.state}`)}
                </div>
              ))}
              {session.decisions.map((d, i) => (
                <div key={i} className="muted">
                  {sec(d.t)} · {nameOf(d.exerciseId)}: {pct(d.from)} → {pct(d.to)} — {code(`reason.${d.reason}`)}
                </div>
              ))}
              <div className="muted">{t('{n} feedback messages', { n: session.feedback.length })}</div>
            </div>
          </section>
          {session.unknowns.length > 0 && (
            <section className="card">
              <div className="card__header">
                <h2 className="card__title">{t('Unknown movements')}</h2>
              </div>
              <div className="card__body iv-small">
                {session.unknowns.map((u, i) => (
                  <div key={i}>
                    {sec(u.tStart)}–{sec(u.tEnd)} · {u.incomplete ? `${t('possibly an incomplete attempt of')} ${nameOf(u.incomplete)}` : `${t('nearest, not chosen')}: ${nameOf(u.nearest)}`}
                  </div>
                ))}
              </div>
            </section>
          )}
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">
                <StickyNote aria-hidden size={16} /> {t('Annotations')}
              </h2>
            </div>
            <div className="card__body stack iv-small">
              {session.annotations.map((a, i) => (
                <div key={i}>
                  <span className="num">{sec(a.t)}</span> — {a.text} <span className="muted">({a.author})</span>
                </div>
              ))}
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!note.trim()) return;
                  const at = rep ? rep.tStart : 0;
                  void save([{ ...session, annotations: [...session.annotations, { t: at, text: note.trim().slice(0, 500), author: actor }] }, audit(session.workspace, session.participantId, actor, 'save_session', session.id, 'annotation')]);
                  setNote('');
                }}
              >
                <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={rep ? t('Note at {t}', { t: sec(rep.tStart) }) : t('Note')} aria-label={t('Annotation')} />
                <Button type="submit">{t('Add')}</Button>
              </form>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function Replay({ rep, refRec, shapeChannels, side, name }: { rep: RepEntry; refRec: ReferenceRecord; shapeChannels: ChannelId[]; side: 'left' | 'right'; name: string }) {
  const { t } = useIT();
  const code = useCode();
  const model = refRec.model;
  const [speed, setSpeed] = useState(1);
  const [playing, setPlaying] = useState(true);
  const [k, setK] = useState(0);
  const n = rep.rows.length;
  // Align the repetition to its reference (same matching as recognition) → template index per sample
  const align = useMemo(() => {
    const layout: ChannelLayout = { channels: shapeChannels, placements: [], joints: [] };
    const m = matchCandidate(rep.rows, layout, model);
    const map = new Array<number>(n).fill(0);
    if (m) for (const [i, j] of m.path) if (map[i] === 0 || j < (map[i] as number)) map[i] = j;
    for (let i = 1; i < n; i++) if ((map[i] as number) < (map[i - 1] as number)) map[i] = map[i - 1] as number;
    // Overlay per channel: candidate values averaged per template index
    const over = model.shapeChannels.map(() => new Array<number>(model.template.length).fill(NaN));
    if (m) {
      const sums = model.shapeChannels.map(() => new Array<number>(model.template.length).fill(0));
      const cnt = new Array<number>(model.template.length).fill(0);
      for (const [i, j] of m.path) {
        cnt[j] = (cnt[j] as number) + 1;
        model.shapeChannels.forEach((c, q) => {
          const ci = shapeChannels.indexOf(c);
          if (ci >= 0) (sums[q] as number[])[j] = ((sums[q] as number[])[j] as number) + ((rep.rows[i] as number[])[ci] as number);
        });
      }
      model.shapeChannels.forEach((_, q) => {
        for (let j = 0; j < model.template.length; j++) (over[q] as number[])[j] = (cnt[j] as number) ? ((sums[q] as number[])[j] as number) / (cnt[j] as number) : NaN;
      });
    }
    return { map, over };
  }, [rep, model, shapeChannels, n]);

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => setK((x) => (x + 1) % Math.max(1, n)), 40 / speed);
    return () => clearInterval(id);
  }, [playing, speed, n]);

  const kk = Math.min(k, n - 1);
  const live = skeletonFromShape(shapeChannels, rep.rows[kk] ?? [], side);
  const ghost = skeletonFromShape(model.shapeChannels, model.template[align.map[kk] ?? 0] ?? [], side);
  const activeIdx = model.activeChannels.map((c) => model.shapeChannels.indexOf(c));
  return (
    <div className="stack">
      <div className="row row--wrap row--between">
        <strong>{name}</strong>
        <div className="row">
          <Button size="sm" icon={playing ? <Pause /> : <Play />} onClick={() => setPlaying(!playing)}>
            {playing ? t('Pause') : t('Play')}
          </Button>
          {[0.5, 1, 2].map((s) => (
            <button key={s} type="button" className={`chip ${speed === s ? 'is-active' : ''}`} onClick={() => setSpeed(s)}>
              {s}×
            </button>
          ))}
          <input type="range" min={0} max={Math.max(0, n - 1)} value={kk} onChange={(e) => (setPlaying(false), setK(Number(e.target.value)))} aria-label={t('Position in the repetition')} />
        </div>
      </div>
      <MovementView3D live={live} ghost={ghost} label={t('Repetition replay against the reference')} legend={{ measured: t('this repetition'), estimated: t('estimated (elbow hinge model)'), reference: t('reference, time-aligned'), heading: t('heading not measured') }} height={300} />
      <div className="iv-envelopes">
        {activeIdx.map((q) => (
          <EnvelopeChart key={q} label={channelLabel(model.shapeChannels[q] as string, code)} mean={model.template.map((f) => f[q] as number)} sd={model.envelopeSd.map((f) => f[q] as number)} overlay={align.over[q]} phases={model.phases} />
        ))}
      </div>
    </div>
  );
}
