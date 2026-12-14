// Client-only effects: particles (blood, chips, sparks), ground blood decals, drips from severed
// stumps and sword trails. Driven by Sim events and the renderer's interpolated transforms.
// Render-only randomness is fine here (nothing feeds back into the simulation).
import * as THREE from 'three';
import type { PartRole, SimEvent } from '../sim';

const MAX_P = 1600;
const MAX_DECALS = 500;
const GRAVITY = -9.81;

type PKind = 0 | 1 | 2; // 0 blood, 1 chip (bounces, settles), 2 spark (additive, short)

interface Particle {
  kind: PKind;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  life: number;
  max: number;
  size: number;
  color: THREE.Color;
}

interface Drip {
  obj: THREE.Object3D;
  local: THREE.Vector3;
  /** outward cut-face normal (piece-local) for spurts, null = just drip */
  out: THREE.Vector3 | null;
  t0: number;
  until: number;
  next: number;
}

interface Trail {
  /** [baseX,baseY,baseZ, tipX,tipY,tipZ, time] samples, newest last */
  samples: number[][];
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
}

const TRAIL_SAMPLES = 18;
const TRAIL_SECONDS = 0.11;

const CHIP_COLORS: Partial<Record<PartRole, number[]>> = {
  ground: [0x5d6853, 0x4a5240, 0x6e5a40],
  mat: [0xd9c27e, 0xc9b170, 0xe8d9a0, 0x8f7a45],
  bamboo: [0x7fa645, 0xa9b864, 0xe8dca0, 0x5b7f2e],
  box: [0xc8873a, 0x9a6328, 0xe0b070],
  post: [0x8a6a48],
};

export class Fx {
  private parts: Particle[] = [];
  private readonly solid: THREE.InstancedMesh;
  private readonly glow: THREE.InstancedMesh;
  private readonly decals: THREE.InstancedMesh;
  private decalN = 0;
  private drips: Drip[] = [];
  private trails = new Map<number, Trail>();
  private seen = new Map<string, number>();
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  private readonly p = new THREE.Vector3();
  private shake = 0;
  /** listeners (audio) get each fresh, deduped event */
  onEvent: ((e: SimEvent) => void) | null = null;

  constructor(private readonly scene: THREE.Scene) {
    const g = new THREE.IcosahedronGeometry(1, 0);
    this.solid = new THREE.InstancedMesh(g, new THREE.MeshStandardMaterial({ roughness: 0.5 }), MAX_P);
    this.solid.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.solid.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_P * 3), 3);
    this.solid.frustumCulled = false;
    this.solid.castShadow = true;
    this.glow = new THREE.InstancedMesh(new THREE.OctahedronGeometry(1, 0),
      new THREE.MeshBasicMaterial({ color: 0xffd27a, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false }), 400);
    this.glow.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.glow.frustumCulled = false;
    const dg = new THREE.CircleGeometry(1, 14);
    dg.rotateX(-Math.PI / 2);
    this.decals = new THREE.InstancedMesh(dg, new THREE.MeshStandardMaterial({
      color: 0x5e0b0b, roughness: 0.35, metalness: 0.1, transparent: true, opacity: 0.88,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, depthWrite: false,
    }), MAX_DECALS);
    this.decals.count = 0;
    this.decals.frustumCulled = false;
    this.decals.receiveShadow = true;
    this.decals.renderOrder = 1;
    scene.add(this.solid, this.glow, this.decals);
  }

  /** Remove everything (new match / sim swap). */
  reset(): void {
    this.parts = [];
    this.drips = [];
    this.decalN = 0;
    this.decals.count = 0;
    this.seen.clear();
    for (const t of this.trails.values()) {
      this.scene.remove(t.mesh);
      t.geo.dispose();
    }
    this.trails.clear();
  }

  /** Camera shake amount (decays); the renderer adds it to the camera. */
  takeShake(dt: number): number {
    const s = this.shake;
    this.shake = Math.max(0, this.shake - dt * 3);
    return s;
  }

  // ------------------------------------------------------------ events

  handle(events: SimEvent[], now: number, listener: THREE.Vector3, tick: number): void {
    for (const e of events) {
      if (tick - e.tick > 30) continue; // stale (e.g. piled up while the tab was hidden)
      // coarse position buckets: a rollback re-sim may move the same contact by a few cm
      const r = (v: number, cell: number): number => Math.round(v / cell);
      const key = e.t === 'kill' ? `k${e.tick}:${e.slot}`
        : e.t === 'clash' ? `c${e.a}:${e.b}` // throttled per pair below
        : e.t === 'hit' ? `h${e.role}:${r(e.pos.x, 0.5)},${r(e.pos.z, 0.5)}` // throttled per material + place
        : e.t === 'cut' ? `x${e.tick}:${e.by}:${e.role}:${r(e.pos.x, 0.25)},${r(e.pos.y, 0.25)},${r(e.pos.z, 0.25)}`
        : `${e.t}${e.tick}:${r(e.pos.x, 0.25)},${r(e.pos.y, 0.25)},${r(e.pos.z, 0.25)}`;
      const last = this.seen.get(key);
      const throttled = e.t === 'clash' || e.t === 'hit';
      if (throttled ? last !== undefined && now - last < (e.t === 'hit' ? 140 : 120) : last !== undefined) continue;
      this.seen.set(key, now);
      this.spawnFor(e, listener);
      this.onEvent?.(e);
    }
    if (this.seen.size > 400) for (const [k, t] of this.seen) if (now - t > 4000) this.seen.delete(k);
  }

  private spawnFor(e: SimEvent, listener: THREE.Vector3): void {
    const near = (pos: { x: number; y: number; z: number }, k: number): void => {
      const d = listener.distanceTo(this.p.set(pos.x, pos.y, pos.z));
      this.shake = Math.min(1, this.shake + k / (1 + d * d * 0.15));
    };
    if (e.t === 'cut') {
      const sp = Math.hypot(e.vel.x, e.vel.y, e.vel.z);
      if (e.role === 'body' || e.role === 'head') {
        this.spray(e.pos, e.normal, e.vel, 46 + Math.min(60, sp * 3), 0);
        near(e.pos, 0.25);
      } else {
        const cols = CHIP_COLORS[e.role] ?? [0xdddddd];
        this.spray(e.pos, e.normal, e.vel, 14 + Math.min(20, sp), 1, cols);
        near(e.pos, 0.06);
      }
    } else if (e.t === 'clash' || e.t === 'parry') {
      const n = e.t === 'parry' ? 40 : Math.min(30, 6 + (e.speed ?? 0) * 1.5);
      for (let i = 0; i < n; i++) {
        const v = new THREE.Vector3().randomDirection().multiplyScalar(2 + Math.random() * (e.t === 'parry' ? 7 : 4));
        this.add(2, e.pos.x, e.pos.y, e.pos.z, v.x, v.y + 1, v.z, 0.12 + Math.random() * 0.25, 0.006 + Math.random() * 0.006, 0xffd27a);
      }
      near(e.pos, e.t === 'parry' ? 0.35 : 0.12);
    } else if (e.t === 'hit') {
      if (e.role === 'post' || e.role === 'ground') {
        for (let i = 0; i < Math.min(14, e.speed); i++) {
          const v = new THREE.Vector3().randomDirection().multiplyScalar(1.5 + Math.random() * 3);
          this.add(2, e.pos.x, e.pos.y, e.pos.z, v.x, Math.abs(v.y) + 0.5, v.z, 0.1 + Math.random() * 0.2, 0.005 + Math.random() * 0.004, 0xffd27a);
        }
      }
      if (e.role !== 'body' && e.role !== 'head') {
        const cols = CHIP_COLORS[e.role] ?? [0xdddddd];
        for (let i = 0; i < Math.min(8, 2 + e.speed); i++) {
          const v = new THREE.Vector3().randomDirection().multiplyScalar(0.8 + Math.random() * 1.5);
          this.add(1, e.pos.x, e.pos.y, e.pos.z, v.x, v.y + 1, v.z, 1.5, 0.004 + Math.random() * 0.005, cols[i % cols.length]!);
        }
      }
      near(e.pos, Math.min(0.12, e.speed * 0.012));
    } else if (e.t === 'kill') {
      near(e.pos, 0.5);
    }
  }

  /** Petal swirl where a fighter (re)spawns. */
  spawnPuff(x: number, y: number, z: number): void {
    for (let i = 0; i < 46; i++) {
      const a = Math.random() * Math.PI * 2, r = 0.3 + Math.random() * 0.5;
      const up = 1.5 + Math.random() * 2.5;
      this.add(1, x + Math.cos(a) * r * 0.4, y - 0.6 + Math.random() * 1.2, z + Math.sin(a) * r * 0.4,
        Math.cos(a) * r * 2.2, up, Math.sin(a) * r * 2.2, 1.6 + Math.random(), 0.008 + Math.random() * 0.008,
        Math.random() < 0.7 ? 0xf7c6d3 : 0xffffff);
    }
  }

  /** Burst of particles from a cut: both ways along the plane normal, swept along the blade motion. */
  private spray(pos: { x: number; y: number; z: number }, n: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number },
    count: number, kind: PKind, colors?: number[]): void {
    const sp = Math.hypot(vel.x, vel.y, vel.z) || 1;
    const k = Math.min(0.35, 4 / sp);
    for (let i = 0; i < count; i++) {
      const side = Math.random() < 0.5 ? -1 : 1;
      const out = 0.6 + Math.random() * 2.2;
      const r = new THREE.Vector3().randomDirection().multiplyScalar(0.9);
      const vx = n.x * side * out + vel.x * k * Math.random() + r.x;
      const vy = n.y * side * out + vel.y * k * Math.random() + r.y + 0.8;
      const vz = n.z * side * out + vel.z * k * Math.random() + r.z;
      const blood = kind === 0;
      const color = blood ? (Math.random() < 0.7 ? 0x8a0f0f : 0x5a0707) : colors![Math.floor(Math.random() * colors!.length)]!;
      this.add(kind, pos.x, pos.y, pos.z, vx, vy, vz, blood ? 2.5 : 3 + Math.random() * 2,
        blood ? 0.006 + Math.random() * 0.012 : 0.006 + Math.random() * 0.012, color);
    }
  }

  private add(kind: PKind, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, color: number): void {
    if (this.parts.length >= MAX_P) this.parts.shift();
    this.parts.push({ kind, x, y, z, vx, vy, vz, life, max: life, size, color: new THREE.Color(color) });
  }

  /** Blood splat on the ground, stretched along the drop's horizontal velocity. */
  private decal(x: number, z: number, size: number, vx = 0, vz = 0): void {
    const i = this.decalN++ % MAX_DECALS;
    const hs = Math.hypot(vx, vz);
    const yaw = hs > 0.2 ? Math.atan2(vx, vz) : Math.random() * Math.PI;
    this.q.setFromAxisAngle(this.s.set(0, 1, 0), yaw);
    const stretch = 1 + Math.min(2.2, hs * 0.5);
    const sx = size * (0.6 + Math.random() * 0.5), sz = size * (0.6 + Math.random() * 0.5) * stretch;
    this.m.compose(this.p.set(x, 0.004 + (i % 7) * 0.0004, z), this.q, this.s.set(sx, 1, sz));
    this.decals.setMatrixAt(i, this.m);
    this.decals.count = Math.min(MAX_DECALS, this.decalN);
    this.decals.instanceMatrix.needsUpdate = true;
  }

  // ------------------------------------------------------------ drips from stumps

  /** A freshly cut body piece: drip from its cut face (piece-local point) for a few seconds. */
  addDrip(obj: THREE.Object3D, local: THREE.Vector3, now: number, out: THREE.Vector3 | null = null): void {
    this.drips.push({ obj, local, out, t0: now, until: now + 2500 + Math.random() * 2500, next: now });
    if (this.drips.length > 60) this.drips.shift();
  }

  // ------------------------------------------------------------ trails

  /** Feed the interpolated sword transform each frame. */
  swordFrame(id: number, obj: THREE.Object3D, baseY: number, tipY: number, now: number, color: number): void {
    let t = this.trails.get(id);
    if (!t) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TRAIL_SAMPLES * 2 * 3), 3).setUsage(THREE.DynamicDrawUsage));
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TRAIL_SAMPLES * 2 * 4), 4).setUsage(THREE.DynamicDrawUsage));
      const idx: number[] = [];
      for (let i = 0; i + 1 < TRAIL_SAMPLES; i++) {
        const a = i * 2, b = a + 1, c = a + 2, d = a + 3;
        idx.push(a, b, c, b, d, c);
      }
      geo.setIndex(idx);
      const mat = new THREE.MeshBasicMaterial({
        vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
        color,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      t = { samples: [], mesh, geo };
      this.trails.set(id, t);
      this.scene.add(mesh);
    }
    obj.updateMatrixWorld();
    const b = this.p.set(0, baseY, 0).applyMatrix4(obj.matrixWorld);
    const bx = b.x, by = b.y, bz = b.z;
    const tp = this.p.set(0, tipY, 0).applyMatrix4(obj.matrixWorld);
    t.samples.push([bx, by, bz, tp.x, tp.y, tp.z, now]);
    while (t.samples.length > TRAIL_SAMPLES || (t.samples.length > 0 && now - t.samples[0]![6]! > TRAIL_SECONDS * 1000)) t.samples.shift();
  }

  /** Drop trails of swords that no longer exist. */
  pruneTrails(alive: Set<number>): void {
    for (const [id, t] of this.trails) {
      if (alive.has(id)) continue;
      this.scene.remove(t.mesh);
      t.geo.dispose();
      this.trails.delete(id);
    }
  }

  private updateTrails(now: number): void {
    for (const t of this.trails.values()) {
      const pos = t.geo.getAttribute('position') as THREE.BufferAttribute;
      const col = t.geo.getAttribute('color') as THREE.BufferAttribute;
      const n = t.samples.length;
      // tip speed over the window decides visibility
      let speed = 0;
      if (n >= 2) {
        const a = t.samples[0]!, b = t.samples[n - 1]!;
        const dt = Math.max(1e-3, (b[6]! - a[6]!) / 1000);
        speed = Math.hypot(b[3]! - a[3]!, b[4]! - a[4]!, b[5]! - a[5]!) / dt;
      }
      const vis = Math.min(1, Math.max(0, (speed - 5) / 10));
      for (let i = 0; i < TRAIL_SAMPLES; i++) {
        const s = t.samples[Math.min(n - 1, Math.max(0, n - TRAIL_SAMPLES + i))];
        const age = s ? (now - s[6]!) / (TRAIL_SECONDS * 1000) : 1;
        const a = n < 2 ? 0 : Math.max(0, 1 - age) * vis * 0.55 * (i / (TRAIL_SAMPLES - 1));
        if (s) {
          pos.setXYZ(i * 2, s[0]!, s[1]!, s[2]!);
          pos.setXYZ(i * 2 + 1, s[3]!, s[4]!, s[5]!);
        }
        // fade toward the hilt: the edge near the tip glows most
        col.setXYZW(i * 2, 1, 1, 1, a * 0.15);
        col.setXYZW(i * 2 + 1, 1, 1, 1, a);
      }
      pos.needsUpdate = true;
      col.needsUpdate = true;
      t.mesh.visible = n >= 2 && vis > 0;
    }
  }

  // ------------------------------------------------------------ per frame

  update(dtMs: number, now: number): void {
    const dt = Math.min(0.05, dtMs / 1000);
    // drips
    for (let i = this.drips.length - 1; i >= 0; i--) {
      const d = this.drips[i]!;
      if (now > d.until || !d.obj.parent) {
        this.drips.splice(i, 1);
        continue;
      }
      if (now < d.next) continue;
      d.obj.updateMatrixWorld();
      const w = this.p.copy(d.local).applyMatrix4(d.obj.matrixWorld);
      const age = (now - d.t0) / 1000;
      if (d.out && age < 2.4) {
        // arterial spurt: pulses at ~1.4 Hz, weakening
        d.next = now + 16;
        const beat = Math.max(0, Math.sin(age * Math.PI * 2 * 1.4));
        const strength = beat * beat * (1 - age / 2.4);
        if (strength < 0.05) continue;
        const dir = this.s.copy(d.out).transformDirection(d.obj.matrixWorld);
        const wx = w.x, wy = w.y, wz = w.z;
        for (let k = 0; k < 3; k++) {
          const sp = 1.2 + 2.6 * strength * (0.7 + Math.random() * 0.6);
          this.add(0, wx, wy, wz, dir.x * sp + (Math.random() - 0.5) * 0.5, dir.y * sp + (Math.random() - 0.3) * 0.5,
            dir.z * sp + (Math.random() - 0.5) * 0.5, 2, 0.005 + Math.random() * 0.007, Math.random() < 0.7 ? 0x9a1010 : 0x6a0808);
        }
        continue;
      }
      d.next = now + 60 + Math.random() * 140;
      this.add(0, w.x, w.y, w.z, (Math.random() - 0.5) * 0.4, -0.2, (Math.random() - 0.5) * 0.4, 2, 0.005 + Math.random() * 0.006, 0x7a0c0c);
    }
    // particles
    let ns = 0, ng = 0;
    const live: Particle[] = [];
    for (const p of this.parts) {
      p.life -= dt;
      if (p.life <= 0) continue;
      const drag = p.kind === 2 ? 2.5 : 0.6;
      p.vx -= p.vx * drag * dt;
      p.vz -= p.vz * drag * dt;
      p.vy += GRAVITY * dt * (p.kind === 2 ? 0.6 : 1);
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y < p.size) {
        if (p.kind === 0) {
          if (Math.random() < 0.4) this.decal(p.x, p.z, 0.01 + p.size * 1.6 + Math.random() * 0.015, p.vx, p.vz);
          continue;
        }
        if (p.kind === 2) continue;
        p.y = p.size;
        p.vy = -p.vy * 0.3;
        p.vx *= 0.6;
        p.vz *= 0.6;
      }
      live.push(p);
      const fade = p.kind === 1 ? Math.min(1, p.life / 0.6) : 1;
      if (p.kind === 2) {
        if (ng >= 400) continue;
        const sc = p.size * Math.min(1, p.life / p.max + 0.3);
        // stretch along velocity
        this.q.setFromUnitVectors(this.s.set(0, 1, 0), this.p.set(p.vx, p.vy, p.vz).normalize());
        this.m.compose(this.p.set(p.x, p.y, p.z), this.q, this.s.set(sc, sc * 4, sc));
        this.glow.setMatrixAt(ng++, this.m);
      } else {
        const sc = p.size * fade;
        this.q.set(0, 0, 0, 1);
        this.m.compose(this.p.set(p.x, p.y, p.z), this.q, this.s.set(sc, sc, sc));
        this.solid.setMatrixAt(ns, this.m);
        this.solid.setColorAt(ns++, p.color);
      }
    }
    this.parts = live;
    this.solid.count = ns;
    this.glow.count = ng;
    this.solid.instanceMatrix.needsUpdate = true;
    if (this.solid.instanceColor) this.solid.instanceColor.needsUpdate = true;
    this.glow.instanceMatrix.needsUpdate = true;
    this.updateTrails(now);
  }
}
