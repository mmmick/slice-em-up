// General convex-mesh plane slicer on plain arrays (no three.js).
// Deterministic: only + - * / and sqrt, stable iteration order, no Math.atan2.

import { dcos, dsin, TAU } from './dmath';
import { cross, dot, norm, sub, v3, type V3 } from './vec';

/** Triangle mesh in body-local space. Triangles at index >= capStart are cut faces. */
export interface MeshData {
  positions: Float32Array;
  indices: Uint32Array;
  /** index into `indices` where cut-face triangles start (multiple of 3) */
  capStart: number;
}

export interface Plane {
  point: V3;
  /** unit normal */
  normal: V3;
}

const vtx = (p: Float32Array, i: number): V3 => ({ x: p[i * 3]!, y: p[i * 3 + 1]!, z: p[i * 3 + 2]! });

/** Signed volume of a closed mesh (divergence theorem). */
export function meshVolume(m: MeshData): number {
  let vol = 0;
  const p = m.positions, ix = m.indices;
  for (let t = 0; t < ix.length; t += 3) {
    const a = vtx(p, ix[t]!), b = vtx(p, ix[t + 1]!), c = vtx(p, ix[t + 2]!);
    vol += dot(a, cross(b, c));
  }
  return vol / 6;
}

/** Average of the vertices (good enough as a body origin for convex pieces). */
export function meshCentroid(m: MeshData): V3 {
  const p = m.positions;
  const n = p.length / 3;
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < n; i++) {
    x += p[i * 3]!;
    y += p[i * 3 + 1]!;
    z += p[i * 3 + 2]!;
  }
  return n > 0 ? v3(x / n, y / n, z / n) : v3();
}

/** Returns a copy of the mesh translated by -offset. */
export function translateMesh(m: MeshData, offset: V3): MeshData {
  const src = m.positions;
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 3) {
    out[i] = src[i]! - offset.x;
    out[i + 1] = src[i + 1]! - offset.y;
    out[i + 2] = src[i + 2]! - offset.z;
  }
  return { positions: out, indices: m.indices, capStart: m.capStart };
}

/**
 * Ensure every triangle of a convex mesh faces away from the centroid (in place).
 * Makes generated and sliced meshes robust to winding mistakes.
 */
export function fixConvexWinding(m: MeshData): void {
  const c = meshCentroid(m);
  const p = m.positions, ix = m.indices;
  for (let t = 0; t < ix.length; t += 3) {
    const a = vtx(p, ix[t]!), b = vtx(p, ix[t + 1]!), cc = vtx(p, ix[t + 2]!);
    const n = cross(sub(b, a), sub(cc, a));
    const center = v3((a.x + b.x + cc.x) / 3 - c.x, (a.y + b.y + cc.y) / 3 - c.y, (a.z + b.z + cc.z) / 3 - c.z);
    if (dot(n, center) < 0) {
      const tmp = ix[t + 1]!;
      ix[t + 1] = ix[t + 2]!;
      ix[t + 2] = tmp;
    }
  }
}

/** Closed cylinder along Y, centred on the origin. */
export function cylinderMesh(radius: number, halfHeight: number, sides: number): MeshData {
  const pos: number[] = [];
  for (let ring = 0; ring < 2; ring++) {
    const y = ring === 0 ? -halfHeight : halfHeight;
    for (let i = 0; i < sides; i++) {
      const a = (TAU * i) / sides;
      pos.push(dcos(a) * radius, y, dsin(a) * radius);
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    idx.push(i, j, sides + i, j, sides + j, sides + i);
  }
  for (let i = 1; i < sides - 1; i++) {
    idx.push(0, i + 1, i); // bottom
    idx.push(sides, sides + i, sides + i + 1); // top
  }
  const m: MeshData = { positions: new Float32Array(pos), indices: new Uint32Array(idx), capStart: idx.length };
  fixConvexWinding(m);
  return m;
}

/** Axis-aligned box centred on the origin. */
export function boxMesh(hx: number, hy: number, hz: number): MeshData {
  const pos: number[] = [];
  for (let i = 0; i < 8; i++) pos.push(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hz : -hz);
  // faces as quads (corner bit patterns)
  const quads = [
    [0, 2, 6, 4], [1, 5, 7, 3], // -x, +x
    [0, 4, 5, 1], [2, 3, 7, 6], // -y, +y
    [0, 1, 3, 2], [4, 6, 7, 5], // -z, +z
  ];
  const idx: number[] = [];
  for (const q of quads) idx.push(q[0]!, q[1]!, q[2]!, q[0]!, q[2]!, q[3]!);
  const m: MeshData = { positions: new Float32Array(pos), indices: new Uint32Array(idx), capStart: idx.length };
  fixConvexWinding(m);
  return m;
}

/** Diamond pseudo-angle in [0,4): monotonic in the true angle, arithmetic only. */
function pseudoAngle(x: number, y: number): number {
  if (y >= 0) return x >= 0 ? y / (x + y) : 1 - x / (-x + y);
  return x < 0 ? 2 - y / (-x - y) : 3 + x / (x - y);
}

class MeshBuilder {
  pos: number[] = [];
  outer: number[] = [];
  cap: number[] = [];
  private map = new Map<string, number>();
  vertex(key: string, p: V3): number {
    let i = this.map.get(key);
    if (i === undefined) {
      i = this.pos.length / 3;
      this.pos.push(p.x, p.y, p.z);
      this.map.set(key, i);
    }
    return i;
  }
  build(): MeshData {
    const m: MeshData = {
      positions: new Float32Array(this.pos),
      indices: new Uint32Array([...this.outer, ...this.cap]),
      capStart: this.outer.length,
    };
    fixConvexWinding(m);
    return m;
  }
}

/**
 * Split a convex mesh by a plane. Returns null if the plane misses the mesh.
 * `front` is the part on the +normal side. Both halves get a capped cut face.
 */
export function sliceConvexMesh(m: MeshData, plane: Plane, eps = 1e-5): { front: MeshData; back: MeshData } | null {
  const p = m.positions, ix = m.indices;
  const n = norm(plane.normal);
  const nv = p.length / 3;
  const d = new Float64Array(nv);
  const s = new Int8Array(nv);
  let anyPos = false, anyNeg = false;
  for (let i = 0; i < nv; i++) {
    const di = dot(sub(vtx(p, i), plane.point), n);
    d[i] = di;
    s[i] = di > eps ? 1 : di < -eps ? -1 : 0;
    if (s[i] === 1) anyPos = true;
    if (s[i] === -1) anyNeg = true;
  }
  if (!anyPos || !anyNeg) return null;

  const front = new MeshBuilder();
  const back = new MeshBuilder();
  const capPts = new Map<string, V3>();

  const edgePoint = (i: number, j: number): { key: string; p: V3 } => {
    // compute with the lower index first so both triangles sharing the edge get bit-identical points
    const a = i < j ? i : j, b = i < j ? j : i;
    const key = `e${a}_${b}`;
    const pa = vtx(p, a), pb = vtx(p, b);
    const t = d[a]! / (d[a]! - d[b]!);
    const q = v3(pa.x + (pb.x - pa.x) * t, pa.y + (pb.y - pa.y) * t, pa.z + (pb.z - pa.z) * t);
    capPts.set(key, q);
    return { key, p: q };
  };

  for (let t = 0; t < ix.length; t += 3) {
    const isCap = t >= m.capStart;
    const tri = [ix[t]!, ix[t + 1]!, ix[t + 2]!];
    const fPoly: { key: string; p: V3 }[] = [];
    const bPoly: { key: string; p: V3 }[] = [];
    for (let k = 0; k < 3; k++) {
      const i = tri[k]!, j = tri[(k + 1) % 3]!;
      const si = s[i]!, sj = s[j]!;
      const vi = { key: `v${i}`, p: vtx(p, i) };
      if (si >= 0) fPoly.push(vi);
      if (si <= 0) bPoly.push(vi);
      if (si === 0) capPts.set(vi.key, vi.p);
      if (si * sj === -1) {
        const e = edgePoint(i, j);
        fPoly.push(e);
        bPoly.push(e);
      }
    }
    for (const [poly, b] of [[fPoly, front], [bPoly, back]] as const) {
      if (poly.length < 3) continue;
      const list = isCap ? b.cap : b.outer;
      const first = b.vertex(poly[0]!.key, poly[0]!.p);
      for (let k = 1; k + 1 < poly.length; k++) {
        list.push(first, b.vertex(poly[k]!.key, poly[k]!.p), b.vertex(poly[k + 1]!.key, poly[k + 1]!.p));
      }
    }
  }

  // ---- cap polygon: sort intersection points around their centroid in the plane
  const keys = [...capPts.keys()].sort();
  if (keys.length < 3) return null;
  let cx = 0, cy = 0, cz = 0;
  for (const k of keys) {
    const q = capPts.get(k)!;
    cx += q.x; cy += q.y; cz += q.z;
  }
  const c = v3(cx / keys.length, cy / keys.length, cz / keys.length);
  const helper = Math.abs(n.x) < 0.9 ? v3(1, 0, 0) : v3(0, 1, 0);
  const u = norm(cross(helper, n));
  const w = cross(n, u);
  const sorted = keys
    .map((k) => {
      const q = sub(capPts.get(k)!, c);
      return { k, a: pseudoAngle(dot(q, u), dot(q, w)) };
    })
    .sort((A, B) => A.a - B.a || (A.k < B.k ? -1 : 1));
  // drop near-duplicate neighbours (vertices that lie almost exactly on the plane)
  const ring: string[] = [];
  for (const e of sorted) {
    const prev = ring[ring.length - 1];
    if (prev !== undefined) {
      const dd = sub(capPts.get(prev)!, capPts.get(e.k)!);
      if (dot(dd, dd) < 1e-12) continue;
    }
    ring.push(e.k);
  }
  // drop collinear points (triangle diagonals crossing the plane add points on cap edges)
  for (let changed = true; changed && ring.length > 3; ) {
    changed = false;
    for (let k = 0; k < ring.length && ring.length > 3; k++) {
      const a = capPts.get(ring[(k + ring.length - 1) % ring.length]!)!;
      const b = capPts.get(ring[k]!)!;
      const cc = capPts.get(ring[(k + 1) % ring.length]!)!;
      const cr = cross(sub(b, a), sub(cc, b));
      const e1 = sub(b, a), e2 = sub(cc, b);
      if (dot(cr, cr) <= 1e-12 * dot(e1, e1) * dot(e2, e2)) {
        ring.splice(k, 1);
        changed = true;
        k--;
      }
    }
  }
  if (ring.length < 3) return null;
  for (const [b] of [[front], [back]] as const) {
    const i0 = b.vertex(ring[0]!, capPts.get(ring[0]!)!);
    for (let k = 1; k + 1 < ring.length; k++) {
      const i1 = b.vertex(ring[k]!, capPts.get(ring[k]!)!);
      const i2 = b.vertex(ring[k + 1]!, capPts.get(ring[k + 1]!)!);
      b.cap.push(i0, i1, i2); // winding fixed by fixConvexWinding in build()
    }
  }
  return { front: front.build(), back: back.build() };
}
