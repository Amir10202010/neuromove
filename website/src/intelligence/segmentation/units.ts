// Movement units and boundary landmarks — exercise-agnostic segmentation of a feature stream.
//
// No exercise-specific threshold is involved. Two signals are computed from the representation (signal/features.ts):
//
//   activity a(t)   Σ |ω| over the usable segments, °/s (measured). Onset when a > on (15 °/s, or noise floor + 10 °/s
//                   if higher); rest when a < off (10 °/s / floor + 6) for ≥ 0.25 s (hysteresis).
//   excursion d(t)  Euclidean distance in the position-like channels (tilt vectors, elbow) between the current posture
//                   and an anchor posture, °.
//
// Boundary landmarks (candidate repetition boundaries) are emitted at:
//   onset    the body leaves rest;
//   offset   the body comes to rest — anywhere, including a hold at the end of the range;
//   return   continuous motion passes back through the posture the unit started from (local minimum of d ≤ max(6°,
//            25 % of the unit's peak) after the peak exceeded the minimum excursion) — splits cycles without a pause;
//   home     continuous motion passes through the BOUT HOME — the posture of the last rest ≥ 0.6 s near the previous
//            home, or of any rest ≥ 3 s (a new posture). End-range holds do not move it. Catches the start posture of
//            continuous repetitions that pause only at the end of the range;
//   timeout  safety split after 12 s of uninterrupted motion.
// A movement UNIT is the span between consecutive onset/offset/return/timeout landmarks with a peak excursion ≥ 10°
// (smaller = tremor, sway, noise — discarded). A unit whose end posture is far from its start (closure > max(10°,
// 35 % of its peak)) is a TRANSITION (raise-and-hold, positioning the forearm before turning the palm).
//
// One repetition may span one unit (raise and lower), several (raise, hold, lower; palm up, then palm down) or start
// at a 'home' landmark inside a unit. Which boundaries delimit repetitions is decided downstream — by the start-posture
// analysis in demonstrations (demo.ts) and by template matching over candidate spans in live recognition
// (recognition/live.ts).

import { channelDef, type ChannelLayout } from '../signal/features';

export interface UnitSegmenterOptions {
  layout: ChannelLayout;
  rateHz: number;
  onDps?: number;
  offDps?: number;
  restSec?: number;
  minExcursion?: number;
  returnFrac?: number;
  maxSec?: number;
  /** Rest that defines a new bout home, s. */
  homeRestSec?: number;
}

export type BoundaryKind = 'onset' | 'offset' | 'return' | 'home' | 'timeout';

export interface Boundary {
  index: number;
  t: number;
  kind: BoundaryKind;
}

export type UnitEnd = 'rest' | 'return' | 'timeout';

export interface MovementUnit {
  /** Sample indices in the feature stream (inclusive). */
  start: number;
  end: number;
  tStart: number;
  tEnd: number;
  /** Largest distance from the anchor posture, °. */
  peak: number;
  /** Distance of the end posture from the anchor, °. */
  closure: number;
  endReason: UnitEnd;
  transition: boolean;
  /** Anchor posture = start posture (position-like channels, order of `UnitSegmenter.shapeIdx`). */
  anchor: number[];
  /** Posture at the end of the unit (same channels). */
  endPosture: number[];
}

export interface SegmenterStep {
  unit: MovementUnit | null;
  boundaries: Boundary[];
  /** Activity of this sample, °/s. */
  activity: number;
  moving: boolean;
}

export class UnitSegmenter {
  readonly shapeIdx: number[];
  readonly speedIdx: number[];
  private readonly on: number;
  private readonly off: number;
  private readonly restN: number;
  private readonly minExc: number;
  private readonly retFrac: number;
  private readonly maxN: number;
  private readonly homeN: number;
  private i = -1;
  private moving = false;
  private quietRun = 0;
  private restRun = 0;
  private anchor: number[] | null = null;
  private home: number[] | null = null;
  private start = 0;
  private peak = 0;
  private homePeak = 0;
  /** Largest distance from home in the previous bout segment (scale for "near home"). */
  private lastHomePeak = 0;
  private d1 = Infinity;
  private d2 = Infinity;
  private h1 = Infinity;
  private h2 = Infinity;
  private lastHomeMark = -Infinity;
  private lastPosture: number[] = [];
  private readonly times: number[] = [];
  private readonly postures: number[][] = [];
  private floor: number[] = [];
  private mask: Set<number> | null = null;

  constructor(opts: UnitSegmenterOptions) {
    const ch = opts.layout.channels;
    this.shapeIdx = ch.map((c, i) => (channelDef(c).shape ? i : -1)).filter((i) => i >= 0);
    this.speedIdx = ch.map((c, i) => (channelDef(c).kind === 'speed' ? i : -1)).filter((i) => i >= 0);
    this.on = opts.onDps ?? 15;
    this.off = opts.offDps ?? 10;
    this.restN = Math.max(2, Math.round((opts.restSec ?? 0.25) * opts.rateHz));
    this.minExc = opts.minExcursion ?? 10;
    this.retFrac = opts.returnFrac ?? 0.25;
    this.maxN = Math.round((opts.maxSec ?? 12) * opts.rateHz);
    this.homeN = Math.round((opts.homeRestSec ?? 0.6) * opts.rateHz);
  }

  /** Restrict the activity signal to these speed-channel indices (usable placements); null = all. */
  setActivityChannels(idx: readonly number[] | null): void {
    this.mask = idx ? new Set(idx) : null;
  }

  get isMoving(): boolean {
    return this.moving;
  }

  get currentStart(): number | null {
    return this.moving ? this.start : null;
  }

  /** Current excursion from the anchor posture, °. */
  get excursion(): number {
    return this.anchor ? postureDistance(this.lastPosture, this.anchor) : 0;
  }

  get boutHome(): number[] | null {
    return this.home;
  }

  /** The current posture is near the bout home (within max(10°, 30 % of the last excursion from it)). */
  get nearHome(): boolean {
    if (!this.home) return true;
    return postureDistance(this.lastPosture, this.home) <= Math.max(10, 0.3 * Math.max(this.lastHomePeak, this.homePeak));
  }

  activity(x: readonly number[]): number {
    let s = 0;
    for (const k of this.speedIdx) {
      if (this.mask && !this.mask.has(k)) continue;
      const v = x[k] as number;
      if (Number.isFinite(v)) s += v;
    }
    return s;
  }

  /** Time of a past sample index (kept for the last ~15 s). */
  timeAt(index: number): number {
    const k = this.times.length - 1 - (this.i - index);
    return (this.times[Math.max(0, Math.min(this.times.length - 1, k))] as number) ?? 0;
  }

  postureAt(index: number): number[] {
    const k = this.postures.length - 1 - (this.i - index);
    return this.postures[Math.max(0, Math.min(this.postures.length - 1, k))] ?? this.lastPosture;
  }

  push(t: number, x: readonly number[]): SegmenterStep {
    this.i += 1;
    const posture = this.shapeIdx.map((k) => x[k] as number);
    this.lastPosture = posture;
    this.times.push(t);
    this.postures.push(posture);
    const keep = this.maxN + this.restN * 4 + 400;
    if (this.times.length > keep) {
      this.times.shift();
      this.postures.shift();
    }
    const boundaries: Boundary[] = [];
    let unit: MovementUnit | null = null;
    const a = this.activity(x);
    if (!this.moving) {
      this.floor.push(a);
      if (this.floor.length > 200) this.floor.shift();
    }
    const fl = lowQuantile(this.floor);
    const on = Math.max(this.on, fl + 10);
    const off = Math.max(this.off, fl + 6);

    if (!this.moving) {
      this.restRun += 1;
      if (!this.anchor) this.anchor = posture.slice();
      else for (let k = 0; k < posture.length; k++) if (Number.isFinite(posture[k] as number)) this.anchor[k] = 0.8 * (this.anchor[k] as number) + 0.2 * (posture[k] as number);
      // A rest refreshes the bout home when it is near the current home (≥ 0.6 s) or long enough to be a new
      // posture (≥ 3 s). An end-range hold far from home (raise, hold, lower) must not become home.
      if (!this.home) this.home = (this.anchor as number[]).slice();
      else if (this.restRun >= this.homeN) {
        const far = postureDistance(this.anchor as number[], this.home) > Math.max(6, 0.3 * this.lastHomePeak);
        if (!far || this.restRun >= this.homeN * 5) this.home = (this.anchor as number[]).slice();
      }
      if (a > on) {
        this.moving = true;
        this.start = Math.max(0, this.i - 1);
        this.peak = 0;
        if (this.homePeak > 0) this.lastHomePeak = this.homePeak;
        this.homePeak = this.home ? postureDistance(posture, this.home) : 0;
        this.d1 = this.d2 = this.h1 = this.h2 = Infinity;
        this.quietRun = 0;
        boundaries.push({ index: this.start, t: this.timeAt(this.start), kind: 'onset' });
      }
      return { unit, boundaries, activity: a, moving: this.moving };
    }

    this.restRun = 0;
    const d = postureDistance(posture, this.anchor as number[]);
    const h = this.home ? postureDistance(posture, this.home) : 0;
    if (d > this.peak) this.peak = d;
    if (h > this.homePeak) this.homePeak = h;
    this.quietRun = a < off ? this.quietRun + 1 : 0;

    // 'return': local minimum of the distance to the unit's own start posture
    if (this.peak >= this.minExc && this.d1 < this.d2 && d > this.d1 && this.d1 <= Math.max(6, this.retFrac * this.peak) && this.quietRun === 0) {
      unit = this.finish(this.i - 1, 'return', this.d1);
      boundaries.push({ index: this.i - 1, t: this.timeAt(this.i - 1), kind: 'return' });
      this.start = this.i - 1;
      this.peak = d;
      this.d2 = Infinity;
      this.d1 = d;
    } else {
      this.d2 = this.d1;
      this.d1 = d;
    }

    // 'home': local minimum of the distance to the bout home (only when it is not the unit's own start)
    if (this.home && this.homePeak >= this.minExc && this.h1 < this.h2 && h > this.h1 && this.h1 <= Math.max(6, this.retFrac * this.homePeak) && this.i - 1 - this.lastHomeMark > 3) {
      const near = boundaries.some((b) => Math.abs(b.index - (this.i - 1)) <= 2) || Math.abs(this.start - (this.i - 1)) <= 2;
      if (!near) boundaries.push({ index: this.i - 1, t: this.timeAt(this.i - 1), kind: 'home' });
      this.lastHomeMark = this.i - 1;
      this.homePeak = h;
    }
    this.h2 = this.h1;
    this.h1 = h;

    if (this.quietRun >= this.restN) {
      const end = this.i - this.quietRun + 1;
      unit = this.finish(end, 'rest', postureDistance(this.postureAt(end), this.anchor as number[])) ?? unit;
      boundaries.push({ index: end, t: this.timeAt(end), kind: 'offset' });
      this.moving = false;
      this.floor = [];
      this.restRun = this.quietRun;
      this.anchor = posture.slice();
    } else if (this.i - this.start >= this.maxN) {
      unit = this.finish(this.i, 'timeout', d) ?? unit;
      boundaries.push({ index: this.i, t: this.timeAt(this.i), kind: 'timeout' });
      this.start = this.i;
      this.peak = 0;
    }
    return { unit, boundaries, activity: a, moving: this.moving };
  }

  private finish(end: number, reason: UnitEnd, closure: number): MovementUnit | null {
    if (this.peak < this.minExc || end - this.start < 3) return null;
    return {
      start: this.start,
      end,
      tStart: this.timeAt(this.start),
      tEnd: this.timeAt(end),
      peak: this.peak,
      closure,
      endReason: reason,
      transition: closure > Math.max(10, 0.35 * this.peak),
      anchor: (this.anchor as number[]).slice(),
      endPosture: this.postureAt(end).slice(),
    };
  }

  reset(): void {
    this.i = -1;
    this.moving = false;
    this.anchor = null;
    this.home = null;
    this.floor = [];
    this.quietRun = 0;
    this.restRun = 0;
    this.times.length = 0;
    this.postures.length = 0;
  }
}

/** Euclidean distance over channels finite in both postures, °. */
export function postureDistance(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let k = 0; k < a.length; k++) {
    const x = a[k] as number;
    const y = b[k] as number;
    if (Number.isFinite(x) && Number.isFinite(y)) s += (x - y) ** 2;
  }
  return Math.sqrt(s);
}

function lowQuantile(xs: readonly number[]): number {
  if (xs.length < 10) return 0;
  const v = [...xs].sort((a, b) => a - b);
  return v[Math.floor(0.2 * (v.length - 1))] as number;
}

export interface SegmentedStream {
  units: MovementUnit[];
  boundaries: Boundary[];
  activity: number[];
  moving: boolean[];
}

/** Offline: run the segmenter over a whole feature stream. */
export function segmentStream(t: readonly number[], x: readonly (readonly number[])[], opts: UnitSegmenterOptions): SegmentedStream {
  const s = new UnitSegmenter(opts);
  const units: MovementUnit[] = [];
  const boundaries: Boundary[] = [];
  const activity: number[] = [];
  const moving: boolean[] = [];
  for (let i = 0; i < x.length; i++) {
    const r = s.push(t[i] as number, x[i] as number[]);
    if (r.unit) units.push(r.unit);
    boundaries.push(...r.boundaries);
    activity.push(r.activity);
    moving.push(r.moving);
  }
  return { units, boundaries, activity, moving };
}

/**
 * Movement onset and offset inside a span: the first and last sample whose summed angular speed (Σ|ω| over the given
 * speed channels) exceeds 5 % of the span's peak — the usual peak-velocity-fraction convention (as lab/events.ts).
 * A span starting on a falling speed edge (the tail of a preceding movement) is advanced to the first local minimum;
 * symmetrically, a span ending on a rising edge (the start of the next movement) is cut back to the last local minimum.
 * One sample of margin each side. The SAME definition is used for demonstrations and live repetitions, so durations
 * are comparable.
 */
export function movementSpan(rows: readonly (readonly number[])[], speedIdx: readonly number[], frac = 0.05): [number, number] {
  const n = rows.length;
  if (n < 3) return [0, Math.max(0, n - 1)];
  const v = rows.map((r) => speedIdx.reduce((a, k) => a + (Number.isFinite(r[k] as number) ? (r[k] as number) : 0), 0));
  const peak = Math.max(...v);
  const thr = frac * peak;
  // A span that begins on a FALLING speed edge begins in the tail of the previous movement: skip to the first local
  // minimum (for continuous repetitions this is the turning point), then skip stillness below the threshold
  let s = 0;
  while (s < n - 1 && s < n / 2 && (v[s + 1] as number) < (v[s] as number)) s++;
  while (s < n - 1 && (v[s] as number) <= thr) s++;
  // Symmetrically at the end: the rising start of the next movement, then stillness
  let e = n - 1;
  while (e > s && e > n / 2 && (v[e - 1] as number) < (v[e] as number)) e--;
  while (e > s && (v[e] as number) <= thr) e--;
  return [Math.max(0, s - 1), Math.min(n - 1, e + 1)];
}
