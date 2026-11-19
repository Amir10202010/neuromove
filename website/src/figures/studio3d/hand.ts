// Кисть для студийной сцены: модель WebXR generic-hand (W3C, см. LICENSE-hand.md), 25 костей.
// Модель простая и угловатая — форму и кожу доводим кодом:
//  • подразбиение Loop дважды (1 треугольник → 16), веса костей переносим на новые вершины;
//  • нормали без швов; раскраска вершин: ладонь светлее, костяшки розовее, ногти на кончиках;
//  • сгибание пальцев своей цепочкой — у этой модели кости пальцев не вложены друг в друга.
//
// Вся подгонка — в «единицах руки» исходной сцены (кисть ×13, предплечье по +X).
// Наружу отдаём группу `mount` в этих единицах и срезы кисти: по ним предплечье уходит
// под кожу кисти без ступеньки.

import * as THREE from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';

export const HAND_UNITS = 13; // во столько раз модель увеличена в «единицах руки»

const FINGERS = ['thumb', 'index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'] as const;
const JOINTS = ['metacarpal', 'phalanx-proximal', 'phalanx-intermediate', 'phalanx-distal'] as const;
/** Сгибы на суставах, градусы: пястная, основная, средняя, ногтевая. */
const BEND = { thumb: [12, 32, 0, 50], finger: [0, 70, 95, 62] };

export const HAND_POSES = {
  relaxed: [0.2, 0.18, 0.24, 0.3, 0.36],
  soft: [0.1, 0.08, 0.12, 0.16, 0.2],
  rest: [0.15, 0.12, 0.16, 0.2, 0.25],
} as const;
export type HandPose = keyof typeof HAND_POSES;

export interface Slice {
  y: number;
  zt: number;
  zb: number;
}

export interface HandRig {
  /** Начало — конец предплечья (x = 0), предплечье в −X. Оси: X к пальцам, Y к большому пальцу, Z — тыл кисти. */
  mount: THREE.Group;
  /** x запястья модели относительно mount, в единицах руки. */
  wristX: number;
  /** Срез у запястья. */
  wrist: Slice;
  /** Срез кисти в точке x (от mount), если там есть кожа. */
  slice(x: number): Slice | null;
  /** Точка на тыле кисти над пястью среднего пальца (для датчика кисти), от mount. */
  back: THREE.Vector3;
  setCurl(target: readonly number[], k: number): void;
  dispose(): void;
}

export interface SkinPalette {
  skin: string;
  skinDeep: string;
  palm: string;
  nail: string;
}

/** Подразбиение Loop для кожи со скелетом. Топология — по совпадающим позициям (у модели швы UV). */
function loopSubdivide(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const nrm = geo.attributes.normal as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  const si = geo.attributes.skinIndex as THREE.BufferAttribute;
  const sw = geo.attributes.skinWeight as THREE.BufferAttribute;
  const idx = geo.index!.array;
  const nV = pos.count;
  const key = (i: number) => `${Math.round(pos.getX(i) * 1e5)},${Math.round(pos.getY(i) * 1e5)},${Math.round(pos.getZ(i) * 1e5)}`;
  const weld = new Int32Array(nV);
  const weldMap = new Map<string, number>();
  let nW = 0;
  for (let i = 0; i < nV; i++) {
    const k = key(i);
    if (!weldMap.has(k)) weldMap.set(k, nW++);
    weld[i] = weldMap.get(k)!;
  }
  const wp = new Float32Array(nW * 3);
  for (let i = 0; i < nV; i++) {
    const w = weld[i]!;
    wp[w * 3] = pos.getX(i);
    wp[w * 3 + 1] = pos.getY(i);
    wp[w * 3 + 2] = pos.getZ(i);
  }
  const ek = (a: number, b: number) => (a < b ? a * nW + b : b * nW + a);
  const edgeOpp = new Map<number, number[]>();
  const nbr = Array.from({ length: nW }, () => new Set<number>());
  for (let f = 0; f < idx.length; f += 3) {
    for (let e = 0; e < 3; e++) {
      const a = weld[idx[f + e]!]!;
      const b = weld[idx[f + ((e + 1) % 3)]!]!;
      const c = weld[idx[f + ((e + 2) % 3)]!]!;
      const k = ek(a, b);
      if (!edgeOpp.has(k)) edgeOpp.set(k, []);
      edgeOpp.get(k)!.push(c);
      nbr[a]!.add(b);
      nbr[b]!.add(a);
    }
  }
  const boundary = new Set<number>();
  for (const [k, opp] of edgeOpp)
    if (opp.length === 1) {
      boundary.add(Math.floor(k / nW));
      boundary.add(k % nW);
    }
  const even = new Float32Array(nW * 3);
  for (let v = 0; v < nW; v++) {
    const ns = [...nbr[v]!];
    const n = ns.length;
    if (boundary.has(v)) {
      const bn = ns.filter((u) => edgeOpp.get(ek(u, v))!.length === 1);
      for (let c = 0; c < 3; c++)
        even[v * 3 + c] = bn.length === 2 ? 0.75 * wp[v * 3 + c]! + 0.125 * (wp[bn[0]! * 3 + c]! + wp[bn[1]! * 3 + c]!) : wp[v * 3 + c]!;
      continue;
    }
    const beta = n === 3 ? 3 / 16 : 3 / (8 * n);
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (const u of ns) s += wp[u * 3 + c]!;
      even[v * 3 + c] = (1 - n * beta) * wp[v * 3 + c]! + beta * s;
    }
  }
  const outPos: number[] = [];
  const outNrm: number[] = [];
  const outUv: number[] = [];
  const outSi: number[] = [];
  const outSw: number[] = [];
  const outIdx: number[] = [];
  for (let i = 0; i < nV; i++) {
    const w = weld[i]!;
    outPos.push(even[w * 3]!, even[w * 3 + 1]!, even[w * 3 + 2]!);
    outNrm.push(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
    outUv.push(uv.getX(i), uv.getY(i));
    outSi.push(si.getX(i), si.getY(i), si.getZ(i), si.getW(i));
    outSw.push(sw.getX(i), sw.getY(i), sw.getZ(i), sw.getW(i));
  }
  const comp = (a: THREE.BufferAttribute, i: number, c: number) => (c === 0 ? a.getX(i) : c === 1 ? a.getY(i) : c === 2 ? a.getZ(i) : a.getW(i));
  const mid = new Map<number, number>();
  const midpoint = (i: number, j: number) => {
    const k = i < j ? i * nV + j : j * nV + i;
    const have = mid.get(k);
    if (have !== undefined) return have;
    const a = weld[i]!;
    const b = weld[j]!;
    const opp = edgeOpp.get(ek(a, b))!;
    for (let c = 0; c < 3; c++)
      outPos.push(
        opp.length === 2
          ? 0.375 * (wp[a * 3 + c]! + wp[b * 3 + c]!) + 0.125 * (wp[opp[0]! * 3 + c]! + wp[opp[1]! * 3 + c]!)
          : 0.5 * (wp[a * 3 + c]! + wp[b * 3 + c]!),
      );
    outNrm.push((nrm.getX(i) + nrm.getX(j)) / 2, (nrm.getY(i) + nrm.getY(j)) / 2, (nrm.getZ(i) + nrm.getZ(j)) / 2);
    outUv.push((uv.getX(i) + uv.getX(j)) / 2, (uv.getY(i) + uv.getY(j)) / 2);
    const inf = new Map<number, number>();
    for (const v of [i, j])
      for (let c = 0; c < 4; c++) {
        const bone = comp(si, v, c);
        const wgt = comp(sw, v, c) * 0.5;
        if (wgt > 0) inf.set(bone, (inf.get(bone) ?? 0) + wgt);
      }
    const top = [...inf].sort((p, q) => q[1] - p[1]).slice(0, 4);
    const tot = top.reduce((s, t) => s + t[1], 0) || 1;
    for (let c = 0; c < 4; c++) {
      const t = top[c];
      outSi.push(t ? t[0] : 0);
      outSw.push(t ? t[1] / tot : 0);
    }
    const id = outPos.length / 3 - 1;
    mid.set(k, id);
    return id;
  };
  for (let f = 0; f < idx.length; f += 3) {
    const a = idx[f]!;
    const b = idx[f + 1]!;
    const c = idx[f + 2]!;
    const ab = midpoint(a, b);
    const bc = midpoint(b, c);
    const ca = midpoint(c, a);
    outIdx.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(outNrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(outSi, 4));
  g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(outSw, 4));
  g.setIndex(outIdx);
  return g;
}

/** Нормали без швов: усредняем между вершинами с одной позицией. */
function smoothNormals(g: THREE.BufferGeometry) {
  g.computeVertexNormals();
  const p = g.attributes.position as THREE.BufferAttribute;
  const n = g.attributes.normal as THREE.BufferAttribute;
  const groups = new Map<string, number[]>();
  for (let i = 0; i < p.count; i++) {
    const k = `${Math.round(p.getX(i) * 1e5)},${Math.round(p.getY(i) * 1e5)},${Math.round(p.getZ(i) * 1e5)}`;
    let list = groups.get(k);
    if (!list) groups.set(k, (list = []));
    list.push(i);
  }
  const v = new THREE.Vector3();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    v.set(0, 0, 0);
    for (const i of ids) {
      v.x += n.getX(i);
      v.y += n.getY(i);
      v.z += n.getZ(i);
    }
    v.normalize();
    for (const i of ids) n.setXYZ(i, v.x, v.y, v.z);
  }
  n.needsUpdate = true;
}

/** Готовит правую кисть из загруженной модели. Левая — та же кисть в отражённой группе руки. */
export function buildHand(gltf: GLTF, skin: THREE.Material, pal: SkinPalette): HandRig {
  const handRoot = gltf.scene;
  const bones: Record<string, THREE.Object3D> = {};
  let handMesh: THREE.SkinnedMesh | null = null;
  handRoot.traverse((o) => {
    if (o.name) bones[o.name] = o;
    if ((o as THREE.SkinnedMesh).isSkinnedMesh) handMesh = o as THREE.SkinnedMesh;
  });
  if (!handMesh) throw new Error('hand model has no skinned mesh');
  const mesh: THREE.SkinnedMesh = handMesh;
  const bone = (n: string) => {
    const b = bones[n];
    if (!b) throw new Error(`hand bone missing: ${n}`);
    return b;
  };
  const oldGeo = mesh.geometry;
  let geo = loopSubdivide(oldGeo);
  geo = loopSubdivide(geo);
  smoothNormals(geo);
  oldGeo.dispose();
  mesh.geometry = geo;
  mesh.material = skin;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;

  // Временная «рука» исходной сцены: запястье на x = FOREARM, кисть ×13
  const FOREARM = 3.25;
  const arm = new THREE.Group();
  const mount = new THREE.Group();
  mount.position.x = FOREARM;
  arm.add(mount);
  const hand = new THREE.Group();
  hand.add(handRoot);
  mount.add(hand);
  hand.scale.setScalar(HAND_UNITS);
  arm.updateMatrixWorld(true);
  const P = (n: string) => arm.worldToLocal(bone(n).getWorldPosition(new THREE.Vector3()));
  {
    const w0 = P('wrist');
    const mid = P('middle-finger-phalanx-proximal');
    const idx = P('index-finger-phalanx-proximal');
    const pk = P('pinky-finger-phalanx-proximal');
    const d = mid.clone().sub(w0).normalize();
    const l = idx.clone().sub(pk);
    l.sub(d.clone().multiplyScalar(l.dot(d))).normalize();
    const m = new THREE.Matrix4().makeBasis(d, l, new THREE.Vector3().crossVectors(d, l)).invert();
    hand.quaternion.setFromRotationMatrix(m);
    arm.updateMatrixWorld(true);
    const w1 = P('wrist');
    hand.position.set(-(w1.x - FOREARM) - 0.05, -w1.y, -w1.z);
    arm.updateMatrixWorld(true);
  }

  // Вершины в осях предплечья (поза покоя): для подгонки и раскраски
  const restPts: THREE.Vector3[] = [];
  {
    const p = geo.attributes.position as THREE.BufferAttribute;
    const v = new THREE.Vector3();
    mesh.updateMatrixWorld(true);
    mesh.skeleton.update();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      mesh.applyBoneTransform(i, v);
      v.applyMatrix4(mesh.matrixWorld);
      restPts.push(arm.worldToLocal(v.clone()));
    }
  }
  const wristXArm = P('wrist').x;
  let wy = 0;
  let wzTop = -9;
  let wzBot = 9;
  for (const v of restPts)
    if (v.x < wristXArm + 0.2) {
      wy = Math.max(wy, Math.abs(v.y));
      wzTop = Math.max(wzTop, v.z);
      wzBot = Math.min(wzBot, v.z);
    }
  const WR: Slice = { y: wy * 0.96, zt: wzTop * 0.96, zb: wzBot * 0.96 };
  const sliceArm = (x: number): Slice | null => {
    let y = 0;
    let t = -9;
    let b = 9;
    let n = 0;
    for (const v of restPts)
      if (Math.abs(v.x - x) < 0.05) {
        y = Math.max(y, Math.abs(v.y));
        t = Math.max(t, v.z);
        b = Math.min(b, v.z);
        n++;
      }
    return n > 8 ? { y, zt: t, zb: b } : null;
  };
  // Срезы заранее, с шагом 0.02: по ним предплечье подстраивается каждый кадр
  const sliceCache = new Map<number, Slice | null>();
  const slice = (x: number) => {
    const k = Math.round((x + FOREARM) / 0.02);
    if (!sliceCache.has(k)) sliceCache.set(k, sliceArm(k * 0.02));
    return sliceCache.get(k) ?? null;
  };

  // Раскраска: ладонь светлее, костяшки и кончики розовее, ногти на тыле кончиков
  {
    const n = restPts.length;
    const col = new Float32Array(n * 3);
    const C = (h: string) => new THREE.Color(h);
    const base = C(pal.skin);
    const palm = C(pal.palm);
    const deep = C(pal.skinDeep);
    const nail = C(pal.nail);
    const tmp = new THREE.Color();
    const tips = FINGERS.map((f) => [P(`${f}-tip`), P(`${f}-phalanx-distal`)] as const);
    const knuck = FINGERS.slice(1).map((f) => P(`${f}-phalanx-proximal`));
    const nrm = geo.attributes.normal as THREE.BufferAttribute;
    const nv = new THREE.Vector3();
    const q = new THREE.Quaternion();
    mesh.getWorldQuaternion(q);
    const armQi = arm.getWorldQuaternion(new THREE.Quaternion()).invert();
    const dir = new THREE.Vector3();
    const rel = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const v = restPts[i]!;
      nv.fromBufferAttribute(nrm, i).applyQuaternion(q).applyQuaternion(armQi);
      tmp.copy(base).lerp(palm, THREE.MathUtils.clamp(-nv.z * 0.9, 0, 1) * 0.7);
      for (const k of knuck) tmp.lerp(deep, Math.max(0, 1 - v.distanceTo(k) / 0.22) * 0.35 * Math.max(0, nv.z));
      for (const [tip, dist] of tips) {
        dir.copy(tip).sub(dist);
        const len = dir.length();
        const along = rel.copy(v).sub(dist).dot(dir.normalize()) / len;
        const r = v.distanceTo(tip);
        tmp.lerp(deep, Math.max(0, 1 - r / 0.18) * 0.25);
        if (nv.z > 0.35 && along > 0.25 && r < len * 0.85) tmp.lerp(nail, 0.85);
      }
      col.set([tmp.r, tmp.g, tmp.b], i * 3);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  }

  // Точка на тыле кисти над пястью среднего пальца
  const back = (() => {
    const meta = P('middle-finger-metacarpal').add(P('middle-finger-phalanx-proximal')).multiplyScalar(0.5);
    let top = -9;
    for (const v of restPts) if (Math.abs(v.x - meta.x) < 0.1 && Math.abs(v.y) < 0.2) top = Math.max(top, v.z);
    return new THREE.Vector3(meta.x - FOREARM, 0, top);
  })();

  // Цепочки пальцев: оси сгиба в осях Armature
  const armature = bone('wrist').parent!;
  const armatureQi = armature.getWorldQuaternion(new THREE.Quaternion()).invert();
  const handQ0 = mount.getWorldQuaternion(new THREE.Quaternion());
  const toArmature = (v: THREE.Vector3) => v.normalize().applyQuaternion(handQ0).applyQuaternion(armatureQi).normalize();
  const LAT = toArmature(new THREE.Vector3(0, 1, 0));
  const THUMB = toArmature(new THREE.Vector3(-0.55, 0.1, -0.83));
  const chains = FINGERS.map((f, fi) => {
    const names = [...JOINTS.map((j) => `${f}-${j}`), `${f}-tip`].filter((nm) => bones[nm]);
    return {
      fi,
      axis: fi === 0 ? THUMB : LAT,
      bend: (fi === 0 ? BEND.thumb : BEND.finger).map((d) => (d * Math.PI) / 180),
      bones: names.map((nm) => bones[nm]!),
      pos: names.map((nm) => bones[nm]!.position.clone()),
      quat: names.map((nm) => bones[nm]!.quaternion.clone()),
    };
  });
  const curl: number[] = [...HAND_POSES.relaxed];
  const cum = new THREE.Quaternion();
  const stepQ = new THREE.Quaternion();
  const off = new THREE.Vector3();
  const prev = new THREE.Vector3();
  const applyCurl = () => {
    for (const c of chains) {
      cum.identity();
      prev.copy(c.pos[0]!);
      for (let i = 0; i < c.bones.length; i++) {
        const b = c.bones[i]!;
        if (i > 0) {
          off.copy(c.pos[i]!).sub(c.pos[i - 1]!).applyQuaternion(cum);
          prev.add(off);
          b.position.copy(prev);
        }
        const ang = (c.bend[i] ?? 0) * curl[c.fi]!;
        if (ang) cum.premultiply(stepQ.setFromAxisAngle(c.axis, ang));
        b.quaternion.copy(cum).multiply(c.quat[i]!);
      }
    }
  };
  applyCurl();

  // Наружу: mount в начале координат
  arm.remove(mount);
  mount.position.set(0, 0, 0);

  return {
    mount,
    wristX: wristXArm - FOREARM,
    wrist: WR,
    slice: (x: number) => slice(x + FOREARM),
    back,
    setCurl(target, k) {
      let moved = false;
      for (let i = 0; i < 5; i++) {
        const d = (target[i] ?? 0) - curl[i]!;
        if (Math.abs(d) > 1e-4) {
          curl[i] = curl[i]! + d * k;
          moved = true;
        }
      }
      if (moved) applyCurl();
    },
    dispose() {
      geo.dispose();
    },
  };
}
