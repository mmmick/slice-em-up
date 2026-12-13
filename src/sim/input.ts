/**
 * One tick of player input. Plain, serializable, integer-only so it can be sent
 * over the network later and replayed bit-exactly.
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
}

/** Mouse deltas are quantized to 1/16 px fixed point. */
export const MOUSE_FIXED = 16;

export const emptyInput = (): InputFrame => ({ moveX: 0, moveZ: 0, turn: 0, aimDX: 0, aimDY: 0, lookDX: 0 });

const clampAxis = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0;
  return n < -1 ? -1 : n > 1 ? 1 : n;
};
const clampDelta = (v: unknown): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0;
  const LIM = 4000 * MOUSE_FIXED;
  return n < -LIM ? -LIM : n > LIM ? LIM : n;
};

/** Validate/normalize an input frame coming from anywhere (client, network, replay). */
export function sanitizeInput(i: Partial<InputFrame> | undefined): InputFrame {
  return {
    moveX: clampAxis(i?.moveX),
    moveZ: clampAxis(i?.moveZ),
    turn: clampAxis(i?.turn),
    aimDX: clampDelta(i?.aimDX),
    aimDY: clampDelta(i?.aimDY),
    lookDX: clampDelta(i?.lookDX),
  };
}
