// Stances, power moves and button bits. Pure data + deterministic math.
// Poses are in PLAYER-LOCAL space: x = right, y = up (relative to the pelvis), z = forward.
import { dcos, dsin } from './dmath';
import type { Tuning } from './tuning';
import { add, lerp, norm, scale, sub, v3, type V3 } from './vec';

/** InputFrame.btn bits */
export const BTN = {
  SWING: 1, // LMB held: mouse moves the sword
  GUARD: 2, // RMB: guard / parry
  POWER: 4, // Mouse5 / F: stance power move (hold = wind up, release = strike)
  JUMP: 8,
  SLIDE: 16,
  SPRINT: 32,
} as const;
export const BTN_MASK = 63;

export const STANCE_NAMES = ['', 'Chudan', 'Jodan', 'Gedan', 'Waki'] as const;
export const POWER_NAMES = ['', 'thrust', 'overhead chop', 'rising slash', 'horizontal sweep'] as const;

export interface LocalPose {
  hand: V3;
  axis: V3;
  /** forced edge direction (player-local), or null = edge follows the hand's motion */
  edge: V3 | null;
}

interface Key {
  hand: V3;
  axis: V3;
}
interface PowerMove {
  ticks: number;
  keys: [Key, Key, Key];
  edge: V3 | null;
}

const k = (hx: number, hy: number, hz: number, ax: number, ay: number, az: number): Key => ({ hand: v3(hx, hy, hz), axis: v3(ax, ay, az) });

/** Power move per stance: key 0 = wind-up pose, 1 = mid swing, 2 = follow-through. */
export const POWER: Record<1 | 2 | 3 | 4, PowerMove> = {
  1: { ticks: 6, edge: v3(0, -1, 0), keys: [k(0.02, 0.27, 0.02, 0, 0.08, 1), k(0.01, 0.29, 0.5, 0, 0.05, 1), k(0, 0.3, 0.9, 0, 0.03, 1)] },
  2: { ticks: 12, edge: null, keys: [k(0.02, 0.78, -0.02, 0, 0.55, -1), k(0.01, 0.55, 0.35, 0, 1, 0.25), k(0, 0.02, 0.55, 0, -0.45, 1)] },
  3: { ticks: 11, edge: null, keys: [k(0.38, -0.22, 0.28, 0.6, -0.8, 0.35), k(0.05, 0.2, 0.55, 0, 0.2, 1), k(-0.32, 0.62, 0.42, -0.45, 0.9, 0.45)] },
  4: { ticks: 13, edge: null, keys: [k(0.58, 0.18, 0.02, 1, 0.1, -0.35), k(0.02, 0.2, 0.62, 0, 0.1, 1), k(-0.58, 0.2, 0.3, -1, 0.1, 0.45)] },
};

export const isThrust = (stance: number): boolean => stance === 1;

const smooth = (t: number): number => t * t * (3 - 2 * t);

export function stanceOf(t: Tuning, stance: number): { hand: V3; blade: V3 } {
  const s = stance === 2 ? t.stance2 : stance === 3 ? t.stance3 : stance === 4 ? t.stance4 : t.stance1;
  return { hand: v3(s.handX, s.handY, s.handZ), blade: v3(s.bladeX, s.bladeY, s.bladeZ) };
}

/** Free swinging: stance base + aim disc offset; blade points away from the shoulders. */
export function swingPose(t: Tuning, stance: number, u: number, w: number): LocalPose {
  const a = t.aim;
  const st = stanceOf(t, stance);
  const hand = add(st.hand, v3(u * a.reachX, w * a.reachY, -a.arcDepth * (u * u + w * w)));
  const axis = norm(add(sub(hand, v3(0, a.shoulderY, 0)), st.blade), v3(0, 0, 1));
  return { hand, axis, edge: null };
}

/** RMB guard: sword upright in front of the body, tilted by `angle`, raised by `lift`. */
export function guardPose(t: Tuning, angle: number, lift: number): LocalPose {
  const m = t.moves;
  const sa = dsin(angle);
  const ca = dcos(angle);
  return {
    hand: v3(angle * 0.12, m.guardHeight + lift, m.guardDist),
    axis: norm(v3(sa, ca, 0.15)),
    edge: v3(0, 0, 1),
  };
}

/** Pose of a power move: wind-up (charge) or the strike at release tick `tick`. */
export function powerPose(stance: number, phase: 'charge' | 'release', tick: number, speed: number): LocalPose {
  const mv = POWER[(stance >= 1 && stance <= 4 ? stance : 1) as 1 | 2 | 3 | 4];
  if (phase === 'charge') return { hand: mv.keys[0].hand, axis: norm(mv.keys[0].axis), edge: mv.edge };
  const dur = Math.max(1, mv.ticks / Math.max(0.1, speed));
  const s = smooth(Math.min(1, tick / dur));
  // quadratic Bezier that passes through key 1 at s = 0.5: velocity stays continuous through the strike
  const [k0, k1, k2] = mv.keys;
  const bez = (a: V3, b: V3, c: V3): V3 => {
    const ctrl = sub(scale(b, 2), scale(add(a, c), 0.5));
    const u = 1 - s;
    return add(add(scale(a, u * u), scale(ctrl, 2 * s * u)), scale(c, s * s));
  };
  return { hand: bez(k0.hand, k1.hand, k2.hand), axis: norm(bez(k0.axis, k1.axis, k2.axis), v3(0, 0, 1)), edge: mv.edge };
}

export function powerTicks(stance: number, speed: number): number {
  const mv = POWER[(stance >= 1 && stance <= 4 ? stance : 1) as 1 | 2 | 3 | 4];
  return Math.ceil(mv.ticks / Math.max(0.1, speed));
}

/** Blend two poses (recovery after a strike). */
export function blendPose(a: LocalPose, b: LocalPose, f: number): LocalPose {
  return { hand: lerp(a.hand, b.hand, f), axis: norm(lerp(a.axis, b.axis, f), b.axis), edge: f < 0.5 ? a.edge : b.edge };
}
