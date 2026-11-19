// Студийная 3D-сцена теста: человек сидит на табурете, датчики на груди, плече и предплечье,
// рука двигается ровно по углам, которые посчитал алгоритм (engine.live).
//
// Фундамент — сцена кисти из стенда air-control (кисть W3C generic-hand, кожа, свет, GTAO).
// Здесь она разрослась до всего тела:
//  • руки — живые «трубки» по пути плечо → локоть → запястье: локоть скруглён, предплечье
//    закручивается к кисти (пронация/супинация видна по всей длине), перестраиваются каждый кадр;
//  • кисти — модель W3C, левая — отражение правой (вся левая рука в отражённой группе);
//  • туловище, шея, голова, ноги — лофты по сечениям; футболка, брюки, кеды — свои материалы;
//  • датчики — белая «галька» корпуса v4 с чертой киноварью, на ремешках;
//  • дуга угла в плоскости движения и дуга наклона корпуса — поверх сцены, как в фигурке.
// Студия: бесшовный фон с мягким световым пятном, пол уходит в туман, ключевой свет с мягкой
// тенью, тёплое заполнение, холодный контровой, затенение в складках (GTAO), тонмаппинг AgX.
//
// Единицы — метры. Тело смотрит в +Z, правая сторона тела — в −X. Начало — таз (тазобедренные суставы).

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import handUrl from './hand-right.glb?url';
import { buildHand, HAND_POSES, HAND_UNITS, type HandPose, type HandRig, type Slice } from './hand';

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
  /** Цвет стороны (CSS): дуга угла и подсветка датчиков. */
  accent: string;
  /** Цвет предупреждения (CSS): дуга наклона корпуса. */
  warn: string;
  reducedMotion: boolean;
}

export interface Studio {
  setPose(p: StudioPose): void;
  configure(o: Pick<StudioOptions, 'exercise' | 'side' | 'accent'>): void;
  render(dt: number, now: number): void;
  resize(): void;
  resetView(): void;
  dispose(): void;
}

// ── Палитра ──
const PAL = {
  skin: '#d9a07f',
  skinDeep: '#c27f60',
  palm: '#e8b399',
  nail: '#f1cfc2',
  shirt: '#3f5873',
  pants: '#33363c',
  shoe: '#f2f0eb',
  sole: '#c9c4bb',
  hair: '#3b2a20',
  strap: '#2f3237',
  pod: '#f4f2ed',
  vermilion: '#b7452c',
  wood: '#c9a27a',
  steel: '#d7d9dc',
  bgTop: '#f3efe9',
  bgMid: '#ebe5dc',
  floor: '#e4ddd2',
  glow: '#fffaf2',
};

// ── Пропорции, м ──
const U = 0.92 / HAND_UNITS; // «единица руки» исходной сцены, м
const L_UPPER = 0.27;
const L_FORE = 3.25 * U;
const SHOULDER = new THREE.Vector3(-0.172, 0.366, -0.01); // правое плечо в осях корпуса
const FLOOR_Y = -0.52;

const DEG = Math.PI / 180;
const smooth = (a: number, b: number, x: number) => {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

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

/** Поры кожи: карта нормалей и шероховатости, повторяется по UV. */
function skinTextures() {
  const N = 256;
  const h = new Float32Array(N * N);
  const rnd = seeded(7);
  for (let k = 0; k < 2600; k++) {
    const x = rnd() * N;
    const y = rnd() * N;
    const r = 0.8 + rnd() * 1.6;
    for (let dy = -3; dy <= 3; dy++)
      for (let dx = -3; dx <= 3; dx++) {
        const d = Math.hypot(dx, dy) / r;
        if (d < 1) h[((Math.floor(y) + dy + N) % N) * N + ((Math.floor(x) + dx + N) % N)]! -= (1 - d * d) * 0.6;
      }
  }
  for (let i = 0; i < N * N; i++) h[i]! += (rnd() - 0.5) * 0.15;
  return heightToMaps(h, N, 1.2, (v, r) => Math.max(90, Math.min(220, 150 + v * 60 + (r - 0.5) * 20)), rnd, 7);
}

/** Трикотаж: мелкие петли рядами + лёгкая неровность. */
function knitTextures() {
  const N = 256;
  const h = new Float32Array(N * N);
  const rnd = seeded(11);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const u = (x / N) * 64 * Math.PI;
      const v = (y / N) * 48 * Math.PI;
      h[y * N + x] = Math.abs(Math.sin(u + Math.sin(v) * 0.9)) * 0.5 + Math.sin(v * 0.5) * 0.08 + (rnd() - 0.5) * 0.12;
    }
  return heightToMaps(h, N, 2.2, (v, r) => 200 + v * 30 + (r - 0.5) * 16, rnd, 6);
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

/** Метка на крышке датчика: знак «nm», точка и черта киноварью — как на корпусе v4. */
function podLabelTexture(tag: string) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const g = c.getContext('2d')!;
  g.clearRect(0, 0, 512, 256);
  g.fillStyle = 'rgba(60,58,54,0.78)';
  g.font = '600 92px Inter, system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.fillText('nm', 70, 124);
  g.fillStyle = PAL.vermilion;
  g.beginPath();
  g.arc(222, 150, 13, 0, Math.PI * 2);
  g.fill();
  g.fillRect(330, 116, 120, 16);
  g.fillStyle = 'rgba(60,58,54,0.55)';
  g.font = '600 46px Inter, system-ui, sans-serif';
  g.fillText(tag, 330, 180);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ── Геометрия ──

/** Сечение: полуширина по Y, верх (+Z) и низ (−Z, отрицательный). */
interface Section {
  ry: number;
  zt: number;
  zb: number;
}

/** Трубка, которая перестраивается каждый кадр: кольца по пути, сечения — эллипсы с разным верхом и низом. */
class Tube {
  readonly geo = new THREE.BufferGeometry();
  readonly mesh: THREE.Mesh;
  private readonly pos: Float32Array;
  constructor(
    readonly rings: number,
    readonly seg: number,
    material: THREE.Material,
    uvScale = [2, 4],
  ) {
    const n = (rings + 1) * (seg + 1);
    this.pos = new Float32Array(n * 3);
    const uv = new Float32Array(n * 2);
    const index: number[] = [];
    for (let r = 0; r <= rings; r++)
      for (let s = 0; s <= seg; s++) {
        const i = r * (seg + 1) + s;
        uv[i * 2] = (s / seg) * uvScale[0]!;
        uv[i * 2 + 1] = (r / rings) * uvScale[1]!;
      }
    for (let r = 0; r < rings; r++)
      for (let s = 0; s < seg; s++) {
        const a = r * (seg + 1) + s;
        const b = a + seg + 1;
        // обход наружу: нормали смотрят из трубки (иначе затенение складок «видит» изнанку)
        index.push(a, a + 1, b, b, a + 1, b + 1);
      }
    const attr = new THREE.BufferAttribute(this.pos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', attr);
    this.geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    this.geo.setIndex(index);
    this.mesh = new THREE.Mesh(this.geo, material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
  }
  /** Кольцо r: центр c, оси y и z, сечение; wobble(a) — складки ткани. */
  ring(r: number, c: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3, s: Section, wobble?: (a: number) => number) {
    const seg = this.seg;
    for (let k = 0; k <= seg; k++) {
      const a = (k / seg) * Math.PI * 2;
      const cy = Math.cos(a);
      const sz = Math.sin(a);
      const w = wobble ? wobble(a) : 1;
      const zz = (sz > 0 ? s.zt * Math.pow(sz, 0.9) : s.zb * Math.pow(-sz, 1.05)) * w;
      const yy = s.ry * cy * (1 - 0.06 * Math.max(0, sz)) * w;
      const i = (r * (seg + 1) + k) * 3;
      this.pos[i] = c.x + y.x * yy + z.x * zz;
      this.pos[i + 1] = c.y + y.y * yy + z.y * zz;
      this.pos[i + 2] = c.z + y.z * yy + z.z * zz;
    }
  }
  commit() {
    this.geo.attributes.position!.needsUpdate = true;
    this.geo.computeVertexNormals();
    // шов по кругу: у первой и последней вершины кольца одна нормаль
    const n = this.geo.attributes.normal as THREE.BufferAttribute;
    const seg = this.seg;
    for (let r = 0; r <= this.rings; r++) {
      const a = r * (seg + 1);
      const b = a + seg;
      const x = n.getX(a) + n.getX(b);
      const y = n.getY(a) + n.getY(b);
      const z = n.getZ(a) + n.getZ(b);
      const l = Math.hypot(x, y, z) || 1;
      n.setXYZ(a, x / l, y / l, z / l);
      n.setXYZ(b, x / l, y / l, z / l);
    }
  }
  dispose() {
    this.geo.dispose();
  }
}

/** Путь с плавными углами: ломаная, у каждого внутреннего угла — квадратичная кривая радиусом round. */
class Path {
  readonly p: THREE.Vector3[] = [];
  readonly t: THREE.Vector3[] = [];
  /** Длина пути до каждой точки — по исходной ломаной (кривая на углах короче, разница мала). */
  readonly s: number[] = [];
  length = 0;
  private dense: THREE.Vector3[] = [];
  private cum: number[] = [];

  constructor(readonly n: number) {
    for (let i = 0; i < n; i++) {
      this.p.push(new THREE.Vector3());
      this.t.push(new THREE.Vector3());
      this.s.push(0);
    }
  }

  build(pts: THREE.Vector3[], round: number) {
    const dense: THREE.Vector3[] = [pts[0]!.clone()];
    let poly = 0;
    for (let i = 1; i < pts.length; i++) poly += pts[i]!.distanceTo(pts[i - 1]!);
    for (let i = 1; i < pts.length - 1; i++) {
      const P = pts[i]!;
      const a = P.clone().sub(pts[i - 1]!);
      const b = pts[i + 1]!.clone().sub(P);
      const r = Math.min(round, a.length() * 0.45, b.length() * 0.45);
      a.normalize();
      b.normalize();
      const A = P.clone().addScaledVector(a, -r);
      const B = P.clone().addScaledVector(b, r);
      for (let k = 0; k <= 10; k++) {
        const u = k / 10;
        dense.push(
          new THREE.Vector3()
            .addScaledVector(A, (1 - u) * (1 - u))
            .addScaledVector(P, 2 * u * (1 - u))
            .addScaledVector(B, u * u),
        );
      }
    }
    dense.push(pts[pts.length - 1]!.clone());
    const cum = [0];
    for (let i = 1; i < dense.length; i++) cum.push(cum[i - 1]! + dense[i]!.distanceTo(dense[i - 1]!));
    const total = cum[cum.length - 1]! || 1;
    this.dense = dense;
    this.cum = cum;
    this.length = poly;
    let j = 0;
    for (let i = 0; i < this.n; i++) {
      const target = (i / (this.n - 1)) * total;
      while (j < cum.length - 2 && cum[j + 1]! < target) j++;
      const seg = cum[j + 1]! - cum[j]! || 1;
      const u = (target - cum[j]!) / seg;
      this.p[i]!.lerpVectors(dense[j]!, dense[j + 1]!, u);
      this.s[i] = (target / total) * poly;
    }
    for (let i = 0; i < this.n; i++) {
      const a = this.p[Math.max(0, i - 1)]!;
      const b = this.p[Math.min(this.n - 1, i + 1)]!;
      this.t[i]!.subVectors(b, a).normalize();
    }
  }

  /** Точка и касательная на расстоянии s по пути (для датчиков). */
  at(s: number, outP: THREE.Vector3, outT: THREE.Vector3) {
    const total = this.cum[this.cum.length - 1]! || 1;
    const target = (s / (this.length || 1)) * total;
    let j = 0;
    while (j < this.cum.length - 2 && this.cum[j + 1]! < target) j++;
    const seg = this.cum[j + 1]! - this.cum[j]! || 1;
    outP.lerpVectors(this.dense[j]!, this.dense[j + 1]!, THREE.MathUtils.clamp((target - this.cum[j]!) / seg, 0, 1));
    outT.subVectors(this.dense[j + 1]!, this.dense[j]!).normalize();
  }
}

/** Лофт по горизонтальным сечениям: суперэллипс (полуширина, полуглубина, сдвиг вперёд). */
function loft(rowsIn: [number, number, number, number][], seg: number, exp: number, scale = 1) {
  // Сечения между заданными — по сплайну Катмулла–Рома: силуэт гладкий, без «поясков»
  const sections: [number, number, number, number][] = [];
  const cr = (p0: number, p1: number, p2: number, p3: number, t: number) =>
    0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (-p0 + 3 * p1 - 3 * p2 + p3) * t * t * t);
  const STEPS = 8;
  for (let i = 0; i < rowsIn.length - 1; i++) {
    const a = rowsIn[Math.max(0, i - 1)]!;
    const b = rowsIn[i]!;
    const c = rowsIn[i + 1]!;
    const d = rowsIn[Math.min(rowsIn.length - 1, i + 2)]!;
    for (let k = 0; k < STEPS; k++) {
      const t = k / STEPS;
      sections.push([0, 1, 2, 3].map((j) => cr(a[j]!, b[j]!, c[j]!, d[j]!, t)) as [number, number, number, number]);
    }
  }
  sections.push(rowsIn[rowsIn.length - 1]!);
  const pos: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  const rows = sections.length;
  for (let r = 0; r < rows; r++) {
    const [y, hw, hd, dz] = sections[r]!;
    for (let s = 0; s <= seg; s++) {
      const a = (s / seg) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      const x = hw * scale * Math.sign(c) * Math.pow(Math.abs(c), 2 / exp);
      const z = hd * scale * Math.sign(sn) * Math.pow(Math.abs(sn), 2 / exp) + dz;
      pos.push(x, y, z);
      uv.push((s / seg) * 6, (y + 0.2) * 8);
    }
  }
  for (let r = 0; r < rows - 1; r++)
    for (let s = 0; s < seg; s++) {
      const a = r * (seg + 1) + s;
      const b = a + seg + 1;
      index.push(a, b, a + 1, b, b + 1, a + 1);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

/** Плавно интерполирует таблицу сечений [t, ry, zt, zb] в точке t. */
function profileAt(table: readonly (readonly [number, number, number, number])[], t: number, out: Section): Section {
  const n = table.length;
  if (t <= table[0]![0]) return Object.assign(out, { ry: table[0]![1], zt: table[0]![2], zb: table[0]![3] });
  for (let i = 1; i < n; i++) {
    const b = table[i]!;
    if (t <= b[0]) {
      const a = table[i - 1]!;
      const u = smooth(0, 1, (t - a[0]) / (b[0] - a[0]));
      out.ry = lerp(a[1], b[1], u);
      out.zt = lerp(a[2], b[2], u);
      out.zb = lerp(a[3], b[3], u);
      return out;
    }
  }
  const l = table[n - 1]!;
  return Object.assign(out, { ry: l[1], zt: l[2], zb: l[3] });
}

// Плечо: доля длины от начала трубки (внутри плечевого сустава) до локтя → сечение, м
const UPPER_TABLE = [
  [0, 0.045, 0.047, -0.043],
  [0.2, 0.046, 0.048, -0.044],
  [0.5, 0.045, 0.045, -0.043],
  [0.82, 0.039, 0.038, -0.036],
  [1, 0.034, 0.032, -0.03],
] as const;

// ── Датчик-«галька» на ремешке ──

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
    new THREE.MeshStandardMaterial({ map: label, transparent: true, roughness: 0.6, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }),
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
    private readonly N = 64,
  ) {
    this.fill = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.13, side: THREE.DoubleSide, depthWrite: false, depthTest: false, toneMapped: false });
    this.edge = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false, depthTest: false, toneMapped: false });
    this.line = new THREE.LineDashedMaterial({ color: 0x5b5650, dashSize: 0.012, gapSize: 0.009, transparent: true, opacity: 0.55, depthTest: false, toneMapped: false });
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
  /** Дуга вокруг c от направления a на угол ang (рад) в сторону b⊥ (единичный, перпендикулярен a). */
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

// ── Рука целиком: плечо, локоть, предплечье, кисть, рукав, датчики ──

interface ArmTargets {
  shoulder: THREE.Vector3; // в осях группы руки
  du: THREE.Vector3; // направление плеча
  hu: THREE.Vector3; // «куда смотрит большой палец» у плеча
  df: THREE.Vector3; // направление предплечья
  hf: THREE.Vector3; // большой палец у предплечья (уже с поворотом)
}

class ArmRig {
  readonly root = new THREE.Group();
  readonly path = new Path(84);
  readonly skin: Tube;
  readonly sleeve: Tube;
  readonly handMount = new THREE.Group();
  readonly upperStrap: Tube;
  readonly foreStrap: Tube;
  readonly upperPod: Pod;
  readonly forePod: Pod;
  readonly elbow = new THREE.Vector3();
  readonly wrist = new THREE.Vector3();
  private readonly foreTable: [number, number, number, number][] = [];
  private sE = 0;
  private sW = 0;
  private readonly tmp = { y: new THREE.Vector3(), z: new THREE.Vector3(), ref: new THREE.Vector3(), sec: { ry: 0, zt: 0, zb: 0 } as Section, sec2: { ry: 0, zt: 0, zb: 0 } as Section };
  private yu = new THREE.Vector3();
  private yf = new THREE.Vector3();

  constructor(
    readonly hand: HandRig,
    mats: { skin: THREE.Material; shirt: THREE.Material; strap: THREE.Material },
    pods: { upper: Pod; fore: Pod },
    mirror: boolean,
  ) {
    if (mirror) this.root.scale.x = -1;
    this.skin = new Tube(this.path.n - 1, 56, mats.skin, [2, 6]);
    this.sleeve = new Tube(34, 56, mats.shirt, [3, 2]);
    this.upperStrap = new Tube(5, 56, mats.strap, [3, 0.4]);
    this.foreStrap = new Tube(5, 56, mats.strap, [3, 0.4]);
    this.handMount.add(hand.mount);
    this.handMount.scale.setScalar(U);
    this.upperPod = pods.upper;
    this.forePod = pods.fore;
    this.root.add(this.skin.mesh, this.sleeve.mesh, this.handMount, this.upperStrap.mesh, this.foreStrap.mesh, pods.upper.group, pods.fore.group);
    // Предплечье: таблица сечений в долях от локтя до конца трубки (под кожей кисти), м
    const wristX = hand.wristX; // ≈ −0.05 ед. от mount
    const atWrist = hand.slice(wristX + 0.02) ?? hand.wrist;
    const endX = wristX + 0.3;
    const lenUnits = 3.25 + endX; // от локтя до конца трубки, ед.
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      const xArm = t * lenUnits; // от локтя, ед.
      const xMount = xArm - 3.25;
      const u = THREE.MathUtils.clamp(xArm / (3.25 + wristX), 0, 1);
      const belly = Math.exp(-Math.pow((u - 0.22) / 0.22, 2));
      let ry = lerp(0.45, atWrist.y, Math.pow(u, 1.25)) + 0.05 * belly;
      let zt = lerp(0.4, atWrist.zt, Math.pow(u, 1.1)) + 0.04 * belly;
      let zb = lerp(-0.37, atWrist.zb, Math.pow(u, 1.1)) - 0.03 * belly;
      if (xMount > wristX + 0.02) {
        const hs: Slice = hand.slice(xMount) ?? atWrist;
        ry = Math.min(ry, hs.y * 0.9);
        zt = Math.min(zt, hs.zt * 0.9);
        zb = Math.max(zb, hs.zb * 0.9);
      }
      this.foreTable.push([t, ry * U, zt * U, zb * U]);
    }
    this.sW = lenUnits * U; // длина предплечья в трубке
  }

  /** Сечение руки на расстоянии s от начала трубки. */
  private section(s: number, out: Section): Section {
    const { sE } = this;
    const up = profileAt(UPPER_TABLE, s / sE, this.tmp.sec2);
    const upper = { ry: up.ry, zt: up.zt, zb: up.zb };
    const fo = profileAt(this.foreTable, Math.max(0, (s - sE) / this.sW), out);
    // у локтя сечения плавно переходят друг в друга
    const k = smooth(-0.03, 0.035, s - sE);
    out.ry = lerp(upper.ry, fo.ry, k);
    out.zt = lerp(upper.zt, fo.zt, k);
    out.zb = lerp(upper.zb, fo.zb, k);
    // локтевой отросток: сзади у локтя чуть выпирает
    const bump = Math.exp(-Math.pow((s - sE) / 0.018, 2));
    out.zb -= 0.004 * bump;
    return out;
  }

  /** Ось Y кольца: опорный вектор без составляющей вдоль касательной. */
  private frame(t: THREE.Vector3, ref: THREE.Vector3, y: THREE.Vector3, z: THREE.Vector3) {
    y.copy(ref).addScaledVector(t, -ref.dot(t));
    if (y.lengthSq() < 1e-8) y.set(0, 0, 1).addScaledVector(t, -t.z);
    y.normalize();
    z.crossVectors(t, y);
  }

  update(a: ArmTargets) {
    const { path, tmp } = this;
    const start = a.shoulder.clone().addScaledVector(a.du, -0.04);
    this.elbow.copy(a.shoulder).addScaledVector(a.du, L_UPPER);
    this.wrist.copy(this.elbow).addScaledVector(a.df, L_FORE);
    const end = this.elbow.clone().addScaledVector(a.df, this.sW);
    path.build([start, this.elbow, end], 0.05);
    this.sE = L_UPPER + 0.04;
    this.yu.copy(a.hu);
    this.yf.copy(a.hf);

    // Кожа руки: опорная ось от плеча к предплечью закручивается вдоль предплечья
    for (let i = 0; i < path.n; i++) {
      const s = path.s[i]!;
      const k = smooth(this.sE - 0.02, this.sE + this.sW * 0.85, s);
      tmp.ref.copy(this.yu).multiplyScalar(1 - k).addScaledVector(this.yf, k);
      this.frame(path.t[i]!, tmp.ref, tmp.y, tmp.z);
      // начало руки — купол внутри рукава: кожа не выглядывает над плечом
      const sec = this.section(s, tmp.sec);
      const dome = s < 0.04 ? Math.sqrt(Math.max(0, 1 - Math.pow((0.04 - s) / 0.04, 2))) * 0.94 : 1;
      if (dome < 1) {
        sec.ry *= dome;
        sec.zt *= dome;
        sec.zb *= dome;
      }
      this.skin.ring(i, path.p[i]!, tmp.y, tmp.z, sec);
    }
    this.skin.commit();

    // Рукав футболки: от плеча до трети плеча, складки и лёгкий раструб
    const sleeveEnd = this.sE * 0.42;
    const P = new THREE.Vector3();
    const T = new THREE.Vector3();
    for (let r = 0; r <= this.sleeve.rings; r++) {
      const s = (r / this.sleeve.rings) * sleeveEnd;
      path.at(s, P, T);
      this.frame(T, this.yu, tmp.y, tmp.z);
      const sec = this.section(s, tmp.sec);
      const flare = 1.13 + 0.09 * smooth(0.55, 1, r / this.sleeve.rings);
      // начало рукава закрыто куполом с центром в плечевом суставе — плечо круглое, без шва
      const dome = s < 0.04 ? Math.sqrt(Math.max(0, 1 - Math.pow((0.04 - s) / 0.0405, 2))) : 1;
      const sc = { ry: (sec.ry * flare + 0.004) * dome, zt: (sec.zt * flare + 0.004) * dome, zb: (sec.zb * flare - 0.004) * dome };
      this.sleeve.ring(r, P, tmp.y, tmp.z, sc, (ang) => 1 + 0.03 * Math.sin(ang * 5 + s * 60) + 0.018 * Math.sin(ang * 3 - s * 90));
    }
    this.sleeve.commit();

    // Ремешки и датчики: плечо — снаружи посередине, предплечье — тыл у запястья
    this.strapAndPod(this.upperStrap, this.upperPod, this.sE * 0.62, this.yu, 1);
    this.strapAndPod(this.foreStrap, this.forePod, this.sE + this.sW * 0.62, this.yf, 1);

    // Кисть: в осях предплечья у запястья
    const m = new THREE.Matrix4();
    this.frame(a.df, this.yf, tmp.y, tmp.z);
    m.makeBasis(a.df, tmp.y, tmp.z);
    this.handMount.quaternion.setFromRotationMatrix(m);
    this.handMount.position.copy(this.wrist);
  }

  private strapAndPod(tube: Tube, pod: Pod, s0: number, ref: THREE.Vector3, side: 1 | -1) {
    const { path, tmp } = this;
    const P = new THREE.Vector3();
    const T = new THREE.Vector3();
    const half = 0.017;
    for (let r = 0; r <= tube.rings; r++) {
      const s = s0 - half + (r / tube.rings) * half * 2;
      path.at(s, P, T);
      const k = smooth(this.sE - 0.02, this.sE + this.sW * 0.85, s);
      tmp.ref.copy(this.yu).multiplyScalar(1 - k).addScaledVector(this.yf, k);
      this.frame(T, tmp.ref, tmp.y, tmp.z);
      const sec = this.section(s, tmp.sec);
      const edge = r === 0 || r === tube.rings ? 0.996 : 1;
      tube.ring(r, P, tmp.y, tmp.z, { ry: (sec.ry + 0.0028) * edge, zt: (sec.zt + 0.0028) * edge, zb: (sec.zb - 0.0028) * edge });
    }
    tube.commit();
    path.at(s0, P, T);
    const k = smooth(this.sE - 0.02, this.sE + this.sW * 0.85, s0);
    tmp.ref.copy(this.yu).multiplyScalar(1 - k).addScaledVector(this.yf, k);
    this.frame(T, ref === this.yu ? this.yu : tmp.ref, tmp.y, tmp.z);
    const sec = this.section(s0, tmp.sec);
    const zAxis = tmp.z.clone().multiplyScalar(side);
    pod.group.position.copy(P).addScaledVector(zAxis, sec.zt + 0.0028 + 0.0082);
    const m = new THREE.Matrix4().makeBasis(T, tmp.y.clone().multiplyScalar(side), zAxis);
    pod.group.quaternion.setFromRotationMatrix(m);
  }

  dispose() {
    this.skin.dispose();
    this.sleeve.dispose();
    this.upperStrap.dispose();
    this.foreStrap.dispose();
    this.hand.dispose();
  }
}

// ── Направления руки по углам ──

const tmpQ = new THREE.Quaternion();
const Z_AXIS = new THREE.Vector3(0, 0, 1);

/** Плечо и предплечье в осях правой руки (левая — отражение) по плоскости движения. */
function armDirections(plane: 'sagittal' | 'frontal', upper: number, fore: number, roll: number, out: ArmTargets) {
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
  // Супинация + — поворот вокруг оси предплечья: ладонь (−Z) уходит вверх
  out.hf.applyQuaternion(tmpQ.setFromAxisAngle(out.df, roll * DEG));
  // В движениях вперёд рука чуть отведена от корпуса (как у сидящего человека) — не входит в бок
  if (plane === 'sagittal') {
    tmpQ.setFromAxisAngle(Z_AXIS, -7 * DEG);
    for (const v of [out.du, out.hu, out.df, out.hf]) v.applyQuaternion(tmpQ);
  }
}

// ── Сцена ──

export async function createStudio(canvas: HTMLCanvasElement, opts: StudioOptions): Promise<Studio> {
  let { exercise, side } = opts;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.18;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;

  const disposables: { dispose(): void }[] = [];
  const keep = <T extends { dispose(): void }>(x: T) => (disposables.push(x), x);

  const scene = new THREE.Scene();
  // Купол-циклорама: у каждого пикселя фона есть глубина (иначе затенение складок темнит «небо»).
  // Сверху светлее, к горизонту — цвет пола, пол уходит в туман того же цвета: шва нет.
  scene.background = new THREE.Color(PAL.floor);
  const fog = new THREE.Fog(PAL.floor, 5.5, 9.8); // границы — от расстояния до фигуры, каждый кадр
  scene.fog = fog;
  {
    const g = keep(new THREE.SphereGeometry(13, 64, 32));
    const p = g.attributes.position as THREE.BufferAttribute;
    const col = new Float32Array(p.count * 3);
    const top = new THREE.Color(PAL.bgTop);
    const mid = new THREE.Color(PAL.bgMid);
    const low = new THREE.Color(PAL.floor);
    const c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const h = p.getY(i) / 13;
      if (h > 0.08) c.copy(mid).lerp(top, smooth(0.08, 0.7, h));
      else c.copy(low).lerp(mid, smooth(-0.05, 0.08, h));
      col.set([c.r, c.g, c.b], i * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const dome = new THREE.Mesh(g, keep(new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, toneMapped: false })));
    dome.position.y = FLOOR_Y;
    scene.add(dome);
  }
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const envRT = pmrem.fromScene(room, 0.04);
  keep(envRT);
  room.dispose();
  pmrem.dispose();
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.42;

  // Наложение: дуги углов поверх всего (не участвуют в тени и затенении складок)
  const overlay = new THREE.Scene();

  const camera = new THREE.PerspectiveCamera(28, 1, 0.05, 40);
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

  // ── Свет: большой мягкий ключ сверху-спереди, тёплое заполнение, холодный контровой ──
  scene.add(new THREE.HemisphereLight(0xfff7ee, 0xd9c8b4, 0.75));
  const key = new THREE.DirectionalLight(0xfff0e0, 2.7);
  key.position.set(1.6, 3.6, 2.6);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  Object.assign(key.shadow.camera, { left: -1.3, right: 1.3, top: 1.5, bottom: -1.1, near: 0.5, far: 9 });
  key.shadow.radius = 10;
  key.shadow.blurSamples = 20;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.01;
  scene.add(key, key.target);
  const fill = new THREE.DirectionalLight(0xffe4cc, 0.65);
  fill.position.set(-2.5, 1.2, 2);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xdfe9ff, 2.1);
  rim.position.set(-1.2, 2.2, -3);
  scene.add(rim);
  const rim2 = new THREE.DirectionalLight(0xf4f0ff, 1.2);
  rim2.position.set(2.4, 1.6, -2.4);
  scene.add(rim2);

  // Пол: уходит в туман цвета фона — горизонта не видно
  const floorMat = keep(new THREE.MeshStandardMaterial({ color: PAL.floor, roughness: 0.92, metalness: 0 }));
  const floorGeo = keep(new THREE.CircleGeometry(13, 96));
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = FLOOR_Y;
  floor.receiveShadow = true;
  scene.add(floor);
  // Мягкое световое пятно на полу под фигурой
  {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const g = c.getContext('2d')!;
    const rad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
    rad.addColorStop(0, 'rgba(255,250,242,0.75)');
    rad.addColorStop(0.5, 'rgba(255,250,242,0.25)');
    rad.addColorStop(1, 'rgba(255,250,242,0)');
    g.fillStyle = rad;
    g.fillRect(0, 0, 256, 256);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = THREE.SRGBColorSpace;
    const spot = new THREE.Mesh(keep(new THREE.PlaneGeometry(3.2, 3.2)), keep(new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false })));
    spot.rotation.x = -Math.PI / 2;
    spot.position.y = FLOOR_Y + 0.001;
    scene.add(spot);
  }

  // Световое пятно на фоне за фигурой — как от софтбокса на циклораме; ставится за фигурой по ракурсу
  const halo = (() => {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const g = c.getContext('2d')!;
    const rad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
    rad.addColorStop(0, 'rgba(255,251,245,0.9)');
    rad.addColorStop(0.45, 'rgba(255,249,240,0.38)');
    rad.addColorStop(1, 'rgba(255,248,238,0)');
    g.fillStyle = rad;
    g.fillRect(0, 0, 256, 256);
    const t = keep(new THREE.CanvasTexture(c));
    t.colorSpace = THREE.SRGBColorSpace;
    const m = new THREE.Mesh(
      keep(new THREE.PlaneGeometry(1, 1)),
      keep(new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false, fog: false, toneMapped: false })),
    );
    m.renderOrder = -1;
    scene.add(m);
    return m;
  })();

  // ── Материалы ──
  const skinTex = skinTextures();
  const knit = knitTextures();
  keep(skinTex.normal);
  keep(skinTex.rough);
  keep(knit.normal);
  keep(knit.rough);
  const sss = { value: 0.22 };
  const makeSkin = (vertexColors: boolean) => {
    const m = new THREE.MeshPhysicalMaterial({
      color: vertexColors ? 0xffffff : PAL.skin,
      vertexColors,
      roughness: 0.6,
      roughnessMap: skinTex.rough,
      normalMap: skinTex.normal,
      normalScale: new THREE.Vector2(0.3, 0.3),
      sheen: 0.35,
      sheenRoughness: 0.55,
      sheenColor: new THREE.Color('#ffd6c2'),
      clearcoat: 0.06,
      clearcoatRoughness: 0.5,
      specularIntensity: 0.42,
      side: THREE.DoubleSide,
    });
    // красноватый просвет по краям — как у живой кожи на свету
    m.onBeforeCompile = (sh) => {
      sh.uniforms.sss = sss;
      sh.fragmentShader =
        'uniform float sss;\n' +
        sh.fragmentShader.replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n float rimF = pow(1.0 - clamp(abs(dot(normal, normalize(vViewPosition))), 0.0, 1.0), 2.2);\n totalEmissiveRadiance += vec3(0.85, 0.32, 0.22) * rimF * sss;',
        );
    };
    return keep(m);
  };
  const skinHand = makeSkin(true);
  const skin = makeSkin(false);
  const fabric = (color: string, sheenColor: string) =>
    keep(
      new THREE.MeshPhysicalMaterial({
        color,
        roughness: 0.9,
        roughnessMap: knit.rough,
        normalMap: knit.normal,
        normalScale: new THREE.Vector2(0.45, 0.45),
        sheen: 1,
        sheenRoughness: 0.75,
        sheenColor: new THREE.Color(sheenColor),
        side: THREE.DoubleSide,
      }),
    );
  const shirt = fabric(PAL.shirt, '#9fb3c9');
  const pants = fabric(PAL.pants, '#7d828b');
  pants.sheen = 0.45;
  shirt.sheen = 0.7;
  const strap = fabric(PAL.strap, '#8a8f98');
  const hairMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.hair, roughness: 0.55, sheen: 1, sheenRoughness: 0.4, sheenColor: new THREE.Color('#a07d62'), normalMap: knit.normal, normalScale: new THREE.Vector2(0.25, 0.25) }));
  const shoeMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.shoe, roughness: 0.5, clearcoat: 0.3, clearcoatRoughness: 0.4 }));
  const soleMat = keep(new THREE.MeshStandardMaterial({ color: PAL.sole, roughness: 0.8 }));
  const woodMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.wood, roughness: 0.45, clearcoat: 0.5, clearcoatRoughness: 0.25 }));
  const steelMat = keep(new THREE.MeshStandardMaterial({ color: PAL.steel, metalness: 1, roughness: 0.28 }));
  const podMat = keep(new THREE.MeshPhysicalMaterial({ color: PAL.pod, roughness: 0.48, clearcoat: 0.35, clearcoatRoughness: 0.35, sheen: 0.2 }));

  const addMesh = (geo: THREE.BufferGeometry, mat: THREE.Material, parent: THREE.Object3D) => {
    keep(geo);
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  // ── Тело ──
  const body = new THREE.Group();
  scene.add(body);
  const upperBody = new THREE.Group(); // всё выше таза: наклон корпуса
  body.add(upperBody);
  const chest = new THREE.Group(); // дыхание
  upperBody.add(chest);

  // Таз и бёдра в брюках
  addMesh(
    loft(
      [
        [-0.075, 0.13, 0.095, 0.005],
        [-0.06, 0.155, 0.108, 0.005],
        [-0.02, 0.165, 0.112, 0.004],
        [0.03, 0.156, 0.104, 0.006],
        [0.07, 0.146, 0.096, 0.007],
      ],
      72,
      2.4,
    ),
    pants,
    body,
  );
  // Футболка: от пояса до шеи
  const torsoSections: [number, number, number, number][] = [
    [0.035, 0.161, 0.108, 0.007],
    [0.12, 0.152, 0.101, 0.01],
    [0.19, 0.147, 0.097, 0.012],
    [0.27, 0.153, 0.103, 0.014],
    [0.33, 0.158, 0.105, 0.012],
    [0.372, 0.176, 0.1, 0.005],
    [0.403, 0.19, 0.088, -0.002],
    [0.427, 0.172, 0.077, -0.006],
    [0.446, 0.118, 0.065, -0.008],
    [0.46, 0.068, 0.056, -0.007],
    [0.466, 0.052, 0.05, -0.006],
  ];
  addMesh(loft(torsoSections, 96, 2.5, 1.0), shirt, chest);
  // Ворот: рубчик вокруг шеи
  {
    const g = new THREE.TorusGeometry(0.05, 0.0065, 16, 64);
    g.rotateX(Math.PI / 2);
    g.scale(1.1, 1, 1);
    const m = addMesh(g, shirt, chest);
    m.position.set(0, 0.463, -0.006);
  }
  // Нагрудный ремешок с датчиком Г
  {
    const g = loft(
      [
        [0.318, 0.162, 0.105, 0.013],
        [0.348, 0.165, 0.106, 0.013],
      ],
      96,
      2.5,
      1.03,
    );
    addMesh(g, strap, chest);
  }

  // Шея и голова
  const head = new THREE.Group();
  {
    const g = new THREE.CylinderGeometry(0.043, 0.049, 0.13, 48, 1, true);
    const m = addMesh(g, skin, chest);
    m.position.set(0, 0.512, -0.006);
    m.rotation.x = 0.1;
    chest.add(head);
    head.position.set(0, 0.622, 0.008);
    head.scale.setScalar(1.08);
    // Череп: яйцо, к подбородку уже, затылок крупнее
    const hg = new THREE.SphereGeometry(1, 96, 72);
    const p = hg.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      let x = p.getX(i);
      const y = p.getY(i);
      let z = p.getZ(i);
      const jaw = smooth(0.15, -0.95, y);
      x *= 1 - 0.24 * jaw;
      if (z < 0) z *= 1.08 - 0.12 * jaw;
      else z *= 1 - 0.06 * jaw;
      // скулы и надбровья — лёгкий рельеф
      z += 0.025 * Math.exp(-Math.pow((y - 0.18) / 0.12, 2)) * Math.max(0, z) * (1 - Math.abs(x));
      p.setXYZ(i, x * 0.074, y * 0.094 - 0.004 * jaw, z * 0.087);
    }
    hg.computeVertexNormals();
    addMesh(hg, skin, head);
    // Нос
    const ng = new THREE.SphereGeometry(1, 32, 24);
    const nose = addMesh(ng, skin, head);
    nose.scale.set(0.0115, 0.021, 0.014);
    nose.position.set(0, -0.012, 0.083);
    nose.rotation.x = -0.35;
    // Уши
    for (const sx of [-1, 1]) {
      const eg = new THREE.SphereGeometry(1, 32, 24);
      const ear = addMesh(eg, skin, head);
      ear.scale.set(0.011, 0.025, 0.017);
      ear.position.set(sx * 0.071, -0.004, -0.006);
      ear.rotation.y = sx * 0.35;
    }
    // Брови и прикрытые глаза — штрихи тоном, без «кукольного» взгляда
    for (const sx of [-1, 1]) {
      const bg2 = new THREE.CapsuleGeometry(0.0028, 0.018, 4, 12);
      const brow = addMesh(bg2, hairMat, head);
      brow.rotation.z = Math.PI / 2 + sx * 0.12;
      brow.position.set(sx * 0.027, 0.021, 0.079);
      brow.rotation.y = sx * 0.3;
      const lg = new THREE.CapsuleGeometry(0.0016, 0.012, 4, 10);
      const lid = addMesh(lg, keep(new THREE.MeshStandardMaterial({ color: '#6b4a3a', roughness: 0.7 })), head);
      lid.rotation.z = Math.PI / 2;
      lid.rotation.y = sx * 0.3;
      lid.position.set(sx * 0.027, 0.004, 0.082);
    }
    // Волосы: шапка, наклонённая назад, с краем у лба
    const hairG = new THREE.SphereGeometry(1, 96, 48, 0, Math.PI * 2, 0, 1.95);
    const hp = hairG.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < hp.count; i++) {
      const x = hp.getX(i);
      const y = hp.getY(i);
      const z = hp.getZ(i);
      const w = 1 + 0.035 * Math.sin(x * 23 + z * 17) * Math.max(0, y) + 0.02 * Math.sin(Math.atan2(z, x) * 18) * (1 - Math.abs(y));
      hp.setXYZ(i, x * 0.079 * w, y * 0.1 * w, z * 0.093 * w);
    }
    hairG.computeVertexNormals();
    const hair = addMesh(hairG, hairMat, head);
    hair.rotation.x = -0.5;
    hair.position.set(0, 0.008, -0.006);
  }

  // Ноги: бедро вперёд по сиденью, голень вниз; брюки до щиколотки, кеды
  const legPath = new Path(60);
  for (const sx of [-1, 1]) {
    const hip = new THREE.Vector3(sx * 0.088, -0.015, -0.03);
    const knee = new THREE.Vector3(sx * 0.098, -0.022, 0.4);
    const ankle = new THREE.Vector3(sx * 0.104, FLOOR_Y + 0.075, 0.425);
    legPath.build([hip, knee, ankle.clone().add(new THREE.Vector3(0, -0.015, 0))], 0.07);
    const tube = keep(new Tube(legPath.n - 1, 48, pants, [3, 8]));
    tube.mesh.castShadow = tube.mesh.receiveShadow = true;
    const y = new THREE.Vector3();
    const z = new THREE.Vector3();
    const sec: Section = { ry: 0, zt: 0, zb: 0 };
    const LEG = [
      [0, 0.078, 0.07, -0.07],
      [0.25, 0.072, 0.066, -0.064],
      [0.47, 0.054, 0.052, -0.05],
      [0.53, 0.052, 0.054, -0.05],
      [0.68, 0.054, 0.05, -0.056],
      [0.9, 0.042, 0.04, -0.042],
      [1, 0.04, 0.038, -0.04],
    ] as const;
    for (let i = 0; i < legPath.n; i++) {
      const t = legPath.t[i]!;
      // ось Y — наружу (по X), Z — перпендикуляр: одна и та же сторона по всей ноге, без перекрута
      y.set(sx, 0, 0).addScaledVector(t, -t.x * sx).normalize();
      z.crossVectors(t, y);
      tube.ring(i, legPath.p[i]!, y, z, profileAt(LEG, legPath.s[i]! / legPath.length, sec), (a) => 1 + 0.012 * Math.sin(a * 4 + legPath.s[i]! * 40));
    }
    tube.commit();
    body.add(tube.mesh);
    // Кеды
    const shoe = new THREE.Group();
    shoe.position.set(ankle.x, FLOOR_Y, ankle.z + 0.04);
    body.add(shoe);
    // Кед: носок ниже и уже, пятка выше
    const upperG = new RoundedBoxGeometry(0.088, 0.072, 0.235, 6, 0.03);
    {
      const p = upperG.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < p.count; i++) {
        const z = p.getZ(i) / 0.1175;
        const y = p.getY(i);
        const toe = smooth(-0.1, 1, z);
        const top = y > 0 ? 1 - 0.5 * toe : 1;
        p.setXYZ(i, p.getX(i) * (1 - 0.14 * toe + 0.06 * smooth(0.2, -1, z)), y * top + (y > 0 ? 0.004 * smooth(0, -1, z) : 0), p.getZ(i));
      }
      upperG.computeVertexNormals();
    }
    const up = addMesh(upperG, shoeMat, shoe);
    up.position.set(0, 0.047, 0);
    const soleG = new RoundedBoxGeometry(0.094, 0.022, 0.245, 4, 0.01);
    const so = addMesh(soleG, soleMat, shoe);
    so.position.set(0, 0.011, 0);
  }

  // Табурет: дубовое сиденье, тонкие стальные ножки
  {
    const seatY = -0.085;
    const seat = addMesh(new THREE.CylinderGeometry(0.2, 0.195, 0.038, 96), woodMat, body);
    seat.position.set(0, seatY - 0.019, 0.0);
    const ring = addMesh(new THREE.TorusGeometry(0.16, 0.006, 12, 96), steelMat, body);
    ring.rotation.x = Math.PI / 2;
    ring.position.set(0, (seatY + FLOOR_Y) / 2 - 0.04, 0);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const top = new THREE.Vector3(Math.cos(a) * 0.14, seatY - 0.038, Math.sin(a) * 0.14);
      const bot = new THREE.Vector3(Math.cos(a) * 0.19, FLOOR_Y, Math.sin(a) * 0.19);
      const len = top.distanceTo(bot);
      const leg = addMesh(new THREE.CylinderGeometry(0.0085, 0.0075, len, 16), steelMat, body);
      leg.position.copy(top).add(bot).multiplyScalar(0.5);
      leg.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), bot.clone().sub(top).normalize());
    }
  }

  // ── Датчики ──
  const podGeo = keep(new RoundedBoxGeometry(0.061, 0.0295, 0.017, 5, 0.0075));
  const accent = cssColor(canvas, opts.accent, '#eb6834');
  const warn = cssColor(canvas, opts.warn, '#f0a81c');
  const labels = { G: keep(podLabelTexture('Г')), P: keep(podLabelTexture('П')), PR: keep(podLabelTexture('ПР')) };
  const chestPod = makePod(podGeo, podMat, labels.G, accent);
  chestPod.group.rotation.z = Math.PI / 2; // длинная сторона вдоль грудины
  chestPod.group.position.set(0, 0.333, 0.106 * 1.03 + 0.013 + 0.0085);
  chest.add(chestPod.group);

  // ── Руки ──
  const gltfRight = await new GLTFLoader().loadAsync(handUrl);
  const gltfLeft = await new GLTFLoader().loadAsync(handUrl);
  const handPal = { skin: PAL.skin, skinDeep: PAL.skinDeep, palm: PAL.palm, nail: PAL.nail };
  const restColor = new THREE.Color('#b9b4ac');
  const arms = {
    right: new ArmRig(
      buildHand(gltfRight, skinHand, handPal),
      { skin, shirt, strap },
      { upper: makePod(podGeo, podMat, labels.P, accent), fore: makePod(podGeo, podMat, labels.PR, accent) },
      false,
    ),
    left: new ArmRig(
      buildHand(gltfLeft, skinHand, handPal),
      { skin, shirt, strap },
      { upper: makePod(podGeo, podMat, labels.P, restColor), fore: makePod(podGeo, podMat, labels.PR, restColor) },
      true,
    ),
  };
  scene.add(arms.right.root, arms.left.root);

  // ── Дуги углов ──
  const mainArc = new Arc(accent);
  const leanArc = new Arc(warn);
  leanArc.fill.opacity = 0.09;
  overlay.add(mainArc.group, leanArc.group);

  // ── Картинка: MSAA + затенение в складках + вывод ──
  const rt = new THREE.WebGLRenderTarget(1, 1, { samples: 4, type: THREE.HalfFloatType });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  let gtao: GTAOPass | null = null;
  try {
    gtao = new GTAOPass(scene, camera, 1, 1);
    gtao.updateGtaoMaterial({ radius: 0.09, distanceExponent: 1.5, thickness: 0.12, scale: 1.0, samples: 16 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
    gtao.blendIntensity = 0.9;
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
    switch (exercise) {
      case 'shoulder_abduction':
        return { dir: new THREE.Vector3(sx * 0.28, 0.16, 1), center: new THREE.Vector3(sx * 0.04, 0.27, 0), h: 1.56, w: 1.12 };
      case 'elbow_flexion':
        return { dir: new THREE.Vector3(sx * 0.95, 0.22, 0.8), center: new THREE.Vector3(sx * 0.08, 0.18, 0.14), h: 1.42, w: 1.05 };
      case 'forearm_rotation':
        return { dir: new THREE.Vector3(sx * 0.62, 0.5, 0.9), center: new THREE.Vector3(sx * 0.15, 0.2, 0.2), h: 0.82, w: 0.8 };
      default:
        return { dir: new THREE.Vector3(sx * 1, 0.16, 0.34), center: new THREE.Vector3(0, 0.27, 0.12), h: 1.66, w: 1.2 };
    }
  };
  const home = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  const frameView = () => {
    const v = viewFor();
    const half = (camera.fov * DEG) / 2;
    const tan = Math.tan(half);
    const dist = Math.max(v.h / 2 / tan, v.w / 2 / (tan * camera.aspect)) * 1.04;
    home.target.copy(v.center);
    home.pos.copy(v.center).addScaledVector(v.dir.normalize(), dist);
    // пятно — на «стене» за фигурой, по линии взгляда
    halo.position.copy(v.center).addScaledVector(new THREE.Vector3(v.dir.x, 0, v.dir.z).normalize(), -3.2);
    halo.position.y = v.center.y + 0.75;
    halo.lookAt(home.pos.x, halo.position.y, home.pos.z);
    halo.scale.set(4.8, 3.4, 1);
  };
  const resetView = () => {
    frameView();
    camera.position.copy(home.pos);
    controls.target.copy(home.target);
    controls.update();
  };

  // ── Позы ──
  const want: StudioPose = { upper: 0, fore: 0, roll: 0, trunk: 0 };
  const cur: StudioPose = { upper: 0, fore: 0, roll: 0, trunk: 0 };
  let first = true;
  const restTargets: ArmTargets = { shoulder: new THREE.Vector3(), du: new THREE.Vector3(), hu: new THREE.Vector3(), df: new THREE.Vector3(), hf: new THREE.Vector3() };
  const liveTargets: ArmTargets = { shoulder: new THREE.Vector3(), du: new THREE.Vector3(), hu: new THREE.Vector3(), df: new THREE.Vector3(), hf: new THREE.Vector3() };
  const worldShoulder = new THREE.Vector3();
  const shoulderOf = (rig: ArmRig, sx: number, out: THREE.Vector3) => {
    upperBody.updateMatrixWorld(true);
    worldShoulder.set(SHOULDER.x * sx, SHOULDER.y, SHOULDER.z);
    chest.localToWorld(worldShoulder);
    rig.root.updateMatrixWorld(true);
    return out.copy(rig.root.worldToLocal(worldShoulder.clone()));
  };

  const apply = (now: number) => {
    const sxLive = side === 'right' ? -1 : 1; // где живая рука по X
    // Корпус: при подъёме вперёд отклоняется назад, при отведении — в сторону от руки
    const t = Math.max(0, cur.trunk) * DEG;
    if (exercise === 'shoulder_abduction') upperBody.rotation.set(0, 0, side === 'right' ? -t : t);
    else upperBody.rotation.set(-t, 0, 0);
    // Дыхание и лёгкое покачивание головы
    const br = opts.reducedMotion ? 0 : Math.sin(now / 1000 * 1.6);
    chest.scale.set(1 + br * 0.004, 1 + br * 0.003, 1 + br * 0.008);
    head.rotation.set(opts.reducedMotion ? 0 : Math.sin(now / 1000 * 0.5) * 0.02, opts.reducedMotion ? 0 : Math.sin(now / 1000 * 0.37) * 0.04, 0);

    const live = side === 'right' ? arms.right : arms.left;
    const rest = side === 'right' ? arms.left : arms.right;
    const plane = exercise === 'shoulder_abduction' ? 'frontal' : 'sagittal';
    armDirections(plane, cur.upper, cur.fore, cur.roll, liveTargets);
    shoulderOf(live, sxLive < 0 ? 1 : -1, liveTargets.shoulder);
    live.update(liveTargets);
    // Вторая рука лежит на бедре ладонью вниз
    armDirections('sagittal', 14 - (exercise === 'shoulder_abduction' ? 0 : cur.trunk * 0.6), 74, -78, restTargets);
    shoulderOf(rest, sxLive < 0 ? -1 : 1, restTargets.shoulder);
    rest.update(restTargets);

    // Дуга угла в плоскости движения
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const toWorld = (rig: ArmRig, v: THREE.Vector3) => v.applyMatrix4(rig.root.matrixWorld);
    const toWorldDir = (rig: ArmRig, v: THREE.Vector3) => v.transformDirection(rig.root.matrixWorld);
    let ang: number;
    const c = new THREE.Vector3();
    let r: number;
    if (exercise === 'shoulder_flexion' || exercise === 'shoulder_abduction') {
      c.copy(liveTargets.shoulder);
      a.set(0, -1, 0);
      b.copy(plane === 'sagittal' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(-1, 0, 0));
      ang = Math.max(0, cur.upper) * DEG;
      r = 0.2;
    } else if (exercise === 'elbow_flexion') {
      c.copy(live.elbow);
      a.copy(liveTargets.du);
      b.copy(liveTargets.df).addScaledVector(a, -a.dot(liveTargets.df));
      if (b.lengthSq() < 1e-6) b.copy(liveTargets.hu);
      b.normalize();
      ang = Math.acos(THREE.MathUtils.clamp(a.dot(liveTargets.df), -1, 1));
      r = 0.12;
    } else {
      c.copy(live.elbow).addScaledVector(liveTargets.df, L_FORE * 0.42);
      armDirections(plane, cur.upper, cur.fore, 0, restTargets); // нейтраль: большой палец вверх
      a.copy(restTargets.hf).addScaledVector(liveTargets.df, -restTargets.hf.dot(liveTargets.df)).normalize();
      b.crossVectors(liveTargets.df, a);
      ang = cur.roll * DEG;
      r = 0.075;
    }
    toWorld(live, c);
    toWorldDir(live, a);
    // b после отражения левой руки тоже отражается — так дуга идёт в правильную сторону
    toWorldDir(live, b);
    mainArc.group.visible = Math.abs(ang) > 0.5 * DEG;
    if (mainArc.group.visible) mainArc.set(c, a, b, ang, r, 0.0035, exercise === 'forearm_rotation' ? r * 1.25 : 0);

    // Дуга наклона корпуса — как в фигурке: с 10°
    const showLean = exercise !== 'elbow_flexion' && exercise !== 'forearm_rotation' && cur.trunk >= 10;
    leanArc.group.visible = showLean;
    if (showLean) {
      const pivot = new THREE.Vector3(0, 0, 0);
      const up = new THREE.Vector3(0, 1, 0);
      const dir = exercise === 'shoulder_abduction' ? new THREE.Vector3(side === 'right' ? 1 : -1, 0, 0) : new THREE.Vector3(0, 0, -1);
      leanArc.set(pivot, up, dir, cur.trunk * DEG, 0.46, 0.0035, 0.7);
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
    // вид не трогали — встаём на новый «дом»; трогали — оставляем как есть
    if (camera.position.distanceTo(before) < 1e-3 || before.lengthSq() === 0) resetView();
  };
  resize();
  resetView();
  canvas.addEventListener('dblclick', resetView);

  // Живые светодиоды: дышат цветом стороны
  const ledPhase = (p: Pod, now: number, k: number) => {
    const v = 0.65 + 0.35 * Math.sin(now / 1000 * 3.2 + k);
    p.led.color.copy(accent).multiplyScalar(opts.reducedMotion ? 1 : v);
  };

  return {
    setPose(p) {
      want.upper = THREE.MathUtils.clamp(p.upper, -10, 185);
      want.fore = THREE.MathUtils.clamp(p.fore, -10, 185);
      want.roll = THREE.MathUtils.clamp(p.roll, -95, 95);
      want.trunk = THREE.MathUtils.clamp(p.trunk, 0, 40);
      if (first) {
        Object.assign(cur, want);
        first = false;
      }
    },
    configure(o) {
      const changed = o.exercise !== exercise || o.side !== side;
      exercise = o.exercise;
      side = o.side;
      accent.copy(cssColor(canvas, o.accent, '#eb6834'));
      mainArc.setColor(accent);
      const restPods = side === 'right' ? arms.left : arms.right;
      const livePods = side === 'right' ? arms.right : arms.left;
      restPods.upperPod.led.color.copy(restColor);
      restPods.forePod.led.color.copy(restColor);
      livePods.upperPod.led.color.copy(accent);
      if (changed) resetView();
    },
    render(dt, now) {
      // сглаживание как в фигурке: не дрожит от шума, но и не отстаёт
      const k = 1 - Math.exp(-Math.min(dt, 0.1) * 18);
      cur.upper += (want.upper - cur.upper) * k;
      cur.fore += (want.fore - cur.fore) * k;
      cur.roll += (want.roll - cur.roll) * k;
      cur.trunk += (want.trunk - cur.trunk) * k;
      apply(now);
      const live = side === 'right' ? arms.right : arms.left;
      const rest = side === 'right' ? arms.left : arms.right;
      const kc = 1 - Math.exp(-Math.min(dt, 0.1) * 6);
      const pose: HandPose = exercise === 'forearm_rotation' ? 'soft' : 'relaxed';
      live.hand.setCurl(HAND_POSES[pose], kc);
      rest.hand.setCurl(HAND_POSES.rest, kc);
      ledPhase(live.upperPod, now, 0);
      ledPhase(live.forePod, now, 1.3);
      ledPhase(chestPod, now, 2.6);
      // Через 6 с без касания камера плавно возвращается на свой ракурс
      if (performance.now() - lastTouch > 6000) {
        const kk = 1 - Math.exp(-Math.min(dt, 0.1) * 1.6);
        camera.position.lerp(home.pos, kk);
        controls.target.lerp(home.target, kk);
      }
      controls.update();
      const dist = camera.position.distanceTo(controls.target);
      fog.near = dist + 1.6;
      fog.far = dist + 7;
      renderer.autoClear = true;
      composer.render(dt);
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(overlay, camera);
      renderer.autoClear = true;
    },
    resize() {
      resize();
      if (gtao) gtao.setSize(canvas.clientWidth, canvas.clientHeight);
    },
    resetView,
    ...(import.meta.env.DEV ? { _debug: { THREE, scene, camera, renderer, composer, gtao, arms, controls, key, PAL } } : {}),
    dispose() {
      canvas.removeEventListener('dblclick', resetView);
      controls.dispose();
      arms.left.dispose();
      arms.right.dispose();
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
