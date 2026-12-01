// Студийная 3D-сцена теста: человек сидит на табурете, датчики на груди, плече и предплечье,
// рука двигается ровно по углам, которые посчитал алгоритм (engine.live).
//
// Тело — манекен X Bot (three.js examples, риг Mixamo, см. NOTICE-xbot.md): гладкое тело, полный скелет
// с пальцами. Позу задаём сами, а не анимацией:
//  • кость наводим в мире: «куда смотрит кость» + «куда смотрит большой палец» → поворот от позы покоя (T-поза);
//  • плечо, предплечье, кисть — по углам датчиков; ключица приподнимается, когда рука выше 80°;
//  • корпус наклоняется по позвонкам, голова держит взгляд; ноги согнуты, вторая рука лежит на бедре;
//  • пальцы чуть согнуты — расслабленная кисть; из клипа idle берём только дыхание позвоночника и головы.
// Ремешки датчиков повторяют настоящее сечение руки (меряем вершины модели в позе покоя),
// корпуса датчиков — белая «галька» v4 с чертой киноварью, закреплены на костях.
// Студия: купол-циклорама со световым пятном, пол уходит в туман, мягкий ключ с тенью, тёплое заполнение,
// два контровых, затенение в складках (GTAO), тонмаппинг AgX. Дуги углов — поверх сцены.
//
// Единицы — метры. Тело смотрит в +Z, правая сторона тела — в −X. Начало — тазобедренные суставы.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import bodyUrl from './xbot.glb?url';

export type StudioExercise = 'shoulder_flexion' | 'shoulder_abduction' | 'elbow_flexion' | 'forearm_rotation';

export interface StudioPose {
  /** Подъём плеча от «висит вниз», °. */
  upper: number;
  /** Подъём предплечья, °. */
  fore: number;
  /** Поворот предплечья: супинация +, пронация −, °. */
  roll: number;
  /** Наклон корпуса, °. */
  trunk: number;
}

export interface StudioOptions {
  exercise: StudioExercise;
  side: 'left' | 'right';
  /** Цвет стороны (CSS): дуга угла и огоньки датчиков. */
  accent: string;
  /** Цвет предупреждения (CSS): дуга наклона корпуса. */
  warn: string;
  reducedMotion: boolean;
}

export interface StudioCalibration {
  /** 0…1 — сколько из трёх секунд неподвижности прошло. */
  progress: number;
  /** Было движение — отсчёт заново. */
  moved: boolean;
}

export interface Studio {
  setPose(p: StudioPose): void;
  /** Калибровка: обе руки вдоль тела, вид спереди, кольцо прогресса на полу. null — обычный тест. */
  setCalibration(c: StudioCalibration | null): void;
  configure(o: Pick<StudioOptions, 'exercise' | 'side' | 'accent'>): void;
  render(dt: number, now: number): void;
  resize(): void;
  resetView(): void;
  dispose(): void;
}

// ── Палитра ──
const PAL = {
  body: '#ece7e0',
  joints: '#8d877f',
  strap: '#26292e',
  pod: '#fbfaf7',
  vermilion: '#b7452c',
  wood: '#c79f76',
  steel: '#cfd2d6',
  bgTop: '#ebe6df',
  bgMid: '#e1dbd2',
  floor: '#dcd5ca',
};

const DEG = Math.PI / 180;
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);
const smooth = (a: number, b: number, x: number) => {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Цвет CSS (любой формат, в т. ч. var(), oklch) → THREE.Color: рисуем пиксель и читаем. */
function cssColor(el: Element, css: string, fallback: string): THREE.Color {
  try {
    let v = css.trim();
    const m = /^var\((--[\w-]+)\)$/.exec(v);
    if (m) v = getComputedStyle(el).getPropertyValue(m[1]!).trim();
    if (!v) return new THREE.Color(fallback);
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return new THREE.Color(fallback);
    g.fillStyle = fallback;
    g.fillStyle = v;
    g.fillRect(0, 0, 1, 1);
    const d = g.getImageData(0, 0, 1, 1).data;
    return new THREE.Color().setRGB(d[0]! / 255, d[1]! / 255, d[2]! / 255, THREE.SRGBColorSpace);
  } catch {
    return new THREE.Color(fallback);
  }
}

// ── Текстуры, нарисованные кодом ──

function seeded(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

function heightToMaps(h: Float32Array, N: number, k: number, rough: (v: number, r: number) => number, rnd: () => number, repeat: number) {
  const mk = () => {
    const c = document.createElement('canvas');
    c.width = c.height = N;
    return c;
  };
  const nc = mk();
  const rc = mk();
  const ng = nc.getContext('2d')!;
  const rg = rc.getContext('2d')!;
  const img = ng.createImageData(N, N);
  const rimg = rg.createImageData(N, N);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const i = y * N + x;
      const dx = h[y * N + ((x + 1) % N)]! - h[y * N + ((x - 1 + N) % N)]!;
      const dy = h[((y + 1) % N) * N + x]! - h[((y - 1 + N) % N) * N + x]!;
      const nx = -dx * k;
      const ny = -dy * k;
      const l = Math.hypot(nx, ny, 1);
      img.data.set([((nx / l) * 0.5 + 0.5) * 255, ((ny / l) * 0.5 + 0.5) * 255, ((1 / l) * 0.5 + 0.5) * 255, 255], i * 4);
      const r = rough(h[i]!, rnd());
      rimg.data.set([r, r, r, 255], i * 4);
    }
  ng.putImageData(img, 0, 0);
  rg.putImageData(rimg, 0, 0);
  const normal = new THREE.CanvasTexture(nc);
  const roughMap = new THREE.CanvasTexture(rc);
  for (const t of [normal, roughMap]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat, repeat);
    t.anisotropy = 4;
  }
  return { normal, rough: roughMap };
}

/** Тканый ремешок: продольные нити + рубчик поперёк. */
function webbingTextures() {
  const N = 256;
  const h = new Float32Array(N * N);
  const rnd = seeded(11);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const u = (x / N) * 96 * Math.PI;
      const v = (y / N) * 24 * Math.PI;
      h[y * N + x] = Math.abs(Math.sin(u)) * 0.45 + Math.abs(Math.sin(v + Math.sin(u * 0.5) * 0.3)) * 0.35 + (rnd() - 0.5) * 0.1;
    }
  return heightToMaps(h, N, 2.4, (v, r) => 190 + v * 40 + (r - 0.5) * 16, rnd, 1);
}

/** Мелкая «бархатистость» поверхности манекена: едва заметная неровность и пятнистая шероховатость. */
function satinTextures() {
  const N = 256;
  const h = new Float32Array(N * N);
  const rnd = seeded(5);
  for (let k = 0; k < 1800; k++) {
    const x = rnd() * N;
    const y = rnd() * N;
    const r = 1 + rnd() * 3;
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.hypot(dx, dy) / r;
        if (d < 1) h[((Math.floor(y) + dy + N) % N) * N + ((Math.floor(x) + dx + N) % N)]! += (1 - d * d) * 0.25;
      }
  }
  return heightToMaps(h, N, 0.5, (v, r) => 100 + v * 40 + (r - 0.5) * 18, rnd, 9);
}

/** Метка на крышке датчика: знак «nm», точка и черта киноварью — как на корпусе v4. */
function podLabelTexture(tag: string) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 512, 256);
  g.fillStyle = 'rgba(52,50,46,0.82)';
  g.font = '600 92px Inter, system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillText('nm', 70, 124);
  g.fillStyle = PAL.vermilion;
  g.beginPath();
  g.arc(222, 150, 13, 0, Math.PI * 2);
  g.fill();
  g.fillRect(330, 116, 120, 16);
  g.fillStyle = 'rgba(52,50,46,0.55)';
  g.font = '600 46px Inter, system-ui, sans-serif';
  g.fillText(tag, 330, 180);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

function radialTexture(stops: [number, string][]) {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const rad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  for (const [o, col] of stops) rad.addColorStop(o, col);
  g.fillStyle = rad;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

// ── Дуга угла (рисуется поверх сцены) ──

class Arc {
  readonly group = new THREE.Group();
  private readonly fan: THREE.Mesh;
  private readonly rim: THREE.Mesh;
  private readonly ref: THREE.Line;
  private readonly fanPos: Float32Array;
  private readonly rimPos: Float32Array;
  private readonly refPos: Float32Array;
  readonly fill: THREE.MeshBasicMaterial;
  readonly edge: THREE.MeshBasicMaterial;
  readonly line: THREE.LineDashedMaterial;
  constructor(
    color: THREE.Color,
    private readonly N = 72,
  ) {
    this.fill = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false, fog: false });
    this.edge = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 1, side: THREE.DoubleSide, depthWrite: false, fog: false });
    this.line = new THREE.LineDashedMaterial({ color: 0x5b5650, dashSize: 0.012, gapSize: 0.009, transparent: true, opacity: 0.55, fog: false });
    this.fanPos = new Float32Array((N + 2) * 3);
    this.rimPos = new Float32Array((N + 1) * 2 * 3);
    this.refPos = new Float32Array(6);
    const fg = new THREE.BufferGeometry();
    fg.setAttribute('position', new THREE.BufferAttribute(this.fanPos, 3));
    const fi: number[] = [];
    for (let i = 0; i < N; i++) fi.push(0, i + 1, i + 2);
    fg.setIndex(fi);
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(this.rimPos, 3));
    const ri: number[] = [];
    for (let i = 0; i < N; i++) {
      const a = i * 2;
      ri.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    rg.setIndex(ri);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(this.refPos, 3));
    this.fan = new THREE.Mesh(fg, this.fill);
    this.rim = new THREE.Mesh(rg, this.edge);
    this.ref = new THREE.Line(lg, this.line);
    for (const o of [this.fan, this.rim, this.ref]) {
      o.frustumCulled = false;
      o.renderOrder = 10;
      this.group.add(o);
    }
  }
  /** Дуга вокруг c от направления a на угол ang (рад) в сторону b (единичный, перпендикулярен a). */
  set(c: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, ang: number, r: number, width = 0.0035, refLen = 0) {
    const N = this.N;
    this.fanPos.set([c.x, c.y, c.z], 0);
    for (let i = 0; i <= N; i++) {
      const t = (i / N) * ang;
      const cs = Math.cos(t);
      const sn = Math.sin(t);
      const dx = a.x * cs + b.x * sn;
      const dy = a.y * cs + b.y * sn;
      const dz = a.z * cs + b.z * sn;
      this.fanPos.set([c.x + dx * r, c.y + dy * r, c.z + dz * r], (i + 1) * 3);
      this.rimPos.set([c.x + dx * (r - width), c.y + dy * (r - width), c.z + dz * (r - width)], i * 6);
      this.rimPos.set([c.x + dx * (r + width), c.y + dy * (r + width), c.z + dz * (r + width)], i * 6 + 3);
    }
    const L = refLen || r * 1.35;
    this.refPos.set([c.x, c.y, c.z, c.x + a.x * L, c.y + a.y * L, c.z + a.z * L]);
    this.fan.geometry.attributes.position!.needsUpdate = true;
    this.rim.geometry.attributes.position!.needsUpdate = true;
    this.ref.geometry.attributes.position!.needsUpdate = true;
    this.ref.computeLineDistances();
  }
  setColor(c: THREE.Color) {
    this.fill.color.copy(c);
    this.edge.color.copy(c);
  }
  dispose() {
    this.fan.geometry.dispose();
    this.rim.geometry.dispose();
    this.ref.geometry.dispose();
    this.fill.dispose();
    this.edge.dispose();
    this.line.dispose();
  }
}

// ── Направления руки по углам ──

interface ArmTargets {
  du: THREE.Vector3; // направление плеча
  hu: THREE.Vector3; // «куда смотрит большой палец» у плеча
  df: THREE.Vector3; // направление предплечья
  hf: THREE.Vector3; // большой палец у предплечья (уже с поворотом)
}

const tmpQ = new THREE.Quaternion();

/**
 * Плечо и предплечье правой руки (правая — в −X) по плоскости движения. Левая — то же с x → −x.
 * Ноль — рука висит вдоль тела, большой палец вперёд.
 */
function armDirections(plane: 'sagittal' | 'frontal', upper: number, fore: number, roll: number, out: ArmTargets, abduct = 8) {
  const u = upper * DEG;
  const f = fore * DEG;
  if (plane === 'sagittal') {
    out.du.set(0, -Math.cos(u), Math.sin(u));
    out.hu.set(0, Math.sin(u), Math.cos(u));
    out.df.set(0, -Math.cos(f), Math.sin(f));
    out.hf.set(0, Math.sin(f), Math.cos(f));
  } else {
    out.du.set(-Math.sin(u), -Math.cos(u), 0);
    out.hu.set(0, 0, 1);
    out.df.set(-Math.sin(f), -Math.cos(f), 0);
    out.hf.set(0, 0, 1);
  }
  // Супинация + — поворот вокруг оси предплечья: ладонь уходит вверх
  out.hf.applyQuaternion(tmpQ.setFromAxisAngle(out.df, roll * DEG));
  // В движениях вперёд рука чуть отведена от корпуса, как у сидящего человека
  if (plane === 'sagittal' && abduct) {
    tmpQ.setFromAxisAngle(Z, -abduct * DEG);
    for (const v of [out.du, out.hu, out.df, out.hf]) v.applyQuaternion(tmpQ);
  }
}

function mirrorTargets(t: ArmTargets) {
  for (const v of [t.du, t.hu, t.df, t.hf]) v.x = -v.x;
}

// ── Скелет: наведение костей ──

interface Aim {
  bone: THREE.Bone;
  restWorld: THREE.Quaternion;
  a0: THREE.Vector3; // ось кости в покое (к дочерней кости)
  r0: THREE.Vector3; // опорное направление в покое (перпендикулярно a0)
}

const _m0 = new THREE.Matrix4();
const _m1 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qp = new THREE.Quaternion();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

function makeAim(bone: THREE.Bone, child: THREE.Object3D, ref: THREE.Vector3): Aim {
  const p = bone.getWorldPosition(new THREE.Vector3());
  const c = child.getWorldPosition(new THREE.Vector3());
  const a0 = c.sub(p).normalize();
  const r0 = ref.clone().addScaledVector(a0, -ref.dot(a0)).normalize();
  return { bone, restWorld: bone.getWorldQuaternion(new THREE.Quaternion()), a0, r0 };
}

/** Повернуть кость так, чтобы её ось смотрела в a, а опорное направление — по r. */
function aim(k: Aim, a: THREE.Vector3, r: THREE.Vector3) {
  const r1 = _v1.copy(r).addScaledVector(a, -r.dot(a));
  if (r1.lengthSq() < 1e-8) r1.copy(k.r0).addScaledVector(a, -k.r0.dot(a));
  r1.normalize();
  _m0.makeBasis(k.a0, k.r0, _v2.crossVectors(k.a0, k.r0));
  _m1.makeBasis(a, r1, _v3.crossVectors(a, r1));
  _m1.multiply(_m0.transpose());
  _q.setFromRotationMatrix(_m1).multiply(k.restWorld);
  const parent = k.bone.parent!;
  parent.updateWorldMatrix(true, false);
  parent.getWorldQuaternion(_qp).invert();
  k.bone.quaternion.copy(_qp.multiply(_q));
  k.bone.updateMatrixWorld(true);
}

/** Повернуть кость на угол вокруг оси в мире (поверх текущей позы). */
function turnWorld(bone: THREE.Object3D, axis: THREE.Vector3, ang: number) {
  if (!ang) return;
  bone.updateWorldMatrix(true, false);
  const w = bone.getWorldQuaternion(new THREE.Quaternion());
  w.premultiply(_q.setFromAxisAngle(axis, ang));
  bone.parent!.getWorldQuaternion(_qp).invert();
  bone.quaternion.copy(_qp.multiply(w));
  bone.updateMatrixWorld(true);
}

/** Следящий объект: держит детей в осях кости (без масштаба арматуры), позу берёт из кости каждый кадр. */
class Follower {
  readonly obj = new THREE.Group();
  private readonly inv = new THREE.Matrix4();
  private readonly p = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  constructor(readonly bone: THREE.Object3D) {
    this.obj.matrixAutoUpdate = false;
    bone.updateWorldMatrix(true, false);
    bone.matrixWorld.decompose(this.p, this.q, this.s);
    this.inv.compose(this.p, this.q, new THREE.Vector3(1, 1, 1)).invert();
  }
  /** Перевести точку/матрицу из мира покоя в оси кости. */
  toLocal(m: THREE.Matrix4) {
    return m.premultiply(this.inv);
  }
  update() {
    this.bone.matrixWorld.decompose(this.p, this.q, this.s);
    this.obj.matrix.compose(this.p, this.q, new THREE.Vector3(1, 1, 1));
    this.obj.matrixWorldNeedsUpdate = true;
  }
}

// ── Датчик-«галька» ──

interface Pod {
  group: THREE.Group;
  led: THREE.MeshBasicMaterial;
}

function makePod(podGeo: THREE.BufferGeometry, podMat: THREE.Material, label: THREE.Texture, ledColor: THREE.Color): Pod {
  const group = new THREE.Group();
  const body = new THREE.Mesh(podGeo, podMat);
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);
  const top = new THREE.Mesh(
    new THREE.PlaneGeometry(0.05, 0.025),
    new THREE.MeshStandardMaterial({ map: label, transparent: true, roughness: 0.55, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }),
  );
  top.position.z = 0.0086;
  group.add(top);
  const led = new THREE.MeshBasicMaterial({ color: ledColor, toneMapped: false });
  const ledMesh = new THREE.Mesh(new THREE.SphereGeometry(0.0022, 12, 8), led);
  ledMesh.position.set(-0.024, -0.009, 0.0078);
  ledMesh.scale.z = 0.4;
  group.add(ledMesh);
  return { group, led };
}

// ── Сечение тела в покое → ремешок по форме ──

interface RestMesh {
  pts: Float32Array; // мир, поза покоя
  dom: Int32Array; // ведущая кость вершины
}

function restVertices(mesh: THREE.SkinnedMesh): RestMesh {
  const pos = mesh.geometry.attributes.position as THREE.BufferAttribute;
  const si = mesh.geometry.attributes.skinIndex as THREE.BufferAttribute;
  const sw = mesh.geometry.attributes.skinWeight as THREE.BufferAttribute;
  const pts = new Float32Array(pos.count * 3);
  const dom = new Int32Array(pos.count);
  const v = new THREE.Vector3();
  mesh.updateMatrixWorld(true);
  mesh.skeleton.update();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    mesh.applyBoneTransform(i, v);
    v.applyMatrix4(mesh.matrixWorld);
    pts.set([v.x, v.y, v.z], i * 3);
    let best = 0;
    let bw = -1;
    for (let c = 0; c < 4; c++) {
      const w = sw.getComponent(i, c);
      if (w > bw) {
        bw = w;
        best = si.getComponent(i, c);
      }
    }
    dom[i] = best;
  }
  return { pts, dom };
}

/**
 * Профиль сечения: по точкам в слое толщиной ±slab вокруг c поперёк оси a — радиус по 72 направлениям
 * в осях (u, v = a × u). Пустые направления заполняем соседями и сглаживаем.
 */
function crossSection(rest: RestMesh[], bones: Set<number>[], c: THREE.Vector3, a: THREE.Vector3, u: THREE.Vector3, slab: number): number[] {
  const N = 72;
  const r = new Array<number>(N).fill(0);
  const v = new THREE.Vector3().crossVectors(a, u);
  const q = new THREE.Vector3();
  rest.forEach((m, mi) => {
    for (let i = 0; i < m.dom.length; i++) {
      if (!bones[mi]!.has(m.dom[i]!)) continue;
      q.set(m.pts[i * 3]! - c.x, m.pts[i * 3 + 1]! - c.y, m.pts[i * 3 + 2]! - c.z);
      const along = q.dot(a);
      if (Math.abs(along) > slab) continue;
      const x = q.dot(u);
      const y = q.dot(v);
      const d = Math.hypot(x, y);
      if (d > 0.3) continue;
      const k = ((Math.round((Math.atan2(y, x) / (Math.PI * 2)) * N) % N) + N) % N;
      r[k] = Math.max(r[k]!, d);
    }
  });
  // дыры — линейно по соседям
  for (let i = 0; i < N; i++)
    if (!r[i]) {
      let a1 = 1;
      let b1 = 1;
      while (!r[(i - a1 + N) % N] && a1 < N) a1++;
      while (!r[(i + b1) % N] && b1 < N) b1++;
      const ra = r[(i - a1 + N) % N]!;
      const rb = r[(i + b1) % N]!;
      r[i] = ra + ((rb - ra) * a1) / (a1 + b1);
    }
  // сглаживание
  for (let pass = 0; pass < 3; pass++) {
    const s = r.slice();
    for (let i = 0; i < N; i++) r[i] = (s[(i - 1 + N) % N]! + 2 * s[i]! + s[(i + 1) % N]!) / 4;
  }
  return r;
}

/** Лента вокруг сечения: ширина 2·half, отступ от кожи pad, края скруглены. Геометрия в мировых осях покоя. */
function bandGeometry(prof: number[], c: THREE.Vector3, a: THREE.Vector3, u: THREE.Vector3, half: number, pad: number) {
  const N = prof.length;
  const v = new THREE.Vector3().crossVectors(a, u);
  const rows = [
    [-half, pad * 0.35],
    [-half * 0.82, pad],
    [half * 0.82, pad],
    [half, pad * 0.35],
  ] as const;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  rows.forEach(([off, p], ri) => {
    for (let k = 0; k <= N; k++) {
      const t = (k / N) * Math.PI * 2;
      const rr = prof[k % N]! + p;
      const x = Math.cos(t) * rr;
      const y = Math.sin(t) * rr;
      pos.push(c.x + a.x * off + u.x * x + v.x * y, c.y + a.y * off + u.y * x + v.y * y, c.z + a.z * off + u.z * x + v.z * y);
      uv.push((k / N) * 14, ri / (rows.length - 1));
    }
  });
  for (let ri = 0; ri < rows.length - 1; ri++)
    for (let k = 0; k < N; k++) {
      const p0 = ri * (N + 1) + k;
      const p1 = p0 + N + 1;
      idx.push(p0, p0 + 1, p1, p1, p0 + 1, p1 + 1);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

// ── Модель: качаем один раз на страницу, разбираем на каждую сцену свою копию ──

let glb: Promise<ArrayBuffer> | null = null;

/** Начать загрузку модели заранее (до того, как фигура появится на экране). */
export function preloadStudio(): Promise<ArrayBuffer> {
  glb ??= fetch(bodyUrl)
    .then((r) => {
      if (!r.ok) throw new Error(`model ${r.status}`);
      return r.arrayBuffer();
    })
    .catch((e: unknown) => {
      glb = null; // в следующий раз попробуем снова
      throw e;
    });
  return glb;
}

// ── Сцена ──

export async function createStudio(canvas: HTMLCanvasElement, opts: StudioOptions): Promise<Studio> {
  let { exercise, side } = opts;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.2;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;

  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(x: T) => (disposables.push(x), x);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(PAL.floor);
  const fog = new THREE.Fog(PAL.floor, 5.5, 9.8); // границы — от расстояния до фигуры, каждый кадр
  scene.fog = fog;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const envRT = keep(pmrem.fromScene(room, 0.04));
  room.dispose();
  pmrem.dispose();
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.36;


  const camera = new THREE.PerspectiveCamera(26, 1, 0.05, 60);
  const controls = new OrbitControls(camera, canvas);
  Object.assign(controls, {
    enableDamping: true,
    dampingFactor: 0.07,
    enablePan: false,
    enableZoom: false,
    rotateSpeed: 0.6,
    minPolarAngle: Math.PI * 0.12,
    maxPolarAngle: Math.PI * 0.53,
  });
  let lastTouch = -1e9;
  controls.addEventListener('start', () => (lastTouch = performance.now()));
  controls.addEventListener('end', () => (lastTouch = performance.now()));

  // ── Купол-циклорама: у каждого пикселя фона есть глубина (иначе GTAO темнит «небо») ──
  {
    const R = 14;
    const g = keep(new THREE.SphereGeometry(R, 64, 32));
    const p = g.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(p.count * 3);
    const top = new THREE.Color(PAL.bgTop);
    const mid = new THREE.Color(PAL.bgMid);
    const low = new THREE.Color(PAL.floor);
    const c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const h = p.getY(i) / R;
      if (h > 0.06) c.copy(mid).lerp(top, smooth(0.06, 0.6, h));
      else c.copy(low).lerp(mid, smooth(-0.04, 0.06, h));
      col.set([c.r, c.g, c.b], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const dome = new THREE.Mesh(g, keep(new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, toneMapped: false })));
    dome.position.y = -0.53;
    scene.add(dome);
  }

  // ── Свет: большой мягкий ключ сверху-спереди, тёплое заполнение, два холодных контровых ──
  scene.add(new THREE.HemisphereLight(0xfff7ee, 0xd2bfa8, 0.42));
  const key = new THREE.DirectionalLight(0xfff0e0, 3.3);
  key.position.set(1.7, 3.8, 2.7);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -1.4, right: 1.4, top: 1.6, bottom: -1.2, near: 0.5, far: 10 });
  key.shadow.radius = 9;
  key.shadow.blurSamples = 24;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.012;
  scene.add(key, key.target);
  const fill = new THREE.DirectionalLight(0xffe2c6, 0.5);
  fill.position.set(-2.6, 1.1, 2.1);
  scene.add(fill);
  const rimL = new THREE.DirectionalLight(0xdfe9ff, 2.4);
  rimL.position.set(-1.6, 2.4, -3.2);
  scene.add(rimL);
  const rimR = new THREE.DirectionalLight(0xf4efff, 1.5);
  rimR.position.set(2.6, 1.8, -2.4);
  scene.add(rimR);

  // ── Материалы ──
  const satin = satinTextures();
  const web = webbingTextures();
  for (const t of [satin.normal, satin.rough, web.normal, web.rough]) keep(t);
  const glow = { value: 0.16 };
  const bodyMat = keep(
    new THREE.MeshPhysicalMaterial({
      color: PAL.body,
      roughness: 0.46,
      roughnessMap: satin.rough,
      normalMap: satin.normal,
      normalScale: new THREE.Vector2(0.12, 0.12),
      clearcoat: 0.32,
      clearcoatRoughness: 0.32,
      sheen: 0.35,
      sheenRoughness: 0.5,
      sheenColor: new THREE.Color('#fff1e2'),
      specularIntensity: 0.55,
    }),
  );
  // тёплый просвет по краю силуэта — тело не выглядит пластиковым
  bodyMat.onBeforeCompile = (sh) => {
    sh.uniforms.glow = glow;
    sh.fragmentShader =
      'uniform float glow;\n' +
      sh.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n float rimF = pow(1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0), 2.4);\n totalEmissiveRadiance += vec3(1.0, 0.78, 0.62) * rimF * glow;',
      );
  };
  const jointMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.joints, roughness: 0.32, metalness: 0.15, clearcoat: 0.7, clearcoatRoughness: 0.2 }));
  const strapMat = keep(
    new THREE.MeshPhysicalMaterial({
      color: PAL.strap,
      roughness: 0.85,
      roughnessMap: web.rough,
      normalMap: web.normal,
      normalScale: new THREE.Vector2(0.6, 0.6),
      sheen: 0.8,
      sheenRoughness: 0.6,
      sheenColor: new THREE.Color('#9aa0aa'),
    }),
  );
  const woodMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.wood, roughness: 0.55, clearcoat: 0.2, clearcoatRoughness: 0.4 }));
  const steelMat = keep(new THREE.MeshStandardMaterial({ color: PAL.steel, metalness: 1, roughness: 0.26 }));
  const podMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.pod, roughness: 0.42, clearcoat: 0.45, clearcoatRoughness: 0.3, sheen: 0.2 }));

  const addMesh = (geo: THREE.BufferGeometry, mat: THREE.Material, parent: THREE.Object3D) => {
    keep(geo);
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  // ── Тело ──
  const gltf = await new GLTFLoader().parseAsync((await preloadStudio()).slice(0), '');
  const model = gltf.scene;
  const meshes: THREE.SkinnedMesh[] = [];
  model.traverse((o) => {
    const m = o as THREE.SkinnedMesh;
    if (m.isSkinnedMesh) {
      meshes.push(m);
      const old = m.material as THREE.Material;
      m.material = /Joints/i.test(m.name) ? jointMat : bodyMat;
      old.dispose();
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      keep(m.geometry);
    }
  });
  const bone = (n: string) => {
    const b = model.getObjectByName(`mixamorig${n}`) as THREE.Bone | undefined;
    if (!b) throw new Error(`bone missing: ${n}`);
    return b;
  };
  // тазобедренные суставы — в начало координат
  model.updateMatrixWorld(true);
  const hip0 = bone('LeftUpLeg').getWorldPosition(new THREE.Vector3());
  model.position.set(0, -hip0.y, -hip0.z);
  scene.add(model);
  model.updateMatrixWorld(true);

  // Поза покоя (T-поза): вершины для ремешков, опорные оси костей
  const rest = meshes.map(restVertices);
  const boneIndex = (b: THREE.Bone) => meshes[0]!.skeleton.bones.indexOf(b);
  const boneSet = (...names: string[]) => new Set(names.map((n) => boneIndex(bone(n))));
  const restLocal = new Map<THREE.Object3D, THREE.Quaternion>();
  model.traverse((o) => restLocal.set(o, o.quaternion.clone()));

  const S = { L: 'Left', R: 'Right' } as const;
  type SideKey = keyof typeof S;
  const arm = (s: SideKey) => ({
    clav: bone(`${S[s]}Shoulder`),
    upper: makeAim(bone(`${S[s]}Arm`), bone(`${S[s]}ForeArm`), Z),
    fore: makeAim(bone(`${S[s]}ForeArm`), bone(`${S[s]}Hand`), Z),
    hand: makeAim(bone(`${S[s]}Hand`), bone(`${S[s]}HandMiddle1`), Z),
  });
  const arms = { L: arm('L'), R: arm('R') };
  const leg = (s: SideKey) => ({
    thigh: makeAim(bone(`${S[s]}UpLeg`), bone(`${S[s]}Leg`), Z),
    shin: makeAim(bone(`${S[s]}Leg`), bone(`${S[s]}Foot`), Z),
    foot: makeAim(bone(`${S[s]}Foot`), bone(`${S[s]}ToeBase`), Y),
  });
  const legs = { L: leg('L'), R: leg('R') };
  const spine = [bone('Spine'), bone('Spine1'), bone('Spine2')];
  const neck = bone('Neck');
  const head = bone('Head');

  // Пальцы: оси сгиба в осях каждой фаланги (мир покоя → кость)
  interface Phal {
    bone: THREE.Bone;
    rest: THREE.Quaternion;
    axis: THREE.Vector3;
    base: number;
  }
  const fingers: Record<SideKey, Phal[]> = { L: [], R: [] };
  const FINGER_BASE: Record<string, number[]> = {
    Thumb: [0, 6, 10], // у модели большой палец в покое уже лежит естественно — только кончик чуть согнут
    Index: [10, 16, 10],
    Middle: [14, 20, 12],
    Ring: [18, 22, 14],
    Pinky: [22, 24, 16],
  };
  for (const s of ['L', 'R'] as SideKey[]) {
    const sx = s === 'L' ? 1 : -1;
    for (const f of Object.keys(FINGER_BASE)) {
      for (let j = 1; j <= 3; j++) {
        const b = bone(`${S[s]}Hand${f}${j}`);
        // Фаланги гнутся к ладони (в T-позе ладонь смотрит вниз). Большой палец (вперёд и наружу) — тоже к ладони:
        // ось = направление пальца × вниз; у правой кисти — зеркально.
        const world = f === 'Thumb' ? new THREE.Vector3(0.6, 0, -0.8 * sx).normalize() : new THREE.Vector3(0, 0, -sx);
        const rq = b.getWorldQuaternion(new THREE.Quaternion()).invert();
        fingers[s].push({ bone: b, rest: b.quaternion.clone(), axis: world.applyQuaternion(rq).normalize(), base: FINGER_BASE[f]![j - 1]! * DEG });
      }
    }
  }
  const curl = { L: 1, R: 1 };
  const applyFingers = () => {
    for (const s of ['L', 'R'] as SideKey[])
      for (const p of fingers[s]) p.bone.quaternion.copy(p.rest).multiply(_q.setFromAxisAngle(p.axis, p.base * curl[s]));
  };

  // Дыхание: из клипа idle — только позвоночник и голова
  const idleClip = gltf.animations.find((a) => a.name === 'idle');
  let mixer: THREE.AnimationMixer | null = null;
  // клип задаёт и осанку стоящего человека — берём только отклонение от его первого кадра
  const breathBase = new Map<THREE.Object3D, THREE.Quaternion>();
  if (idleClip && !opts.reducedMotion) {
    const keepTracks = /mixamorig(Spine|Spine1|Spine2|Neck|Head)\.quaternion$/;
    const clip = new THREE.AnimationClip('breath', idleClip.duration, idleClip.tracks.filter((t) => keepTracks.test(t.name)));
    mixer = new THREE.AnimationMixer(model);
    mixer.clipAction(clip).play();
    mixer.setTime(0);
    for (const n of ['Spine', 'Spine1', 'Spine2', 'Neck', 'Head']) {
      const b = bone(n);
      breathBase.set(b, b.quaternion.clone().invert());
      b.quaternion.copy(restLocal.get(b)!);
    }
  }
  const breathe = () => {
    for (const [b, inv] of breathBase) b.quaternion.premultiply(inv).premultiply(restLocal.get(b)!);
  };

  // ── Сиденье и пол: по сидящей модели ──
  const thighDir = (s: SideKey) => new THREE.Vector3(s === 'L' ? 0.1 : -0.1, 0.02, 1).normalize();
  const shinDir = (s: SideKey) => new THREE.Vector3(s === 'L' ? 0.02 : -0.02, -1, 0.06).normalize();
  const poseLegs = () => {
    for (const s of ['L', 'R'] as SideKey[]) {
      const l = legs[s];
      aim(l.thigh, thighDir(s), Y);
      aim(l.shin, shinDir(s), Z);
      aim(l.foot, _v1.set(0, -0.28, 1).normalize().clone(), Y);
    }
  };
  // Начальная поза: руки вниз, ноги согнуты
  const restTargets: ArmTargets = { du: new THREE.Vector3(), hu: new THREE.Vector3(), df: new THREE.Vector3(), hf: new THREE.Vector3() };
  const liveTargets: ArmTargets = { du: new THREE.Vector3(), hu: new THREE.Vector3(), df: new THREE.Vector3(), hf: new THREE.Vector3() };
  poseLegs();
  for (const s of ['L', 'R'] as SideKey[]) {
    armDirections('sagittal', 4, 4, 0, restTargets);
    if (s === 'L') mirrorTargets(restTargets);
    aim(arms[s].upper, restTargets.du, restTargets.hu);
    aim(arms[s].fore, restTargets.df, restTargets.hf);
    aim(arms[s].hand, restTargets.df, restTargets.hf);
  }
  model.updateMatrixWorld(true);
  let floorY: number;
  let seatY: number;
  {
    const seated = meshes.map(restVertices);
    let minY = 9;
    let seat = 9;
    for (const m of seated)
      for (let i = 0; i < m.dom.length; i++) {
        const x = m.pts[i * 3]!;
        const y = m.pts[i * 3 + 1]!;
        const z = m.pts[i * 3 + 2]!;
        minY = Math.min(minY, y);
        if (Math.abs(x) < 0.16 && z > -0.12 && z < 0.12 && y < 0.05) seat = Math.min(seat, y);
      }
    floorY = minY;
    seatY = seat;
  }

  // Табурет: дубовое сиденье с фаской, тонкие стальные ножки и кольцо-подножка
  {
    const seatR = 0.2;
    const seatGeo = new THREE.CylinderGeometry(seatR, seatR - 0.006, 0.036, 96, 1);
    const seatMesh = addMesh(seatGeo, woodMat, scene);
    seatMesh.position.set(0, seatY - 0.018 + 0.004, -0.02);
    const edge = addMesh(new THREE.TorusGeometry(seatR - 0.004, 0.006, 16, 96), woodMat, scene);
    edge.rotation.x = Math.PI / 2;
    edge.position.set(0, seatY + 0.002, -0.02);
    const ringY = (seatY + floorY) / 2 - 0.05;
    const ring = addMesh(new THREE.TorusGeometry(0.165, 0.0065, 16, 96), steelMat, scene);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(0, ringY, -0.02);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const top = new THREE.Vector3(Math.cos(a) * 0.14, seatY - 0.034, Math.sin(a) * 0.14 - 0.02);
      const bot = new THREE.Vector3(Math.cos(a) * 0.195, floorY, Math.sin(a) * 0.195 - 0.02);
      const len = top.distanceTo(bot);
      const l = addMesh(new THREE.CylinderGeometry(0.0085, 0.0075, len, 20), steelMat, scene);
      l.position.copy(top).add(bot).multiplyScalar(0.5);
      l.quaternion.setFromUnitVectors(Y, bot.clone().sub(top).normalize());
    }
  }

  // Пол: уходит в туман цвета фона — горизонта не видно
  const floor = new THREE.Mesh(keep(new THREE.CircleGeometry(14, 96)), keep(new THREE.MeshStandardMaterial({ color: PAL.floor, roughness: 0.9 })));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = floorY;
  floor.receiveShadow = true;
  scene.add(floor);
  // Мягкое светлое пятно на полу и на «стене» за фигурой
  const floorSpot = new THREE.Mesh(
    keep(new THREE.PlaneGeometry(3.4, 3.4)),
    keep(new THREE.MeshBasicMaterial({ map: keep(radialTexture([[0, 'rgba(255,250,243,0.7)'], [0.5, 'rgba(255,250,243,0.22)'], [1, 'rgba(255,250,243,0)']])), transparent: true, depthWrite: false })),
  );
  floorSpot.rotation.x = -Math.PI / 2;
  floorSpot.position.y = floorY + 0.001;
  scene.add(floorSpot);
  const halo = new THREE.Mesh(
    keep(new THREE.PlaneGeometry(1, 1)),
    keep(new THREE.MeshBasicMaterial({ map: keep(radialTexture([[0, 'rgba(255,251,245,0.9)'], [0.45, 'rgba(255,249,240,0.36)'], [1, 'rgba(255,248,238,0)']])), transparent: true, depthWrite: false, fog: false, toneMapped: false })),
  );
  halo.renderOrder = -1;
  scene.add(halo);

  // ── Датчики и ремешки — по настоящим сечениям тела ──
  const accent = cssColor(canvas, opts.accent, '#eb6834');
  const warn = cssColor(canvas, opts.warn, '#f0a81c');
  const restColor = new THREE.Color('#b9b4ac');
  const podGeo = keep(new RoundedBoxGeometry(0.061, 0.0295, 0.017, 5, 0.0075));
  const labels = { G: keep(podLabelTexture('Г')), P: keep(podLabelTexture('П')), PR: keep(podLabelTexture('ПР')) };
  const followers: Follower[] = [];
  const pods: Record<'chest' | 'upperL' | 'upperR' | 'foreL' | 'foreR', Pod> = {} as never;
  const bands: Partial<Record<keyof typeof pods, THREE.Mesh>> = {};
  // ремешки на измеряемой руке — цвета стороны (тёмный оттенок), остальные — графит
  const liveStrapMat = keep(strapMat.clone());
  const tintLive = () => {
    liveStrapMat.color.copy(accent).lerp(new THREE.Color(PAL.strap), 0.35);
    liveStrapMat.sheenColor.copy(accent).lerp(new THREE.Color('#ffffff'), 0.4);
    const liveS = side === 'right' ? 'R' : 'L';
    for (const [k, b] of Object.entries(bands)) b.material = !calib && k.endsWith(liveS) ? liveStrapMat : strapMat;
  };

  /**
   * Ремешок с датчиком на кости: середина на доле t между костью и дочерней, датчик снаружи по направлению out
   * (в мире покоя), длинной стороной вдоль кости.
   */
  const mount = (key: keyof typeof pods, b: THREE.Bone, child: THREE.Object3D, t: number, out: THREE.Vector3, bones: Set<number>, label: THREE.Texture, half = 0.016) => {
    const p0 = b.getWorldPosition(new THREE.Vector3());
    const p1 = child.getWorldPosition(new THREE.Vector3());
    const a = p1.clone().sub(p0).normalize();
    const c = p0.clone().lerp(p1, t);
    const u = out.clone().addScaledVector(a, -out.dot(a)).normalize();
    const prof = crossSection(rest, meshes.map(() => bones), c, a, u, 0.012);
    const f = new Follower(b);
    const band = new THREE.Mesh(keep(bandGeometry(prof, c, a, u, half, 0.0026)), strapMat);
    band.castShadow = band.receiveShadow = true;
    band.geometry.applyMatrix4(f.toLocal(new THREE.Matrix4()));
    f.obj.add(band);
    bands[key] = band;
    const pod = makePod(podGeo, podMat, label, accent);
    const zAxis = u;
    const xAxis = a;
    const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis);
    const m = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis).setPosition(c.clone().addScaledVector(u, prof[0]! + 0.0026 + 0.0086));
    f.toLocal(m).decompose(pod.group.position, pod.group.quaternion, pod.group.scale);
    f.obj.add(pod.group);
    scene.add(f.obj);
    followers.push(f);
    pods[key] = pod;
  };
  // Плечо — снаружи посередине (в T-позе «снаружи» — вверх), предплечье — тыл у запястья (вверх, ладонь вниз)
  for (const s of ['L', 'R'] as SideKey[]) {
    // для ремешков нужна поза покоя: временно вернём руки в T-позу
    for (const b of [arms[s].clav, arms[s].upper.bone, arms[s].fore.bone, arms[s].hand.bone]) b.quaternion.copy(restLocal.get(b)!);
  }
  model.updateMatrixWorld(true);
  for (const s of ['L', 'R'] as SideKey[]) {
    const n = S[s];
    mount(s === 'L' ? 'upperL' : 'upperR', bone(`${n}Arm`), bone(`${n}ForeArm`), 0.56, Y, boneSet(`${n}Arm`), labels.P);
    mount(s === 'L' ? 'foreL' : 'foreR', bone(`${n}ForeArm`), bone(`${n}Hand`), 0.66, Y, boneSet(`${n}ForeArm`), labels.PR);
  }
  // Грудь: ремешок вокруг грудной клетки, датчик на грудине длинной стороной вдоль тела
  {
    const s2 = bone('Spine2');
    const p1 = s2.getWorldPosition(new THREE.Vector3());
    const c = p1.clone().lerp(bone('Neck').getWorldPosition(new THREE.Vector3()), 0.12);
    const a = Y.clone();
    const u = Z.clone();
    const prof = crossSection(rest, meshes.map(() => boneSet('Spine', 'Spine1', 'Spine2')), c, a, u, 0.012);
    const f = new Follower(s2);
    const band = new THREE.Mesh(keep(bandGeometry(prof, c, a, u, 0.017, 0.0026)), strapMat);
    band.castShadow = band.receiveShadow = true;
    band.geometry.applyMatrix4(f.toLocal(new THREE.Matrix4()));
    f.obj.add(band);
    const pod = makePod(podGeo, podMat, labels.G, accent);
    const m = new THREE.Matrix4().makeBasis(Y, new THREE.Vector3(-1, 0, 0), Z).setPosition(c.clone().addScaledVector(u, prof[0]! + 0.0026 + 0.0086));
    f.toLocal(m).decompose(pod.group.position, pod.group.quaternion, pod.group.scale);
    f.obj.add(pod.group);
    scene.add(f.obj);
    followers.push(f);
    pods.chest = pod;
  }

  // ── Дуги углов ──
  const mainArc = new Arc(accent);
  const leanArc = new Arc(warn);
  leanArc.fill.opacity = 0.08;
  // Дуги — в сцене, за телом прячутся, как настоящий транспортир; в тени и затенении складок не участвуют
  scene.add(mainArc.group, leanArc.group);

  const arcShown = { main: false, lean: false };
  let calib: StudioCalibration | null = null;

  // Кольцо калибровки на полу вокруг табурета: заполняется за три секунды, при движении желтеет
  const ringBase = new THREE.Mesh(
    keep(new THREE.RingGeometry(0.52, 0.535, 160)),
    keep(new THREE.MeshBasicMaterial({ color: '#b9b2a8', transparent: true, opacity: 0.55, depthWrite: false, fog: false })),
  );
  const ringFill = new THREE.Mesh(keep(new THREE.BufferGeometry()), keep(new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.95, depthWrite: false, fog: false, side: THREE.DoubleSide })));
  const ring = new THREE.Group();
  ring.add(ringBase, ringFill);
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(0, floorY + 0.002, 0.04);
  ring.visible = false;
  scene.add(ring);
  let ringShown = -1;
  const setRing = (p: number) => {
    const q = Math.round(THREE.MathUtils.clamp(p, 0, 1) * 160) / 160;
    if (q === ringShown) return;
    ringShown = q;
    ringFill.geometry.dispose();
    // от «12 часов» по часовой, если смотреть сверху
    ringFill.geometry = new THREE.RingGeometry(0.505, 0.56, 160, 1, Math.PI / 2 - q * Math.PI * 2, Math.max(1e-4, q * Math.PI * 2));
    ringFill.visible = q > 0;
  };

  // ── Картинка: MSAA + затенение в складках + вывод ──
  const rt = new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  let gtao: GTAOPass | null = null;
  try {
    gtao = new GTAOPass(scene, camera, 1, 1);
    gtao.updateGtaoMaterial({ radius: 0.08, distanceExponent: 1.4, thickness: 0.1, scale: 1.0, samples: 16 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
    gtao.blendIntensity = 0.85;
    const g = gtao;
    const render = g.render.bind(g);
    g.render = (...args: Parameters<GTAOPass['render']>) => {
      mainArc.group.visible = leanArc.group.visible = false;
      render(...args);
      mainArc.group.visible = arcShown.main;
      leanArc.group.visible = arcShown.lean;
    };
    composer.addPass(gtao);
  } catch {
    gtao = null;
  }
  composer.addPass(new OutputPass());

  // ── Ракурс под движение ──
  interface View {
    dir: THREE.Vector3;
    center: THREE.Vector3;
    h: number;
    w: number;
  }
  const viewFor = (): View => {
    const sx = side === 'right' ? -1 : 1;
    if (calib) return { dir: new THREE.Vector3(0.42, 0.3, 1), center: new THREE.Vector3(0.02, 0.26, 0.05), h: 1.78, w: 1.3 };
    switch (exercise) {
      case 'shoulder_abduction':
        return { dir: new THREE.Vector3(sx * 0.22, 0.14, 1), center: new THREE.Vector3(sx * 0.2, 0.33, 0.02), h: 1.8, w: 1.5 };
      case 'elbow_flexion':
        return { dir: new THREE.Vector3(sx * 0.95, 0.18, 0.75), center: new THREE.Vector3(sx * 0.06, 0.24, 0.14), h: 1.62, w: 1.15 };
      case 'forearm_rotation':
        return { dir: new THREE.Vector3(sx * 1, 0.34, 0.7), center: new THREE.Vector3(sx * 0.08, 0.26, 0.2), h: 1.2, w: 1.0 };
      default:
        return { dir: new THREE.Vector3(sx * 0.78, 0.14, 0.64), center: new THREE.Vector3(sx * 0.04, 0.33, 0.14), h: 1.82, w: 1.3 };
    }
  };
  const home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  const frameView = () => {
    const v = viewFor();
    const tan = Math.tan((camera.fov * DEG) / 2);
    const dist = Math.max(v.h / 2 / tan, v.w / 2 / (tan * camera.aspect)) * 1.04;
    home.target.copy(v.center);
    home.pos.copy(v.center).addScaledVector(v.dir.normalize(), dist);
    halo.position.copy(v.center).addScaledVector(new THREE.Vector3(v.dir.x, 0, v.dir.z).normalize(), -3.4);
    halo.position.y = v.center.y + 0.8;
    halo.lookAt(home.pos.x, halo.position.y, home.pos.z);
    halo.scale.set(5, 3.6, 1);
  };
  const resetView = () => {
    frameView();
    camera.position.copy(home.pos);
    controls.target.copy(home.target);
    controls.update();
    const dist = camera.position.distanceTo(controls.target);
    fog.near = dist + 1.6;
    fog.far = dist + 7;
  };

  // ── Позы ──
  const want: StudioPose = { upper: 0, fore: 0, roll: 0, trunk: 0 };
  const cur: StudioPose = { upper: 0, fore: 0, roll: 0, trunk: 0 };
  let first = true;
  let held = false; // отладка: поза зафиксирована из консоли
  const wp = (o: THREE.Object3D) => o.getWorldPosition(new THREE.Vector3());

  const apply = () => {
    const liveS: SideKey = side === 'right' ? 'R' : 'L';
    const restS: SideKey = side === 'right' ? 'L' : 'R';
    // Позвоночник: дыхание из клипа (отклонение от первого кадра) или покой, поверх — наклон корпуса
    if (mixer) breathe();
    else for (const b of [...spine, neck, head]) b.quaternion.copy(restLocal.get(b)!);
    poseLegs();
    const t = Math.max(0, cur.trunk) * DEG;
    const leanAxis = exercise === 'shoulder_abduction' ? Z.clone().multiplyScalar(side === 'right' ? -1 : 1) : X.clone().multiplyScalar(-1);
    // осанка сидящего: таз чуть назад, грудь над тазом, взгляд вперёд (поза покоя модели — стоя)
    spine.forEach((b, i) => turnWorld(b, X, [9, 4, 1][i]! * DEG));
    turnWorld(neck, X, -6 * DEG);
    turnWorld(head, X, -4 * DEG);
    spine.forEach((b, i) => turnWorld(b, leanAxis, t * [0.4, 0.3, 0.3][i]!));
    turnWorld(neck, leanAxis, -t * 0.35);
    turnWorld(head, leanAxis, -t * 0.25);

    // Живая рука (на калибровке — вдоль тела, как и вторая)
    const plane = exercise === 'shoulder_abduction' && !calib ? 'frontal' : 'sagittal';
    if (calib) armDirections('sagittal', 3, 3, 0, liveTargets, 6);
    else armDirections(plane, cur.upper, cur.fore, cur.roll, liveTargets);
    if (liveS === 'L') mirrorTargets(liveTargets);
    const A = arms[liveS];
    A.clav.quaternion.copy(restLocal.get(A.clav)!);
    const lift = calib ? 0 : smooth(80, 175, cur.upper) * 16 * DEG;
    turnWorld(A.clav, Z, liveS === 'L' ? lift : -lift);
    aim(A.upper, liveTargets.du, liveTargets.hu);
    aim(A.fore, liveTargets.df, liveTargets.hf);
    // кисть — продолжение предплечья, чуть разогнута в запястье
    const hd = _v1.copy(liveTargets.df).applyAxisAngle(_v2.crossVectors(liveTargets.df, liveTargets.hf).normalize(), 6 * DEG).clone();
    aim(A.hand, hd, liveTargets.hf);

    // Вторая рука лежит на бедре ладонью вниз (на калибровке — вдоль тела)
    if (calib) armDirections('sagittal', 3, 3, 0, restTargets, 6);
    else armDirections('sagittal', 16 - (exercise === 'shoulder_abduction' ? 0 : cur.trunk * 0.6), 76, -82, restTargets, -3);
    if (restS === 'L') mirrorTargets(restTargets);
    const B = arms[restS];
    B.clav.quaternion.copy(restLocal.get(B.clav)!);
    aim(B.upper, restTargets.du, restTargets.hu);
    aim(B.fore, restTargets.df, restTargets.hf);
    const hr = _v1.copy(restTargets.df).applyAxisAngle(_v2.crossVectors(restTargets.df, restTargets.hf).normalize(), (calib ? 6 : -14) * DEG).clone();
    aim(B.hand, hr, restTargets.hf);

    curl[liveS] = exercise === 'forearm_rotation' ? 0.6 : 1;
    curl[restS] = calib ? 1 : 0.7;
    applyFingers();
    model.updateMatrixWorld(true);
    for (const f of followers) f.update();

    // Дуга угла в плоскости движения (в мире; для левой руки — зеркально)
    const mx = liveS === 'L' ? -1 : 1;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    let ang: number;
    let r: number;
    if (exercise === 'shoulder_flexion' || exercise === 'shoulder_abduction') {
      // транспортир — сбоку от плеча, снаружи тела (иначе плоскость дуги режет грудь)
      c.copy(wp(A.upper.bone)).add(_v3.set(plane === 'sagittal' ? -mx * 0.06 : 0, 0, plane === 'sagittal' ? 0 : 0.07));
      a.set(0, -1, 0);
      b.copy(plane === 'sagittal' ? Z : new THREE.Vector3(-mx, 0, 0));
      if (plane === 'sagittal') b.applyAxisAngle(Z, 0); // плоскость движения вперёд
      ang = Math.max(0, cur.upper) * DEG;
      r = 0.21;
    } else if (exercise === 'elbow_flexion') {
      c.copy(wp(A.fore.bone));
      a.copy(liveTargets.du);
      b.copy(liveTargets.df).addScaledVector(a, -a.dot(liveTargets.df));
      if (b.lengthSq() < 1e-6) b.copy(liveTargets.hu);
      b.normalize();
      ang = Math.acos(THREE.MathUtils.clamp(a.dot(liveTargets.df), -1, 1));
      r = 0.12;
    } else {
      // циферблат — перед кистью, на оси предплечья: видно, куда повернулась ладонь
      c.copy(wp(A.hand.bone)).addScaledVector(liveTargets.df, 0.21);
      armDirections(plane, cur.upper, cur.fore, 0, restTargets);
      if (liveS === 'L') mirrorTargets(restTargets);
      a.copy(restTargets.hf).addScaledVector(liveTargets.df, -restTargets.hf.dot(liveTargets.df)).normalize();
      b.crossVectors(liveTargets.df, a).multiplyScalar(mx);
      ang = cur.roll * DEG;
      r = 0.07;
    }
    mainArc.group.visible = arcShown.main = !calib && Math.abs(ang) > 0.5 * DEG;
    if (mainArc.group.visible) mainArc.set(c, a, b, ang, r, 0.0035, exercise === 'forearm_rotation' ? r * 1.25 : 0);

    // Дуга наклона корпуса — как в фигурке: с 10°
    const showLean = !calib && exercise !== 'elbow_flexion' && exercise !== 'forearm_rotation' && cur.trunk >= 10;
    leanArc.group.visible = arcShown.lean = showLean;
    if (showLean) {
      const dir = exercise === 'shoulder_abduction' ? new THREE.Vector3(side === 'right' ? 1 : -1, 0, 0) : new THREE.Vector3(0, 0, -1);
      // у таза, перед телом (отведение) или сбоку со стороны камеры (подъём вперёд)
      const at = exercise === 'shoulder_abduction' ? new THREE.Vector3(0, 0.02, 0.2) : new THREE.Vector3(side === 'right' ? -0.2 : 0.2, 0.02, 0);
      leanArc.set(at, Y, dir, cur.trunk * DEG, 0.5, 0.0035, 0.72);
    }
  };

  // ── Размер ──
  const resize = () => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    composer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const before = home.pos.clone();
    frameView();
    if (camera.position.distanceTo(before) < 1e-3 || before.lengthSq() === 0) resetView();
  };
  resize();
  resetView();
  tintLive();
  canvas.addEventListener('dblclick', resetView);

  // Огоньки датчиков: живая рука и грудь дышат цветом стороны, вторая рука — серые
  const leds = (now: number) => {
    const liveS: SideKey = side === 'right' ? 'R' : 'L';
    const v = opts.reducedMotion ? 1 : 0.65 + 0.35 * Math.sin((now / 1000) * 3.2);
    for (const [k, p] of Object.entries(pods)) {
      const live = !!calib || k === 'chest' || k.endsWith(liveS);
      p.led.color.copy(live ? accent : restColor).multiplyScalar(live ? v : 1);
    }
  };

  return {
    setPose(p) {
      if (held) return;
      want.upper = THREE.MathUtils.clamp(p.upper, -10, 185);
      want.fore = THREE.MathUtils.clamp(p.fore, -10, 185);
      want.roll = THREE.MathUtils.clamp(p.roll, -95, 95);
      want.trunk = THREE.MathUtils.clamp(p.trunk, 0, 40);
      if (first) {
        Object.assign(cur, want);
        first = false;
      }
    },
    setCalibration(c) {
      const was = !!calib;
      calib = c;
      ring.visible = !!c;
      if (c) {
        setRing(c.progress);
        (ringFill.material as THREE.MeshBasicMaterial).color.copy(c.moved ? warn : accent);
      }
      if (was !== !!c) {
        resetView();
        tintLive();
      }
    },
    configure(o) {
      const changed = o.exercise !== exercise || o.side !== side;
      exercise = o.exercise;
      side = o.side;
      accent.copy(cssColor(canvas, o.accent, '#eb6834'));
      mainArc.setColor(accent);
      tintLive();
      if (changed) resetView();
    },
    render(dt, now) {
      const d = Math.min(dt, 0.1);
      // сглаживание как в фигурке: не дрожит от шума, но и не отстаёт
      const k = 1 - Math.exp(-d * 18);
      cur.upper += (want.upper - cur.upper) * k;
      cur.fore += (want.fore - cur.fore) * k;
      cur.roll += (want.roll - cur.roll) * k;
      cur.trunk += (want.trunk - cur.trunk) * k;
      mixer?.update(d);
      apply();
      leds(now);
      // Через 6 с без касания камера плавно возвращается на свой ракурс
      if (performance.now() - lastTouch > 6000) {
        const kk = 1 - Math.exp(-d * 1.6);
        camera.position.lerp(home.pos, kk);
        controls.target.lerp(home.target, kk);
      }
      controls.update();
      const dist = camera.position.distanceTo(controls.target);
      fog.near = dist + 1.6;
      fog.far = dist + 7;
      composer.render(d);
    },
    resize,
    resetView,
    ...(import.meta.env.DEV ? { _debug: { THREE, scene, camera, renderer, composer, gtao, controls, model, bone, cur, want, hold: (p: StudioPose | null) => ((held = !!p), p && Object.assign(want, p)) } } : {}),
    dispose() {
      canvas.removeEventListener('dblclick', resetView);
      controls.dispose();
      mixer?.stopAllAction();
      mainArc.dispose();
      leanArc.dispose();
      for (const d of disposables) d.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) m.geometry?.dispose();
      });
      composer.dispose();
      rt.dispose();
      gtao?.dispose();
      renderer.dispose();
    },
  };
}
