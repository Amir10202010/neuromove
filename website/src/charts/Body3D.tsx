// Живой 3D-человек теста в студии: тело, обе руки с кистями, датчики на груди, плече и предплечье.
// Рука двигается ровно по углам движка (engine.live) — то же, что рисует плоская фигурка,
// только объёмно: видно и плоскость движения, и поворот предплечья, и наклон корпуса.
//
// Сцена (three.js, ~0,6 МБ) грузится отдельным куском, когда фигура впервые появилась на экране.
// Нет WebGL или сцена не собралась — показываем плоскую фигурку (StickFigure), тест не страдает.
// Кадры рисуются, только пока фигура видна. Перетаскивание поворачивает камеру,
// двойной щелчок — вернуть ракурс (и сам вернётся через несколько секунд).

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ExerciseId } from '../core/exercises';
import type { LiveValues } from '../session/types';
import type { Studio, StudioPose } from '../figures/studio3d/studio';
import { StickFigure } from './StickFigure';

interface Props {
  live: LiveValues;
  exercise: ExerciseId;
  side: 'left' | 'right';
  /** Цвет стороны (CSS). */
  color: string;
  ariaLabel: string;
  className?: string;
  /** Размер плоской фигурки, если 3D недоступно. */
  fallbackSize?: number;
}

function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    return false;
  }
}

/** Живые значения → поза сцены. Пустые углы — спокойная поза для этого движения. */
export function poseFromLive(live: LiveValues, exercise: ExerciseId): StudioPose {
  const rotation = exercise === 'forearm_rotation';
  return {
    upper: live.upperElevation ?? (rotation ? 4 : 0),
    fore: live.foreElevation ?? (rotation ? 90 : 0),
    // Поворот меряем только в своём тесте; локоть сгибают ладонью вверх
    roll: rotation ? (live.angle ?? 0) : exercise === 'elbow_flexion' ? 70 : 0,
    trunk: live.trunk ?? 0,
  };
}

export function Body3D({ live, exercise, side, color, ariaLabel, className, fallbackSize }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const studio = useRef<Studio | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>(() => (typeof document !== 'undefined' && webglAvailable() ? 'loading' : 'failed'));
  const props = useRef({ live, exercise, side, color });
  useLayoutEffect(() => {
    props.current = { live, exercise, side, color };
  });

  // Сцена: собираем один раз на компонент
  useEffect(() => {
    if (state === 'failed' || !canvas.current) return;
    let disposed = false;
    const el = canvas.current;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    import('../figures/studio3d/studio')
      .then((m) =>
        m.createStudio(el, {
          exercise: props.current.exercise,
          side: props.current.side,
          accent: props.current.color,
          warn: 'var(--warn)',
          reducedMotion: reduced,
        }),
      )
      .then((s) => {
        if (disposed) {
          s.dispose();
          return;
        }
        studio.current = s;
        s.setPose(poseFromLive(props.current.live, props.current.exercise));
        setState('ready');
      })
      .catch((e: unknown) => {
        console.warn('3D-сцена недоступна, показываем плоскую фигурку:', e);
        if (!disposed) setState('failed');
      });
    return () => {
      disposed = true;
      studio.current?.dispose();
      studio.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- сцена создаётся один раз, дальше configure()
  }, []);

  // Смена движения или стороны — без пересборки сцены
  useEffect(() => {
    studio.current?.configure({ exercise, side, accent: color });
  }, [exercise, side, color, state]);

  // Кадры: только пока фигура на экране
  useEffect(() => {
    if (state !== 'ready' || !wrap.current) return;
    const el = wrap.current;
    let visible = true;
    let id = 0;
    let last = performance.now();
    const loop = (now: number) => {
      id = requestAnimationFrame(loop);
      const s = studio.current;
      if (!s || !visible) {
        last = now;
        return;
      }
      const p = props.current;
      s.setPose(poseFromLive(p.live, p.exercise));
      s.render(Math.max(0, (now - last) / 1000), now);
      last = now;
    };
    id = requestAnimationFrame(loop);
    const io = new IntersectionObserver((e) => (visible = e.some((x) => x.isIntersecting)));
    io.observe(el);
    const ro = new ResizeObserver(() => studio.current?.resize());
    ro.observe(el);
    return () => {
      cancelAnimationFrame(id);
      io.disconnect();
      ro.disconnect();
    };
  }, [state]);

  if (state === 'failed') return <StickFigure live={live} exercise={exercise} side={side} color={color} size={fallbackSize} ariaLabel={ariaLabel} />;

  return (
    <div ref={wrap} className={`studio3d${state === 'ready' ? ' is-ready' : ''}${className ? ` ${className}` : ''}`} role="img" aria-label={ariaLabel}>
      <canvas ref={canvas} className="studio3d__canvas" />
      {state === 'loading' && <span className="studio3d__loading" aria-hidden="true" />}
    </div>
  );
}
