// Research-ready export of intelligence sessions — CONSENTED participants only, pseudonymised, with a variable
// dictionary and provenance.
//
//   consent      only participants with an ACTIVE consent record that allows export (rehab ConsentRecord:
//                exportAllowed, status 'active', guardian permission obtained) are included; others are listed as
//                excluded with the reason. Withdrawn consent excludes the participant.
//   identity     participant → the study pseudonym from the consent record; never the name, code or app id.
//   time         calendar dates are replaced by the day offset from the participant's first exported session.
//   content      one row per repetition (derived metrics only — no raw sensor samples, no free text, no annotations).
//   provenance   engine version, reference id and version per row, recogniser status, simulated flag.

import type { ConsentRecord } from '../../rehab/model';
import type { IntelSessionRecord } from './records';

export const INTEL_EXPORT_FORMAT = 'neuromove-movement-intelligence-dataset';
export const INTEL_EXPORT_SCHEMA = 1;

export const DICTIONARY: [string, string, string][] = [
  ['participant', '—', 'Study pseudonym from the consent record'],
  ['day', 'days', 'Days since the participant’s first exported session (dates removed)'],
  ['session', '—', 'Session number within the participant, 1-based'],
  ['simulated', 'bool', 'true = recorded from the simulator, not a child'],
  ['exercise', '—', 'Learned exercise id (clinic library)'],
  ['reference', '—', 'Reference model id used for this repetition'],
  ['recognition', '—', 'recognized | ambiguous (open-set recogniser status)'],
  ['margin', '0–1', '1 − δ/τ: depth inside the acceptance radius'],
  ['duration_s', 's', 'Movement onset → offset at 5 % of peak Σ|ω|'],
  ['tempo_ratio', 'ratio', 'Duration / median demonstrated duration'],
  ['amplitude_ratio', 'ratio', 'Excursion / median demonstrated excursion'],
  ['shape_delta', 'ratio', 'RMS deviation after scaling and DTW alignment / movement size'],
  ['within_envelope', '0–1', 'Share of aligned samples inside the demonstration envelope'],
  ['peak_speed_dps', '°/s', 'Peak of Σ|ω| over segments'],
  ['sparc', '—', 'SPARC smoothness of Σ|ω| (closer to 0 = smoother)'],
  ['submovements', 'count', 'Velocity peaks'],
  ['trunk_peak_deg', '°', 'Peak trunk inclination from calibration (empty without trunk sensor)'],
  ['signal_quality', '0–1', 'Sensor health × completeness'],
  ['counted', 'bool', 'Counted by the coach (trustworthy data)'],
  ['success', 'bool', 'Reached the coach target without flagged deviations'],
  ['target', 'ratio', 'Coach target at that repetition'],
  ['deviations', '—', 'Deviation codes separated by |'],
  ['engine_version', '—', 'Algorithm versions that produced the row'],
];

export interface ExportResult {
  json: string;
  csv: string;
  included: string[];
  excluded: { participantId: string; reason: 'no_consent' | 'export_not_allowed' | 'withdrawn' | 'no_guardian_permission' }[];
}

function csvCell(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = String(v);
  // Neutralise spreadsheet formulas and quote
  const safe = /^[=+\-@]/.test(s) && typeof v === 'string' ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function exportDataset(sessions: readonly IntelSessionRecord[], consents: readonly ConsentRecord[], now = new Date()): ExportResult {
  const byP = new Map<string, IntelSessionRecord[]>();
  for (const s of sessions) byP.set(s.participantId, [...(byP.get(s.participantId) ?? []), s]);
  const included: string[] = [];
  const excluded: ExportResult['excluded'] = [];
  const rows: Record<string, string | number | boolean | null>[] = [];
  for (const [pid, list] of byP) {
    const c = consents.filter((x) => x.participantId === pid).sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
    if (!c) {
      excluded.push({ participantId: pid, reason: 'no_consent' });
      continue;
    }
    if (c.status !== 'active') {
      excluded.push({ participantId: pid, reason: 'withdrawn' });
      continue;
    }
    if (!c.guardianPermission.obtained) {
      excluded.push({ participantId: pid, reason: 'no_guardian_permission' });
      continue;
    }
    if (!c.exportAllowed) {
      excluded.push({ participantId: pid, reason: 'export_not_allowed' });
      continue;
    }
    included.push(c.pseudonym);
    const ordered = [...list].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const day0 = Date.parse((ordered[0] as IntelSessionRecord).startedAt);
    ordered.forEach((s, si) => {
      for (const r of s.reps) {
        const a = r.analysis;
        rows.push({
          participant: c.pseudonym,
          day: Math.floor((Date.parse(s.startedAt) - day0) / 86_400_000),
          session: si + 1,
          simulated: s.simulated,
          exercise: r.exerciseId,
          reference: s.library.find((l) => l.exerciseId === r.exerciseId)?.referenceId ?? null,
          recognition: r.recognition.status,
          margin: r.recognition.margin,
          duration_s: a.duration,
          tempo_ratio: a.tempoRatio,
          amplitude_ratio: a.amplitudeRatio,
          shape_delta: a.shapeDeviation,
          within_envelope: a.withinEnvelope,
          peak_speed_dps: a.peakSpeed,
          sparc: a.smoothness,
          submovements: a.submovements,
          trunk_peak_deg: a.trunkPeak,
          signal_quality: a.signalQuality,
          counted: r.counted,
          success: r.success,
          target: r.target,
          deviations: a.deviations.map((d) => d.code).join('|'),
          engine_version: s.engineVersion,
        });
      }
    });
  }
  const cols = DICTIONARY.map((d) => d[0]);
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c] as never)).join(','))].join('\n');
  const json = JSON.stringify(
    {
      format: INTEL_EXPORT_FORMAT,
      schema: INTEL_EXPORT_SCHEMA,
      exportedOn: now.toISOString().slice(0, 10),
      dictionary: DICTIONARY.map(([name, unit, definition]) => ({ name, unit, definition })),
      participants: included,
      rows,
      notes: ['Derived metrics only; no raw sensor data, names, codes, dates or free text.', 'Recognition thresholds were calibrated on simulated data.'],
    },
    null,
    1,
  );
  return { json, csv, included, excluded };
}
