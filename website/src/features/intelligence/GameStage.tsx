// Game renderer for the child view. Purely visual: it draws a GameState (games/spec.ts) — progress animates the scene,
// rewards come only from validated repetitions, nothing is ever taken away. Calm palette, large shapes, no flashing;
// with reduced motion the scene changes without animation.

import { useEffect, useRef } from 'react';
import type { GameState } from '../../intelligence/games/spec';

export function GameStage({ game, label, reduceMotion }: { game: GameState; label: string; reduceMotion: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const ref = useRef(game);
  ref.current = game;
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let shown = ref.current.progress;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const g = ref.current;
      const w = el.clientWidth || 600;
      const h = el.clientHeight || 300;
      if (el.width !== Math.round(w * devicePixelRatio)) {
        el.width = Math.round(w * devicePixelRatio);
        el.height = Math.round(h * devicePixelRatio);
      }
      ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      shown = reduceMotion ? g.progress : shown + (g.progress - shown) * 0.2;
      const sky = ctx.createLinearGradient(0, 0, 0, h);
      sky.addColorStop(0, g.spec.mechanic === 'lantern' ? '#2b3550' : '#cfe6f5');
      sky.addColorStop(1, g.spec.mechanic === 'lantern' ? '#56506b' : '#f4efe4');
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, h);
      const ground = h - 46;
      ctx.fillStyle = g.spec.mechanic === 'garden' ? '#b9d7a2' : '#e6dccb';
      ctx.fillRect(0, ground, w, h - ground);
      const goalY = 54;
      const y = ground - 30 - shown * (ground - 30 - goalY);
      if (g.spec.mechanic === 'balloon') {
        // Star line = the target set by the clinician's limits
        ctx.strokeStyle = '#c99a2e';
        ctx.setLineDash([8, 8]);
        ctx.beginPath();
        ctx.moveTo(30, goalY);
        ctx.lineTo(w - 30, goalY);
        ctx.stroke();
        ctx.setLineDash([]);
        star(ctx, w - 44, goalY, 12, '#e2b33a');
        const x = w * 0.5;
        ctx.strokeStyle = '#7a6f5f';
        ctx.beginPath();
        ctx.moveTo(x, y + 34);
        ctx.lineTo(x, ground);
        ctx.stroke();
        ctx.fillStyle = '#eb6834';
        ctx.beginPath();
        ctx.ellipse(x, y, 26, 32, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,0.45)';
        ctx.beginPath();
        ctx.ellipse(x - 9, y - 11, 6, 9, -0.4, 0, Math.PI * 2);
        ctx.fill();
      } else if (g.spec.mechanic === 'lantern') {
        const x = w * 0.5;
        const lit = g.lit;
        if (lit) {
          const glow = ctx.createRadialGradient(x, y, 4, x, y, 90);
          glow.addColorStop(0, 'rgba(255,214,120,0.75)');
          glow.addColorStop(1, 'rgba(255,214,120,0)');
          ctx.fillStyle = glow;
          ctx.fillRect(x - 90, y - 90, 180, 180);
        }
        ctx.fillStyle = lit ? '#ffd27a' : '#c9b48a';
        roundRect(ctx, x - 18, y - 24, 36, 48, 8);
        ctx.fill();
        ctx.strokeStyle = '#5b4a2e';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.lineWidth = 1;
        // Houses: one window lights up per validated repetition
        for (let i = 0; i < g.spec.goal; i++) {
          const hx = 24 + (i * (w - 48)) / g.spec.goal;
          ctx.fillStyle = '#3b3346';
          ctx.fillRect(hx, ground - 34, (w - 48) / g.spec.goal - 8, 34);
          ctx.fillStyle = i < g.rewards ? '#ffd27a' : '#55506a';
          ctx.fillRect(hx + 8, ground - 24, 12, 12);
        }
      } else {
        // Garden: one flower per validated repetition, the next one grows with the movement
        const n = g.spec.goal;
        for (let i = 0; i < n; i++) {
          const fx = 30 + ((i + 0.5) * (w - 60)) / n;
          const grown = i < g.rewards ? 1 : i === g.rewards ? shown : 0;
          if (grown <= 0) continue;
          const top = ground - 10 - grown * 90;
          ctx.strokeStyle = '#4f8a3c';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(fx, ground);
          ctx.lineTo(fx, top);
          ctx.stroke();
          ctx.lineWidth = 1;
          const petals = Math.max(1, g.spec.phases) * 2 + 2;
          for (let k = 0; k < petals; k++) {
            const a = (k / petals) * Math.PI * 2;
            ctx.fillStyle = i < g.rewards ? '#eb6834' : '#f2b49a';
            ctx.beginPath();
            ctx.ellipse(fx + Math.cos(a) * 10 * grown, top + Math.sin(a) * 10 * grown, 7 * grown, 4 * grown, a, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.fillStyle = '#e2b33a';
          ctx.beginPath();
          ctx.arc(fx, top, 5 * grown, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      // Reward row
      for (let i = 0; i < g.spec.goal; i++) star(ctx, 22 + i * 26, h - 22, 9, i < g.rewards ? '#e2b33a' : 'rgba(0,0,0,0.12)');
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [reduceMotion]);
  return <canvas ref={canvas} className="iv-game" role="img" aria-label={label} />;
}

function star(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  ctx.fillStyle = color;
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 ? r * 0.45 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fill();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
