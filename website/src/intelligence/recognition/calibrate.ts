// Calibration of the open-set recogniser's thresholds against LABELLED data — thresholds are chosen by measured
// performance, never because a number looks reasonable.
//
// Input: a library and labelled candidate movements (label = exercise id, or null for a movement the library does not
// contain). For every (k, floor) on a grid the recogniser is re-run and scored:
//   knownCorrect   recognised with the right exercise (fraction of known candidates)
//   knownAmbiguous ambiguous with the right exercise among the two
//   knownWrong     recognised (or ambiguous) as a DIFFERENT exercise — the worst error
//   knownRejected  called unknown / insufficient
//   unknownReject  unknown movements correctly rejected
// Objective = ½ knownCorrect + ½ unknownReject − 2 · knownWrong − 1 · unknownAccepted·0 (already in unknownReject).
// Wrong-class acceptance is penalised twice as hard as a rejection: telling a child "good, the same movement again"
// about the wrong movement is worse than saying nothing.
//
// The result is a table the UI and documentation show; the chosen point is stored with the version of the recogniser.

import type { ChannelLayout } from '../signal/features';
import { DEFAULT_RECOGNIZER, recognize, type LibraryExercise, type RecognizerConfig } from './recognizer';

export interface LabeledCandidate {
  rows: number[][];
  layout: ChannelLayout;
  duration: number;
  label: string | null;
}

export interface CalibrationPoint {
  k: number;
  floor: number;
  theta: number;
  knownCorrect: number;
  knownAmbiguous: number;
  knownWrong: number;
  knownRejected: number;
  unknownReject: number;
  objective: number;
}

export function evaluateRecognizer(library: readonly LibraryExercise[], cands: readonly LabeledCandidate[], cfg: RecognizerConfig): CalibrationPoint {
  let known = 0;
  let unknown = 0;
  let kc = 0;
  let ka = 0;
  let kw = 0;
  let kr = 0;
  let ur = 0;
  for (const c of cands) {
    const r = recognize(c.rows, c.layout, c.duration, library, cfg);
    if (c.label === null) {
      unknown += 1;
      if (r.status === 'unknown' || r.status === 'insufficient') ur += 1;
      continue;
    }
    known += 1;
    if (r.status === 'recognized') {
      if (r.best?.id === c.label) kc += 1;
      else kw += 1;
    } else if (r.status === 'ambiguous') {
      if (r.best?.id === c.label || r.second?.id === c.label) ka += 1;
      else kw += 1;
    } else kr += 1;
  }
  const f = (x: number, n: number) => (n ? x / n : NaN);
  const p = {
    k: cfg.k,
    floor: cfg.floor,
    theta: cfg.theta,
    knownCorrect: f(kc, known),
    knownAmbiguous: f(ka, known),
    knownWrong: f(kw, known),
    knownRejected: f(kr, known),
    unknownReject: f(ur, unknown),
  };
  return { ...p, objective: 0.5 * (p.knownCorrect || 0) + 0.5 * (Number.isFinite(p.unknownReject) ? p.unknownReject : 1) - 2 * (p.knownWrong || 0) };
}

export function calibrateRecognizer(
  library: readonly LibraryExercise[],
  cands: readonly LabeledCandidate[],
  grid: { k: readonly number[]; floor: readonly number[]; theta: readonly number[] } = { k: [2, 4, 8], floor: [0.2, 0.25, 0.3, 0.35, 0.4, 0.5], theta: [0, 0.2, 0.35, 0.5, 0.7] },
): { best: CalibrationPoint; table: CalibrationPoint[]; config: RecognizerConfig } {
  const table: CalibrationPoint[] = [];
  for (const k of grid.k) for (const floor of grid.floor) for (const theta of grid.theta) table.push(evaluateRecognizer(library, cands, { ...DEFAULT_RECOGNIZER, k, floor, theta }));
  // Ties → the more conservative (smaller) radius, then the smaller ambiguity requirement
  const best = [...table].sort((a, b) => b.objective - a.objective || a.floor - b.floor || a.k - b.k || a.theta - b.theta)[0] as CalibrationPoint;
  return { best, table, config: { ...DEFAULT_RECOGNIZER, k: best.k, floor: best.floor, theta: best.theta } };
}
