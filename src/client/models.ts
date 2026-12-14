// Hi-res render models. The sim collides with simple hulls; the client draws these instead.
// A sliced piece = its template clipped by the piece's cut history (VisRef), so the visual
// matches the physics cuts exactly without the sim ever knowing about render meshes.
import * as THREE from 'three';
import type { MeshData, VisDesc, VisRef } from '../sim';
import { BONE, type Bone } from '../sim/skeleton';
import { fixConvexWinding, sliceConvexMesh } from '../sim/slicer';

// ---------------------------------------------------------------- template generation

interface Ring {
  y: number;
  rx: number;
  rz: number;
  /** centre offset of the ring */
  cx?: number;
  cz?: number;
}

/**
 * Lofted closed surface: superellipse rings stacked along Y (exponent `n`: 2 = ellipse, higher =
 * squarer). Rings with zero radius become poles; open ends get a flat cap. Convex if the profile is.
 */
function loft(rings: Ring[], sides: number, n = 2): MeshData {
  const pos: number[] = [];
  const idx: number[] = [];
  const e = 2 / n;
  const ringStart: number[] = [];
  for (const r of rings) {
    ringStart.push(pos.length / 3);
    if (r.rx <= 1e-6 && r.rz <= 1e-6) {
      pos.push(r.cx ?? 0, r.y, r.cz ?? 0);
      continue;
    }
    for (let i = 0; i < sides; i++) {
      const a = (Math.PI * 2 * i) / sides;
      const c = Math.cos(a), s = Math.sin(a);
      pos.push((r.cx ?? 0) + r.rx * Math.sign(c) * Math.abs(c) ** e, r.y, (r.cz ?? 0) + r.rz * Math.sign(s) * Math.abs(s) ** e);
    }
  }
  const isPole = (k: number): boolean => rings[k]!.rx <= 1e-6 && rings[k]!.rz <= 1e-6;
  for (let k = 0; k + 1 < rings.length; k++) {
    const a0 = ringStart[k]!, b0 = ringStart[k + 1]!;
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      if (isPole(k)) idx.push(a0, b0 + i, b0 + j);
      else if (isPole(k + 1)) idx.push(a0 + i, a0 + j, b0);
      else idx.push(a0 + i, a0 + j, b0 + i, a0 + j, b0 + j, b0 + i);
    }
  }
  // flat caps on open ends
  for (const k of [0, rings.length - 1]) {
    if (isPole(k)) continue;
    const r = rings[k]!;
    const c = pos.length / 3;
    pos.push(r.cx ?? 0, r.y, r.cz ?? 0);
    const s0 = ringStart[k]!;
    for (let i = 0; i < sides; i++) idx.push(c, s0 + i, s0 + ((i + 1) % sides));
  }
  const m: MeshData = { positions: new Float32Array(pos), indices: new Uint32Array(idx), capStart: idx.length };
  fixConvexWinding(m);
  return m;
}

/** Rounded profile: rings between y0 and y1, radius from `r(t)` (t in 0..1), with domed ends. */
function capsuleRings(y0: number, y1: number, r: (t: number) => [number, number], body = 10, dome = 5, domeScale = 1): Ring[] {
  const rings: Ring[] = [];
  const [bx, bz] = r(0);
  const [tx, tz] = r(1);
  for (let i = 0; i <= dome; i++) {
    const a = (Math.PI / 2) * (i / dome); // 0 = pole
    const s = Math.sin(a), c = Math.cos(a);
    rings.push({ y: y0 - c * Math.max(bx, bz) * domeScale, rx: bx * s, rz: bz * s });
  }
  for (let i = 1; i < body; i++) {
    const t = i / body;
    const [rx, rz] = r(t);
    rings.push({ y: y0 + (y1 - y0) * t, rx, rz });
  }
  for (let i = dome; i >= 0; i--) {
    const a = (Math.PI / 2) * (i / dome);
    const s = Math.sin(a), c = Math.cos(a);
    rings.push({ y: y1 + c * Math.max(tx, tz) * domeScale, rx: tx * s, rz: tz * s });
  }
  return rings;
}

const lerpN = (a: number, b: number, t: number): number => a + (b - a) * t;
const bulge = (t: number, peak: number): number => Math.sin(Math.PI * Math.pow(t, Math.log(0.5) / Math.log(peak)));

/** Limb from distal (y = -hl) to proximal (y = +hl). */
function limb(hl: number, rDist: number, rProx: number, bul: number, peak: number, flat = 0.92): MeshData {
  return loft(capsuleRings(-hl, hl, (t) => {
    const r = lerpN(rDist, rProx, t) + bul * bulge(t, peak);
    return [r, r * flat];
  }, 12, 5, 0.55), 28);
}

function boneTemplate(bone: Bone): MeshData {
  const d = BONE[bone];
  const hl = d.halfLen;
  switch (bone) {
    case 'pelvis': {
      const rings: Ring[] = [];
      const N = 12;
      for (let i = 0; i <= N; i++) {
        const t = i / N; // bottom -> top
        const y = -hl * 1.05 + 2.1 * hl * t;
        const round = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(2 * t - 1), 4)), 1 / 4);
        const w = lerpN(0.14, 0.155, Math.min(1, t * 1.6));
        rings.push({ y, rx: w * Math.max(0.55, round), rz: 0.1 * Math.max(0.6, round) });
      }
      return loft(rings, 32, 3);
    }
    case 'torso': {
      const rings: Ring[] = [];
      const N = 16;
      for (let i = 0; i <= N; i++) {
        const t = i / N; // waist -> shoulders
        const y = -hl + (2 * hl + 0.05) * t;
        const top = Math.pow(Math.max(0, 1 - Math.pow(Math.max(0, (t - 0.72) / 0.28), 2.2)), 0.5);
        const rx = lerpN(0.13, 0.185, Math.sin((Math.min(t, 0.8) / 0.8) * Math.PI / 2)) * Math.max(0.3, top);
        const rz = lerpN(0.095, 0.12, Math.sin(Math.min(1, t / 0.6) * Math.PI / 2)) * Math.max(0.42, top);
        rings.push({ y, rx, rz, cz: 0.005 * t });
      }
      return loft(rings, 36, 2.6);
    }
    case 'head': {
      // convex egg, wider at the cranium (the neck comes from the torso's top)
      const rings: Ring[] = [];
      const N = 20;
      for (let i = 0; i <= N; i++) {
        const a = (Math.PI * i) / N; // 0 = chin pole
        const c = Math.cos(a), s = Math.sin(a);
        const k = 1 - 0.09 * c;
        rings.push({ y: -c * hl * 1.02 + 0.004, rx: 0.084 * s * k, rz: 0.096 * s * k, cz: 0.006 });
      }
      return loft(rings, 32);
    }
    case 'upperArmL':
    case 'upperArmR':
      return limb(hl, 0.043, 0.055, 0.008, 0.6);
    case 'forearmL':
    case 'forearmR':
      return limb(hl, 0.033, 0.045, 0.006, 0.7);
    case 'thighL':
    case 'thighR':
      return limb(hl, 0.058, 0.082, 0.008, 0.65, 0.95);
    case 'shinL':
    case 'shinR':
      return limb(hl, 0.042, 0.058, 0.012, 0.75, 0.95);
  }
}

function bambooTemplate(r: number, hh: number): MeshData {
  // node bulge near both segment ends, dense rings there for the vertex-colour bands
  const ys = [-1, -0.985, -0.96, -0.93, -0.85, -0.6, -0.3, 0, 0.3, 0.6, 0.85, 0.93, 0.96, 0.985, 1];
  const rings: Ring[] = ys.map((u) => {
    const node = Math.max(0, 1 - (1 - Math.abs(u)) / 0.06);
    return { y: u * hh, rx: r * (1 + 0.04 * node), rz: r * (1 + 0.04 * node) };
  });
  return loft(rings, 28);
}

function boxTemplate(hx: number, hy: number, hz: number): MeshData {
  // chamfered crate: squarish superellipse in both the profile and the cross-section
  const rings: Ring[] = [];
  const N = 10;
  for (let i = 0; i <= N; i++) {
    const u = -1 + (2 * i) / N;
    const k = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u), 12)), 1 / 12);
    rings.push({ y: u * hy, rx: hx * k, rz: hz * k });
  }
  return loft(rings, 40, 12);
}

const templates = new Map<string, MeshData>();
function template(desc: VisDesc): MeshData {
  const key = JSON.stringify(desc);
  let m = templates.get(key);
  if (!m) {
    m = desc.t === 'bone' ? boneTemplate(desc.bone) : desc.t === 'bamboo' ? bambooTemplate(desc.r, desc.hh) : boxTemplate(desc.hx, desc.hy, desc.hz);
    templates.set(key, m);
  }
  return m;
}

// ---------------------------------------------------------------- colouring

export interface Palette {
  /** team colour (gi) */
  team: THREE.Color;
}

const C = (hex: number): THREE.Color => new THREE.Color(hex);
const SKIN = C(0xd9ad86);
const HAIR = C(0x1d1712);
const HAKAMA = C(0x2a2d38);
const OBI = C(0x15110e);
const UNDER = C(0xe8e2d4);
const TABI = C(0xe6e1d6);

type ColorFn = (x: number, y: number, z: number, out: THREE.Color) => void;

function colorFn(desc: VisDesc, pal: Palette): ColorFn {
  if (desc.t === 'bamboo') {
    const hh = desc.hh;
    const base = C(0x6f9a3a), light = C(0xa9b864), dark = C(0x3f5a22);
    return (x, y, z, out) => {
      const d = hh - Math.abs(y);
      if (d < 0.004) out.copy(dark);
      else if (d < 0.03) out.copy(light).lerp(base, d / 0.03);
      else out.copy(base).multiplyScalar(0.92 + 0.08 * Math.sin(x * 140 + z * 90));
    };
  }
  if (desc.t === 'box') {
    const { hx, hy, hz } = desc;
    const wood = C(0xc8873a), edge = C(0x7a4f22);
    return (x, y, z, out) => {
      const nx = Math.abs(x) / hx, ny = Math.abs(y) / hy, nz = Math.abs(z) / hz;
      const border = [nx > 0.86 ? 1 : 0, ny > 0.86 ? 1 : 0, nz > 0.86 ? 1 : 0].reduce((a, b) => a + b, 0);
      out.copy(border >= 2 ? edge : wood);
      if (border < 2) out.multiplyScalar(0.9 + 0.1 * Math.sin(y * 60 + x * 7));
    };
  }
  const team = pal.team;
  const hl = BONE[desc.bone].halfLen;
  switch (desc.bone) {
    case 'head':
      return (_x, y, z, out) => {
        if (y < -hl + 0.005) out.copy(SKIN);
        else if (y > 0.035 && y < 0.06 && z > -0.2) out.copy(team); // hachimaki headband
        else if (y > 0.05 || (z < -0.02 && y > -0.04)) out.copy(HAIR);
        else out.copy(SKIN);
      };
    case 'torso':
      return (x, y, z, out) => {
        // gi with a V collar showing the undershirt
        const collar = z > 0.03 && y > 0.04 && Math.abs(x) < (y - 0.04) * 0.55;
        const lapel = z > 0.03 && y > 0.0 && Math.abs(Math.abs(x) - (y - 0.0) * 0.55) < 0.018;
        out.copy(collar ? UNDER : lapel ? C(0xffffff).lerp(team, 0.55) : team);
        if (y > hl + 0.01) out.copy(SKIN);
      };
    case 'pelvis':
      return (_x, y, _z, out) => out.copy(y > 0.035 ? OBI : HAKAMA);
    case 'upperArmL':
    case 'upperArmR':
      return (_x, _y, _z, out) => out.copy(team);
    case 'forearmL':
    case 'forearmR':
      return (_x, y, _z, out) => out.copy(y < -hl * 0.15 ? SKIN : team);
    case 'thighL':
    case 'thighR':
      return (_x, _y, _z, out) => out.copy(HAKAMA);
    case 'shinL':
    case 'shinR':
      return (_x, y, _z, out) => out.copy(y < -hl * 0.75 ? TABI : HAKAMA);
  }
}

// ---------------------------------------------------------------- geometry

/** Clip the template by the piece's cut history and move it into the piece frame. */
function pieceMesh(vis: VisRef): MeshData {
  let m = template(vis.desc);
  for (const pl of vis.cuts) {
    const h = sliceConvexMesh(m, pl);
    if (h) m = h.front;
    // null: the plane missed this (hi-res) shape; keep it if it lies on the front side
  }
  return m;
}

const SMOOTH_COS = 0.72;

/**
 * Non-indexed geometry with smooth normals across the outer skin (hard edges where faces bend more
 * than ~44 degrees) and flat cut faces. Group 0 = skin (vertex colours), group 1 = cut faces.
 */
export function visGeometry(vis: VisRef, pal: Palette): THREE.BufferGeometry {
  const m = pieceMesh(vis);
  const P = m.positions, I = m.indices;
  const nv = P.length / 3;
  const vn = new Float32Array(nv * 3);
  const fn: number[] = [];
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t]! * 3, b = I[t + 1]! * 3, c = I[t + 2]! * 3;
    const e1x = P[b]! - P[a]!, e1y = P[b + 1]! - P[a + 1]!, e1z = P[b + 2]! - P[a + 2]!;
    const e2x = P[c]! - P[a]!, e2y = P[c + 1]! - P[a + 1]!, e2z = P[c + 2]! - P[a + 2]!;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    fn.push(nx, ny, nz);
    if (t < m.capStart) {
      for (const v of [a, b, c]) {
        vn[v] = vn[v]! + nx;
        vn[v + 1] = vn[v + 1]! + ny;
        vn[v + 2] = vn[v + 2]! + nz;
      }
    }
  }
  const pos = new Float32Array(I.length * 3);
  const nor = new Float32Array(I.length * 3);
  const col = new Float32Array(I.length * 3);
  const color = colorFn(vis.desc, pal);
  const tmp = new THREE.Color();
  const off = vis.off;
  for (let t = 0; t < I.length; t += 3) {
    let fx = fn[t]!, fy = fn[t + 1]!, fz = fn[t + 2]!;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    for (let k = 0; k < 3; k++) {
      const v = I[t + k]! * 3;
      const o = (t + k) * 3;
      pos[o] = P[v]!;
      pos[o + 1] = P[v + 1]!;
      pos[o + 2] = P[v + 2]!;
      let nx = fx, ny = fy, nz = fz;
      if (t < m.capStart) {
        const sx = vn[v]!, sy = vn[v + 1]!, sz = vn[v + 2]!;
        const sl = Math.hypot(sx, sy, sz);
        if (sl > 0 && (sx * fx + sy * fy + sz * fz) / sl > SMOOTH_COS) {
          nx = sx / sl; ny = sy / sl; nz = sz / sl;
        }
      }
      nor[o] = nx;
      nor[o + 1] = ny;
      nor[o + 2] = nz;
      color(P[v]!, P[v + 1]!, P[v + 2]!, tmp);
      col[o] = tmp.r;
      col[o + 1] = tmp.g;
      col[o + 2] = tmp.b;
    }
  }
  // template coords -> piece coords
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] = pos[i]! - off.x;
    pos[i + 1] = pos[i + 1]! - off.y;
    pos[i + 2] = pos[i + 2]! - off.z;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.addGroup(0, m.capStart, 0);
  geo.addGroup(m.capStart, I.length - m.capStart, 1);
  return geo;
}

// ---------------------------------------------------------------- hands / feet / sword

/** Fist at a forearm's hand point, foot at a shin's foot point (piece-local). */
export function endEffector(end: string): THREE.Mesh | null {
  if (end === 'handL' || end === 'handR') {
    const g = new THREE.SphereGeometry(1, 20, 14);
    g.scale(0.042, 0.048, 0.05);
    return new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: SKIN, roughness: 0.75 }));
  }
  if (end === 'footL' || end === 'footR') {
    // rounded wedge: heel to toe
    const sh = new THREE.Shape();
    sh.moveTo(-0.045, 0);
    sh.lineTo(0.13, 0);
    sh.quadraticCurveTo(0.165, 0.0, 0.15, 0.035);
    sh.quadraticCurveTo(0.08, 0.075, 0.0, 0.085);
    sh.quadraticCurveTo(-0.05, 0.085, -0.055, 0.04);
    sh.quadraticCurveTo(-0.058, 0.005, -0.045, 0);
    const g = new THREE.ExtrudeGeometry(sh, { depth: 0.08, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.01, bevelSegments: 3, curveSegments: 10 });
    g.translate(0, 0, -0.04);
    g.rotateY(-Math.PI / 2); // shape x (toe) -> +Z forward
    g.translate(0, -0.012, 0);
    return new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: TABI, roughness: 0.9 }));
  }
  return null;
}

let wrapTex: THREE.Texture | null = null;
/** Diamond wrap pattern for the grip (tsuka-ito). */
function gripTexture(): THREE.Texture {
  if (wrapTex) return wrapTex;
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#e9e2cf';
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = '#1b1512';
  g.beginPath();
  g.moveTo(0, 0); g.lineTo(32, 32); g.lineTo(0, 64); g.lineTo(64, 64); g.lineTo(32, 32); g.lineTo(64, 0);
  g.closePath();
  g.fill();
  wrapTex = new THREE.CanvasTexture(cv);
  wrapTex.wrapS = wrapTex.wrapT = THREE.RepeatWrapping;
  wrapTex.repeat.set(2, 7);
  wrapTex.colorSpace = THREE.SRGBColorSpace;
  return wrapTex;
}

/** Straight two-handed blade: hexagonal cross-section, bevelled edges, tapered point. Local Y = along. */
export function bladeGeometry(len: number, width: number, thick: number): THREE.BufferGeometry {
  const hw = width / 2, ht = thick / 2;
  // cross-section (x = thickness, z = width): edge, bevel, ridge ...
  const sec: [number, number][] = [[0, hw], [ht * 0.55, hw * 0.55], [ht, 0], [ht * 0.55, -hw * 0.55], [0, -hw], [-ht * 0.55, -hw * 0.55], [-ht, 0], [-ht * 0.55, hw * 0.55]];
  const N = 24;
  const tipStart = 0.86;
  const pos: number[] = [];
  const col: number[] = [];
  const ring = (u: number): THREE.Vector3[] => {
    const taper = u < tipStart ? 1 - 0.18 * u : (1 - 0.18 * tipStart) * Math.sqrt(Math.max(0, (1 - u) / (1 - tipStart)));
    const y = -len / 2 + len * u;
    return sec.map(([x, z]) => new THREE.Vector3(x * Math.max(0.25, taper), y, z * taper));
  };
  const steel = new THREE.Color(0xc9d1da), edge = new THREE.Color(0xf4f8fb);
  const push = (v: THREE.Vector3, k: number): void => {
    pos.push(v.x, v.y, v.z);
    const c = k % 4 === 0 ? edge : steel;
    col.push(c.r, c.g, c.b);
  };
  let prev = ring(0);
  for (let i = 1; i <= N; i++) {
    const cur = i === N ? sec.map(() => new THREE.Vector3(0, len / 2, 0)) : ring(i / N);
    for (let k = 0; k < sec.length; k++) {
      const j = (k + 1) % sec.length;
      push(prev[k]!, k); push(prev[j]!, j); push(cur[k]!, k);
      push(prev[j]!, j); push(cur[j]!, j); push(cur[k]!, k);
    }
    prev = cur;
  }
  // base cap
  const b0 = ring(0);
  for (let k = 1; k + 1 < sec.length; k++) {
    push(b0[0]!, 0); push(b0[k + 1]!, k + 1); push(b0[k]!, k);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.computeVertexNormals();
  return geo;
}

/** Sword part meshes (grip / guard / blade) in part-local space, sized from the collider dims. */
export function swordPart(role: 'grip' | 'guard' | 'blade', hx: number, hy: number, hz: number): THREE.Object3D {
  if (role === 'blade') {
    const g = new THREE.Group();
    const blade = new THREE.Mesh(bladeGeometry(hy * 2, hz * 2, hx * 2),
      new THREE.MeshStandardMaterial({ vertexColors: true, metalness: 0.85, roughness: 0.22 }));
    g.add(blade);
    // habaki collar at the base
    const hab = new THREE.Mesh(new THREE.BoxGeometry(hx * 2.6, 0.03, hz * 2.1), new THREE.MeshStandardMaterial({ color: 0xc9a443, metalness: 0.8, roughness: 0.35 }));
    hab.position.y = -hy + 0.015;
    g.add(hab);
    return g;
  }
  if (role === 'guard') {
    const geo = new THREE.CylinderGeometry(1, 1, hy * 2, 40);
    geo.scale(0.034, 1, 0.042);
    return new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x2c2a28, metalness: 0.7, roughness: 0.4 }));
  }
  const g = new THREE.Group();
  const geo = new THREE.CylinderGeometry(1, 1, hy * 2, 24, 1, true);
  geo.scale(hx * 1.05, 1, hz * 1.05);
  g.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ map: gripTexture(), roughness: 0.9 })));
  const capGeo = new THREE.CylinderGeometry(1, 1, 0.022, 24);
  capGeo.scale(hx * 1.15, 1, hz * 1.15);
  const metal = new THREE.MeshStandardMaterial({ color: 0x2c2a28, metalness: 0.7, roughness: 0.4 });
  const pommel = new THREE.Mesh(capGeo, metal);
  pommel.position.y = -hy - 0.008;
  g.add(pommel);
  const collar = new THREE.Mesh(capGeo, metal);
  collar.position.y = hy - 0.006;
  g.add(collar);
  return g;
}
