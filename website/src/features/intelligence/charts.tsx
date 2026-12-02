// Small SVG charts for the movement-intelligence screens. Colours come from design tokens; every chart has an
// accessible label and the numbers it shows are available as text elsewhere on the screen.

import type { ReactNode } from 'react';

export const SERIES = ['var(--right)', 'var(--left)', '#7a6f5f', '#2f8f6b', '#8a4fbf', '#b7452c'];

interface Span {
  from: number;
  to: number;
  kind: 'rep' | 'excluded' | 'unknown' | 'ambiguous';
  label?: string;
}

function scale(lo: number, hi: number, a: number, b: number) {
  const d = hi - lo || 1;
  return (v: number) => a + ((v - lo) / d) * (b - a);
}

export function TraceChart({ t, series, spans = [], height = 160, label, unit = '°' }: { t: readonly number[]; series: { label: string; values: readonly number[]; color?: string }[]; spans?: readonly Span[]; height?: number; label: string; unit?: string }) {
  const W = 640;
  const H = height;
  const pad = { l: 34, r: 8, t: 8, b: 20 };
  if (t.length < 2) return <div className="iv-chart iv-chart--empty" style={{ height }} aria-label={label} />;
  const all = series.flatMap((s) => s.values.filter(Number.isFinite));
  const lo = Math.min(0, ...all);
  const hi = Math.max(10, ...all);
  const x = scale(t[0] as number, t.at(-1) as number, pad.l, W - pad.r);
  const y = scale(lo, hi, H - pad.b, pad.t);
  const ticks = [lo, (lo + hi) / 2, hi].map((v) => Math.round(v));
  return (
    <svg className="iv-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="none" style={{ height }}>
      {spans.map((s, i) => (
        <rect key={i} className={`iv-span iv-span--${s.kind}`} x={x(s.from)} y={pad.t} width={Math.max(1, x(s.to) - x(s.from))} height={H - pad.t - pad.b}>
          {s.label && <title>{s.label}</title>}
        </rect>
      ))}
      {ticks.map((v, i) => (
        <g key={i}>
          <line className="iv-grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
          <text className="iv-tick" x={pad.l - 4} y={y(v) + 3} textAnchor="end">
            {v}
            {unit}
          </text>
        </g>
      ))}
      {series.map((s, k) => {
        let d = '';
        s.values.forEach((v, i) => {
          if (!Number.isFinite(v)) return;
          d += `${d && Number.isFinite(s.values[i - 1] as number) ? 'L' : 'M'}${x(t[i] as number).toFixed(1)},${y(v).toFixed(1)}`;
        });
        return <path key={k} d={d} fill="none" stroke={s.color ?? SERIES[k % SERIES.length]} strokeWidth={1.6} vectorEffect="non-scaling-stroke" />;
      })}
      <text className="iv-tick" x={W - pad.r} y={H - 4} textAnchor="end">
        {((t.at(-1) as number) - (t[0] as number)).toFixed(0)} s
      </text>
    </svg>
  );
}

export function ChartLegend({ items }: { items: { label: ReactNode; color: string; dashed?: boolean }[] }) {
  return (
    <div className="iv-chart-legend">
      {items.map((it, i) => (
        <span key={i}>
          <i className={it.dashed ? 'iv-key iv-key--dashed' : 'iv-key'} style={{ borderColor: it.color, background: it.dashed ? 'transparent' : it.color }} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

/** Reference template of one channel with its ±2 SD envelope over normalised time (0 … 100 %), optionally a candidate. */
export function EnvelopeChart({ mean, sd, overlay, label, height = 110, phases = [] }: { mean: readonly number[]; sd: readonly number[]; overlay?: readonly number[]; label: string; height?: number; phases?: readonly { from: number; to: number; kind: string }[] }) {
  const W = 300;
  const H = height;
  const pad = { l: 30, r: 6, t: 6, b: 14 };
  const vals = [...mean.map((m, i) => m + 2 * (sd[i] ?? 0)), ...mean.map((m, i) => m - 2 * (sd[i] ?? 0)), ...(overlay ?? [])].filter(Number.isFinite);
  const lo = Math.min(...vals, 0);
  const hi = Math.max(...vals, 10);
  const n = mean.length;
  const x = scale(0, Math.max(1, n - 1), pad.l, W - pad.r);
  const y = scale(lo, hi, H - pad.b, pad.t);
  const band = mean.map((m, i) => `${x(i).toFixed(1)},${y(m + 2 * (sd[i] ?? 0)).toFixed(1)}`).join(' ') + ' ' + [...mean].map((m, i) => [i, m] as const).reverse().map(([i, m]) => `${x(i).toFixed(1)},${y(m - 2 * (sd[i] ?? 0)).toFixed(1)}`).join(' ');
  const path = (v: readonly number[], len: number) => {
    const xs = scale(0, Math.max(1, len - 1), pad.l, W - pad.r);
    return v.map((m, i) => `${i ? 'L' : 'M'}${xs(i).toFixed(1)},${y(m).toFixed(1)}`).join('');
  };
  return (
    <svg className="iv-chart iv-chart--small" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} style={{ height }}>
      {phases.map((p, i) => (
        <rect key={i} className={`iv-phase iv-phase--${p.kind}`} x={x(p.from * (n - 1))} y={pad.t} width={Math.max(1, x(p.to * (n - 1)) - x(p.from * (n - 1)))} height={H - pad.t - pad.b} />
      ))}
      <polygon className="iv-envelope" points={band} />
      <path d={path(mean, n)} fill="none" stroke="var(--text)" strokeWidth={1.6} />
      {overlay && <path d={path(overlay, overlay.length)} fill="none" stroke="var(--right)" strokeWidth={1.6} strokeDasharray="4 3" />}
      <text className="iv-tick" x={pad.l - 3} y={y(hi) + 8} textAnchor="end">
        {Math.round(hi)}°
      </text>
      <text className="iv-tick" x={pad.l - 3} y={y(lo)} textAnchor="end">
        {Math.round(lo)}°
      </text>
      <text className="iv-chart-title" x={pad.l} y={H - 2}>
        {label}
      </text>
    </svg>
  );
}

/** Values per session (e.g. amplitude ratio), optional interval per point and a forecast point with its interval. */
export function SessionTrend({ points, forecast, target, label, format, height = 150 }: { points: { y: number; lo?: number; hi?: number; tag: string }[]; forecast?: { y: number; lo: number; hi: number; dashed: boolean } | null; target?: number | null; label: string; format: (v: number) => string; height?: number }) {
  const W = 420;
  const H = height;
  const pad = { l: 40, r: 10, t: 10, b: 22 };
  const n = points.length + (forecast ? 1 : 0);
  if (points.length === 0) return <div className="iv-chart iv-chart--empty" style={{ height }} aria-label={label} />;
  const vals = [...points.flatMap((p) => [p.y, p.lo ?? p.y, p.hi ?? p.y]), ...(forecast ? [forecast.lo, forecast.hi] : []), ...(target ? [target] : [])].filter(Number.isFinite);
  const lo = Math.min(...vals) - 0.05;
  const hi = Math.max(...vals) + 0.05;
  const x = scale(0, Math.max(1, n - 1), pad.l + 8, W - pad.r - 8);
  const y = scale(lo, hi, H - pad.b, pad.t);
  return (
    <svg className="iv-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} style={{ height }}>
      {[lo, (lo + hi) / 2, hi].map((v, i) => (
        <g key={i}>
          <line className="iv-grid" x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
          <text className="iv-tick" x={pad.l - 4} y={y(v) + 3} textAnchor="end">
            {format(v)}
          </text>
        </g>
      ))}
      {target !== null && target !== undefined && <line className="iv-target" x1={pad.l} x2={W - pad.r} y1={y(target)} y2={y(target)} />}
      {points.map((p, i) => (
        <g key={i}>
          {p.lo !== undefined && p.hi !== undefined && <line className="iv-whisker" x1={x(i)} x2={x(i)} y1={y(p.lo)} y2={y(p.hi)} />}
          <circle className="iv-dot" cx={x(i)} cy={y(p.y)} r={4}>
            <title>
              {p.tag}: {format(p.y)}
            </title>
          </circle>
          <text className="iv-tick" x={x(i)} y={H - 6} textAnchor="middle">
            {i + 1}
          </text>
        </g>
      ))}
      <path className="iv-line" d={points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.y).toFixed(1)}`).join('')} />
      {forecast && (
        <g>
          <line className="iv-whisker iv-whisker--forecast" x1={x(n - 1)} x2={x(n - 1)} y1={y(forecast.lo)} y2={y(forecast.hi)} />
          <circle className={forecast.dashed ? 'iv-dot iv-dot--naive' : 'iv-dot iv-dot--forecast'} cx={x(n - 1)} cy={y(forecast.y)} r={4.5} />
        </g>
      )}
    </svg>
  );
}

export function PhaseBars({ phases, label, names }: { phases: readonly { kind: string; rms: number }[]; label: string; names: (k: string) => string }) {
  const max = Math.max(5, ...phases.map((p) => p.rms));
  return (
    <div className="iv-phasebars" role="img" aria-label={label}>
      {phases.map((p, i) => (
        <div key={i} className="iv-phasebar">
          <span className="iv-phasebar__name">{names(p.kind)}</span>
          <span className="iv-phasebar__track">
            <span className="iv-phasebar__fill" style={{ width: `${(100 * p.rms) / max}%` }} />
          </span>
          <span className="num">{p.rms.toFixed(1)}°</span>
        </div>
      ))}
    </div>
  );
}
