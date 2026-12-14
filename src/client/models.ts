// Hi-res render models. The sim collides with simple hulls; the client draws these instead.
// A sliced piece = its template clipped by the piece's cut history (VisRef), so the visual
// matches the physics cuts exactly without the sim ever knowing about render meshes.
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { VisDesc, VisRef } from '../sim';
import { BONE } from '../sim/skeleton';
import { coreMesh, pieceMesh } from './templates';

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
  if (desc.t === 'mat') {
    const straw = C(0xc9b170), dark = C(0x8f7a45), rope = C(0x5a4630);
    const hh = desc.hh;
    return (x, y, z, out) => {
      const band = Math.abs(((y + hh) / (2 * hh)) * 3 % 1 - 0.5) < 0.04;
      out.copy(band ? rope : straw).lerp(dark, 0.25 + 0.25 * Math.sin(x * 260 + z * 190 + y * 40));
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
      // plain gi, a touch darker toward the waist; skin at the neck (vertex colours can't do crisp collars)
      return (_x, y, _z, out) => {
        if (y > hl + 0.01) out.copy(SKIN);
        else out.copy(team).multiplyScalar(0.82 + 0.18 * Math.min(1, (y + hl) / (2 * hl)));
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

/** Bone core of a cut body piece (only its cut faces ever show), or null. Piece-local, flat shaded. */
export function coreGeometry(vis: VisRef): THREE.BufferGeometry | null {
  if (vis.cuts.length === 0) return null;
  const m = coreMesh(vis);
  if (!m) return null;
  const P = m.positions, I = m.indices;
  const pos = new Float32Array(I.length * 3);
  for (let i = 0; i < I.length; i++) {
    const v = I[i]! * 3;
    pos[i * 3] = P[v]! - vis.off.x;
    pos[i * 3 + 1] = P[v + 1]! - vis.off.y;
    pos[i * 3 + 2] = P[v + 2]! - vis.off.z;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  return geo;
}

/** Is a template-frame point kept by every cut of this piece? */
function keeps(vis: VisRef, x: number, y: number, z: number): boolean {
  return vis.cuts.every((c) => (x - c.point.x) * c.normal.x + (y - c.point.y) * c.normal.y + (z - c.point.z) * c.normal.z >= 0);
}

/** GPU resources reused by many objects: the renderer must never dispose these. */
export const SHARED = new WeakSet<object>();
const shared = <T extends object>(x: T): T => {
  SHARED.add(x);
  return x;
};

const EYE_GEO = shared(new THREE.SphereGeometry(0.011, 10, 8));
const EYE_MAT = shared(new THREE.MeshStandardMaterial({ color: 0x15110f, roughness: 0.3 }));
const BROW_GEO = shared(new THREE.BoxGeometry(0.026, 0.006, 0.008));

/** Face details for a head piece (eyes, brows) where the piece still has them. Piece-local. */
export function faceDetails(vis: VisRef): THREE.Object3D | null {
  if (vis.desc.t !== 'bone' || vis.desc.bone !== 'head') return null;
  const g = new THREE.Group();
  for (const side of [-1, 1]) {
    const x = side * 0.031, y = 0.012, z = 0.091;
    if (keeps(vis, x, y, z)) {
      const eye = new THREE.Mesh(EYE_GEO, EYE_MAT);
      eye.position.set(x - vis.off.x, y - vis.off.y, z - vis.off.z);
      eye.scale.set(1, 0.8, 0.5);
      g.add(eye);
    }
    if (keeps(vis, x, y + 0.022, z - 0.004)) {
      const brow = new THREE.Mesh(BROW_GEO, EYE_MAT);
      brow.position.set(x - vis.off.x, y + 0.022 - vis.off.y, z - 0.004 - vis.off.z);
      brow.rotation.z = side * -0.18;
      g.add(brow);
    }
  }
  return g.children.length ? g : null;
}

const LEAF_GEO = (() => {
  // lanceolate blade, base at the origin, pointing +Y, flat in XY
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.quadraticCurveTo(0.024, 0.06, 0.014, 0.15);
  s.quadraticCurveTo(0.006, 0.2, 0, 0.23);
  s.quadraticCurveTo(-0.006, 0.2, -0.014, 0.15);
  s.quadraticCurveTo(-0.024, 0.06, 0, 0);
  return new THREE.ShapeGeometry(s, 6);
})();
const LEAF_MAT = shared(new THREE.MeshStandardMaterial({ color: 0x5f8f34, roughness: 0.7, side: THREE.DoubleSide }));

/** Leaf sprays at the top of a bamboo stalk's top segment, if this piece still has its top. */
export function bambooLeaves(vis: VisRef, seed: number): THREE.Object3D | null {
  if (vis.desc.t !== 'bamboo') return null;
  const top = vis.desc.hh;
  if (!keeps(vis, 0, top - 0.01, 0)) return null;
  const g = new THREE.Group();
  let s = seed * 9301 + 49297;
  const rnd = (): number => ((s = (s * 9301 + 49297) % 233280) / 233280);
  // all leaves of this top merged into one geometry (one draw call instead of twenty)
  const parts: THREE.BufferGeometry[] = [];
  const branch = new THREE.Object3D(), fan = new THREE.Object3D(), leaf = new THREE.Object3D();
  branch.add(fan);
  fan.add(leaf);
  for (let k = 0; k < 4; k++) {
    // a short branch, then a drooping fan of leaves at its end
    branch.position.set(0, top - 0.02 - k * 0.06, 0);
    branch.rotation.set(0, (k * 2.4 + rnd()) % (Math.PI * 2), 0);
    fan.position.set(0.06 + rnd() * 0.05, 0.04, 0);
    for (let i = 0; i < 5; i++) {
      // tip out and down: yaw around the branch end, pitch past horizontal
      leaf.rotation.set(1.75 + rnd() * 0.6, -0.9 + (i / 4) * 1.8 + (rnd() - 0.5) * 0.3, 0, 'YXZ');
      leaf.scale.setScalar(0.8 + rnd() * 0.5);
      branch.updateMatrixWorld(true);
      parts.push(LEAF_GEO.clone().applyMatrix4(leaf.matrixWorld));
    }
  }
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  const mesh = new THREE.Mesh(merged, LEAF_MAT);
  mesh.castShadow = true;
  mesh.position.set(-vis.off.x, -vis.off.y, -vis.off.z);
  g.add(mesh);
  return g;
}

const SAYA_MAT = shared(new THREE.MeshStandardMaterial({ color: 0x17110e, roughness: 0.35, metalness: 0.1 }));
/** Empty scabbard hanging at the left hip of an (uncut) pelvis. */
export function scabbard(vis: VisRef): THREE.Object3D | null {
  if (vis.desc.t !== 'bone' || vis.desc.bone !== 'pelvis' || !keeps(vis, 0.15, 0.03, 0)) return null;
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.85, 0.045), SAYA_MAT);
  body.position.set(0, -0.32, 0);
  const tip = new THREE.Mesh(new THREE.BoxGeometry(0.034, 0.04, 0.049), new THREE.MeshStandardMaterial({ color: 0xb8963c, metalness: 0.7, roughness: 0.35 }));
  tip.position.set(0, -0.74, 0);
  g.add(body, tip);
  // through the obi at the left hip, tilted back and down
  g.position.set(0.16 - vis.off.x, 0.04 - vis.off.y, 0.02 - vis.off.z);
  g.rotation.set(-1.15, 0, 0.12);
  g.traverse((o) => (o.castShadow = true));
  return g;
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
  wrapTex = shared(new THREE.CanvasTexture(cv));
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
    blade.name = 'blade';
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
