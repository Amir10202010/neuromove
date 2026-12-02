// Small, dependency-free robust statistics used across the movement-intelligence engine.
// Every function tolerates empty input (returns NaN) and never mutates its argument.

export function mean(xs: readonly number[]): number {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

export function sd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) ** 2;
  return Math.sqrt(s / (xs.length - 1));
}

/** Linear-interpolated quantile (type 7, as R / NumPy default). q ∈ [0, 1]. */
export function quantile(xs: readonly number[], q: number): number {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return NaN;
  if (v.length === 1) return v[0] as number;
  const h = (v.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return (v[lo] as number) + (h - lo) * ((v[hi] as number) - (v[lo] as number));
}

export function median(xs: readonly number[]): number {
  return quantile(xs, 0.5);
}

/** Median absolute deviation scaled to be consistent with the SD for normal data (× 1.4826). */
export function mad(xs: readonly number[]): number {
  const m = median(xs);
  if (!Number.isFinite(m)) return NaN;
  return 1.4826 * median(xs.map((x) => Math.abs(x - m)));
}

/** Robust z-scores: (x − median) / MAD. A zero MAD falls back to the SD, then to 1. */
export function robustZ(xs: readonly number[]): number[] {
  const m = median(xs);
  let s = mad(xs);
  if (!(s > 1e-9)) s = sd(xs);
  if (!(s > 1e-9)) s = 1;
  return xs.map((x) => (x - m) / s);
}

/** Coefficient of variation, % (SD / |mean|). NaN when the mean is ~0. */
export function cv(xs: readonly number[]): number {
  const m = mean(xs);
  if (!(Math.abs(m) > 1e-9)) return NaN;
  return (100 * sd(xs)) / Math.abs(m);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Theil–Sen slope estimator with a distribution-free confidence interval (Sen 1968; Hollander & Wolfe).
 * Robust to up to ~29 % outliers. Returns the median of pairwise slopes and the CI from the order statistics of
 * the pairwise slopes at the normal-approximation ranks for Kendall's S. n < 3 → NaN slope.
 */
export function theilSen(xs: readonly number[], ys: readonly number[], conf = 0.9): { slope: number; intercept: number; lo: number; hi: number; n: number } {
  const n = Math.min(xs.length, ys.length);
  const slopes: number[] = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const dx = (xs[j] as number) - (xs[i] as number);
      if (Math.abs(dx) > 1e-12) slopes.push(((ys[j] as number) - (ys[i] as number)) / dx);
    }
  if (n < 3 || slopes.length === 0) return { slope: NaN, intercept: NaN, lo: NaN, hi: NaN, n };
  slopes.sort((a, b) => a - b);
  const slope = median(slopes);
  const intercept = median(Array.from({ length: n }, (_, i) => (ys[i] as number) - slope * (xs[i] as number)));
  // Variance of Kendall's S without ties: n(n−1)(2n+5)/18
  const z = normalQuantile(0.5 + conf / 2);
  const c = z * Math.sqrt((n * (n - 1) * (2 * n + 5)) / 18);
  const N = slopes.length;
  const r1 = Math.max(0, Math.floor((N - c) / 2));
  const r2 = Math.min(N - 1, Math.ceil((N + c) / 2));
  return { slope, intercept, lo: slopes[r1] as number, hi: slopes[r2] as number, n };
}

/** Ordinary least squares y = a + b·x with the standard error of the slope and residual SD. */
export function ols(xs: readonly number[], ys: readonly number[]): { a: number; b: number; seB: number; residSd: number; n: number } {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return { a: NaN, b: NaN, seB: NaN, residSd: NaN, n };
  const mx = mean(xs.slice(0, n));
  const my = mean(ys.slice(0, n));
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += ((xs[i] as number) - mx) ** 2;
    sxy += ((xs[i] as number) - mx) * ((ys[i] as number) - my);
  }
  if (sxx < 1e-12) return { a: my, b: 0, seB: NaN, residSd: sd(ys.slice(0, n)), n };
  const b = sxy / sxx;
  const a = my - b * mx;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += ((ys[i] as number) - (a + b * (xs[i] as number))) ** 2;
  const residSd = n > 2 ? Math.sqrt(sse / (n - 2)) : NaN;
  return { a, b, seB: n > 2 ? residSd / Math.sqrt(sxx) : NaN, residSd, n };
}

/** Inverse standard normal CDF (Acklam's rational approximation, |error| < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - pl) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/** Student t quantile via the Cornish–Fisher expansion (adequate for df ≥ 3; exact-enough for intervals shown to 0.1). */
export function tQuantile(p: number, df: number): number {
  const z = normalQuantile(p);
  if (!(df > 0)) return NaN;
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return z + (z3 + z) / (4 * df) + (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3);
}

/** Deterministic seeded PRNG (mulberry32) for bootstrap procedures — results are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Round for display / storage without float noise. */
export function round(x: number, digits = 1): number {
  if (!Number.isFinite(x)) return x;
  const k = 10 ** digits;
  return Math.round(x * k) / k;
}
