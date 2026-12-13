// Runs the sim in Node with no browser, feeding scripted pseudo-random input.
// Usage: npm run headless -- [ticks=600] [seed=1]
// Prints the final state hash; running twice (or on another machine) must print the same hash.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Sim, initPhysics, MOUSE_FIXED, Rng, type InputFrame, type Tuning } from '../src/sim/index';

const ticks = Number(process.argv[2] ?? 600);
const seed = Number(process.argv[3] ?? 1);
const tuningPath = fileURLToPath(new URL('../src/tuning.json', import.meta.url));
const tuning = JSON.parse(readFileSync(tuningPath, 'utf8')) as Tuning;

await initPhysics();
const sim = new Sim(tuning, seed);
const inputRng = new Rng(seed ^ 0x9e3779b9);

const t0 = process.hrtime.bigint();
let maxTip = 0;
for (let i = 0; i < ticks; i++) {
  // change "intent" every 20 ticks, like a twitchy player
  const phase = Math.floor(i / 20);
  const r = new Rng(phase * 7919 + seed);
  const input: InputFrame = {
    moveX: Math.floor(r.next() * 3) - 1,
    moveZ: Math.floor(r.next() * 3) - 1,
    turn: 0,
    aimDX: Math.round((inputRng.next() - 0.5) * 60 * MOUSE_FIXED),
    aimDY: Math.round((inputRng.next() - 0.5) * 60 * MOUSE_FIXED),
    lookDX: 0,
  };
  sim.step(input);
  if (sim.debug.tipSpeed > maxTip) maxTip = sim.debug.tipSpeed;
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;

const sword = sim.entities.find((e) => e.kind === 'sword')!;
console.log(`ticks=${sim.tick} seed=${seed} entities=${sim.entities.length} time=${ms.toFixed(1)}ms (${(ms / ticks).toFixed(3)}ms/tick)`);
console.log(`sword pos=(${sword.pos.x.toFixed(3)}, ${sword.pos.y.toFixed(3)}, ${sword.pos.z.toFixed(3)}) maxTipSpeed=${maxTip.toFixed(2)} m/s`);
console.log(`hash=${sim.stateHash()}`);
sim.dispose();
