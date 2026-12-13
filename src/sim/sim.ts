import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import { dcos, dsin, PI, TAU } from './dmath';
import { emptyInput, MAX_PLAYERS, MOUSE_FIXED, sanitizeInput, type InputFrame, type SimCommand } from './input';
import { Rng } from './rng';
import {
  boxMesh, cylinderMesh, meshCentroid, meshVolume, sliceConvexMesh, translateMesh,
  type MeshData, type Plane,
} from './slicer';
import type { Tuning } from './tuning';
import {
  add, clampLen, cross, dot, len, lerp, norm, qConj, qFromBasis, qMul, qRotate, scale, sub, v3,
  type Q4, type V3,
} from './vec';

export const TICK_RATE = 60;
export const DT = 1 / TICK_RATE;

// ---------------------------------------------------------------- shapes / entities

export type ShapeDesc =
  | { type: 'box'; hx: number; hy: number; hz: number }
  | { type: 'cylinder'; halfHeight: number; radius: number }
  | { type: 'capsule'; halfHeight: number; radius: number }
  | { type: 'mesh'; mesh: MeshData };

export type PartRole = 'ground' | 'post' | 'box' | 'bamboo' | 'player' | 'grip' | 'guard' | 'blade';

export interface ShapePart {
  shape: ShapeDesc;
  /** offset of the part in the entity's local frame */
  offset: V3;
  role: PartRole;
}

export type EntityKind = 'ground' | 'post' | 'prop' | 'player' | 'sword';

interface EntityState {
  id: number;
  kind: EntityKind;
  /** owning player slot for player/sword entities, else -1 */
  slot: number;
  /** Rapier rigid-body handle */
  body: number;
  /** Rapier collider handles (sword: [grip, guard, blade]) */
  colliders: number[];
  /** Immutable; replaced (new array) whenever the shape changes. */
  parts: ShapePart[];
  /** sliceable mesh in body-local space (props only) */
  mesh: MeshData | null;
  cuttable: boolean;
  density: number;
  /** bamboo stalk id / segment index, -1 if none */
  stalk: number;
  seg: number;
  pos: V3;
  rot: Q4;
}

/** Read-only view of an entity for the client. `parts` identity changes => rebuild mesh. */
export type EntityView = Readonly<Pick<EntityState, 'id' | 'kind' | 'slot' | 'parts' | 'pos' | 'rot'>>;

interface PlayerState {
  slot: number;
  active: boolean;
  alive: boolean;
  respawnTicks: number;
  kills: number;
  deaths: number;
  lastKiller: number;
  yaw: number;
  vy: number;
  aimU: number;
  aimV: number;
  edge: V3;
  prevHand: V3 | null;
  prevTargetCom: V3 | null;
  prevTargetRot: Q4 | null;
  /** entity ids */
  bodyEnt: number;
  swordEnt: number;
  playerKey: string;
  swordKey: string;
  lastCut: Plane | null;
}

export type PlayerView = Readonly<PlayerState>;

interface JsState {
  tick: number;
  nextId: number;
  nextStalk: number;
  rng: number;
  entities: EntityState[];
  players: PlayerState[];
}

/** Full rollback-able simulation state. Treat as immutable. */
export interface SimState {
  readonly tick: number;
  readonly bytes: Uint8Array;
  readonly js: JsState;
}

export interface SwordDebug {
  targetPos: V3;
  targetRot: Q4;
  tipPos: V3;
  tipVel: V3;
  tipSpeed: number;
  aimU: number;
  aimV: number;
  forceUsed: number;
  torqueUsed: number;
  lastCutPlane: Plane | null;
}

// ---------------------------------------------------------------- collision groups

const G_WORLD = 1 << 0;
const G_PROP = 1 << 1;
const G_PLAYER = (s: number): number => 1 << (2 + s);
const G_SWORD = (s: number): number => 1 << (6 + s);
const ALL_PLAYERS = 0b1111 << 2;
const ALL_SWORDS = 0b1111 << 6;
const groups = (member: number, filter: number): number => ((member << 16) | filter) >>> 0;
const GROUPS_WORLD = groups(G_WORLD, 0xffff);
const GROUPS_PROP = groups(G_PROP, 0xffff);
const playerGroups = (s: number): number => groups(G_PLAYER(s), G_WORLD | G_PROP | (ALL_SWORDS & ~G_SWORD(s)) | (ALL_PLAYERS & ~G_PLAYER(s)));
/** what the character controller treats as obstacles */
const playerMoveGroups = (s: number): number => groups(G_PLAYER(s), G_WORLD | G_PROP | (ALL_PLAYERS & ~G_PLAYER(s)));
const swordGroups = (s: number): number =>
  groups(G_SWORD(s), G_WORLD | G_PROP | (ALL_PLAYERS & ~G_PLAYER(s)) | (ALL_SWORDS & ~G_SWORD(s)));

const SQRT1_2 = 0.7071067811865476;
const SPAWNS: { x: number; z: number; yaw: number }[] = [
  { x: 0, z: -3, yaw: 0 },
  { x: 0, z: 3, yaw: PI },
  { x: -3, z: 0, yaw: PI / 2 },
  { x: 3, z: 0, yaw: -PI / 2 },
];

let rapierReady: Promise<void> | null = null;
/** Must be awaited once before constructing a Sim. */
export function initPhysics(): Promise<void> {
  rapierReady ??= RAPIER.init();
  return rapierReady;
}

const yawQuat = (yaw: number): Q4 => ({ x: 0, y: dsin(yaw / 2), z: 0, w: dcos(yaw / 2) });

function swordGeomKey(t: Tuning): string {
  const s = t.sword;
  return [s.bladeLength, s.bladeWidth, s.bladeThickness, s.gripLength, s.bladeMass, s.hiltMass, s.friction, s.restitution].join(',');
}
function playerGeomKey(t: Tuning): string {
  return [t.player.radius, t.player.halfHeight].join(',');
}

const emptyDebug = (): SwordDebug => ({
  targetPos: v3(), targetRot: { x: 0, y: 0, z: 0, w: 1 }, tipPos: v3(), tipVel: v3(), tipSpeed: 0,
  aimU: 0, aimV: 0, forceUsed: 0, torqueUsed: 0, lastCutPlane: null,
});

interface PreStep {
  lin: V3;
  ang: V3;
  com: V3;
}

// ---------------------------------------------------------------- Sim

export interface SimOptions {
  seed?: number;
  /** player slots active from tick 0 (solo / host = [0]) */
  players?: number[];
}

export class Sim {
  tuning: Tuning;
  /** Per-slot sword debug info (derived, not part of the rollback state). */
  readonly debug: SwordDebug[] = Array.from({ length: MAX_PLAYERS }, emptyDebug);

  private world: RAPIER.World;
  private controller: RAPIER.KinematicCharacterController;
  private readonly rng = new Rng(1);
  private s!: JsState;
  private byId = new Map<number, EntityState>();
  private byBody = new Map<number, EntityState>();

  /** call `await initPhysics()` first */
  constructor(tuning: Tuning, opts: SimOptions = {}, from?: SimState) {
    this.tuning = tuning;
    if (from) {
      this.world = RAPIER.World.restoreSnapshot(from.bytes);
      this.controller = this.makeController();
      this.adoptJs(from.js);
      return;
    }
    this.world = new RAPIER.World({ x: 0, y: tuning.physics.gravity, z: 0 });
    this.world.timestep = DT;
    this.controller = this.makeController();
    this.rng.state = opts.seed ?? 1;
    this.s = {
      tick: 0, nextId: 1, nextStalk: 1, rng: this.rng.state, entities: [],
      players: Array.from({ length: MAX_PLAYERS }, (_, slot) => this.blankPlayer(slot)),
    };
    this.buildLevel();
    for (const slot of opts.players ?? [0]) this.joinPlayer(slot);
    this.syncEntities();
  }

  get tick(): number {
    return this.s.tick;
  }

  /** Entities in stable (creation / id) order. */
  get entities(): readonly EntityView[] {
    return this.s.entities;
  }

  get players(): readonly PlayerView[] {
    return this.s.players;
  }

  playerEntityId(slot: number): number {
    return this.s.players[slot]?.bodyEnt ?? -1;
  }

  /** Swap in a new tuning object (e.g. after HMR). Geometry changes apply next step. */
  setTuning(t: Tuning): void {
    this.tuning = t;
  }

  private makeController(): RAPIER.KinematicCharacterController {
    const c = this.world.createCharacterController(0.02);
    c.setApplyImpulsesToDynamicBodies(true);
    c.enableSnapToGround(0.2);
    c.setMaxSlopeClimbAngle(0.8);
    return c;
  }

  private blankPlayer(slot: number): PlayerState {
    return {
      slot, active: false, alive: false, respawnTicks: 0, kills: 0, deaths: 0, lastKiller: -1,
      yaw: 0, vy: 0, aimU: 0, aimV: 0, edge: v3(0, -1, 0), prevHand: null, prevTargetCom: null, prevTargetRot: null,
      bodyEnt: -1, swordEnt: -1, playerKey: '', swordKey: '', lastCut: null,
    };
  }

  // ------------------------------------------------------------ state save / load

  saveState(): SimState {
    this.s.rng = this.rng.state;
    return {
      tick: this.s.tick,
      bytes: this.world.takeSnapshot(),
      js: copyJs(this.s),
    };
  }

  loadState(st: SimState): void {
    this.world.free();
    this.world = RAPIER.World.restoreSnapshot(st.bytes);
    this.controller = this.makeController();
    this.adoptJs(st.js);
  }

  private adoptJs(js: JsState): void {
    this.s = copyJs(js);
    this.rng.state = this.s.rng;
    this.byId.clear();
    this.byBody.clear();
    for (const e of this.s.entities) {
      this.byId.set(e.id, e);
      this.byBody.set(e.body, e);
    }
  }

  static fromState(tuning: Tuning, st: SimState): Sim {
    return new Sim(tuning, {}, st);
  }

  /** Deterministic hash of a state (physics snapshot + gameplay state, meshes excluded). */
  static hashState(st: SimState): string {
    let h = 0x811c9dc5;
    const b = st.bytes;
    for (let i = 0; i < b.length; i++) {
      h ^= b[i]!;
      h = Math.imul(h, 0x01000193);
    }
    const json = JSON.stringify(st.js, (k, v: unknown) => (k === 'mesh' || k === 'parts' ? undefined : v));
    for (let i = 0; i < json.length; i++) {
      h ^= json.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  /** Binary form of a state for the network: [u32 jsonLen][ascii json][rapier snapshot]. */
  static serializeState(st: SimState): Uint8Array {
    const json = JSON.stringify({ tick: st.tick, js: st.js }, (_k, v: unknown) => {
      if (v instanceof Float32Array) return { f32: Array.from(v) };
      if (v instanceof Uint32Array) return { u32: Array.from(v) };
      return v;
    });
    const out = new Uint8Array(4 + json.length + st.bytes.length);
    new DataView(out.buffer).setUint32(0, json.length, true);
    for (let i = 0; i < json.length; i++) {
      const c = json.charCodeAt(i);
      if (c > 127) throw new Error('state json must be ascii');
      out[4 + i] = c;
    }
    out.set(st.bytes, 4 + json.length);
    return out;
  }

  static deserializeState(data: Uint8Array): SimState {
    const n = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, true);
    let json = '';
    const CHUNK = 8192;
    for (let i = 0; i < n; i += CHUNK) {
      json += String.fromCharCode(...data.subarray(4 + i, 4 + Math.min(n, i + CHUNK)));
    }
    const parsed = JSON.parse(json, (_k, v: unknown) => {
      if (v && typeof v === 'object' && 'f32' in v) return new Float32Array((v as { f32: number[] }).f32);
      if (v && typeof v === 'object' && 'u32' in v) return new Uint32Array((v as { u32: number[] }).u32);
      return v;
    }) as { tick: number; js: JsState };
    return { tick: parsed.tick, js: parsed.js, bytes: data.slice(4 + n) };
  }

  // ------------------------------------------------------------ entity helpers

  private body(e: EntityState): RAPIER.RigidBody {
    return this.world.getRigidBody(e.body);
  }

  private addEntity(fields: Omit<EntityState, 'id' | 'pos' | 'rot'>): EntityState {
    const e: EntityState = { ...fields, id: this.s.nextId++, pos: v3(), rot: { x: 0, y: 0, z: 0, w: 1 } };
    const b = this.world.getRigidBody(e.body);
    const p = b.translation(), r = b.rotation();
    e.pos = { x: p.x, y: p.y, z: p.z };
    e.rot = { x: r.x, y: r.y, z: r.z, w: r.w };
    this.s.entities.push(e);
    this.byId.set(e.id, e);
    this.byBody.set(e.body, e);
    return e;
  }

  private removeEntity(e: EntityState): void {
    const b = this.world.getRigidBody(e.body);
    if (b) this.world.removeRigidBody(b);
    const i = this.s.entities.indexOf(e);
    if (i >= 0) this.s.entities.splice(i, 1);
    this.byId.delete(e.id);
    this.byBody.delete(e.body);
  }

  private simpleBody(kind: EntityKind, desc: RAPIER.RigidBodyDesc, part: ShapePart, cgroups: number, friction = 0.6): EntityState {
    const body = this.world.createRigidBody(desc);
    const c = this.world.createCollider(
      colliderFor(part.shape)!.setCollisionGroups(cgroups).setFriction(friction).setRestitution(0.05), body);
    return this.addEntity({
      kind, slot: -1, body: body.handle, colliders: [c.handle], parts: [part], mesh: null,
      cuttable: false, density: 0, stalk: -1, seg: -1,
    });
  }

  /** Dynamic or fixed convex prop built from a mesh (cuttable). Returns null if the hull fails. */
  private meshProp(mesh: MeshData, pos: V3, rot: Q4, fixed: boolean, role: PartRole, density: number,
    stalk = -1, seg = -1): EntityState | null {
    const desc = RAPIER.ColliderDesc.convexHull(mesh.positions);
    if (!desc) return null;
    const bdesc = (fixed ? RAPIER.RigidBodyDesc.fixed() : RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(true))
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation(rot);
    const body = this.world.createRigidBody(bdesc);
    const c = this.world.createCollider(
      desc.setCollisionGroups(GROUPS_PROP).setDensity(density).setFriction(0.7).setRestitution(0.05), body);
    const vol = meshVolume(mesh);
    return this.addEntity({
      kind: 'prop', slot: -1, body: body.handle, colliders: [c.handle],
      parts: [{ shape: { type: 'mesh', mesh }, offset: v3(), role }], mesh,
      cuttable: vol >= 2 * this.tuning.cutting.minPieceVolume, density, stalk, seg,
    });
  }

  // ------------------------------------------------------------ level

  private buildLevel(): void {
    const t = this.tuning;
    const RB = RAPIER.RigidBodyDesc;

    this.simpleBody('ground', RB.fixed().setTranslation(0, -0.5, 0),
      { shape: { type: 'box', hx: 40, hy: 0.5, hz: 40 }, offset: v3(), role: 'ground' }, GROUPS_WORLD, 0.9);

    // posts in a ring around the arena
    for (let i = 0; i < 8; i++) {
      const a = (TAU * (i + 0.5)) / 8;
      const r = 7 + this.rng.range(-0.4, 0.4);
      const h = 1.6 + this.rng.range(-0.2, 0.4);
      const shape: ShapeDesc = i % 2 === 0
        ? { type: 'cylinder', halfHeight: h / 2, radius: 0.12 }
        : { type: 'box', hx: 0.11, hy: h / 2, hz: 0.11 };
      this.simpleBody('post', RB.fixed().setTranslation(dsin(a) * r, h / 2, dcos(a) * r),
        { shape, offset: v3(), role: 'post' }, GROUPS_WORLD);
    }

    // dynamic boxes near the centre
    const s = t.props.boxSize / 2;
    const bm = boxMesh(s, s, s);
    const boxDensity = t.props.boxMass / meshVolume(bm);
    this.meshProp(bm, v3(0.8, s, -1.4), { x: 0, y: 0, z: 0, w: 1 }, false, 'box', boxDensity);
    this.meshProp(bm, v3(-1.0, s, 1.1), yawQuat(0.5), false, 'box', boxDensity);

    // bamboo groves on the diagonals: rooted (fixed) segments
    const b = t.bamboo;
    const segs = Math.max(1, Math.round(b.segments));
    const segMesh = cylinderMesh(b.radius, b.segmentLength / 2, 10);
    for (const [gx, gz] of [[3.4, 3.4], [-3.4, 3.4], [3.4, -3.4], [-3.4, -3.4]] as const) {
      for (let i = 0; i < Math.max(1, Math.round(b.stalksPerGrove)); i++) {
        const x = gx + this.rng.range(-0.7, 0.7);
        const z = gz + this.rng.range(-0.7, 0.7);
        const stalk = this.s.nextStalk++;
        for (let k = 0; k < segs; k++) {
          const y = (k + 0.5) * b.segmentLength + k * 0.002;
          this.meshProp(segMesh, v3(x, y, z), { x: 0, y: 0, z: 0, w: 1 }, true, 'bamboo', b.density, stalk, k);
        }
      }
    }
  }

  // ------------------------------------------------------------ players

  private joinPlayer(slot: number): void {
    const p = this.s.players[slot];
    if (!p || p.active) return;
    Object.assign(p, this.blankPlayer(slot));
    p.active = true;
    p.alive = true;
    const sp = SPAWNS[slot]!;
    p.yaw = sp.yaw;
    const t = this.tuning;
    const ph = t.player.halfHeight + t.player.radius;
    const pBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(sp.x, ph + 0.02, sp.z).setRotation(yawQuat(p.yaw)));
    const pe = this.addEntity({
      kind: 'player', slot, body: pBody.handle, colliders: [], parts: [], mesh: null,
      cuttable: false, density: 0, stalk: -1, seg: -1,
    });
    p.bodyEnt = pe.id;
    this.rebuildPlayerCollider(p);

    const hand = add(v3(sp.x, ph + 0.02, sp.z), this.localToWorld(p.yaw, this.handLocal(p)));
    const sBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(hand.x, hand.y, hand.z).setCcdEnabled(true).setCanSleep(false));
    const se = this.addEntity({
      kind: 'sword', slot, body: sBody.handle, colliders: [], parts: [], mesh: null,
      cuttable: false, density: 0, stalk: -1, seg: -1,
    });
    p.swordEnt = se.id;
    this.rebuildSword(p);
  }

  private leavePlayer(slot: number): void {
    const p = this.s.players[slot];
    if (!p || !p.active) return;
    for (const id of [p.swordEnt, p.bodyEnt]) {
      const e = this.byId.get(id);
      if (e) this.removeEntity(e);
    }
    const kept = { kills: p.kills, deaths: p.deaths };
    Object.assign(p, this.blankPlayer(slot), kept);
  }

  private rebuildPlayerCollider(p: PlayerState): void {
    const t = this.tuning;
    const e = this.byId.get(p.bodyEnt)!;
    for (const h of e.colliders) this.world.removeCollider(this.world.getCollider(h), false);
    const shape: ShapeDesc = { type: 'capsule', halfHeight: t.player.halfHeight, radius: t.player.radius };
    const c = this.world.createCollider(
      colliderFor(shape)!.setCollisionGroups(playerGroups(p.slot)).setFriction(0), this.body(e));
    e.colliders = [c.handle];
    e.parts = [{ shape, offset: v3(), role: 'player' }];
    const b = this.body(e);
    const pos = b.translation();
    const minY = t.player.halfHeight + t.player.radius + 0.02;
    if (p.alive && pos.y < minY) b.setTranslation({ x: pos.x, y: minY, z: pos.z }, true);
    p.playerKey = playerGeomKey(t);
  }

  private rebuildSword(p: PlayerState): void {
    const s = this.tuning.sword;
    const e = this.byId.get(p.swordEnt)!;
    for (const h of e.colliders) this.world.removeCollider(this.world.getCollider(h), false);
    const gripTop = s.gripLength / 2;
    const guardH = 0.012;
    const parts: ShapePart[] = [
      { role: 'grip', shape: { type: 'box', hx: 0.017, hy: s.gripLength / 2, hz: 0.021 }, offset: v3() },
      { role: 'guard', shape: { type: 'box', hx: 0.03, hy: guardH, hz: 0.05 }, offset: v3(0, gripTop + guardH, 0) },
      {
        role: 'blade',
        shape: { type: 'box', hx: s.bladeThickness / 2, hy: s.bladeLength / 2, hz: s.bladeWidth / 2 },
        offset: v3(0, gripTop + 2 * guardH + s.bladeLength / 2, 0),
      },
    ];
    const masses = [s.hiltMass * 0.7, s.hiltMass * 0.3, s.bladeMass];
    const body = this.body(e);
    e.colliders = parts.map((part, i) =>
      this.world.createCollider(
        colliderFor(part.shape)!
          .setTranslation(part.offset.x, part.offset.y, part.offset.z)
          .setCollisionGroups(swordGroups(p.slot))
          .setFriction(s.friction)
          .setRestitution(s.restitution)
          .setMass(masses[i] ?? 0.1),
        body,
      ).handle);
    e.parts = parts;
    p.swordKey = swordGeomKey(this.tuning);
  }

  private tipLocal(): V3 {
    const s = this.tuning.sword;
    return v3(0, s.gripLength / 2 + 0.024 + s.bladeLength, 0);
  }

  // ------------------------------------------------------------ aim helpers

  /** Hand position in player-local space (x right, y up, z forward; origin = capsule centre). */
  private handLocal(p: PlayerState): V3 {
    const a = this.tuning.aim;
    const u = p.aimU, w = p.aimV;
    return v3(a.shoulderX + u * a.reachX, a.shoulderY + w * a.reachY, a.reachZ - a.arcDepth * (u * u + w * w));
  }

  /** Player-local direction -> world direction (local frame is left-handed: x = right). */
  private localToWorld(yaw: number, l: V3): V3 {
    const s = dsin(yaw), c = dcos(yaw);
    return v3(-c * l.x + s * l.z, l.y, s * l.x + c * l.z);
  }

  // ------------------------------------------------------------ step

  /** Advance one tick. `inputs[slot]` for each player slot (missing => empty input). */
  step(inputs: readonly (Partial<InputFrame> | undefined)[]): void {
    const t = this.tuning;
    const W = this.world;
    const frames = Array.from({ length: MAX_PLAYERS }, (_, i) => sanitizeInput(inputs[i] ?? emptyInput()));

    for (const c of frames[0]!.cmds ?? []) this.applyCommand(c);

    W.gravity = { x: 0, y: t.physics.gravity, z: 0 };
    W.numSolverIterations = Math.max(1, Math.round(t.physics.solverIterations));
    W.maxCcdSubsteps = Math.max(1, Math.round(t.physics.maxCcdSubsteps));

    const pre: (PreStep | null)[] = [];
    for (const p of this.s.players) {
      pre.push(null);
      if (!p.active) continue;
      if (playerGeomKey(t) !== p.playerKey) this.rebuildPlayerCollider(p);
      if (swordGeomKey(t) !== p.swordKey) this.rebuildSword(p);
      const sword = this.body(this.byId.get(p.swordEnt)!);
      if (p.alive) {
        this.stepPlayer(p, frames[p.slot]!);
        this.stepSword(p, frames[p.slot]!);
      } else {
        this.stepDead(p);
      }
      sword.setLinearDamping(t.sword.linearDamping);
      sword.setAngularDamping(t.sword.angularDamping);
      const l = sword.linvel(), a = sword.angvel(), c = sword.worldCom();
      pre[p.slot] = { lin: { x: l.x, y: l.y, z: l.z }, ang: { x: a.x, y: a.y, z: a.z }, com: { x: c.x, y: c.y, z: c.z } };
    }

    W.step();
    this.s.tick++;

    this.processCuts(pre);
    this.processKills(pre);
    this.processRespawns();
    this.syncEntities();
  }

  private applyCommand(c: SimCommand): void {
    if (c.t === 'join') this.joinPlayer(c.slot);
    else this.leavePlayer(c.slot);
  }

  private stepPlayer(p: PlayerState, input: InputFrame): void {
    const t = this.tuning;
    p.yaw -= (input.lookDX / MOUSE_FIXED) * t.player.lookSensitivity;
    p.yaw -= input.turn * t.player.turnKeySpeed * DT;
    while (p.yaw > PI) p.yaw -= TAU;
    while (p.yaw < -PI) p.yaw += TAU;

    let move = this.localToWorld(p.yaw, v3(input.moveX, 0, input.moveZ));
    move = scale(clampLen(move, 1), t.player.moveSpeed * DT);

    p.vy += t.physics.gravity * DT;
    const e = this.byId.get(p.bodyEnt)!;
    const collider = this.world.getCollider(e.colliders[0]!);
    this.controller.computeColliderMovement(collider, v3(move.x, p.vy * DT, move.z),
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, playerMoveGroups(p.slot));
    const m = this.controller.computedMovement();
    if (this.controller.computedGrounded() && p.vy < 0) p.vy = 0;

    const body = this.body(e);
    const pos = body.translation();
    body.setNextKinematicTranslation({ x: pos.x + m.x, y: pos.y + m.y, z: pos.z + m.z });
    body.setNextKinematicRotation(yawQuat(p.yaw));
  }

  private stepDead(p: PlayerState): void {
    const t = this.tuning;
    const body = this.body(this.byId.get(p.bodyEnt)!);
    const pos = body.translation();
    // lie down: yaw, then 90 degrees about the local right axis
    const lying = qMul(yawQuat(p.yaw), { x: -SQRT1_2, y: 0, z: 0, w: SQRT1_2 });
    body.setNextKinematicTranslation({ x: pos.x, y: t.player.radius + 0.01, z: pos.z });
    body.setNextKinematicRotation(lying);
    const sword = this.body(this.byId.get(p.swordEnt)!);
    sword.resetForces(true);
    sword.resetTorques(true);
    p.prevHand = null;
    p.prevTargetCom = null;
    p.prevTargetRot = null;
  }

  /** Sword target (grip position + orientation) for a player, updating the edge direction. */
  private swordTarget(p: PlayerState, updateEdge: boolean): { pos: V3; rot: Q4 } {
    const a = this.tuning.aim;
    const hand = this.handLocal(p);
    if (updateEdge) {
      const motion = p.prevHand ? sub(hand, p.prevHand) : v3();
      p.prevHand = hand;
      if (len(motion) / DT > a.edgeMinSpeed) {
        p.edge = norm(lerp(p.edge, norm(motion), Math.min(1, Math.max(0, a.edgeTurnRate))), p.edge);
      }
    }
    const axisLocal = norm(add(sub(hand, v3(0, a.shoulderY, 0)), v3(0, a.bladeUpBias, a.bladeForwardBias)), v3(0, 0, 1));
    let edgePerp = sub(p.edge, scale(axisLocal, dot(p.edge, axisLocal)));
    if (len(edgePerp) < 1e-3) {
      const fb = v3(0, -1, 0.3);
      edgePerp = sub(fb, scale(axisLocal, dot(fb, axisLocal)));
    }
    edgePerp = norm(edgePerp, v3(0, -1, 0));
    const Yw = norm(this.localToWorld(p.yaw, axisLocal));
    const Zw = norm(this.localToWorld(p.yaw, edgePerp));
    const Xw = norm(cross(Yw, Zw));
    const rot = qFromBasis(Xw, Yw, cross(Xw, Yw));
    const body = this.body(this.byId.get(p.bodyEnt)!);
    const base = p.alive ? body.nextTranslation() : body.translation();
    return { pos: add(base, this.localToWorld(p.yaw, hand)), rot };
  }

  private stepSword(p: PlayerState, input: InputFrame): void {
    const t = this.tuning;
    const a = t.aim;
    const pd = t.pd;
    const body = this.body(this.byId.get(p.swordEnt)!);

    p.aimU += (input.aimDX / MOUSE_FIXED) * a.sensitivity;
    p.aimV -= (input.aimDY / MOUSE_FIXED) * a.sensitivity;
    if (a.returnToCenter > 0) {
      const k = Math.min(1, a.returnToCenter * DT);
      p.aimU -= p.aimU * k;
      p.aimV -= p.aimV * k;
    }
    const r2 = p.aimU * p.aimU + p.aimV * p.aimV;
    if (r2 > 1) {
      const r = Math.sqrt(r2);
      p.aimU /= r;
      p.aimV /= r;
    }

    const { pos: targetPos, rot: targetRot } = this.swordTarget(p, true);

    // linear PD on the centre of mass
    const mass = body.mass();
    const com = body.worldCom();
    const targetCom = add(targetPos, qRotate(targetRot, body.localCom()));
    const targetVel = p.prevTargetCom ? scale(sub(targetCom, p.prevTargetCom), pd.velocityFeedforward / DT) : v3();
    p.prevTargetCom = targetCom;
    const wp = 2 * PI * pd.posFrequency;
    const kp = wp * wp;
    const kd = 2 * pd.posDampingRatio * wp;
    let force = scale(add(scale(sub(targetCom, com), kp), scale(sub(targetVel, body.linvel()), kd)), mass);
    force = { x: force.x, y: force.y - mass * t.physics.gravity * pd.gravityComp, z: force.z };
    force = clampLen(force, pd.maxForce);

    // angular PD
    let qe = qMul(targetRot, qConj(body.rotation()));
    if (qe.w < 0) qe = { x: -qe.x, y: -qe.y, z: -qe.z, w: -qe.w };
    const rotErr = v3(2 * qe.x, 2 * qe.y, 2 * qe.z);
    let targetAngVel = v3();
    if (p.prevTargetRot) {
      let qd = qMul(targetRot, qConj(p.prevTargetRot));
      if (qd.w < 0) qd = { x: -qd.x, y: -qd.y, z: -qd.z, w: -qd.w };
      targetAngVel = scale(v3(qd.x, qd.y, qd.z), (2 * pd.velocityFeedforward) / DT);
    }
    p.prevTargetRot = targetRot;
    const wr = 2 * PI * pd.rotFrequency;
    const angAcc = add(scale(rotErr, wr * wr), scale(sub(targetAngVel, body.angvel()), 2 * pd.rotDampingRatio * wr));
    const I = body.effectiveAngularInertia();
    let torque = v3(
      I.m11 * angAcc.x + I.m12 * angAcc.y + I.m13 * angAcc.z,
      I.m21 * angAcc.x + I.m22 * angAcc.y + I.m23 * angAcc.z,
      I.m31 * angAcc.x + I.m32 * angAcc.y + I.m33 * angAcc.z,
    );
    torque = clampLen(torque, pd.maxTorque);

    body.resetForces(true);
    body.resetTorques(true);
    body.addForce(force, true);
    body.addTorque(torque, true);

    const d = this.debug[p.slot]!;
    d.targetPos = targetPos;
    d.targetRot = targetRot;
    d.aimU = p.aimU;
    d.aimV = p.aimV;
    d.forceUsed = len(force) / Math.max(1e-6, pd.maxForce);
    d.torqueUsed = len(torque) / Math.max(1e-6, pd.maxTorque);
  }

  // ------------------------------------------------------------ blade contacts

  /** World-space contact points between the blade and another collider (penetrating or touching). */
  private bladeContacts(blade: RAPIER.Collider, other: RAPIER.Collider): V3[] {
    const pts: V3[] = [];
    this.world.contactPair(blade, other, (m, flipped) => {
      for (let i = 0; i < m.numContacts(); i++) {
        if (m.contactDist(i) > 0.01) continue;
        const lp = flipped ? m.localContactPoint2(i) : m.localContactPoint1(i);
        if (!lp) continue;
        const bt = blade.translation(), br = blade.rotation();
        pts.push(add({ x: bt.x, y: bt.y, z: bt.z }, qRotate(br, lp)));
      }
    });
    return pts;
  }

  private static velAt(pre: PreStep, pt: V3): V3 {
    return add(pre.lin, cross(pre.ang, sub(pt, pre.com)));
  }

  private processCuts(pre: (PreStep | null)[]): void {
    const c = this.tuning.cutting;
    for (const p of this.s.players) {
      const ps = pre[p.slot];
      if (!p.active || !p.alive || !ps) continue;
      const se = this.byId.get(p.swordEnt)!;
      const blade = this.world.getCollider(se.colliders[2]!);
      const swordBody = this.body(se);
      const sr = swordBody.rotation();
      const axis = qRotate(sr, v3(0, 1, 0));
      const flat = qRotate(sr, v3(1, 0, 0));

      // candidates in stable (entity id) order
      const cands: EntityState[] = [];
      this.world.contactPairsWith(blade, (other) => {
        const parent = other.parent();
        const e = parent ? this.byBody.get(parent.handle) : undefined;
        if (e && e.kind === 'prop' && e.cuttable && e.mesh && !cands.includes(e)) cands.push(e);
      });
      cands.sort((A, B) => A.id - B.id);

      let cuts = 0;
      for (const e of cands) {
        if (cuts >= 3 || this.s.entities.length + 2 > c.maxEntities) break;
        const targetBody = this.body(e);
        const pts = this.bladeContacts(blade, this.world.getCollider(e.colliders[0]!));
        if (pts.length === 0) continue;
        const pt = pts[0]!;
        const tv = targetBody.velocityAtPoint(pt);
        const rel = sub(Sim.velAt(ps, pt), { x: tv.x, y: tv.y, z: tv.z });
        const speed = len(rel);
        if (speed < c.cutSpeedThreshold) continue;
        const dir = scale(rel, 1 / speed);
        if (Math.abs(dot(dir, flat)) > c.edgeTolerance) continue; // flat of the blade: just a slap
        const n = cross(axis, dir);
        if (len(n) < 1e-3) continue; // stabbing along the blade
        if (this.cutEntity(e, { point: pt, normal: norm(n) }, rel)) {
          cuts++;
          p.lastCut = { point: pt, normal: norm(n) };
        }
      }
      if (cuts > 0) {
        // the blade keeps going through what it cut
        const k = 1 - c.cutDrag;
        swordBody.setLinvel(scale(ps.lin, k), true);
        swordBody.setAngvel(scale(ps.ang, k), true);
      }
    }
  }

  /** Slice a mesh prop by a world-space plane. Returns false if the cut was rejected. */
  private cutEntity(e: EntityState, plane: Plane, bladeVel: V3): boolean {
    const c = this.tuning.cutting;
    const body = this.body(e);
    const tp = body.translation(), tr = body.rotation();
    const tPos = { x: tp.x, y: tp.y, z: tp.z };
    const tRot = { x: tr.x, y: tr.y, z: tr.z, w: tr.w };
    const inv = qConj(tRot);
    const local: Plane = { point: qRotate(inv, sub(plane.point, tPos)), normal: qRotate(inv, plane.normal) };
    const halves = sliceConvexMesh(e.mesh!, local);
    if (!halves) return false;
    if (meshVolume(halves.front) < c.minPieceVolume || meshVolume(halves.back) < c.minPieceVolume) return false;

    const wasFixed = body.isFixed();
    const minWorldY = (m: MeshData): number => {
      let lo = Infinity;
      for (let i = 0; i < m.positions.length; i += 3) {
        const y = tPos.y + qRotate(tRot, v3(m.positions[i]!, m.positions[i + 1]!, m.positions[i + 2]!)).y;
        if (y < lo) lo = y;
      }
      return lo;
    };
    const frontRooted = wasFixed && minWorldY(halves.front) < minWorldY(halves.back);
    const lin = body.linvel(), ang = body.angvel();
    const role = e.parts[0]?.role ?? 'box';

    const made: EntityState[] = [];
    for (const [half, sign, rooted] of [[halves.front, 1, frontRooted], [halves.back, -1, wasFixed && !frontRooted]] as const) {
      const centre = meshCentroid(half);
      const mesh = translateMesh(half, centre);
      const pos = add(tPos, qRotate(tRot, centre));
      const piece = this.meshProp(mesh, pos, tRot, rooted, role, e.density, rooted ? e.stalk : -1, rooted ? e.seg : -1);
      if (!piece) {
        for (const m of made) this.removeEntity(m);
        return false;
      }
      made.push(piece);
      if (!rooted) {
        const pb = this.body(piece);
        const base = wasFixed ? v3() : add({ x: lin.x, y: lin.y, z: lin.z }, cross({ x: ang.x, y: ang.y, z: ang.z }, sub(pos, tPos)));
        const v = add(add(base, scale(plane.normal, sign * c.separation)), scale(bladeVel, 0.1));
        pb.setLinvel(v, true);
        pb.setAngvel({ x: ang.x, y: ang.y, z: ang.z }, true);
      }
    }

    // segments above a cut rooted stalk lose their support
    if (wasFixed && e.stalk >= 0) {
      for (const o of this.s.entities) {
        if (o.stalk === e.stalk && o.seg > e.seg) {
          const ob = this.body(o);
          if (ob.isFixed()) ob.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
          o.stalk = -1;
        }
      }
    }
    this.removeEntity(e);
    return true;
  }

  private processKills(pre: (PreStep | null)[]): void {
    const killSpeed = this.tuning.combat.killSpeed;
    const respawn = Math.max(1, Math.round(this.tuning.combat.respawnSeconds * TICK_RATE));
    const victims: { v: PlayerState; a: PlayerState }[] = [];
    for (const a of this.s.players) {
      const ps = pre[a.slot];
      if (!a.active || !a.alive || !ps) continue;
      const blade = this.world.getCollider(this.byId.get(a.swordEnt)!.colliders[2]!);
      for (const v of this.s.players) {
        if (v === a || !v.active || !v.alive || victims.some((x) => x.v === v)) continue;
        const cap = this.world.getCollider(this.byId.get(v.bodyEnt)!.colliders[0]!);
        const pts = this.bladeContacts(blade, cap);
        if (pts.some((pt) => len(Sim.velAt(ps, pt)) >= killSpeed)) victims.push({ v, a });
      }
    }
    // apply after detection so simultaneous hits (trades) both count
    for (const { v, a } of victims) {
      v.alive = false;
      v.respawnTicks = respawn;
      v.deaths++;
      v.lastKiller = a.slot;
      a.kills++;
    }
  }

  private processRespawns(): void {
    for (const p of this.s.players) {
      if (!p.active || p.alive) continue;
      if (--p.respawnTicks > 0) continue;
      const sp = SPAWNS[p.slot]!;
      const t = this.tuning;
      p.alive = true;
      p.yaw = sp.yaw;
      p.vy = 0;
      p.aimU = 0;
      p.aimV = 0;
      p.edge = v3(0, -1, 0);
      p.prevHand = null;
      p.prevTargetCom = null;
      p.prevTargetRot = null;
      const body = this.body(this.byId.get(p.bodyEnt)!);
      const pos = { x: sp.x, y: t.player.halfHeight + t.player.radius + 0.02, z: sp.z };
      body.setTranslation(pos, true);
      body.setRotation(yawQuat(p.yaw), true);
      body.setNextKinematicTranslation(pos);
      body.setNextKinematicRotation(yawQuat(p.yaw));
      const target = this.swordTarget(p, false);
      const sword = this.body(this.byId.get(p.swordEnt)!);
      sword.setTranslation(target.pos, true);
      sword.setRotation(target.rot, true);
      sword.setLinvel(v3(), true);
      sword.setAngvel(v3(), true);
    }
  }

  private syncEntities(): void {
    for (const e of this.s.entities) {
      const b = this.body(e);
      const p = b.translation();
      const r = b.rotation();
      e.pos = { x: p.x, y: p.y, z: p.z };
      e.rot = { x: r.x, y: r.y, z: r.z, w: r.w };
    }
    const tipL = this.tipLocal();
    for (const p of this.s.players) {
      const d = this.debug[p.slot]!;
      d.lastCutPlane = p.lastCut;
      if (!p.active) continue;
      const se = this.byId.get(p.swordEnt)!;
      const tip = add(se.pos, qRotate(se.rot, tipL));
      const tv = this.body(se).velocityAtPoint(tip);
      d.tipPos = tip;
      d.tipVel = { x: tv.x, y: tv.y, z: tv.z };
      d.tipSpeed = len(d.tipVel);
    }
  }

  // ------------------------------------------------------------ debug

  /** Rapier debug wireframe buffers (line segment pairs, RGBA colours). */
  debugLines(): { vertices: Float32Array; colors: Float32Array } {
    const b = this.world.debugRender();
    return { vertices: b.vertices, colors: b.colors };
  }

  stateHash(): string {
    return Sim.hashState(this.saveState());
  }

  dispose(): void {
    this.world.free();
  }
}

function copyJs(js: JsState): JsState {
  return {
    tick: js.tick,
    nextId: js.nextId,
    nextStalk: js.nextStalk,
    rng: js.rng,
    // nested objects inside entities/players are never mutated in place, so shallow copies suffice
    entities: js.entities.map((e) => ({ ...e })),
    players: js.players.map((p) => ({ ...p })),
  };
}

function colliderFor(s: ShapeDesc): RAPIER.ColliderDesc | null {
  switch (s.type) {
    case 'box':
      return RAPIER.ColliderDesc.cuboid(s.hx, s.hy, s.hz);
    case 'cylinder':
      return RAPIER.ColliderDesc.cylinder(s.halfHeight, s.radius);
    case 'capsule':
      return RAPIER.ColliderDesc.capsule(s.halfHeight, s.radius);
    case 'mesh':
      return RAPIER.ColliderDesc.convexHull(s.mesh.positions);
  }
}
