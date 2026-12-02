// 3D movement view: the child's measured movement (solid) and the clinician's reference (translucent ghost).
// The figure is driven ONLY by the heading-free representation (pose.ts): segments that are estimated (forearm via the
// elbow-hinge model) are drawn lighter and listed in the legend; the arm without sensors and the legs are grey props,
// not measurements; the body always faces the viewer because heading is not observable with these sensors.
// Without WebGL a two-projection SVG (front and side) is shown instead.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SkeletonPose, V3 } from './pose';

interface Props {
  live: SkeletonPose | null;
  ghost?: SkeletonPose | null;
  accent?: string;
  label: string;
  legend: { measured: string; estimated: string; reference: string; heading: string };
  height?: number;
}

const L = { torso: 0.46, upper: 0.27, fore: 0.25, shoulder: 0.15, neck: 0.07, legs: 0.5 };

/** Body (x fwd, y left, z up) → three (x = left, y = up, z = toward viewer). */
const toThree = (v: V3): [number, number, number] => [v[1], v[2], v[0]];

function joints(p: SkeletonPose) {
  const spine = p.spine;
  // Body-left direction carried by the trunk tilt (perpendicular to the spine)
  const leftRaw: V3 = [0, 1, 0];
  const d = leftRaw[0] * spine[0] + leftRaw[1] * spine[1] + leftRaw[2] * spine[2];
  const lr: V3 = [leftRaw[0] - d * spine[0], leftRaw[1] - d * spine[1], leftRaw[2] - d * spine[2]];
  const ln = Math.hypot(...lr) || 1;
  const left: V3 = [lr[0] / ln, lr[1] / ln, lr[2] / ln];
  const neck: V3 = [spine[0] * L.torso, spine[1] * L.torso, spine[2] * L.torso];
  const sgn = p.side === 'left' ? 1 : -1;
  const shoulderM: V3 = [neck[0] - spine[0] * L.neck + sgn * left[0] * L.shoulder, neck[1] - spine[1] * L.neck + sgn * left[1] * L.shoulder, neck[2] - spine[2] * L.neck + sgn * left[2] * L.shoulder];
  const shoulderO: V3 = [neck[0] - spine[0] * L.neck - sgn * left[0] * L.shoulder, neck[1] - spine[1] * L.neck - sgn * left[1] * L.shoulder, neck[2] - spine[2] * L.neck - sgn * left[2] * L.shoulder];
  const elbow: V3 = [shoulderM[0] + p.upper[0] * L.upper, shoulderM[1] + p.upper[1] * L.upper, shoulderM[2] + p.upper[2] * L.upper];
  const wrist: V3 = [elbow[0] + p.fore[0] * L.fore, elbow[1] + p.fore[1] * L.fore, elbow[2] + p.fore[2] * L.fore];
  const head: V3 = [neck[0] + spine[0] * 0.13, neck[1] + spine[1] * 0.13, neck[2] + spine[2] * 0.13];
  return { neck, head, shoulderM, shoulderO, elbow, wrist };
}

function webgl(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') ?? c.getContext('webgl'));
  } catch {
    return false;
  }
}

export function MovementView3D({ live, ghost = null, accent = '#eb6834', label, legend, height = 320 }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const props = useRef({ live, ghost });
  useLayoutEffect(() => {
    props.current = { live, ghost };
  });
  const [mode, setMode] = useState<'3d' | 'svg'>(() => (typeof document !== 'undefined' && webgl() ? '3d' : 'svg'));

  useEffect(() => {
    if (mode !== '3d' || !canvas.current) return;
    let disposed = false;
    let raf = 0;
    let cleanup: (() => void) | null = null;
    const el = canvas.current;
    Promise.all([import('three'), import('three/addons/controls/OrbitControls.js')])
      .then(([THREE, { OrbitControls }]) => {
        if (disposed) return;
        const renderer = new THREE.WebGLRenderer({ canvas: el, antialias: true, alpha: true });
        renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 20);
        camera.position.set(1.15, 0.75, 2.25);
        const controls = new OrbitControls(camera, el);
        controls.target.set(0, 0.25, 0);
        controls.enablePan = false;
        controls.enableZoom = false;
        controls.enableDamping = true;
        scene.add(new THREE.HemisphereLight(0xffffff, 0xd8d0c4, 1.6));
        const key = new THREE.DirectionalLight(0xffffff, 1.6);
        key.position.set(1.5, 2.5, 2);
        scene.add(key);
        const floor = new THREE.Mesh(new THREE.CircleGeometry(0.9, 48), new THREE.MeshBasicMaterial({ color: 0xece8e0 }));
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = -L.legs;
        scene.add(floor);

        const mat = (color: string | number, opacity = 1) => new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0, transparent: opacity < 1, opacity, depthWrite: opacity >= 1 });
        const body = mat(0xe9e3da);
        const prop = mat(0xcfc9be);
        const measured = mat(accent);
        const estimated = mat(accent, 0.55);
        const ghostMat = new THREE.MeshBasicMaterial({ color: 0x1d211f, transparent: true, opacity: 0.18, depthWrite: false });
        const up = new THREE.Vector3(0, 1, 0);

        type Seg = { mesh: InstanceType<typeof THREE.Mesh> };
        const capsule = (r: number, m: InstanceType<typeof THREE.Material>): Seg => {
          const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(r, 1, 6, 16), m);
          scene.add(mesh);
          return { mesh };
        };
        const place = (s: Seg, a: V3, b: V3, r: number) => {
          const A = new THREE.Vector3(...toThree(a));
          const B = new THREE.Vector3(...toThree(b));
          const dir = B.clone().sub(A);
          const len = dir.length();
          s.mesh.position.copy(A.clone().add(B).multiplyScalar(0.5));
          s.mesh.quaternion.setFromUnitVectors(up, dir.normalize());
          s.mesh.scale.set(1, Math.max(0.01, len - 2 * r) / 1, 1);
        };
        const sphere = (r: number, m: InstanceType<typeof THREE.Material>) => {
          const mesh = new THREE.Mesh(new THREE.SphereGeometry(r, 24, 16), m);
          scene.add(mesh);
          return mesh;
        };
        const figure = (ghostMode: boolean) => ({
          torso: capsule(0.1, ghostMode ? ghostMat : body),
          head: sphere(0.075, ghostMode ? ghostMat : body),
          upper: capsule(0.034, ghostMode ? ghostMat : measured),
          fore: capsule(0.03, ghostMode ? ghostMat : measured),
          hand: sphere(0.035, ghostMode ? ghostMat : measured),
          other: [capsule(0.032, ghostMode ? ghostMat : prop), capsule(0.028, ghostMode ? ghostMat : prop)],
          legs: ghostMode ? [] : [capsule(0.045, prop), capsule(0.045, prop)],
          pods: ghostMode ? [] : [new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.07), mat(0xfbfaf7)), new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.07), mat(0xfbfaf7)), new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.03, 0.06), mat(0xfbfaf7))],
        });
        const liveFig = figure(false);
        for (const p of liveFig.pods) scene.add(p);
        const ghostFig = figure(true);

        const pose = (f: ReturnType<typeof figure>, p: SkeletonPose | null, isGhost: boolean) => {
          const visible = !!p;
          for (const m of [f.torso.mesh, f.head, f.upper.mesh, f.fore.mesh, f.hand, ...f.other.map((o) => o.mesh), ...f.legs.map((l) => l.mesh), ...f.pods]) m.visible = visible;
          if (!p) return;
          const j = joints(p);
          place(f.torso, [0, 0, 0], j.neck, 0.1);
          // Broader across the shoulders than front to back
          f.torso.mesh.scale.x = 1.45;
          f.torso.mesh.scale.z = 0.85;
          f.head.position.set(...toThree(j.head));
          place(f.upper, j.shoulderM, j.elbow, 0.034);
          place(f.fore, j.elbow, j.wrist, 0.03);
          if (!isGhost) f.fore.mesh.material = p.foreSource === 'hinge' ? estimated : measured;
          f.hand.position.set(...toThree(j.wrist));
          // The arm without sensors hangs as a prop
          const oElbow: V3 = [j.shoulderO[0], j.shoulderO[1], j.shoulderO[2] - L.upper];
          place(f.other[0] as Seg, j.shoulderO, oElbow, 0.032);
          place(f.other[1] as Seg, oElbow, [oElbow[0] + 0.02, oElbow[1], oElbow[2] - L.fore], 0.028);
          const hip = 0.09;
          if (f.legs.length) {
            place(f.legs[0] as Seg, [0, hip, 0], [0, hip, -L.legs], 0.045);
            place(f.legs[1] as Seg, [0, -hip, 0], [0, -hip, -L.legs], 0.045);
          }
          if (f.pods.length) {
            const mid = (a: V3, b: V3, k: number): V3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
            (f.pods[0] as InstanceType<typeof THREE.Mesh>).position.set(...toThree(mid(j.shoulderM, j.elbow, 0.45)));
            (f.pods[1] as InstanceType<typeof THREE.Mesh>).position.set(...toThree(mid(j.elbow, j.wrist, 0.75)));
            const chest = mid([0, 0, 0], j.neck, 0.7);
            (f.pods[2] as InstanceType<typeof THREE.Mesh>).position.set(...toThree([chest[0] + 0.09, chest[1], chest[2]]));
          }
        };

        const resize = () => {
          const w = el.clientWidth || 300;
          const h = el.clientHeight || height;
          renderer.setSize(w, h, false);
          camera.aspect = w / h;
          camera.updateProjectionMatrix();
        };
        const ro = new ResizeObserver(resize);
        ro.observe(el);
        resize();
        let visible = true;
        const io = new IntersectionObserver((es) => (visible = es.some((e) => e.isIntersecting)));
        io.observe(el);
        const loop = () => {
          raf = requestAnimationFrame(loop);
          if (!visible) return;
          pose(liveFig, props.current.live, false);
          pose(ghostFig, props.current.ghost, true);
          controls.update();
          renderer.render(scene, camera);
        };
        loop();
        cleanup = () => {
          cancelAnimationFrame(raf);
          ro.disconnect();
          io.disconnect();
          controls.dispose();
          scene.traverse((o) => {
            const m = o as unknown as { geometry?: { dispose(): void }; material?: { dispose(): void } };
            m.geometry?.dispose();
            m.material?.dispose();
          });
          renderer.dispose();
        };
      })
      .catch(() => setMode('svg'));
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [mode, accent, height]);

  return (
    <figure className="iv-figure" aria-label={label}>
      {mode === '3d' ? <canvas ref={canvas} className="iv-canvas" style={{ height }} /> : <FigureSvg live={live} ghost={ghost} accent={accent} height={height} />}
      <figcaption className="iv-legend">
        <span>
          <i className="iv-swatch" style={{ background: accent }} /> {legend.measured}
        </span>
        {live?.foreSource === 'hinge' && (
          <span>
            <i className="iv-swatch iv-swatch--est" style={{ background: accent }} /> {legend.estimated}
          </span>
        )}
        {ghost && (
          <span>
            <i className="iv-swatch iv-swatch--ghost" /> {legend.reference}
          </span>
        )}
        <span className="muted">{legend.heading}</span>
      </figcaption>
    </figure>
  );
}

/** Front (y–z) and side (x–z) projections. */
export function FigureSvg({ live, ghost, accent, height = 220 }: { live: SkeletonPose | null; ghost: SkeletonPose | null; accent: string; height?: number }) {
  const view = (p: SkeletonPose, proj: (v: V3) => [number, number], stroke: string, opacity: number, key: string) => {
    const j = joints(p);
    const P = (v: V3) => proj(v).map((x) => x * 160);
    const line = (a: V3, b: V3, w: number, dash?: string) => {
      const [x1, y1] = P(a) as [number, number];
      const [x2, y2] = P(b) as [number, number];
      return <line x1={x1} y1={-y1} x2={x2} y2={-y2} stroke={stroke} strokeWidth={w} strokeLinecap="round" strokeDasharray={dash} opacity={opacity} />;
    };
    const [hx, hy] = P(j.head) as [number, number];
    return (
      <g key={key}>
        {line([0, 0, 0], j.neck, 12)}
        <circle cx={hx} cy={-hy} r={11} fill="none" stroke={stroke} strokeWidth={3} opacity={opacity} />
        {line(j.shoulderM, j.elbow, 7)}
        {line(j.elbow, j.wrist, 6, p.foreSource === 'hinge' ? '6 4' : undefined)}
      </g>
    );
  };
  const front = (v: V3): [number, number] => [-v[1], v[2]];
  const side = (v: V3): [number, number] => [v[0], v[2]];
  return (
    <svg className="iv-svg" viewBox="-200 -140 400 230" style={{ height }} role="img">
      <g transform="translate(-90 40)">
        {ghost && view(ghost, front, 'var(--text)', 0.18, 'gf')}
        {live && view(live, front, accent, 1, 'lf')}
      </g>
      <g transform="translate(90 40)">
        {ghost && view(ghost, side, 'var(--text)', 0.18, 'gs')}
        {live && view(live, side, accent, 1, 'ls')}
      </g>
    </svg>
  );
}
