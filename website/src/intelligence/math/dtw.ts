// Multivariate dynamic time warping and DTW barycenter averaging.
//
//   dtw()             Sakoe & Chiba (1978) dynamic programming, symmetric step pattern (↓, →, ↘), squared weighted
//                     Euclidean local cost, Sakoe–Chiba band scaled to unequal lengths. The reported distance is the
//                     PATH-NORMALISED RMS deviation: √(Σ local cost along the optimal path / path length). With angle
//                     channels in degrees it reads as "after optimal time alignment, the movements differ by X° RMS"
//                     — a distance a clinician can interpret, not an arbitrary score.
//   subsequenceDtw()  Open-begin / open-end DTW (Müller 2007, ch. 4.4): where in a longer series does the query occur.
//   dba()             DTW Barycenter Averaging (Petitjean, Ketterlin & Gançarski 2011, Pattern Recognition 44:678):
//                     the average SHAPE of sequences of different length, initialised at the medoid, refined by
//                     re-aligning every sequence to the current average. Raw recordings of different length are never
//                     averaged sample-by-sample.
//
// Sequences are arrays of frames; every frame holds the same channels in the same order.

export type Frame = readonly number[];
export type Seq = readonly Frame[];

export interface DtwOptions {
  /** Sakoe–Chiba band as a fraction of the longer sequence (0.25 = ±25 %). Infinity = unconstrained. */
  band?: number;
  /** Per-channel weights in the local cost (default 1 for every channel). */
  weights?: readonly number[];
  /** Return the warping path (index pairs, start → end). Default true. */
  path?: boolean;
}

export interface DtwResult {
  /** Path-normalised RMS deviation in channel units (degrees for angle channels). Infinity = no admissible path. */
  distance: number;
  /** Σ local cost along the optimal path (squared units). */
  total: number;
  pathLength: number;
  path: [number, number][];
}

export function localCost(a: Frame, b: Frame, w?: readonly number[]): number {
  let s = 0;
  for (let k = 0; k < a.length; k++) {
    const d = (a[k] as number) - (b[k] as number);
    s += (w ? (w[k] as number) : 1) * d * d;
  }
  return s;
}

/** Inclusive j-range admissible for row i under the scaled Sakoe–Chiba band. */
function bandRange(i: number, n: number, m: number, band: number): [number, number] {
  if (!Number.isFinite(band)) return [0, m - 1];
  const r = Math.max(1, Math.ceil(band * Math.max(n, m)));
  const centre = n === 1 ? 0 : (i * (m - 1)) / (n - 1);
  return [Math.max(0, Math.floor(centre - r)), Math.min(m - 1, Math.ceil(centre + r))];
}

export function dtw(a: Seq, b: Seq, opts: DtwOptions = {}): DtwResult {
  const n = a.length;
  const m = b.length;
  const empty: DtwResult = { distance: Infinity, total: Infinity, pathLength: 0, path: [] };
  if (n === 0 || m === 0) return empty;
  const band = opts.band ?? 0.3;
  const w = opts.weights;
  // D — accumulated cost, L — path length of the optimal path into each cell (to normalise at the end)
  const D = new Float64Array(n * m).fill(Infinity);
  const L = new Int32Array(n * m);
  for (let i = 0; i < n; i++) {
    const [j0, j1] = bandRange(i, n, m, band);
    for (let j = j0; j <= j1; j++) {
      const c = localCost(a[i] as Frame, b[j] as Frame, w);
      const k = i * m + j;
      if (i === 0 && j === 0) {
        D[k] = c;
        L[k] = 1;
        continue;
      }
      let best = Infinity;
      let len = 0;
      if (i > 0 && j > 0 && (D[k - m - 1] as number) < best) {
        best = D[k - m - 1] as number;
        len = L[k - m - 1] as number;
      }
      if (i > 0 && (D[k - m] as number) < best) {
        best = D[k - m] as number;
        len = L[k - m] as number;
      }
      if (j > 0 && (D[k - 1] as number) < best) {
        best = D[k - 1] as number;
        len = L[k - 1] as number;
      }
      if (best < Infinity) {
        D[k] = best + c;
        L[k] = len + 1;
      }
    }
  }
  const total = D[n * m - 1] as number;
  if (!Number.isFinite(total)) return empty;
  const pathLength = L[n * m - 1] as number;
  const path: [number, number][] = [];
  if (opts.path !== false) {
    let i = n - 1;
    let j = m - 1;
    path.push([i, j]);
    while (i > 0 || j > 0) {
      const diag = i > 0 && j > 0 ? (D[(i - 1) * m + j - 1] as number) : Infinity;
      const up = i > 0 ? (D[(i - 1) * m + j] as number) : Infinity;
      const left = j > 0 ? (D[i * m + j - 1] as number) : Infinity;
      if (diag <= up && diag <= left) {
        i -= 1;
        j -= 1;
      } else if (up <= left) i -= 1;
      else j -= 1;
      path.push([i, j]);
    }
    path.reverse();
  }
  return { distance: Math.sqrt(total / pathLength), total, pathLength, path };
}

export interface SubsequenceMatch {
  /** First and last index of the matching subsequence in the series (inclusive). */
  start: number;
  end: number;
  /** Path-normalised RMS deviation. */
  distance: number;
}

/**
 * Best occurrence of `query` inside `series` (open begin and open end). The optimal end is chosen by the
 * path-normalised distance, so short spurious matches are not favoured over full-length ones.
 * `minLen`/`maxLen` (in series samples) bound the admissible subsequence duration.
 */
export function subsequenceDtw(query: Seq, series: Seq, opts: { weights?: readonly number[]; minLen?: number; maxLen?: number } = {}): SubsequenceMatch | null {
  const n = query.length;
  const m = series.length;
  if (n === 0 || m === 0) return null;
  const w = opts.weights;
  const D = new Float64Array(n * m);
  const L = new Int32Array(n * m);
  const S = new Int32Array(n * m); // start index in the series of the optimal path into each cell
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const c = localCost(query[i] as Frame, series[j] as Frame, w);
      const k = i * m + j;
      if (i === 0) {
        // open begin: a path may start at any series index
        D[k] = c;
        L[k] = 1;
        S[k] = j;
        continue;
      }
      let best = D[k - m] as number;
      let src = k - m;
      if (j > 0 && (D[k - m - 1] as number) <= best) {
        best = D[k - m - 1] as number;
        src = k - m - 1;
      }
      if (j > 0 && (D[k - 1] as number) < best) {
        best = D[k - 1] as number;
        src = k - 1;
      }
      D[k] = best + c;
      L[k] = (L[src] as number) + 1;
      S[k] = S[src] as number;
    }
  }
  let bestEnd = -1;
  let bestDist = Infinity;
  const last = (n - 1) * m;
  for (let j = 0; j < m; j++) {
    const len = j - (S[last + j] as number) + 1;
    if (opts.minLen !== undefined && len < opts.minLen) continue;
    if (opts.maxLen !== undefined && len > opts.maxLen) continue;
    const d = Math.sqrt((D[last + j] as number) / (L[last + j] as number));
    if (d < bestDist) {
      bestDist = d;
      bestEnd = j;
    }
  }
  if (bestEnd < 0) return null;
  return { start: S[last + bestEnd] as number, end: bestEnd, distance: bestDist };
}

/** Linear resampling of a sequence to `len` frames (used for display and for bounded-cost initialisation). */
export function resample(seq: Seq, len: number): number[][] {
  const n = seq.length;
  if (n === 0 || len <= 0) return [];
  if (n === 1) return Array.from({ length: len }, () => [...(seq[0] as Frame)]);
  const out: number[][] = [];
  for (let i = 0; i < len; i++) {
    const x = len === 1 ? 0 : (i * (n - 1)) / (len - 1);
    const i0 = Math.floor(x);
    const i1 = Math.min(n - 1, i0 + 1);
    const f = x - i0;
    const a = seq[i0] as Frame;
    const b = seq[i1] as Frame;
    out.push(a.map((v, k) => v + f * ((b[k] as number) - v)));
  }
  return out;
}

export interface DbaResult {
  /** The barycenter: average shape, length of the medoid. */
  average: number[][];
  /** Index (into the input) of the medoid used as initialisation. */
  medoid: number;
  /** Per barycenter index, per channel: mean and SD of the samples aligned to it in the final iteration. */
  envelope: { mean: number[][]; sd: number[][]; count: number[] };
  /** DTW distance of each input sequence to the final barycenter. */
  distances: number[];
  iterations: number;
  converged: boolean;
}

/** Medoid: the sequence with the smallest sum of squared DTW distances to all others. */
export function medoidIndex(seqs: readonly Seq[], opts: DtwOptions = {}): number {
  let best = 0;
  let bestSum = Infinity;
  for (let i = 0; i < seqs.length; i++) {
    let s = 0;
    for (let j = 0; j < seqs.length; j++) if (i !== j) s += dtw(seqs[i] as Seq, seqs[j] as Seq, { ...opts, path: false }).distance ** 2;
    if (s < bestSum) {
      bestSum = s;
      best = i;
    }
  }
  return best;
}

export function dba(seqs: readonly Seq[], opts: DtwOptions & { maxIter?: number; tol?: number } = {}): DbaResult {
  if (seqs.length === 0) throw new Error('dba: no sequences');
  const D = (seqs[0] as Seq)[0]?.length ?? 0;
  const medoid = medoidIndex(seqs, opts);
  let avg: number[][] = (seqs[medoid] as Seq).map((f) => [...f]);
  const maxIter = opts.maxIter ?? 12;
  const tol = opts.tol ?? 1e-3;
  let iterations = 0;
  let converged = false;
  let assoc: number[][][] = [];
  for (; iterations < maxIter; iterations++) {
    assoc = avg.map(() => []);
    for (const s of seqs) {
      const r = dtw(avg, s, opts);
      for (const [i, j] of r.path) (assoc[i] as number[][]).push([...((s as Seq)[j] as Frame)]);
    }
    let change = 0;
    const next = avg.map((old, i) => {
      const xs = assoc[i] as number[][];
      if (xs.length === 0) return old;
      const m = new Array<number>(D).fill(0);
      for (const x of xs) for (let k = 0; k < D; k++) m[k] = (m[k] as number) + (x[k] as number);
      for (let k = 0; k < D; k++) m[k] = (m[k] as number) / xs.length;
      change += localCost(old, m);
      return m;
    });
    avg = next;
    if (Math.sqrt(change / Math.max(1, avg.length)) < tol) {
      converged = true;
      iterations += 1;
      break;
    }
  }
  // Final alignment for the envelope and distances
  const groups: number[][][] = avg.map(() => []);
  const distances: number[] = [];
  for (const s of seqs) {
    const r = dtw(avg, s, opts);
    distances.push(r.distance);
    for (const [i, j] of r.path) (groups[i] as number[][]).push([...((s as Seq)[j] as Frame)]);
  }
  const mean: number[][] = [];
  const sdv: number[][] = [];
  const count: number[] = [];
  for (let i = 0; i < avg.length; i++) {
    const xs = groups[i] as number[][];
    const mu = new Array<number>(D).fill(0);
    const v = new Array<number>(D).fill(0);
    for (const x of xs) for (let k = 0; k < D; k++) mu[k] = (mu[k] as number) + (x[k] as number) / xs.length;
    for (const x of xs) for (let k = 0; k < D; k++) v[k] = (v[k] as number) + ((x[k] as number) - (mu[k] as number)) ** 2;
    mean.push(mu);
    sdv.push(v.map((s) => (xs.length > 1 ? Math.sqrt(s / (xs.length - 1)) : 0)));
    count.push(xs.length);
  }
  return { average: avg, medoid, envelope: { mean, sd: sdv, count }, distances, iterations, converged };
}
