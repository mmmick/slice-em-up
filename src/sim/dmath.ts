// Deterministic math helpers for the sim.
//
// JS transcendental functions (Math.sin/cos/atan2/pow/hypot/exp...) are
// "implementation-approximated" by the ECMAScript spec and can differ between
// engines/CPUs. Rapier's determinism guarantee only holds if everything we feed
// into it is computed with + - * / and sqrt (which IEEE-754 requires to be
// correctly rounded). So the sim uses these polynomial versions instead.

export const PI = 3.141592653589793;
export const TAU = 6.283185307179586;
const HALF_PI = 1.5707963267948966;

/** sin(x) via range reduction + odd Taylor polynomial (abs error < 1e-7). */
export function dsin(x: number): number {
  // reduce to [-PI, PI]
  const k = Math.round(x / TAU);
  let r = x - k * TAU;
  // fold to [-PI/2, PI/2]
  if (r > HALF_PI) r = PI - r;
  else if (r < -HALF_PI) r = -PI - r;
  const r2 = r * r;
  // Horner form of r - r^3/3! + r^5/5! - ... - r^11/11! + r^13/13!
  let p = 1 / 6227020800;
  p = -1 / 39916800 + r2 * p;
  p = 1 / 362880 + r2 * p;
  p = -1 / 5040 + r2 * p;
  p = 1 / 120 + r2 * p;
  p = -1 / 6 + r2 * p;
  p = 1 + r2 * p;
  return r * p;
}

export function dcos(x: number): number {
  return dsin(x + HALF_PI);
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}
