// GGPO-style rollback core. Pure logic: no DOM, no transport. Runs in Node for tests.
import { emptyInput, inputsEqual, MAX_PLAYERS, Sim, type InputFrame, type SimState } from '../sim';

export interface RollbackStats {
  rollbacks: number;
  resimulatedTicks: number;
  lastDepth: number;
  maxDepth: number;
}

/**
 * Holds the sim, per-tick inputs (actual + predicted) and saved states.
 *
 * - `states[t]` = state *before* simulating tick t.
 * - Inputs for ticks <= `confirmedTick` are final for every slot.
 * - When an actual input arrives for an already simulated tick and differs from what was
 *   used, the next `update()` restores `states[t]` and re-simulates up to the present.
 */
export class RollbackSession {
  sim: Sim;
  confirmedTick: number;
  readonly stats: RollbackStats = { rollbacks: 0, resimulatedTicks: 0, lastDepth: 0, maxDepth: 0 };

  private actual = new Map<number, (InputFrame | undefined)[]>();
  private used = new Map<number, InputFrame[]>();
  private states = new Map<number, SimState>();
  private rollbackFrom: number | null = null;
  /** set if a correction arrived for a tick whose state was already pruned (=> desync) */
  lostRollback = false;

  constructor(sim: Sim, confirmedTick = sim.tick - 1) {
    this.sim = sim;
    this.confirmedTick = confirmedTick;
  }

  get tick(): number {
    return this.sim.tick;
  }

  /** Replace the sim (resync). Keeps known inputs at or after the new tick. */
  reset(sim: Sim, confirmedTick = sim.tick - 1): void {
    if (sim !== this.sim) this.sim.dispose();
    this.sim = sim;
    this.confirmedTick = confirmedTick;
    this.states.clear();
    this.used.clear();
    for (const t of [...this.actual.keys()]) if (t < sim.tick) this.actual.delete(t);
    this.rollbackFrom = null;
    this.lostRollback = false;
  }

  hasInput(slot: number, t: number): boolean {
    return this.actual.get(t)?.[slot] !== undefined;
  }

  getInput(slot: number, t: number): InputFrame | undefined {
    return this.actual.get(t)?.[slot];
  }

  /** Record an actual (authoritative) input. Schedules a rollback if it contradicts a prediction. */
  setInput(slot: number, t: number, f: InputFrame): void {
    let row = this.actual.get(t);
    if (!row) {
      row = new Array<InputFrame | undefined>(MAX_PLAYERS);
      this.actual.set(t, row);
    }
    const prev = row[slot];
    if (prev && inputsEqual(prev, f)) return;
    row[slot] = f;
    if (t < this.sim.tick) {
      const u = this.used.get(t);
      if (!u || !this.states.has(t)) {
        this.lostRollback = true;
        return;
      }
      if (!inputsEqual(u[slot]!, f)) this.rollbackFrom = this.rollbackFrom === null ? t : Math.min(this.rollbackFrom, t);
    }
  }

  /** Prediction: repeat the slot's latest known input (commands stripped). */
  private predict(slot: number, t: number): InputFrame {
    for (let k = t - 1; k >= t - 120; k--) {
      const f = this.actual.get(k)?.[slot];
      if (f) return f.cmds ? { ...f, cmds: undefined } : f;
    }
    return emptyInput();
  }

  private inputsFor(t: number): InputFrame[] {
    const row = this.actual.get(t);
    const out: InputFrame[] = [];
    for (let s = 0; s < MAX_PLAYERS; s++) out.push(row?.[s] ?? this.predict(s, t));
    return out;
  }

  private stepOnce(): void {
    const t = this.sim.tick;
    this.states.set(t, this.sim.saveState());
    const inputs = this.inputsFor(t);
    this.used.set(t, inputs);
    this.sim.step(inputs);
  }

  /** Apply a pending rollback (if any) and re-simulate back up to the present tick. */
  processRollback(): void {
    if (this.rollbackFrom === null) return;
    const from = this.rollbackFrom;
    this.rollbackFrom = null;
    const st = this.states.get(from);
    if (!st) {
      this.lostRollback = true;
      return;
    }
    const target = this.sim.tick;
    this.sim.loadState(st);
    while (this.sim.tick < target) this.stepOnce();
    const depth = target - from;
    this.stats.rollbacks++;
    this.stats.resimulatedTicks += depth;
    this.stats.lastDepth = depth;
    if (depth > this.stats.maxDepth) this.stats.maxDepth = depth;
  }

  /** Simulate one new tick (after applying any pending rollback). */
  advance(): void {
    this.processRollback();
    this.stepOnce();
  }

  /** Final state at tick t (requires inputs < t confirmed and no pending rollback). */
  stateAt(t: number): SimState | undefined {
    if (t === this.sim.tick) return this.sim.saveState();
    return this.states.get(t);
  }

  /** Inputs known for ticks >= from (for late joiners / resync). */
  knownInputs(from: number): [number, number, InputFrame][] {
    const out: [number, number, InputFrame][] = [];
    const ticks = [...this.actual.keys()].filter((t) => t >= from).sort((a, b) => a - b);
    for (const t of ticks) {
      const row = this.actual.get(t)!;
      for (let s = 0; s < MAX_PLAYERS; s++) if (row[s]) out.push([t, s, row[s]!]);
    }
    return out;
  }

  /** Drop data that can no longer be rolled back to. */
  prune(): void {
    const keepStates = this.confirmedTick + 1;
    for (const t of this.states.keys()) if (t < keepStates) this.states.delete(t);
    for (const t of this.used.keys()) if (t < keepStates) this.used.delete(t);
    // keep a little input history for prediction
    for (const t of this.actual.keys()) if (t < keepStates - 150) this.actual.delete(t);
  }
}
