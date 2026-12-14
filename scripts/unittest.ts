// Fast checks for the pieces the headless/net tests don't cover directly.
// Usage: npm test   (exit 1 on any failure)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { coreMesh, pieceMesh, template } from '../src/client/templates';
import { Sim, initPhysics, MOUSE_FIXED, type InputFrame, type Tuning, type VisDesc } from '../src/sim/index';
import { powerPose, powerTicks } from '../src/sim/moves';
import { SKELETON } from '../src/sim/skeleton';
import { boxMesh, cylinderMesh, meshVolume, sliceConvexMesh, type MeshData } from '../src/sim/slicer';
import { Rng } from '../src/sim/rng';

const tuning = JSON.parse(readFileSync(fileURLToPath(new URL('../src/tuning.json', import.meta.url)), 'utf8')) as Tuning;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed++;
}

const rng = new Rng(7);
const randUnit = () => {
  const v = { x: rng.range(-1, 1), y: rng.range(-1, 1), z: rng.range(-1, 1) };
  const l = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / l, y: v.y / l, z: v.z / l };
};

// ---- slicer: both halves add up to the whole, for physics hulls and hi-res templates
function splitError(m: MeshData, spread: number): number {
  const whole = meshVolume(m);
  let worst = 0;
  for (let k = 0; k < 40; k++) {
    const n = randUnit();
    const p = { x: rng.range(-spread, spread), y: rng.range(-spread, spread), z: rng.range(-spread, spread) };
    const h = sliceConvexMesh(m, { point: p, normal: n });
    if (!h) continue;
    worst = Math.max(worst, Math.abs(meshVolume(h.front) + meshVolume(h.back) - whole) / whole);
  }
  return worst;
}
check('slicer: box halves conserve volume', splitError(boxMesh(0.3, 0.2, 0.1), 0.08) < 1e-4);
check('slicer: cylinder halves conserve volume', splitError(cylinderMesh(0.05, 0.3, 10), 0.03) < 1e-4);
{
  // recutting a piece keeps working
  let m: MeshData = boxMesh(0.25, 0.25, 0.25);
  let ok = true;
  for (let i = 0; i < 12; i++) {
    const h = sliceConvexMesh(m, { point: { x: 0, y: 0, z: 0 }, normal: randUnit() });
    if (h) m = meshVolume(h.front) > meshVolume(h.back) ? h.front : h.back;
    ok &&= meshVolume(m) > 0;
  }
  check('slicer: 12 successive recuts stay closed', ok, `vol ${meshVolume(m).toExponential(2)}`);
}
const descs: VisDesc[] = [
  ...SKELETON.map((b) => ({ t: 'bone' as const, bone: b.bone })),
  { t: 'bamboo', r: 0.045, hh: 0.3 },
  { t: 'box', hx: 0.25, hy: 0.25, hz: 0.25 },
  { t: 'mat', r: 0.07, hh: 0.225 },
];
for (const d of descs) {
  const err = splitError(template(d), 0.03);
  check(`template ${d.t === 'bone' ? d.bone : d.t}: slices conserve volume`, err < 0.01, `${(err * 100).toFixed(2)}%`);
}

// ---- bone cores: cut through = capped bone, grazing cut beside it = none on the far piece
{
  const vis = (n: { x: number; y: number; z: number }, x: number) => ({ desc: { t: 'bone' as const, bone: 'forearmL' as const }, cuts: [{ point: { x, y: 0.02, z: 0 }, normal: n }], off: { x: 0, y: 0, z: 0 } });
  const through = coreMesh(vis({ x: 0, y: 1, z: 0 }, 0));
  const far = coreMesh(vis({ x: 1, y: 0, z: 0 }, 0.03));
  check('bone core: shows in a cut through the limb, not in a graze', !!through && through.capStart < through.indices.length && far === null);
}

// ---- power moves: the strike target never jumps between ticks
for (const st of [1, 2, 3, 4] as const) {
  const n = powerTicks(st, tuning.moves.powerSpeed);
  let worst = 0, path = 0;
  let prev = powerPose(st, 'release', 0, tuning.moves.powerSpeed).hand;
  for (let i = 1; i <= n; i++) {
    const h = powerPose(st, 'release', i, tuning.moves.powerSpeed).hand;
    const step = Math.hypot(h.x - prev.x, h.y - prev.y, h.z - prev.z);
    worst = Math.max(worst, step);
    path += step;
    prev = h;
  }
  // eased strike: the fastest tick is ~1.5x the average one; a jump would be far more
  const ratio = worst / (path / n);
  check(`power move ${st}: no target jumps`, ratio < 2.2, `peak/avg step ${ratio.toFixed(2)}`);
}

await initPhysics();

// ---- sim scenario: swing through a bamboo grove, then check visuals, limits and events
const t2 = structuredClone(tuning);
t2.bots.count = 0;
const sim = new Sim(t2, { seed: 1, players: [0] });
const elbow = [0, 0];
let cutEvents = 0;
const hinge = (a: { x: number; y: number; z: number; w: number }, b: { x: number; y: number; z: number; w: number }): number => {
  // relative rotation conj(a)*b about local X (deg)
  const qx = a.w * b.x - a.x * b.w - a.y * b.z + a.z * b.y;
  const qw = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
  return (2 * Math.atan2(qw < 0 ? -qx : qx, Math.abs(qw)) * 180) / Math.PI;
};
for (let t = 0; t < 900; t++) {
  const f: InputFrame = { moveX: 0, moveZ: 0, turn: 0, aimDX: 0, aimDY: 0, lookDX: 0, btn: 1, stance: 0 };
  // steer toward the nearest standing bamboo (robust to gait / tuning changes), slash when close
  const me = sim.entities.find((e) => e.kind === 'body' && e.bone === 'pelvis' && e.slot === 0);
  const yaw = sim.players[0]!.yaw;
  let near: { dx: number; dz: number; d: number } | null = null;
  for (const e of sim.entities) {
    if (e.parts[0]?.role !== 'bamboo' || !me) continue;
    const dx = e.pos.x - me.pos.x, dz = e.pos.z - me.pos.z, d = Math.hypot(dx, dz);
    if (!near || d < near.d) near = { dx, dz, d };
  }
  if (near && t < 600) {
    const side = Math.sin(yaw) * near.dz - Math.cos(yaw) * near.dx; // >0: target to the right (turn +1 = right)
    const ahead = Math.sin(yaw) * near.dx + Math.cos(yaw) * near.dz;
    f.turn = ahead < 0 || Math.abs(side) > 0.25 * near.d ? (side > 0 ? 1 : -1) : 0;
    if (near.d > 1.15 && f.turn === 0) f.moveZ = 1;
    else if (near.d < 0.8) f.moveZ = -1;
  }
  if (t > 60) {
    const ph = Math.floor((t - 60) / 14) % 4;
    f.aimDX = [110, 0, -110, 0][ph]! * MOUSE_FIXED;
    f.aimDY = [25, 0, -25, 0][ph]! * MOUSE_FIXED;
    if (t > 600) {
      f.stance = 1 + (Math.floor(t / 80) % 4);
      f.btn = t % 80 < 30 ? 4 : 0; // power moves: wind up, release
    }
  }
  sim.step([f]);
  cutEvents += sim.drainEvents().filter((e) => e.t === 'cut').length;
  const by = new Map(sim.entities.filter((e) => e.kind === 'body' && e.attached).map((e) => [e.bone, e]));
  for (const side of ['L', 'R'] as const) {
    const u = by.get(`upperArm${side}`), fo = by.get(`forearm${side}`);
    if (u && fo) {
      const a = hinge(u.rot, fo.rot);
      elbow[0] = Math.min(elbow[0]!, a);
      elbow[1] = Math.max(elbow[1]!, a);
    }
  }
}
check('scenario: blade cuts bamboo', cutEvents > 0, `${cutEvents} cut events`);
check('scenario: elbows never bend far backwards', elbow[1]! < 45, `range ${elbow[0]!.toFixed(0)}..${elbow[1]!.toFixed(0)} deg`);
{
  // hi-res visual of every cut piece lines up with its collision hull
  let worst = 0, n = 0;
  for (const e of sim.entities) {
    const p = e.parts[0];
    if (!p?.vis || p.shape.type !== 'mesh' || p.vis.cuts.length === 0) continue;
    const vm = pieceMesh(p.vis);
    const bounds = (P: Float32Array, off = { x: 0, y: 0, z: 0 }) => {
      const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < P.length; i += 3) {
        const v = [P[i]! - off.x, P[i + 1]! - off.y, P[i + 2]! - off.z];
        for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k]!, v[k]!); hi[k] = Math.max(hi[k]!, v[k]!); }
      }
      return [...lo, ...hi];
    };
    const a = bounds(vm.positions, p.vis.off), b = bounds(p.shape.mesh.positions);
    worst = Math.max(worst, ...a.map((x, i) => Math.abs(x - b[i]!)));
    n++;
  }
  check('visual pieces match collision hulls', n > 0 && worst < 0.012, `${n} pieces, worst ${(worst * 1000).toFixed(1)} mm`);
}
// swing follower never exceeds its speed cap
{
  const t3 = structuredClone(tuning);
  t3.bots.count = 0;
  const s3 = new Sim(t3, { seed: 1, players: [0] });
  let worst = 0;
  let prev = { u: 0, v: 0 };
  for (let t = 0; t < 200; t++) {
    s3.step([{ moveX: 0, moveZ: 0, turn: 0, aimDX: (t % 40 < 3 ? 400 : t % 40 < 20 ? 0 : -60) * MOUSE_FIXED, aimDY: 0, lookDX: 0, btn: 1, stance: 0 }]);
    const p = s3.players[0]!;
    worst = Math.max(worst, Math.hypot(p.swU - prev.u, p.swV - prev.v) * 60);
    prev = { u: p.swU, v: p.swV };
  }
  check('swing point speed stays under aim.swingSpeed', worst <= t3.aim.swingSpeed + 1e-6, `${worst.toFixed(2)} / ${t3.aim.swingSpeed}`);
  s3.dispose();
}
sim.dispose();

console.log(failed ? `\n${failed} FAILED` : '\nall ok');
process.exit(failed ? 1 : 0);
