// Runs the sim in Node with no browser, feeding scripted input (walk to a bamboo grove, slash).
// Usage: npm run headless -- [ticks=600] [seed=1]
// Prints the final state hash; running twice (or on another machine) must print the same hash.
// Also verifies that save/load and serialize/deserialize reproduce the exact same future.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Sim, initPhysics, MOUSE_FIXED, type InputFrame, type Tuning } from '../src/sim/index';

const ticks = Number(process.argv[2] ?? 600);
const seed = Number(process.argv[3] ?? 1);
const tuningPath = fileURLToPath(new URL('../src/tuning.json', import.meta.url));
const tuning = JSON.parse(readFileSync(tuningPath, 'utf8')) as Tuning;

/** Input for tick t: turn left 90 degrees, walk toward the grove, then slash back and forth. */
function scripted(t: number): InputFrame {
  const f: InputFrame = { moveX: 0, moveZ: 0, turn: 0, aimDX: 0, aimDY: 0, lookDX: 0, btn: 1, stance: 0 };
  if (t < 36) f.turn = -1;
  else if (t < 76) f.moveZ = 1;
  else {
    const phase = Math.floor((t - 76) / 14) % 4;
    f.aimDX = [70, 0, -70, 0][phase]! * MOUSE_FIXED;
    f.aimDY = [8, 0, -8, 0][phase]! * MOUSE_FIXED;
    if (t % 120 < 10) f.moveZ = 1;
  }
  return f;
}

await initPhysics();
const sim = new Sim(tuning, { seed, players: [0] });
const startEntities = sim.entities.length;
const mid = Math.floor(ticks / 2);

const t0 = process.hrtime.bigint();
let maxTip = 0;
let midState = sim.saveState();
for (let i = 0; i < ticks; i++) {
  if (sim.tick === mid) midState = sim.saveState();
  sim.step([scripted(sim.tick)]);
  if (sim.debug[0]!.tipSpeed > maxTip) maxTip = sim.debug[0]!.tipSpeed;
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
const hashA = sim.stateHash();

// replay the second half from the saved state
sim.loadState(midState);
while (sim.tick < ticks) sim.step([scripted(sim.tick)]);
const hashB = sim.stateHash();

// and from a network round-trip of the same state
const sim2 = Sim.fromState(tuning, Sim.deserializeState(Sim.serializeState(midState)));
while (sim2.tick < ticks) sim2.step([scripted(sim2.tick)]);
const hashC = sim2.stateHash();

const p0 = sim.players[0]!;
console.log(`ticks=${sim.tick} seed=${seed} time=${ms.toFixed(1)}ms (${(ms / ticks).toFixed(3)}ms/tick)`);
console.log(`entities ${startEntities} -> ${sim.entities.length} (cut pieces), maxTipSpeed=${maxTip.toFixed(1)} m/s, kills=${p0.kills}`);
console.log(`hash=${hashA} reload=${hashB} network=${hashC}`);
sim.dispose();
sim2.dispose();
if (hashA !== hashB || hashA !== hashC) {
  console.error('DETERMINISM FAILURE: state reload diverged');
  process.exit(1);
}
