// Headless netcode test: one host + several guests over a fake network with latency/jitter,
// different frame rates, late joins, a leave, and a spectator (room full).
// Passes if every guest's periodic state hash matches the host's (no desyncs).
// Usage: npm run nettest -- [seconds=20] [latencyMs=60] [jitterMs=25]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { initPhysics, MOUSE_FIXED, Rng, type InputFrame, type Tuning } from '../src/sim/index';
import { NetSession, type NetMsg, type StateMeta, type Transport, type TransportHandlers } from '../src/net/session';

const seconds = Number(process.argv[2] ?? 20);
const latency = Number(process.argv[3] ?? 60);
const jitter = Number(process.argv[4] ?? 25);
const tuning = JSON.parse(readFileSync(fileURLToPath(new URL('../src/tuning.json', import.meta.url)), 'utf8')) as Tuning;

// ---------------------------------------------------------------- fake network (reliable, ordered per link)
interface Packet { at: number; deliver: () => void }
let now = 0;
const queue: Packet[] = [];
const netRng = new Rng(99);
const linkClock = new Map<string, number>();
const transports = new Map<string, FakeTransport>();

function schedule(from: string, to: string, extra: number, deliver: () => void): void {
  const key = `${from}>${to}`;
  // reliable + ordered: never deliver before the previous packet on this link
  const at = Math.max(now + latency + netRng.range(0, jitter) + extra, linkClock.get(key) ?? 0);
  linkClock.set(key, at);
  queue.push({ at, deliver });
}

class FakeTransport implements Transport {
  h: TransportHandlers | null = null;
  sentBytes = 0;
  constructor(readonly id: string) {
    transports.set(id, this);
  }
  listen(h: TransportHandlers): void {
    this.h = h;
  }
  send(to: string, msg: NetMsg): void {
    const copy = JSON.parse(JSON.stringify(msg)) as NetMsg;
    this.sentBytes += JSON.stringify(msg).length;
    schedule(this.id, to, 0, () => transports.get(to)?.h?.message(this.id, copy));
  }
  sendState(to: string, meta: StateMeta, data: Uint8Array): void {
    const m = JSON.parse(JSON.stringify(meta)) as StateMeta;
    const d = data.slice();
    this.sentBytes += d.length;
    // big payloads travel on a separate channel and may arrive after later small messages
    schedule(`${this.id}#state`, to, 40, () => transports.get(to)?.h?.state(this.id, m, d));
  }
}

function connect(id: string): void {
  for (const other of transports.keys()) {
    if (other === id) continue;
    schedule(id, other, 0, () => transports.get(other)?.h?.peerJoin(id));
    schedule(other, id, 0, () => transports.get(id)?.h?.peerJoin(other));
  }
}
function disconnect(id: string): void {
  transports.delete(id);
  for (const other of transports.keys()) schedule(id, other, 0, () => transports.get(other)?.h?.peerLeave(id));
}

// ---------------------------------------------------------------- peers
interface Peer { id: string; s: NetSession; frameMs: number; next: number; rng: Rng; gone: boolean }
const peers: Peer[] = [];

function scriptedInput(rng: Rng, t: number): InputFrame {
  const phase = Math.floor(t / 15);
  const r = new Rng(phase * 7919 + rng.state);
  return {
    moveX: Math.floor(r.next() * 3) - 1,
    moveZ: Math.floor(r.next() * 3) - 1,
    turn: r.next() < 0.2 ? Math.floor(r.next() * 3) - 1 : 0,
    aimDX: Math.round((r.next() - 0.5) * 120 * MOUSE_FIXED),
    aimDY: Math.round((r.next() - 0.5) * 60 * MOUSE_FIXED),
    lookDX: 0,
    btn: 1 | (r.next() < 0.1 ? 2 : 0) | (r.next() < 0.1 ? 4 : 0) | (r.next() < 0.05 ? 8 : 0),
    stance: 1 + Math.floor(r.next() * 4),
  };
}

function addPeer(id: string, role: 'host' | 'guest', fps: number): Peer {
  const tr = new FakeTransport(id);
  const s = new NetSession(role, tuning, tr, { seed: 7 });
  const p: Peer = { id, s, frameMs: 1000 / fps, next: now, rng: new Rng(id.charCodeAt(0) * 31), gone: false };
  peers.push(p);
  connect(id);
  return p;
}

await initPhysics();
const events: [number, () => void][] = [
  [0, () => addPeer('host', 'host', 60)],
  [500, () => addPeer('alice', 'guest', 144)],
  [3000, () => addPeer('bob', 'guest', 60)],
  [6000, () => addPeer('carol', 'guest', 75)],
  [8000, () => addPeer('dave', 'guest', 60)], // room full -> spectator
  [12000, () => {
    const b = peers.find((p) => p.id === 'bob')!;
    b.gone = true;
    disconnect('bob');
  }],
  [14000, () => addPeer('erin', 'guest', 60)], // takes bob's slot
];

const endMs = seconds * 1000;
while (now < endMs) {
  // next thing to happen: a network packet, a peer frame, or a scripted event
  const nextPacket = queue.length ? Math.min(...queue.map((q) => q.at)) : Infinity;
  const nextFrame = Math.min(...peers.filter((p) => !p.gone).map((p) => p.next), Infinity);
  const nextEvent = events.length ? events[0]![0] : Infinity;
  now = Math.min(nextPacket, nextFrame, nextEvent, endMs);
  if (now === nextEvent) {
    events.shift()![1]();
    continue;
  }
  if (now === nextPacket) {
    const i = queue.findIndex((q) => q.at === now);
    queue.splice(i, 1)[0]!.deliver();
    continue;
  }
  for (const p of peers) {
    if (p.gone || p.next > now) continue;
    p.s.update(p.frameMs, now, () => scriptedInput(p.rng, p.s.rb?.tick ?? 0));
    p.next += p.frameMs;
  }
}

let fail = false;
const host = peers[0]!.s;
const hs = host.rb!;
console.log(`simulated ${seconds}s, latency ${latency}±${jitter}ms`);
for (const p of peers) {
  const st = p.s.stats();
  const rb = p.s.rb;
  console.log(
    `${p.id.padEnd(6)} ${st.role.padEnd(5)} slot=${st.slot} tick=${rb?.tick ?? '-'} confirmed=${rb?.confirmedTick ?? '-'} ` +
    `rollbacks=${rb?.stats.rollbacks ?? 0} maxDepth=${rb?.stats.maxDepth ?? 0} desyncs=${st.desyncs} ` +
    `status="${st.status}"${p.gone ? ' (left)' : ''}`,
  );
  if (st.desyncs > 0) fail = true;
}
const sim = hs.sim;
console.log('players:', sim.players.map((p) => `${p.slot}:${p.active ? 'on' : 'off'} k${p.kills}/d${p.deaths}`).join('  '),
  ' entities:', sim.entities.length);
console.log(`host hash checks matched: ${host.hashMatches}`);
if (host.hashMatches < Math.floor(seconds * 0.5)) {
  console.error('too few hash checks');
  fail = true;
}
const expectSlots = { alice: 1, bob: 2, carol: 3, dave: -1, erin: 2 } as Record<string, number>;
for (const p of peers.slice(1)) {
  if (p.s.localSlot !== expectSlots[p.id]) {
    console.error(`${p.id} expected slot ${expectSlots[p.id]} got ${p.s.localSlot}`);
    fail = true;
  }
}
if (fail) {
  console.error('NETTEST FAILED');
  process.exit(1);
}
console.log('NETTEST OK');
