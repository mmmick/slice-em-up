import { dcos, dsin } from './dmath';
// Tiny allocation-light vector / quaternion helpers on plain objects.
// Only + - * / and sqrt are used, so results are cross-platform deterministic.

export interface V3 {
  x: number;
  y: number;
  z: number;
}
export interface Q4 {
  x: number;
  y: number;
  z: number;
  w: number;
}

export const v3 = (x = 0, y = 0, z = 0): V3 => ({ x, y, z });
export const add = (a: V3, b: V3): V3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
export const sub = (a: V3, b: V3): V3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
export const scale = (a: V3, s: number): V3 => ({ x: a.x * s, y: a.y * s, z: a.z * s });
export const dot = (a: V3, b: V3): number => a.x * b.x + a.y * b.y + a.z * b.z;
export const cross = (a: V3, b: V3): V3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
export const len = (a: V3): number => Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
export const lerp = (a: V3, b: V3, t: number): V3 => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  z: a.z + (b.z - a.z) * t,
});

/** Normalize; returns `fallback` if the vector is (near) zero. */
export function norm(a: V3, fallback: V3 = { x: 0, y: 1, z: 0 }): V3 {
  const l = len(a);
  return l > 1e-9 ? scale(a, 1 / l) : { ...fallback };
}

/** Clamp vector length to `max`. */
export function clampLen(a: V3, max: number): V3 {
  const l = len(a);
  return l > max && l > 0 ? scale(a, max / l) : a;
}

export const qConj = (q: Q4): Q4 => ({ x: -q.x, y: -q.y, z: -q.z, w: q.w });
export function qMul(a: Q4, b: Q4): Q4 {
  return {
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
  };
}
export function qRotate(q: Q4, v: V3): V3 {
  // v' = v + 2w(q×v) + 2 q×(q×v)
  const qv = { x: q.x, y: q.y, z: q.z };
  const t = scale(cross(qv, v), 2);
  return add(add(v, scale(t, q.w)), cross(qv, t));
}

/**
 * Quaternion from an orthonormal basis (columns = local X, Y, Z axes in world).
 * Shepperd's method: only sqrt, no trig.
 */
export function qFromBasis(X: V3, Y: V3, Z: V3): Q4 {
  const m00 = X.x, m01 = Y.x, m02 = Z.x;
  const m10 = X.y, m11 = Y.y, m12 = Z.y;
  const m20 = X.z, m21 = Y.z, m22 = Z.z;
  const tr = m00 + m11 + m22;
  let q: Q4;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = { w: 0.25 * s, x: (m21 - m12) / s, y: (m02 - m20) / s, z: (m10 - m01) / s };
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = { w: (m21 - m12) / s, x: 0.25 * s, y: (m01 + m10) / s, z: (m02 + m20) / s };
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = { w: (m02 - m20) / s, x: (m01 + m10) / s, y: 0.25 * s, z: (m12 + m21) / s };
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = { w: (m10 - m01) / s, x: (m02 + m20) / s, y: (m12 + m21) / s, z: 0.25 * s };
  }
  const l = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  return { x: q.x / l, y: q.y / l, z: q.z / l, w: q.w / l };
}

/** Rotation of `angle` radians about a unit axis (deterministic trig). */
export function qAxisAngle(axis: V3, angle: number): Q4 {
  const s = dsin(angle / 2);
  return { x: axis.x * s, y: axis.y * s, z: axis.z * s, w: dcos(angle / 2) };
}

/** Orientation whose local +Y is `y` and local +X is as close as possible to `xHint`. */
export function qFromYX(y: V3, xHint: V3): Q4 {
  const Y = norm(y);
  let X = sub(xHint, scale(Y, dot(xHint, Y)));
  if (len(X) < 1e-6) {
    const alt = Math.abs(Y.x) < 0.9 ? v3(1, 0, 0) : v3(0, 0, 1);
    X = sub(alt, scale(Y, dot(alt, Y)));
  }
  X = norm(X);
  return qFromBasis(X, Y, cross(X, Y));
}
