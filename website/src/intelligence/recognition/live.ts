// Live recognition in a continuous stream — the child does not choose the exercise first.
//
// At every boundary landmark (segmentation/units.ts: offset, return, home, timeout) the recogniser evaluates every
// candidate span that ends there and starts at an earlier, not yet consumed landmark within a window W
// (2.2 × the longest demonstrated duration + 1 s, ≥ 6 s). This covers repetitions made of one unit, of several units
// (holds, palm up/palm down) and continuous cycles, with arbitrary exercise order and transitions in between.
//
//   recognised / ambiguous  the candidate with the smallest δ/τ among all spans and exercises that passes open-set
//                           recognition (recognizer.ts) is emitted as a repetition; its span is consumed.
//   unknown                 movement that no exercise accepts is held back until the child rests ≥ 1.2 s or the
//                           pending movement is older than W, then reported as ONE unknown movement — with the nearest
//                           exercise for information and, if its start matches the beginning (outbound phase) of an
//                           exercise, as a possible incomplete attempt of it. Never forced into a class.

import type { ChannelLayout } from '../signal/features';
import type { ReferenceModel } from '../reference/build';
import { matchCandidate } from '../reference/match';
import { movementSpan, UnitSegmenter, type Boundary } from '../segmentation/units';
import { DEFAULT_RECOGNIZER, acceptanceRadius, recognize, type LibraryExercise, type Recognition, type RecognizerConfig } from './recognizer';

export interface LiveRepetitionEvent {
  kind: 'repetition';
  start: number;
  end: number;
  tStart: number;
  tEnd: number;
  recognition: Recognition;
  rows: number[][];
}

export interface LiveUnknownEvent {
  kind: 'unknown';
  start: number;
  end: number;
  tStart: number;
  tEnd: number;
  recognition: Recognition;
  /** The movement matches the beginning of this exercise but did not complete it. */
  incomplete: { id: string; delta: number } | null;
  rows: number[][];
}

/** A posture change that is not a cycle (e.g. bringing the forearm to horizontal, or back to rest). Informational. */
export interface LiveTransitionEvent {
  kind: 'transition';
  start: number;
  end: number;
  tStart: number;
  tEnd: number;
  /** Distance between the start and end postures, °. */
  change: number;
}

export type LiveRecognitionEvent = LiveRepetitionEvent | LiveUnknownEvent | LiveTransitionEvent;

export class LiveRecognizer {
  readonly segmenter: UnitSegmenter;
  private library: LibraryExercise[] = [];
  private readonly rows: number[][] = [];
  private readonly times: number[] = [];
  private bufStart = 0;
  private index = -1;
  private boundaries: Boundary[] = [];
  private consumed = 0;
  private lastOffset: Boundary | null = null;
  private window = 6;
  private restSince: number | null = null;

  constructor(
    readonly layout: ChannelLayout,
    readonly rateHz: number,
    library: readonly LibraryExercise[],
    private readonly cfg: RecognizerConfig = DEFAULT_RECOGNIZER,
  ) {
    this.segmenter = new UnitSegmenter({ layout, rateHz });
    this.setLibrary(library);
  }

  setLibrary(library: readonly LibraryExercise[]): void {
    this.library = [...library];
    const longest = Math.max(1, ...library.map((e) => e.model.duration.max || e.model.duration.median || 3));
    this.window = Math.max(6, 2.2 * longest + 1);
  }

  /** Restrict activity detection to usable placements (sensor health). */
  setActivityChannels(idx: readonly number[] | null): void {
    this.segmenter.setActivityChannels(idx);
  }

  get moving(): boolean {
    return this.segmenter.isMoving;
  }

  private rowsBetween(a: number, b: number): number[][] {
    return this.rows.slice(Math.max(0, a - this.bufStart), b - this.bufStart + 1);
  }

  private timeAt(i: number): number {
    return (this.times[Math.max(0, Math.min(this.times.length - 1, i - this.bufStart))] as number) ?? 0;
  }

  push(t: number, x: readonly number[]): LiveRecognitionEvent[] {
    this.index += 1;
    this.rows.push([...x]);
    this.times.push(t);
    const keep = Math.ceil((this.window + 4) * this.rateHz);
    while (this.rows.length > keep) {
      this.rows.shift();
      this.times.shift();
      this.bufStart += 1;
    }
    const step = this.segmenter.push(t, x);
    const events: LiveRecognitionEvent[] = [];
    for (const b of step.boundaries) {
      if (this.boundaries.some((q) => q.index === b.index)) continue;
      this.boundaries.push(b);
      if (b.kind === 'offset') this.lastOffset = b;
      if (b.kind !== 'onset') {
        const ev = this.evaluate(b);
        if (ev) events.push(ev);
      }
    }
    this.restSince = step.moving ? null : (this.restSince ?? t);
    const pending = this.boundaries.find((q) => q.index >= this.consumed && q.kind === 'onset');
    if (pending) {
      const restLong = this.restSince !== null && t - this.restSince >= 0.8 && this.segmenter.nearHome && this.lastOffset && this.lastOffset.index > pending.index;
      const tooOld = t - pending.t > this.window;
      if (restLong || tooOld) {
        const end = restLong ? (this.lastOffset as Boundary).index : this.index;
        const ev = this.flushUnknown(pending.index, end);
        if (ev) events.push(ev);
        this.consume(end);
      }
    }
    // Keep only boundaries inside the window
    this.boundaries = this.boundaries.filter((q) => q.index >= this.consumed && t - q.t <= this.window + 1);
    return events;
  }

  private consume(end: number): void {
    this.consumed = end;
    this.boundaries = this.boundaries.filter((q) => q.index >= end);
  }

  private evaluate(end: Boundary): LiveRepetitionEvent | null {
    if (this.library.length === 0) return null;
    let best: { rec: Recognition; s: number; e: number } | null = null;
    for (const a of this.boundaries) {
      if (a.index >= end.index || a.index < this.consumed) continue;
      if (end.t - a.t < 0.3 || end.t - a.t > this.window) continue;
      // Leading / trailing stillness is not part of the movement (it would inflate the duration)
      const [s, e] = movementSpan(this.rowsBetween(a.index, end.index), this.segmenter.speedIdx);
      const i0 = a.index + s;
      const i1 = a.index + e;
      const dur = this.timeAt(i1) - this.timeAt(i0);
      if (dur < 0.3) continue;
      const rec = recognize(this.rowsBetween(i0, i1), this.layout, dur, this.library, this.cfg);
      if ((rec.status !== 'recognized' && rec.status !== 'ambiguous') || !rec.best) continue;
      const r = rec.best.ratio;
      const br = best ? (best.rec.best as { ratio: number }).ratio : Infinity;
      if (r < br - 1e-9 || (Math.abs(r - br) < 1e-9 && best && i0 < best.s)) best = { rec, s: i0, e: i1 };
    }
    if (!best) return null;
    const ev: LiveRepetitionEvent = {
      kind: 'repetition',
      start: best.s,
      end: best.e,
      tStart: this.timeAt(best.s),
      tEnd: this.timeAt(best.e),
      recognition: best.rec,
      rows: this.rowsBetween(best.s, best.e),
    };
    this.consume(end.index);
    return ev;
  }

  private flushUnknown(start: number, end: number): LiveUnknownEvent | LiveTransitionEvent | null {
    if (end - start < 3) return null;
    const rows = this.rowsBetween(start, end);
    const dur = this.timeAt(end) - this.timeAt(start);
    const rec = recognize(rows, this.layout, dur, this.library, this.cfg);
    if (rec.excursion < this.cfg.minExcursion) return null;
    if (rec.status === 'recognized' || rec.status === 'ambiguous') return null;
    // A one-way posture change is a transition, not an unknown movement
    const sIdx = this.segmenter.shapeIdx;
    const a = sIdx.map((k) => (rows[0] as number[])[k] as number);
    const b = sIdx.map((k) => (rows.at(-1) as number[])[k] as number);
    const change = Math.hypot(...a.map((v, k) => (Number.isFinite(v) && Number.isFinite(b[k] as number) ? v - (b[k] as number) : 0)));
    if (change > Math.max(10, 0.6 * rec.excursion)) return { kind: 'transition', start, end, tStart: this.timeAt(start), tEnd: this.timeAt(end), change };
    return { kind: 'unknown', start, end, tStart: this.timeAt(start), tEnd: this.timeAt(end), recognition: rec, incomplete: incompleteAttempt(rows, this.layout, this.library, this.cfg), rows };
  }

  reset(): void {
    this.segmenter.reset();
    this.rows.length = 0;
    this.times.length = 0;
    this.bufStart = 0;
    this.index = -1;
    this.boundaries = [];
    this.consumed = 0;
    this.lastOffset = null;
  }
}

/** Does the movement match the BEGINNING (up to the end of the first movement phase) of an exercise? */
export function incompleteAttempt(rows: readonly (readonly number[])[], layout: ChannelLayout, library: readonly LibraryExercise[], cfg: RecognizerConfig = DEFAULT_RECOGNIZER): { id: string; delta: number } | null {
  let best: { id: string; delta: number } | null = null;
  for (const ex of library) {
    const first = ex.model.phases[0];
    if (!first || first.to >= 0.95) continue;
    const cut = Math.max(3, Math.round(first.to * (ex.model.template.length - 1)) + 1);
    const prefix: ReferenceModel = { ...ex.model, template: ex.model.template.slice(0, cut) };
    // Its own excursion, so δ is relative to the prefix size
    prefix.templateExcursion = Math.max(...prefix.template.map((f) => Math.hypot(...f.map((v, k) => v - ((prefix.template[0] as number[])[k] as number)))));
    const m = matchCandidate(rows, layout, prefix);
    if (!m || m.missing.length || m.startOffset > Math.max(25, 0.5 * ex.model.templateExcursion)) continue;
    if (m.delta <= acceptanceRadius(ex.model, cfg) && (!best || m.delta < best.delta)) best = { id: ex.id, delta: m.delta };
  }
  return best;
}

