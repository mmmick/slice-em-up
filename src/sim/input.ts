/**
 * One tick of one player's input. Plain, serializable, integer-only so it can be
 * sent over the network and replayed bit-exactly.
 */
export interface InputFrame {
  /** strafe: -1 left, 0, 1 right */
  moveX: number;
  /** forward: -1 back, 0, 1 forward */
  moveZ: number;
  /** keyboard turn: -1 left, 0, 1 right */
  turn: number;
  /** mouse delta that moves the sword target, in 1/MOUSE_FIXED px (ints) */
  aimDX: number;
  aimDY: number;
  /** mouse delta that turns the player (look mode), in 1/MOUSE_FIXED px (ints) */
  lookDX: number;
  /** held buttons, see BTN in moves.ts */
  btn: number;
  /** selected stance 1-4 (0 = keep current) */
  stance: number;
  /**
   * Session commands. Only honoured in slot 0 (the host / solo player), so that
   * joins and leaves happen at the same tick on every peer.
   */
  cmds?: SimCommand[];
}

export type SimCommand = { t: 'join'; slot: number } | { t: 'leave'; slot: number } | { t: 'resetBots' };

/** Mouse deltas are quantized to 1/16 px fixed point. */
export const MOUSE_FIXED = 16;
export const MAX_PLAYERS = 4;

export const emptyInput = (): InputFrame => ({ moveX: 0, moveZ: 0, turn: 0, aimDX: 0, aimDY: 0, lookDX: 0, btn: 0, stance: 0 });
const clampInt = (v: unknown, lo: number, hi: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0;
  return n < lo ? lo : n > hi ? hi : n;
};

const clampAxis = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0;
  return n < -1 ? -1 : n > 1 ? 1 : n;
};
const clampDelta = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0;
  const LIM = 4000 * MOUSE_FIXED;
  return n < -LIM ? -LIM : n > LIM ? LIM : n;
};

function sanitizeCmds(v: unknown): SimCommand[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const out: SimCommand[] = [];
  for (const c of v.slice(0, 8)) {
    if (!c || typeof c !== 'object') continue;
    const o = c as { t?: unknown; slot?: unknown };
    if (o.t === 'resetBots') {
      out.push({ t: 'resetBots' });
      continue;
    }
    const slot = typeof o.slot === 'number' && Number.isInteger(o.slot) ? o.slot : -1;
    if (slot < 0 || slot >= MAX_PLAYERS) continue;
    if (o.t === 'join' || o.t === 'leave') out.push({ t: o.t, slot });
  }
  return out.length ? out : undefined;
}

/** Validate/normalize an input frame coming from anywhere (client, network, replay). */
export function sanitizeInput(i: Partial<InputFrame> | undefined): InputFrame {
  const f: InputFrame = {
    moveX: clampAxis(i?.moveX),
    moveZ: clampAxis(i?.moveZ),
    turn: clampAxis(i?.turn),
    aimDX: clampDelta(i?.aimDX),
    aimDY: clampDelta(i?.aimDY),
    lookDX: clampDelta(i?.lookDX),
    btn: clampInt(i?.btn, 0, 63),
    stance: clampInt(i?.stance, 0, 4),
  };
  const cmds = sanitizeCmds(i?.cmds);
  if (cmds) f.cmds = cmds;
  return f;
}

export function inputsEqual(a: InputFrame, b: InputFrame): boolean {
  if (
    a.moveX !== b.moveX || a.moveZ !== b.moveZ || a.turn !== b.turn ||
    a.aimDX !== b.aimDX || a.aimDY !== b.aimDY || a.lookDX !== b.lookDX || a.btn !== b.btn || a.stance !== b.stance
  ) return false;
  const ca = a.cmds ?? [], cb = b.cmds ?? [];
  if (ca.length !== cb.length) return false;
  for (let i = 0; i < ca.length; i++) if (JSON.stringify(ca[i]) !== JSON.stringify(cb[i])) return false;
  return true;
}

type WireBase = [number, number, number, number, number, number, number, number];
/** Compact wire form: [moveX, moveZ, turn, aimDX, aimDY, lookDX, btn, stance, cmds?] */
export type WireInput = WireBase | [...WireBase, SimCommand[]];

export function encodeInput(f: InputFrame): WireInput {
  const base: WireBase = [f.moveX, f.moveZ, f.turn, f.aimDX, f.aimDY, f.lookDX, f.btn, f.stance];
  return f.cmds?.length ? [...base, f.cmds] : base;
}

export function decodeInput(w: unknown): InputFrame {
  if (!Array.isArray(w)) return emptyInput();
  return sanitizeInput({
    moveX: w[0], moveZ: w[1], turn: w[2], aimDX: w[3], aimDY: w[4], lookDX: w[5], btn: w[6], stance: w[7], cmds: w[8],
  } as Partial<InputFrame>);
}
