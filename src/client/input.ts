import { MOUSE_FIXED, type InputFrame } from '../sim';

/**
 * Gathers keyboard + pointer-locked mouse into one serializable InputFrame per sim tick.
 * Mouse: moves the sword target. Hold right mouse button to turn the player with the mouse instead.
 */
export class InputGatherer {
  private keys = new Set<string>();
  private aimX = 0;
  private aimY = 0;
  private lookX = 0;
  private rmb = false;
  locked = false;

  /** one-shot hotkey handlers */
  onKey: (code: string) => void = () => {};
  onLockChange: (locked: boolean) => void = () => {};

  constructor(private readonly target: HTMLElement) {
    window.addEventListener('keydown', (e) => {
      if (['Tab', 'F1', 'F2', 'Space'].includes(e.code)) e.preventDefault();
      if (!e.repeat) this.onKey(e.code);
      this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => {
      this.keys.clear();
      this.rmb = false;
    });

    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === this.target;
      if (!this.locked) this.rmb = false;
      this.onLockChange(this.locked);
    });
    document.addEventListener('mousemove', (e) => {
      if (!this.locked) return;
      if (this.rmb) this.lookX += e.movementX;
      else {
        this.aimX += e.movementX;
        this.aimY += e.movementY;
      }
    });
    this.target.addEventListener('mousedown', (e) => {
      if (e.button === 2) this.rmb = true;
    });
    window.addEventListener('mouseup', (e) => {
      if (e.button === 2) this.rmb = false;
    });
    this.target.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  requestLock(): void {
    const p = this.target.requestPointerLock() as unknown;
    // newer browsers return a promise that rejects if called too soon after an exit
    if (p instanceof Promise) p.catch(() => {});
  }

  releaseLock(): void {
    if (document.pointerLockElement) document.exitPointerLock();
  }

  get lookMode(): boolean {
    return this.rmb;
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
    return {
      moveX: this.axis('KeyA', 'KeyD'),
      moveZ: this.axis('KeyS', 'KeyW'),
      turn: this.axis('KeyQ', 'KeyE'),
      aimDX: ax,
      aimDY: ay,
      lookDX: lx,
    };
  }
}
