// Session = rollback core + star-topology netcode. Transport-agnostic and DOM-free.
//
// Topology: the room creator is the host and always plays slot 0. Guests send their inputs
// to the host; the host relays every input to every guest immediately (for prediction) and
// broadcasts "confirmed" input rows once all slots are known for a tick. Joins/leaves are
// commands inside the host's own input stream, so they happen on the same tick everywhere.
// Every HASH_EVERY ticks guests report a state hash; on mismatch the host re-sends its state.
import {
  decodeInput, DT, emptyInput, encodeInput, MAX_PLAYERS, Sim,
  type InputFrame, type SimCommand, type Tuning, type WireInput,
} from '../sim';
import { RollbackSession } from './rollback';

export const PROTOCOL = 10; // bump whenever the sim changes: old builds must not join
export const INPUT_DELAY = 2;
const HOST_MAX_ROLLBACK = 15;
const GUEST_MAX_ROLLBACK = 24;
const JOIN_MARGIN = 12;
const HASH_EVERY = 120;
const DT_MS = DT * 1000;
const MAX_TICKS_PER_UPDATE = 8;

export type NetMsg =
  | { k: 'hello'; v: number }
  | { k: 'ready' }
  | { k: 'slot'; slot: number; tick: number }
  | { k: 'full' }
  | { k: 'in'; s: number; f: [number, WireInput][] }
  | { k: 'cf'; t0: number; rows: WireInput[][] }
  | { k: 'hash'; t: number; h: string }
  | { k: 'ping'; id: number }
  | { k: 'pong'; id: number };

export interface StateMeta {
  k: 'state';
  reason: 'join' | 'resync';
  v: number;
  /** tick of the serialized state */
  tick: number;
  confirmed: number;
  hostTick: number;
  tuning: Tuning;
  inputs: [number, number, WireInput][];
}

/** What the session needs from a network layer (Trystero in the browser, fakes in tests). */
export interface Transport {
  send(to: string, msg: NetMsg): void;
  sendState(to: string, meta: StateMeta, data: Uint8Array): void;
  listen(h: TransportHandlers): void;
}
export interface TransportHandlers {
  message(from: string, msg: NetMsg): void;
  state(from: string, meta: StateMeta, data: Uint8Array): void;
  peerJoin(id: string): void;
  peerLeave(id: string): void;
}

export type Role = 'solo' | 'host' | 'guest';

interface HostPeer {
  id: string;
  slot: number;
  /** receives relayed inputs + confirmed rows */
  live: boolean;
  lastIn: number;
}

export interface SessionStats {
  role: Role;
  slot: number;
  status: string;
  peers: number;
  rttMs: number;
  confirmLag: number;
  rollbackDepth: number;
  desyncs: number;
  stalled: boolean;
}

export class NetSession {
  readonly role: Role;
  rb: RollbackSession | null = null;
  localSlot = -1;
  status = '';
  desyncs = 0;
  /** successful host-side hash comparisons (tests / HUD) */
  hashMatches = 0;
  ended = false;

  private tuning: Tuning;
  private acc = 0;
  private lastNow = 0;
  private stalled = false;
  private nextHashTick = HASH_EVERY;
  private hashes = new Map<number, string>();
  private readonly transport: Transport | null;

  // host state
  private peers = new Map<string, HostPeer>();
  private slotOwner: (string | null)[] = Array.from({ length: MAX_PLAYERS }, () => null);
  private slotFrom: number[] = Array.from({ length: MAX_PLAYERS }, () => 0);
  private lastFilled: number[] = Array.from({ length: MAX_PLAYERS }, () => -1);
  private pendingCmds: { tick: number; cmd: SimCommand }[] = [];
  private peerHashes = new Map<number, Map<string, string>>();
  private pendingStates = new Map<string, 'join' | 'resync'>();
  private rawQueue: [number, number, InputFrame][] = [];
  private cfQueue: { t: number; row: InputFrame[] }[] = [];

  // guest state
  private hostId: string | null = null;
  private joinTick = 0;
  private started = false;
  private sentReady = false;
  private buffered: NetMsg[] = [];
  private localHistory = new Map<number, InputFrame>();
  private ownQueue: [number, InputFrame][] = [];
  private hostRawTick = -1;
  private hostRawAt = 0;
  private stateHostTick = 0;
  private stateAt = 0;
  rttMs = 0;
  private lastPing = -1e9;

  constructor(role: Role, tuning: Tuning, transport: Transport | null, opts: { seed?: number } = {}) {
    this.role = role;
    this.tuning = tuning;
    this.transport = transport;
    if (role !== 'guest') {
      this.rb = new RollbackSession(new Sim(tuning, { seed: opts.seed ?? 1, players: [0], bots: true }));
      this.localSlot = 0;
      for (let t = 0; t < INPUT_DELAY; t++) this.rb.setInput(0, t, emptyInput());
      this.lastFilled[0] = Infinity; // slot 0 is always the host
      this.status = role === 'host' ? 'hosting' : 'solo';
    } else {
      this.status = 'connecting…';
    }
    transport?.listen({
      message: (from, msg) => this.onMessage(from, msg),
      state: (from, meta, data) => this.onState(from, meta, data),
      peerJoin: (id) => this.onPeerJoin(id),
      peerLeave: (id) => this.onPeerLeave(id),
    });
  }

  get sim(): Sim | null {
    return this.rb?.sim ?? null;
  }

  /** Run as many fixed ticks as wall time allows. Returns ticks advanced. */
  update(dtMs: number, now: number, getInput: () => InputFrame): number {
    this.lastNow = now;
    if (this.ended) return 0;
    if (this.role === 'guest') this.guestPing(now);
    const rb = this.rb;
    if (!rb) return 0;
    this.acc = Math.min(this.acc + Math.min(dtMs, 250) * this.timeScale(now), DT_MS * MAX_TICKS_PER_UPDATE);
    let n = 0;
    this.stalled = false;
    while (this.acc >= DT_MS && n < MAX_TICKS_PER_UPDATE) {
      const lag = rb.tick - rb.confirmedTick;
      if (lag > (this.role === 'guest' ? GUEST_MAX_ROLLBACK : HOST_MAX_ROLLBACK)) {
        this.stalled = true;
        this.acc = Math.min(this.acc, DT_MS);
        break;
      }
      const input = getInput();
      if (this.role === 'guest') this.guestAdvance(input);
      else this.hostAdvance(input);
      this.acc -= DT_MS;
      n++;
    }
    this.afterTicks(now);
    return n;
  }

  /** Guests speed up / slow down to stay in step with the host's clock. */
  private timeScale(now: number): number {
    if (this.role !== 'guest' || !this.rb) return 1;
    const est = this.hostRawTick >= 0
      ? this.hostRawTick - INPUT_DELAY + (now - this.hostRawAt) / DT_MS + this.rttMs / 2 / DT_MS
      : this.stateHostTick + (now - this.stateAt) / DT_MS + this.rttMs / 2 / DT_MS;
    const adv = this.rb.tick - est;
    if (adv < -8) return 3; // far behind (just joined): catch up fast
    return Math.min(1.25, Math.max(0.75, 1 - adv * 0.05));
  }

  // ------------------------------------------------------------ host

  private hostAdvance(local: InputFrame): void {
    const rb = this.rb!;
    const T = rb.tick + INPUT_DELAY;
    const due = this.pendingCmds.filter((c) => c.tick <= T);
    this.pendingCmds = this.pendingCmds.filter((c) => c.tick > T);
    const frame: InputFrame = due.length ? { ...local, cmds: due.map((c) => c.cmd) } : local;
    rb.setInput(0, T, frame);
    if (this.peers.size) this.rawQueue.push([0, T, frame]);
    this.fillOwnerless(T);
    rb.advance();
  }

  /** Slots nobody plays get empty inputs, decided by the host. */
  private fillOwnerless(T: number): void {
    const rb = this.rb!;
    for (let s = 1; s < MAX_PLAYERS; s++) {
      const limit = this.slotOwner[s] ? Math.min(T, this.slotFrom[s]! - 1) : T;
      for (let t = this.lastFilled[s]! + 1; t <= limit; t++) {
        rb.setInput(s, t, emptyInput());
        this.lastFilled[s] = t;
      }
    }
  }

  private hostConfirm(): void {
    const rb = this.rb!;
    for (;;) {
      const t = rb.confirmedTick + 1;
      const row: InputFrame[] = [];
      for (let s = 0; s < MAX_PLAYERS; s++) {
        const f = rb.getInput(s, t);
        if (!f) return;
        row.push(f);
      }
      rb.confirmedTick = t;
      if (this.peers.size) this.cfQueue.push({ t, row });
    }
  }

  private freeSlot(): number {
    // dummies' slots count as free: the join command evicts them
    for (let s = 1; s < MAX_PLAYERS; s++) {
      const p = this.sim?.players[s];
      if (!this.slotOwner[s] && !(p?.active && !p.bot)) return s;
    }
    return -1;
  }

  private sendStateTo(peerId: string, reason: 'join' | 'resync'): void {
    const rb = this.rb!;
    const S = Math.min(rb.confirmedTick + 1, rb.tick);
    const st = rb.stateAt(S);
    if (!st) return;
    const meta: StateMeta = {
      k: 'state', reason, v: PROTOCOL, tick: S, confirmed: rb.confirmedTick, hostTick: rb.tick,
      tuning: this.tuning,
      inputs: rb.knownInputs(S).map(([t, s, f]) => [t, s, encodeInput(f)]),
    };
    this.transport?.sendState(peerId, meta, Sim.serializeState(st));
    const p = this.peers.get(peerId);
    if (p) p.live = true;
  }

  // ------------------------------------------------------------ guest

  private guestAdvance(local: InputFrame): void {
    const rb = this.rb!;
    if (this.localSlot >= 0) {
      const T = rb.tick + INPUT_DELAY;
      if (T >= this.joinTick) {
        if (!this.started) {
          for (let t = this.joinTick; t < T; t++) this.addOwn(t, emptyInput());
          this.started = true;
        }
        this.addOwn(T, local);
      }
    }
    rb.advance();
  }

  private addOwn(t: number, f: InputFrame): void {
    this.rb!.setInput(this.localSlot, t, f);
    this.localHistory.set(t, f);
    this.ownQueue.push([t, f]);
  }

  private guestPing(now: number): void {
    if (this.hostId && now - this.lastPing > 1000) {
      this.lastPing = now;
      this.transport?.send(this.hostId, { k: 'ping', id: now });
    }
  }

  // ------------------------------------------------------------ per-update bookkeeping

  private afterTicks(now: number): void {
    const rb = this.rb;
    if (!rb) return;
    rb.processRollback();
    if (this.role !== 'guest') {
      this.hostConfirm();
      for (const [id, reason] of this.pendingStates) this.sendStateTo(id, reason);
      this.pendingStates.clear();
    } else if (!this.sentReady && this.hostId && this.timeScale(now) <= 1.25) {
      this.sentReady = true;
      this.transport?.send(this.hostId, { k: 'ready' });
      this.status = 'spectating';
    }
    this.checkHashes();
    if (rb.lostRollback) {
      // a correction arrived for a tick we can no longer rewind to: ask for a resync
      rb.lostRollback = false;
      this.desyncs++;
      if (this.role === 'guest' && this.hostId) this.transport?.send(this.hostId, { k: 'hash', t: -1, h: 'lost' });
    }
    this.flush();
    rb.prune();
  }

  private checkHashes(): void {
    const rb = this.rb!;
    while (this.nextHashTick - 1 <= rb.confirmedTick && this.nextHashTick <= rb.tick) {
      const c = this.nextHashTick;
      this.nextHashTick += HASH_EVERY;
      const st = rb.stateAt(c);
      if (!st) continue;
      const h = Sim.hashState(st);
      if (this.role === 'guest') {
        if (this.hostId) this.transport?.send(this.hostId, { k: 'hash', t: c, h });
      } else {
        this.hashes.set(c, h);
        const pend = this.peerHashes.get(c);
        if (pend) for (const [peer, ph] of pend) this.compareHash(peer, c, ph);
        this.peerHashes.delete(c);
        for (const k of this.hashes.keys()) if (k < c - HASH_EVERY * 10) this.hashes.delete(k);
      }
    }
  }

  private compareHash(peer: string, t: number, h: string): void {
    const mine = this.hashes.get(t);
    if (mine === undefined) {
      if (t < this.nextHashTick - HASH_EVERY * 10) return; // too old to check
      let m = this.peerHashes.get(t);
      if (!m) this.peerHashes.set(t, (m = new Map()));
      m.set(peer, h);
      return;
    }
    if (mine !== h) {
      this.desyncs++;
      this.pendingStates.set(peer, 'resync');
    } else {
      this.hashMatches++;
    }
  }

  private flush(): void {
    const tr = this.transport;
    if (!tr) return;
    if (this.role === 'guest') {
      if (this.hostId && this.ownQueue.length) {
        tr.send(this.hostId, { k: 'in', s: this.localSlot, f: this.ownQueue.map(([t, f]) => [t, encodeInput(f)]) });
      }
      this.ownQueue = [];
      return;
    }
    if (this.rawQueue.length || this.cfQueue.length) {
      const bySlot = new Map<number, [number, WireInput][]>();
      for (const [s, t, f] of this.rawQueue) {
        let l = bySlot.get(s);
        if (!l) bySlot.set(s, (l = []));
        l.push([t, encodeInput(f)]);
      }
      for (const p of this.peers.values()) {
        if (!p.live) continue;
        for (const [s, f] of bySlot) if (s !== p.slot) tr.send(p.id, { k: 'in', s, f });
        if (this.cfQueue.length) {
          tr.send(p.id, { k: 'cf', t0: this.cfQueue[0]!.t, rows: this.cfQueue.map((c) => c.row.map(encodeInput)) });
        }
      }
    }
    this.rawQueue = [];
    this.cfQueue = [];
  }

  // ------------------------------------------------------------ transport events

  private onPeerJoin(id: string): void {
    if (this.role === 'guest') this.transport?.send(id, { k: 'hello', v: PROTOCOL });
  }

  private onPeerLeave(id: string): void {
    if (this.role === 'guest') {
      if (id === this.hostId) {
        this.ended = true;
        this.status = 'host left the match';
      }
      return;
    }
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    this.pendingStates.delete(id);
    if (p.slot > 0 && this.slotOwner[p.slot] === id) {
      const s = p.slot;
      const L = Math.max(this.slotFrom[s]!, p.lastIn + 1);
      this.slotOwner[s] = null;
      this.lastFilled[s] = L - 1;
      this.pendingCmds.push({ tick: Math.max(L, this.rb!.tick + INPUT_DELAY + 1), cmd: { t: 'leave', slot: s } });
      this.pendingCmds.sort((a, b) => a.tick - b.tick);
    }
  }

  private onMessage(from: string, msg: NetMsg): void {
    if (!msg || typeof msg !== 'object') return;
    if (this.role === 'guest') this.guestMessage(from, msg);
    else this.hostMessage(from, msg);
  }

  private hostMessage(from: string, msg: NetMsg): void {
    const rb = this.rb!;
    switch (msg.k) {
      case 'hello': {
        if (msg.v !== PROTOCOL || this.peers.has(from)) return;
        this.peers.set(from, { id: from, slot: -1, live: false, lastIn: -1 });
        this.pendingStates.set(from, 'join');
        return;
      }
      case 'ready': {
        const p = this.peers.get(from);
        if (!p || p.slot >= 0) return;
        const s = this.freeSlot();
        if (s < 0) {
          this.transport?.send(from, { k: 'full' });
          return;
        }
        const J = rb.tick + INPUT_DELAY + JOIN_MARGIN;
        p.slot = s;
        this.slotOwner[s] = from;
        this.slotFrom[s] = J;
        this.lastFilled[s] = Math.min(this.lastFilled[s]!, J - 1);
        this.pendingCmds.push({ tick: J, cmd: { t: 'join', slot: s } });
        this.pendingCmds.sort((a, b) => a.tick - b.tick);
        this.transport?.send(from, { k: 'slot', slot: s, tick: J });
        return;
      }
      case 'in': {
        const p = this.peers.get(from);
        if (!p || p.slot < 0 || msg.s !== p.slot || !Array.isArray(msg.f)) return;
        for (const item of msg.f) {
          if (!Array.isArray(item)) continue;
          const t = item[0];
          if (typeof t !== 'number' || !Number.isInteger(t)) continue;
          if (t < this.slotFrom[p.slot]! || t <= rb.confirmedTick || this.slotOwner[p.slot] !== from) continue;
          if (t > rb.tick + 120) continue; // absurdly far ahead
          const f = decodeInput(item[1]);
          f.cmds = undefined;
          rb.setInput(p.slot, t, f);
          if (t > p.lastIn) p.lastIn = t;
          this.rawQueue.push([p.slot, t, f]);
        }
        return;
      }
      case 'hash': {
        if (!this.peers.has(from)) return;
        if (msg.t === -1) {
          this.desyncs++;
          this.pendingStates.set(from, 'resync');
        } else if (typeof msg.t === 'number' && typeof msg.h === 'string') {
          this.compareHash(from, msg.t, msg.h);
        }
        return;
      }
      case 'ping':
        this.transport?.send(from, { k: 'pong', id: msg.id });
        return;
      default:
        return;
    }
  }

  private guestMessage(from: string, msg: NetMsg): void {
    if (msg.k === 'hello') return;
    if (!this.rb) {
      this.buffered.push(msg);
      return;
    }
    if (from !== this.hostId) return;
    const rb = this.rb;
    switch (msg.k) {
      case 'in': {
        if (msg.s === this.localSlot || !Array.isArray(msg.f)) return;
        if (typeof msg.s !== 'number' || msg.s < 0 || msg.s >= MAX_PLAYERS) return;
        for (const item of msg.f) {
          if (!Array.isArray(item) || typeof item[0] !== 'number') continue;
          const t = item[0];
          if (msg.s === 0 && t > this.hostRawTick) {
            this.hostRawTick = t;
            this.hostRawAt = this.lastNow;
          }
          if (t <= rb.confirmedTick || t < rb.tick - GUEST_MAX_ROLLBACK - 30) continue;
          rb.setInput(msg.s, t, decodeInput(item[1]));
        }
        return;
      }
      case 'cf': {
        if (typeof msg.t0 !== 'number' || !Array.isArray(msg.rows)) return;
        msg.rows.forEach((row, i) => {
          const t = msg.t0 + i;
          if (t <= rb.confirmedTick || !Array.isArray(row)) return;
          for (let s = 0; s < MAX_PLAYERS; s++) rb.setInput(s, t, decodeInput(row[s]));
          rb.confirmedTick = t;
        });
        return;
      }
      case 'slot':
        if (typeof msg.slot !== 'number' || typeof msg.tick !== 'number') return;
        this.localSlot = msg.slot;
        this.joinTick = msg.tick;
        this.started = false;
        this.status = `playing (slot ${msg.slot + 1})`;
        return;
      case 'full':
        this.status = 'room full — spectating';
        return;
      case 'pong':
        if (typeof msg.id === 'number') {
          const r = this.lastNow - msg.id;
          this.rttMs = this.rttMs === 0 ? r : this.rttMs * 0.8 + r * 0.2;
        }
        return;
      default:
        return;
    }
  }

  private onState(from: string, meta: StateMeta, data: Uint8Array): void {
    if (this.role !== 'guest' || !meta || meta.k !== 'state' || meta.v !== PROTOCOL) return;
    if (this.hostId && from !== this.hostId) return;
    let st;
    try {
      st = Sim.deserializeState(data);
    } catch {
      this.status = 'bad state from host';
      return;
    }
    this.hostId = from;
    // the host's tuning governs the shared simulation; copy only known numeric fields
    const tuning = JSON.parse(JSON.stringify(this.tuning)) as Tuning;
    mergeNumbers(tuning as unknown as Record<string, unknown>, meta.tuning as unknown as Record<string, unknown>);
    this.tuning = tuning;
    const sim = Sim.fromState(tuning, st);
    if (this.rb) {
      const oldConfirmed = this.rb.confirmedTick;
      this.rb.reset(sim, Math.max(meta.confirmed, oldConfirmed));
    } else {
      this.rb = new RollbackSession(sim, meta.confirmed);
    }
    const rb = this.rb;
    for (const item of meta.inputs ?? []) {
      if (!Array.isArray(item)) continue;
      const [t, s, w] = item;
      if (typeof t === 'number' && typeof s === 'number' && s >= 0 && s < MAX_PLAYERS && t >= sim.tick) {
        rb.setInput(s, t, decodeInput(w));
      }
    }
    for (const [t, f] of this.localHistory) if (t >= sim.tick && this.localSlot >= 0) rb.setInput(this.localSlot, t, f);
    for (const t of this.localHistory.keys()) if (t < sim.tick - 200) this.localHistory.delete(t);
    this.nextHashTick = Math.ceil((meta.confirmed + 2) / HASH_EVERY) * HASH_EVERY;
    this.stateHostTick = meta.hostTick;
    this.stateAt = this.lastNow;
    this.acc = 0;
    if (meta.reason === 'join') this.status = 'syncing…';
    const pending = this.buffered;
    this.buffered = [];
    for (const m of pending) this.guestMessage(from, m);
  }

  /** Solo/host: schedule a sim command (e.g. reset the AI dummies) in our own input stream. */
  command(cmd: SimCommand): void {
    if (this.role === 'guest' || !this.rb) return;
    this.pendingCmds.push({ tick: this.rb.tick + INPUT_DELAY, cmd });
    this.pendingCmds.sort((a, b) => a.tick - b.tick);
  }

  /** Host: tuning changed mid-match -> push state + new tuning to every guest. */
  tuningChanged(): void {
    if (this.role !== 'host') return;
    for (const p of this.peers.values()) if (p.live) this.pendingStates.set(p.id, 'resync');
  }

  stats(): SessionStats {
    const rb = this.rb;
    return {
      role: this.role,
      slot: this.localSlot,
      status: this.status,
      peers: this.role === 'guest' ? (this.hostId ? 1 : 0) : this.peers.size,
      rttMs: this.rttMs,
      confirmLag: rb ? rb.tick - rb.confirmedTick : 0,
      rollbackDepth: rb?.stats.lastDepth ?? 0,
      desyncs: this.desyncs,
      stalled: this.stalled,
    };
  }

  dispose(): void {
    this.ended = true;
    this.rb?.sim.dispose();
  }
}

function mergeNumbers(dst: Record<string, unknown>, src: Record<string, unknown>): void {
  if (!src || typeof src !== 'object') return;
  for (const [k, v] of Object.entries(dst)) {
    const sv = src[k];
    if (v && typeof v === 'object') mergeNumbers(v as Record<string, unknown>, sv as Record<string, unknown>);
    else if (typeof v === 'number' && typeof sv === 'number' && Number.isFinite(sv)) dst[k] = sv;
  }
}
