// Hi-res render templates as plain MeshData (no three / DOM, so Node tests can use them).
// A sliced piece = its template clipped by the piece's cut history (VisRef).
import type { MeshData, VisDesc, VisRef } from '../sim';
import { BONE, type Bone } from '../sim/skeleton';
import { cylinderMesh, fixConvexWinding, sliceConvexMesh, translateMesh } from '../sim/slicer';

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

function matTemplate(r: number, hh: number): MeshData {
  // rolled straw: plain cylinder with dense rings for the rope bands
  const rings: Ring[] = [];
  for (let i = 0; i <= 24; i++) rings.push({ y: -hh + (2 * hh * i) / 24, rx: r, rz: r });
  return loft(rings, 30);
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
export function template(desc: VisDesc): MeshData {
  const key = JSON.stringify(desc);
  let m = templates.get(key);
  if (!m) {
    m = desc.t === 'bone' ? boneTemplate(desc.bone)
      : desc.t === 'bamboo' ? bambooTemplate(desc.r, desc.hh)
      : desc.t === 'mat' ? matTemplate(desc.r, desc.hh)
      : boxTemplate(desc.hx, desc.hy, desc.hz);
    templates.set(key, m);
  }
  return m;
}

/** Clip the template by the piece's cut history and move it into the piece frame. */
export function pieceMesh(vis: VisRef): MeshData {
  return clip(template(vis.desc), vis) ?? template(vis.desc);
}

/** Keep the +normal side of every cut; null if a plane leaves nothing. */
function clip(src: MeshData, vis: VisRef): MeshData | null {
  let m = src;
  for (const pl of vis.cuts) {
    const h = sliceConvexMesh(m, pl);
    if (h) {
      m = h.front;
      continue;
    }
    // the plane missed the shape: it is entirely on one side
    const p = m.positions;
    const d = (p[0]! - pl.point.x) * pl.normal.x + (p[1]! - pl.point.y) * pl.normal.y + (p[2]! - pl.point.z) * pl.normal.z;
    if (d < 0) return null;
  }
  return m;
}

const cores = new Map<string, MeshData | null>();
/** Bone inside a limb / spine inside the torso (template frame), or null for parts without one. */
function coreTemplate(desc: VisDesc): MeshData | null {
  if (desc.t !== 'bone') return null;
  let m = cores.get(desc.bone);
  if (m !== undefined) return m;
  const hl = BONE[desc.bone].halfLen;
  const r = desc.bone.startsWith('forearm') ? 0.011 : desc.bone.startsWith('upperArm') ? 0.013 : desc.bone.startsWith('thigh') || desc.bone.startsWith('shin') ? 0.017 : 0.015;
  m = desc.bone === 'torso' ? translateMesh(cylinderMesh(0.016, hl * 0.95, 12), { x: 0, y: 0, z: 0.06 })
    : desc.bone === 'head' || desc.bone === 'pelvis' ? null
    : cylinderMesh(r, hl * 0.95, 12);
  cores.set(desc.bone, m);
  return m;
}

/** The bone core of a sliced body piece (template frame), or null. */
export function coreMesh(vis: VisRef): MeshData | null {
  const c = coreTemplate(vis.desc);
  return c ? clip(c, vis) : null;
}
