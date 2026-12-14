import { MOUSE_FIXED, type InputFrame } from '../sim';
import { BTN } from '../sim/moves';

/**
 * Gathers keyboard + pointer-locked mouse into one serializable InputFrame per sim tick.
 *
 * Mouse: turns the body / camera by default. Hold LMB = mouse swings the sword.
 * Hold RMB = guard (mouse tilts / raises the guard). Mouse5 or F = stance power move.
 * Space jump, Shift sprint, C knee slide (while running), 1-4 stances, Q/E turn.
 */
const clampSens = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.max(0.2, Math.min(3, v)) : 1);

/** localStorage that never throws (blocked storage / sandboxed frames). */
export function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
export function writeStore(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

export class InputGatherer {
  private keys = new Set<string>();
  private aimX = 0;
  private aimY = 0;
  private lookX = 0;
  private lmb = false;
  private rmb = false;
  private m5 = false;
  stance = 1;
  locked = false;
  /** per-player mouse multiplier (client only, applied before quantisation, so it works online) */
  sensitivity = clampSens(Number(readStore('slice-em-up.sens') ?? '1'));

  setSensitivity(v: number): void {
    this.sensitivity = clampSens(v);
    writeStore('slice-em-up.sens', String(this.sensitivity));
  }

  /** one-shot hotkey handlers */
  onKey: (code: string) => void = () => {};
  onLockChange: (locked: boolean) => void = () => {};
  /** vertical mouse in look mode (camera pitch, client only), in px */
  onPitch: (dy: number) => void = () => {};

  constructor(private readonly target: HTMLElement) {
    window.addEventListener('keydown', (e) => {
      if (['Tab', 'F1', 'F2', 'F3', 'Space'].includes(e.code)) e.preventDefault();
      if (!e.repeat) {
        const d = /^Digit([1-4])$/.exec(e.code);
        if (d) this.stance = Number(d[1]);
        this.onKey(e.code);
      }
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.lmb = this.rmb = this.m5 = false;
    });

    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.target;
      if (!this.locked) this.lmb = this.rmb = this.m5 = false;
      this.onLockChange(this.locked);
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      const s = this.sensitivity;
      if (this.lmb || this.rmb) {
        this.aimX += e.movementX * s;
        this.aimY += e.movementY * s;
      } else {
        this.lookX += e.movementX * s;
        this.onPitch(e.movementY * s);
      }
    });
    const setButton = (button: number, down: boolean): void => {
      if (button === 0) this.lmb = down;
      else if (button === 2) this.rmb = down;
      else if (button === 4) this.m5 = down;
    };
    this.target.addEventListener('mousedown', (e) => {
      if (!this.locked) return; // the click that grabs the pointer shouldn't swing
      setButton(e.button, true);
      if (e.button >= 3) e.preventDefault();
    });
    window.addEventListener('mouseup', (e) => {
      setButton(e.button, false);
      if (e.button >= 3) e.preventDefault(); // side buttons = browser back/forward otherwise
    });
    window.addEventListener('auxclick', (e) => {
      if (e.button >= 3) e.preventDefault();
    });
    this.target.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  requestLock(): void {
    const p = this.target.requestPointerLock() as unknown;
    if (p instanceof Promise) p.catch(() => {});
  }

  releaseLock(): void {
    if (document.pointerLockElement) document.exitPointerLock();
  }

  /** What the mouse currently does (HUD). */
  get mouseMode(): string {
    return this.rmb ? 'guard' : this.lmb ? 'swing' : 'look';
  }

  private axis(neg: string, pos: string): number {
    return (this.keys.has(pos) ? 1 : 0) - (this.keys.has(neg) ? 1 : 0);
  }

  /** Consume accumulated input into one tick's frame. Sub-unit mouse remainder carries over. */
  takeFrame(): InputFrame {
    const q = (v: number): number => Math.round(v * MOUSE_FIXED);
    const ax = q(this.aimX), ay = q(this.aimY), lx = q(this.lookX);
    this.aimX -= ax / MOUSE_FIXED;
    this.aimY -= ay / MOUSE_FIXED;
    this.lookX -= lx / MOUSE_FIXED;
    const k = (c: string): boolean => this.keys.has(c);
    const btn =
      (this.lmb ? BTN.SWING : 0) |
      (this.rmb ? BTN.GUARD : 0) |
      (this.m5 || k('KeyF') ? BTN.POWER : 0) |
      (k('Space') ? BTN.JUMP : 0) |
      (k('KeyC') ? BTN.SLIDE : 0) |
      (k('ShiftLeft') || k('ShiftRight') ? BTN.SPRINT : 0);
    return {
      moveX: this.axis('KeyA', 'KeyD'),
      moveZ: this.axis('KeyS', 'KeyW'),
      turn: this.axis('KeyQ', 'KeyE'),
      aimDX: ax,
      aimDY: ay,
      lookDX: lx,
      btn,
      stance: this.stance,
    };
  }
}
