import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import { dcos, dsin, PI, TAU } from './dmath';
import { emptyInput, MAX_PLAYERS, MOUSE_FIXED, sanitizeInput, type InputFrame, type SimCommand } from './input';
import { blendPose, BTN, guardPose, powerPose, powerTicks, swingPose, type LocalPose } from './moves';
import { Rng } from './rng';
import {
  BONE, FOREARM_LEN, GRIP_L, GRIP_R, MASS_FRAC_TOTAL, SKELETON, UPPER_ARM_LEN,
  type Bone, type EndTag,
} from './skeleton';
import {
  boxMesh, cylinderMesh, meshCentroid, meshVolume, sliceConvexMesh, translateMesh,
  type MeshData, type Plane,
} from './slicer';
import type { Tuning } from './tuning';
import {
  add, clampLen, cross, dot, len, lerp, norm, qAxisAngle, qConj, qFromBasis, qFromYX, qMul, qRotate, scale, sub, v3,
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

export type PartRole = 'ground' | 'post' | 'box' | 'bamboo' | 'mat' | 'body' | 'head' | 'grip' | 'guard' | 'blade';

/** What the client should draw for a sliceable part (the collider stays a simple hull). */
export type VisDesc =
  | { t: 'bamboo'; r: number; hh: number }
  | { t: 'mat'; r: number; hh: number }
  | { t: 'box'; hx: number; hy: number; hz: number }
  | { t: 'bone'; bone: Bone };

/**
 * Hi-res visual of a sliced part: template `desc` (in its own frame), clipped to the +normal side
 * of every plane in `cuts` (template frame), then translated by -`off` into the piece's local frame.
 * Render-only: never read by the simulation.
 */
export interface VisRef {
  desc: VisDesc;
  cuts: readonly Plane[];
  off: V3;
}

export interface ShapePart {
  shape: ShapeDesc;
  /** offset of the part in the entity's local frame */
  offset: V3;
  role: PartRole;
  vis?: VisRef;
}

export type EntityKind = 'ground' | 'post' | 'prop' | 'body' | 'sword';

interface EntityState {
  id: number;
  kind: EntityKind;
  /** owning player slot for body parts / swords, else -1 */
  slot: number;
  /** Rapier rigid-body handle */
  body: number;
  /** Rapier collider handles (sword: [grip, guard, blade]) */
  colliders: number[];
  /** Immutable; replaced (new array) whenever the shape changes. */
  parts: ShapePart[];
  /** sliceable mesh in body-local space (props + body parts) */
  mesh: MeshData | null;
  cuttable: boolean;
  density: number;
  /** spawn group (bamboo stalk / box) id while still "in place", -1 for debris; segment index */
  stalk: number;
  seg: number;
  /** ragdoll bone this piece belongs to ('' for non-body) */
  bone: Bone | '';
  /** hand/foot carried by this piece */
  end: EndTag;
  /** local position of the hand/foot point, if `end` is set */
  tip: V3 | null;
  /** still connected to its owner's pelvis through joints */
  attached: boolean;
  /** tick the entity was created (debris despawn) */
  born: number;
  /** fresh cut piece: ignores sword `ghostSlot` until tick `ghostUntil` (lets the blade follow through) */
  ghostUntil: number;
  ghostSlot: number;
  pos: V3;
  rot: Q4;
}

/** Read-only view of an entity for the client. `parts` identity changes => rebuild mesh. */
export type EntityView = Readonly<Pick<EntityState, 'id' | 'kind' | 'slot' | 'parts' | 'pos' | 'rot' | 'bone' | 'attached' | 'end' | 'tip' | 'seg'>>;

type JointKind = 'ball' | 'hinge' | 'grip';
interface JointRec {
  /** Rapier impulse joint handle */
  h: number;
  /** parent entity id */
  a: number;
  /** child entity id */
  b: number;
  kind: JointKind;
  /** anchors in a's / b's local frames */
  la: V3;
  lb: V3;
}

interface PlayerState {
  slot: number;
  active: boolean;
  alive: boolean;
  respawnTicks: number;
  kills: number;
  deaths: number;
  lastKiller: number;
  yaw: number;
  /** where the mouse wants the sword (aim disc) */
  aimU: number;
  aimV: number;
  /** where the swing actually is: chases aim with capped speed/acceleration (+ its velocity) */
  swU: number;
  swV: number;
  swVU: number;
  swVV: number;
  edge: V3;
  prevHand: V3 | null;
  prevTargetCom: V3 | null;
  prevTargetRot: Q4 | null;
  swordEnt: number;
  pelvisEnt: number;
  swordKey: string;
  lastCut: Plane | null;
  gait: number;
  fallenTicks: number;
  /** functional limbs (hands / feet still attached) */
  arms: number;
  legs: number;
  // ---- moveset
  stance: number;
  prevBtn: number;
  guarding: boolean;
  /** tick when guard was last pressed (parry window starts here) */
  guardStart: number;
  guardAngle: number;
  guardLift: number;
  power: 'idle' | 'charge' | 'release' | 'recover';
  powerStance: number;
  powerTicks: number;
  stunTicks: number;
  /** fresh spawn: body can't be cut while > 0 */
  protectTicks: number;
  airTicks: number;
  jumpCd: number;
  slideTicks: number;
  parries: number;
  // ---- AI dummy
  bot: boolean;
  botCd: number;
  botThreat: number;
  botCharge: number;
  /** free-swing attack in progress: pattern index + 1 (0 = none) */
  botSlash: number;
  botParry: boolean;
}

export type PlayerView = Readonly<PlayerState>;

/** A respawnable prop (bamboo stalk / crate). Immutable: replaced when it changes. */
interface SpawnGroup {
  id: number;
  type: 'bamboo' | 'box' | 'mat';
  x: number;
  z: number;
  yaw: number;
  /** tick it was first cut since (re)growing, -1 = intact */
  cutTick: number;
}

interface JsState {
  tick: number;
  nextId: number;
  nextStalk: number;
  /** replaced (never mutated) when a group changes */
  groups: SpawnGroup[];
  /** hinge limit settings the live joints were built / updated with (tuning changes re-apply) */
  limitKey: string;
  rng: number;
  entities: EntityState[];
  players: PlayerState[];
  joints: JointRec[];
  /** solo only: AI dummies may occupy slots 1..3 */
  bots: boolean;
}

/** Full rollback-able simulation state. Treat as immutable. */
export interface SimState {
  readonly tick: number;
  readonly bytes: Uint8Array;
  readonly js: JsState;
}

/**
 * Render/audio events (cuts, clashes, parries, kills). NOT rollback state: a re-simulated tick emits
 * its events again, so consumers dedupe by (type, tick, place). Buffer is capped; drain it each frame.
 */
export type SimEvent =
  | { t: 'cut'; tick: number; pos: V3; normal: V3; vel: V3; role: PartRole; slot: number; by: number }
  | { t: 'clash'; tick: number; pos: V3; speed: number; a: number; b: number }
  | { t: 'parry'; tick: number; pos: V3; slot: number }
  | { t: 'hit'; tick: number; pos: V3; speed: number; role: PartRole }
  | { t: 'kill'; tick: number; pos: V3; slot: number; by: number };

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
/** body parts of slot s: never collide with each other or with their own sword */
const bodyGroups = (s: number): number =>
  groups(G_PLAYER(s), G_WORLD | G_PROP | (ALL_PLAYERS & ~G_PLAYER(s)) | (ALL_SWORDS & ~G_SWORD(s)));
const swordGroups = (s: number): number =>
  groups(G_SWORD(s), G_WORLD | G_PROP | (ALL_PLAYERS & ~G_PLAYER(s)) | (ALL_SWORDS & ~G_SWORD(s)));
const GROUND_RAY = groups(G_WORLD, G_WORLD | G_PROP);

const AXIS_X = v3(1, 0, 0);
const AXIS_Y = v3(0, 1, 0);
const IDENTITY: Q4 = { x: 0, y: 0, z: 0, w: 1 };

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

const emptyDebug = (): SwordDebug => ({
  targetPos: v3(), targetRot: IDENTITY, tipPos: v3(), tipVel: v3(), tipSpeed: 0,
  aimU: 0, aimV: 0, forceUsed: 0, torqueUsed: 0, lastCutPlane: null,
});

interface PreStep {
  lin: V3;
  ang: V3;
  com: V3;
}

/**
 * Stable (implicit-Euler) PD acceleration: a = (kp·err + (kp·dt + kd)·vrel) / (1 + kd·dt + kp·dt²).
 * Explicit PD at these gains (kd·dt > 1) overshoots every tick and makes bodies buzz in place.
 */
function pdAcc(err: V3, vrel: V3, freq: number, zeta: number): V3 {
  const w = 2 * PI * freq;
  const kp = w * w, kd = 2 * zeta * w;
  const den = 1 + kd * DT + kp * DT * DT;
  return scale(add(scale(err, kp), scale(vrel, kp * DT + kd)), 1 / den);
}

/** Two-bone IK with only sqrt: returns elbow/knee and the (reach-clamped) end point. */
function twoBoneIK(root: V3, target: V3, l1: number, l2: number, pole: V3): { mid: V3; end: V3; normal: V3 } {
  const d = sub(target, root);
  const dir = norm(d, v3(0, -1, 0));
  let dist = len(d);
  const lo = Math.abs(l1 - l2) + 1e-3, hi = l1 + l2 - 1e-3;
  dist = dist < lo ? lo : dist > hi ? hi : dist;
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  let perp = sub(pole, scale(dir, dot(pole, dir)));
  perp = norm(perp, Math.abs(dir.y) < 0.9 ? v3(0, -1, 0) : v3(0, 0, -1));
  // bend-plane normal from the pole frame: never flips sign as the limb passes straight
  return { mid: add(add(root, scale(dir, a)), scale(perp, h)), end: add(root, scale(dir, dist)), normal: norm(cross(dir, perp)) };
}

const limitKeyOf = (t: Tuning): string => {
  const b = t.body;
  return [b.jointLimits >= 0.5 ? 1 : 0, b.elbowFlex, b.elbowHyper, b.kneeFlex, b.kneeHyper].join(',');
};

/** Simple 8-sided hull with the same cross-section area as a round visual of radius r. */
function equalAreaHull(r: number, halfHeight: number): MeshData {
  const SIDES = 8;
  return cylinderMesh(r * Math.sqrt(PI / ((SIDES / 2) * dsin(TAU / SIDES))), halfHeight, SIDES);
}

/** Dummy free-swing attacks on the aim disc: [startU, startV, endU, endV]. */
const BOT_SLASHES: readonly (readonly [number, number, number, number])[] = [
  [0.85, 0.8, -0.85, -0.7], // kesa-giri: high right to low left
  [-0.85, 0.8, 0.85, -0.7], // mirrored diagonal
  [1, 0.15, -1, 0.05], // horizontal
  [-0.6, -0.85, 0.7, 0.9], // rising
];

// ---------------------------------------------------------------- Sim

export interface SimOptions {
  seed?: number;
  /** player slots active from tick 0 (solo / host = [0]) */
  players?: number[];
  /** allow AI dummies (solo) */
  bots?: boolean;
}

export class Sim {
  tuning: Tuning;
  /** Per-slot sword debug info (derived, not part of the rollback state). */
  readonly debug: SwordDebug[] = Array.from({ length: MAX_PLAYERS }, emptyDebug);
  private events: SimEvent[] = [];

  private world: RAPIER.World;
  private readonly rng = new Rng(1);
  private s!: JsState;
  private byId = new Map<number, EntityState>();
  private byBody = new Map<number, EntityState>();

  /** call `await initPhysics()` first */
  constructor(tuning: Tuning, opts: SimOptions = {}, from?: SimState) {
    this.tuning = tuning;
    if (from) {
      this.world = RAPIER.World.restoreSnapshot(from.bytes);
      this.adoptJs(from.js);
      return;
    }
    this.world = new RAPIER.World({ x: 0, y: tuning.physics.gravity, z: 0 });
    this.world.timestep = DT;
    this.rng.state = opts.seed ?? 1;
    this.s = {
      tick: 0, nextId: 1, nextStalk: 1, groups: [], limitKey: limitKeyOf(tuning), rng: this.rng.state, entities: [], joints: [], bots: opts.bots ?? false,
      players: Array.from({ length: MAX_PLAYERS }, (_, slot) => this.blankPlayer(slot)),
    };
    this.buildLevel();
    for (const slot of opts.players ?? [0]) this.joinPlayer(slot);
    this.syncBots();
    this.syncEntities();
  }

  get tick(): number {
    return this.s.tick;
  }

  /** Events since the last drain (see SimEvent: may repeat after a rollback). */
  drainEvents(): SimEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  private emit(e: SimEvent): void {
    this.events.push(e);
    if (this.events.length > 256) this.events.shift();
  }

  /** Entities in stable (creation / id) order. */
  get entities(): readonly EntityView[] {
    return this.s.entities;
  }

  get players(): readonly PlayerView[] {
    return this.s.players;
  }

  /** Entity the camera should follow for a slot (its pelvis). */
  playerEntityId(slot: number): number {
    const p = this.s.players[slot];
    if (!p || !p.active) return -1;
    return this.byId.has(p.pelvisEnt) ? p.pelvisEnt : -1;
  }

  /** Swap in a new tuning object (e.g. after HMR). Geometry changes apply next step. */
  setTuning(t: Tuning): void {
    this.tuning = t;
  }

  private blankPlayer(slot: number): PlayerState {
    return {
      slot, active: false, alive: false, respawnTicks: 0, kills: 0, deaths: 0, lastKiller: -1,
      yaw: 0, aimU: 0, aimV: 0, swU: 0, swV: 0, swVU: 0, swVV: 0, edge: v3(0, -1, 0), prevHand: null, prevTargetCom: null, prevTargetRot: null,
      swordEnt: -1, pelvisEnt: -1, swordKey: '', lastCut: null, gait: 0, fallenTicks: 0, arms: 0, legs: 0,
      stance: 1, prevBtn: 0, guarding: false, guardStart: -1000, guardAngle: 0, guardLift: 0,
      power: 'idle', powerStance: 1, powerTicks: 0, stunTicks: 0, protectTicks: 0, airTicks: 0, jumpCd: 0, slideTicks: 0, parries: 0,
      bot: false, botCd: 0, botThreat: 0, botCharge: 0, botSlash: 0, botParry: false,
    };
  }

  // ------------------------------------------------------------ state save / load

  saveState(): SimState {
    this.s.rng = this.rng.state;
    return { tick: this.s.tick, bytes: this.world.takeSnapshot(), js: copyJs(this.s) };
  }

  loadState(st: SimState): void {
    this.world.free();
    this.world = RAPIER.World.restoreSnapshot(st.bytes);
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

  private addEntity(fields: Partial<EntityState> & Pick<EntityState, 'kind' | 'body' | 'colliders' | 'parts'>): EntityState {
    const b = this.world.getRigidBody(fields.body);
    const p = b.translation(), r = b.rotation();
    const e: EntityState = {
      slot: -1, mesh: null, cuttable: false, density: 0, stalk: -1, seg: -1, bone: '', end: '', tip: null, attached: false,
      ghostUntil: 0, ghostSlot: -1, born: this.s.tick,
      ...fields,
      id: this.s.nextId++,
      pos: { x: p.x, y: p.y, z: p.z },
      rot: { x: r.x, y: r.y, z: r.z, w: r.w },
    };
    this.s.entities.push(e);
    this.byId.set(e.id, e);
    this.byBody.set(e.body, e);
    return e;
  }

  /** Removes the entity's body (Rapier also drops its joints) and our joint records. */
  private removeEntity(e: EntityState): void {
    const b = this.world.getRigidBody(e.body);
    if (b) this.world.removeRigidBody(b);
    const i = this.s.entities.indexOf(e);
    if (i >= 0) this.s.entities.splice(i, 1);
    this.byId.delete(e.id);
    this.byBody.delete(e.body);
    this.s.joints = this.s.joints.filter((j) => j.a !== e.id && j.b !== e.id);
  }

  private simpleBody(kind: EntityKind, desc: RAPIER.RigidBodyDesc, part: ShapePart, cgroups: number, friction = 0.6): EntityState {
    const body = this.world.createRigidBody(desc);
    const c = this.world.createCollider(
      colliderFor(part.shape)!.setCollisionGroups(cgroups).setFriction(friction).setRestitution(0.05), body);
    return this.addEntity({ kind, body: body.handle, colliders: [c.handle], parts: [part] });
  }

  /** Convex body built from a mesh (props and ragdoll pieces). Returns null if the hull fails. */
  private meshBody(mesh: MeshData, pos: V3, rot: Q4, fixed: boolean, density: number,
    extra: Partial<EntityState> & { role: PartRole; groups: number; ccd?: boolean; vis?: VisRef }): EntityState | null {
    const desc = RAPIER.ColliderDesc.convexHull(mesh.positions);
    if (!desc) return null;
    const bdesc = (fixed ? RAPIER.RigidBodyDesc.fixed() : RAPIER.RigidBodyDesc.dynamic().setCcdEnabled(extra.ccd ?? true))
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation(rot);
    if (extra.kind === 'body') bdesc.setCanSleep(false);
    const body = this.world.createRigidBody(bdesc);
    const c = this.world.createCollider(
      desc.setCollisionGroups(extra.groups).setDensity(density).setFriction(extra.kind === 'body' ? 0.5 : 0.7).setRestitution(0.05),
      body);
    const { role, groups: _g, ccd: _c, vis, ...rest } = extra;
    const part: ShapePart = vis ? { shape: { type: 'mesh', mesh }, offset: v3(), role, vis } : { shape: { type: 'mesh', mesh }, offset: v3(), role };
    return this.addEntity({
      kind: 'prop', ...rest, body: body.handle, colliders: [c.handle],
      parts: [part], mesh, density, cuttable: true,
    });
  }

  private addJoint(kind: JointKind, a: EntityState, b: EntityState, la: V3, lb: V3): void {
    const data = kind === 'hinge' ? RAPIER.JointData.revolute(la, lb, AXIS_X) : RAPIER.JointData.spherical(la, lb);
    const j = this.world.createImpulseJoint(data, this.body(a), this.body(b), true);
    j.setContactsEnabled(false);
    if (kind === 'hinge') this.applyHingeLimits(j as RAPIER.RevoluteImpulseJoint, b);
    this.s.joints = [...this.s.joints, { h: j.handle, a: a.id, b: b.id, kind, la, lb }];
  }

  /**
   * angle = rotation of b relative to a about their shared local X (0 = same orientation = straight
   * limb). Elbows flex negative about the arm-plane normal, knees positive about the body's left.
   */
  private applyHingeLimits(j: RAPIER.RevoluteImpulseJoint, b: EntityState): void {
    const lim = this.tuning.body;
    const elbow = b.bone.startsWith('forearm');
    if (lim.jointLimits >= 0.5) j.setLimits(elbow ? -lim.elbowFlex : -lim.kneeHyper, elbow ? lim.elbowHyper : lim.kneeFlex);
    else j.setLimits(-PI * 1.02, PI * 1.02); // effectively free
  }

  /** Tuning changed the hinge limits: update every live elbow / knee (state-tracked, so peers agree). */
  private syncHingeLimits(): void {
    const key = limitKeyOf(this.tuning);
    if (key === this.s.limitKey) return;
    this.s.limitKey = key;
    for (const rec of this.s.joints) {
      if (rec.kind !== 'hinge') continue;
      const j = this.world.getImpulseJoint(rec.h);
      const b = this.byId.get(rec.b);
      if (j && b) this.applyHingeLimits(j as RAPIER.RevoluteImpulseJoint, b);
    }
  }

  private removeJoint(rec: JointRec): void {
    const j = this.world.getImpulseJoint(rec.h);
    if (j) this.world.removeImpulseJoint(j, true);
    this.s.joints = this.s.joints.filter((x) => x !== rec);
  }

  // ------------------------------------------------------------ level

  private buildLevel(): void {
    const t = this.tuning;
    const RB = RAPIER.RigidBodyDesc;

    this.simpleBody('ground', RB.fixed().setTranslation(0, -0.5, 0),
      { shape: { type: 'box', hx: 40, hy: 0.5, hz: 40 }, offset: v3(), role: 'ground' }, GROUPS_WORLD, 0.9);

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

    const groups: SpawnGroup[] = [
      { id: this.s.nextStalk++, type: 'box', x: 0.8, z: -1.4, yaw: 0, cutTick: -1 },
      { id: this.s.nextStalk++, type: 'box', x: -1.0, z: 1.1, yaw: 0.5, cutTick: -1 },
    ];
    for (const [gx, gz] of [[3.4, 3.4], [-3.4, 3.4], [3.4, -3.4], [-3.4, -3.4]] as const) {
      for (let i = 0; i < Math.max(1, Math.round(t.bamboo.stalksPerGrove)); i++) {
        const x = gx + this.rng.range(-0.7, 0.7);
        const z = gz + this.rng.range(-0.7, 0.7);
        groups.push({ id: this.s.nextStalk++, type: 'bamboo', x, z, yaw: 0, cutTick: -1 });
      }
    }
    // tatami straw mats on wooden stands, between the north spawn and the torii
    const m = t.mats;
    for (const [x, z] of [[0, 5.3], [-1.3, 5.6], [1.3, 5.6]] as const) {
      this.simpleBody('post', RAPIER.RigidBodyDesc.fixed().setTranslation(x, m.standHeight / 2, z),
        { shape: { type: 'cylinder', halfHeight: m.standHeight / 2, radius: 0.025 }, offset: v3(), role: 'post' }, GROUPS_WORLD);
      groups.push({ id: this.s.nextStalk++, type: 'mat', x, z, yaw: 0, cutTick: -1 });
    }
    this.s.groups = groups;
    for (const g of groups) this.spawnGroup(g);
  }

  /** Build a bamboo stalk (fixed segments) or a crate for a spawn group. */
  private spawnGroup(g: SpawnGroup): void {
    const t = this.tuning;
    if (g.type === 'box') {
      const s = t.props.boxSize / 2;
      const bm = boxMesh(s, s, s);
      const vis: VisRef = { desc: { t: 'box', hx: s, hy: s, hz: s }, cuts: [], off: v3() };
      this.meshBody(bm, v3(g.x, s, g.z), g.yaw === 0 ? IDENTITY : yawQuat(g.yaw), false, t.props.boxMass / meshVolume(bm),
        { role: 'box', groups: GROUPS_PROP, vis, stalk: g.id, seg: 0 });
      return;
    }
    if (g.type === 'mat') {
      // two fixed segments stacked on the stand; cutting one drops what's above, like bamboo
      const m = t.mats;
      const hh = m.height / 4;
      const mesh = equalAreaHull(m.radius, hh);
      const vis: VisRef = { desc: { t: 'mat', r: m.radius, hh }, cuts: [], off: v3() };
      for (let k = 0; k < 2; k++) {
        const y = m.standHeight + hh + k * (2 * hh + 0.002);
        this.meshBody(mesh, v3(g.x, y, g.z), IDENTITY, true, m.density, { role: 'mat', groups: GROUPS_PROP, stalk: g.id, seg: k, vis });
      }
      return;
    }
    const b = t.bamboo;
    const segs = Math.max(1, Math.round(b.segments));
    const segMesh = equalAreaHull(b.radius, b.segmentLength / 2);
    const vis: VisRef = { desc: { t: 'bamboo', r: b.radius, hh: b.segmentLength / 2 }, cuts: [], off: v3() };
    for (let k = 0; k < segs; k++) {
      const y = (k + 0.5) * b.segmentLength + k * 0.002;
      this.meshBody(segMesh, v3(g.x, y, g.z), IDENTITY, true, b.density, { role: 'bamboo', groups: GROUPS_PROP, stalk: g.id, seg: k, vis });
    }
  }

  /** Regrow cut stalks / crates after a while; despawn old debris (and the oldest when near the cap). */
  private processProps(): void {
    const b = this.tuning.bamboo;
    const regrow = Math.max(1, Math.round(b.regrowSeconds * TICK_RATE));
    const debrisLife = Math.max(1, Math.round(b.debrisSeconds * TICK_RATE));
    const tick = this.s.tick;
    let changed = false;
    const groups = this.s.groups.map((g) => {
      if (g.cutTick < 0 || tick - g.cutTick < regrow) return g;
      if (!this.clearForRegrow(g)) return g; // someone is standing in it: try again next tick
      for (const e of this.s.entities.filter((x) => x.stalk === g.id)) this.removeEntity(e);
      changed = true;
      return { ...g, cutTick: -1 };
    });
    if (changed) {
      this.s.groups = groups;
      for (const g of groups) if (g.cutTick < 0 && !this.s.entities.some((x) => x.stalk === g.id)) this.spawnGroup(g);
    }
    const debris = this.s.entities.filter((e) => e.kind === 'prop' && e.stalk < 0 && !this.body(e).isFixed());
    const over = this.s.entities.length - (this.tuning.cutting.maxEntities - 24);
    debris.sort((A, B) => A.born - B.born || A.id - B.id);
    debris.forEach((e, i) => {
      if (i < over || tick - e.born > debrisLife) this.removeEntity(e);
    });
  }

  /**
   * Make room for a regrowing prop: debris in its volume is removed; a fighter or sword in it blocks
   * the regrow (a fixed hull spawning inside them would launch them).
   */
  private clearForRegrow(g: SpawnGroup): boolean {
    const t = this.tuning;
    let shape: RAPIER.Shape, y: number;
    if (g.type === 'box') {
      const s = t.props.boxSize / 2 + 0.05;
      shape = new RAPIER.Cuboid(s, s, s);
      y = s;
    } else if (g.type === 'mat') {
      shape = new RAPIER.Cylinder(t.mats.height / 2 + 0.05, t.mats.radius + 0.06);
      y = t.mats.standHeight + t.mats.height / 2;
    } else {
      const h = (Math.max(1, Math.round(t.bamboo.segments)) * t.bamboo.segmentLength) / 2;
      shape = new RAPIER.Cylinder(h, t.bamboo.radius + 0.06);
      y = h;
    }
    const hits: EntityState[] = [];
    this.world.intersectionsWithShape({ x: g.x, y, z: g.z }, IDENTITY, shape, (c) => {
      const parent = c.parent();
      const e = parent ? this.byBody.get(parent.handle) : undefined;
      if (e && !hits.includes(e)) hits.push(e);
      return true;
    }, RAPIER.QueryFilterFlags.EXCLUDE_FIXED);
    if (hits.some((e) => e.kind === 'body' || e.kind === 'sword')) return false;
    hits.sort((A, B) => A.id - B.id);
    for (const e of hits) if (e.kind === 'prop' && e.stalk !== g.id) this.removeEntity(e);
    return true;
  }

  private markCut(e: EntityState): void {
    if (e.stalk < 0) return;
    const i = this.s.groups.findIndex((g) => g.id === e.stalk);
    if (i < 0 || this.s.groups[i]!.cutTick >= 0) return;
    this.s.groups = this.s.groups.map((g, k) => (k === i ? { ...g, cutTick: this.s.tick } : g));
  }

  // ------------------------------------------------------------ players

  private joinPlayer(slot: number): void {
    const p = this.s.players[slot];
    if (!p) return;
    if (p.active && p.bot) this.removeRagdoll(slot); // a human takes over a dummy's slot
    else if (p.active) return;
    Object.assign(p, this.blankPlayer(slot));
    p.active = true;
    this.spawnRagdoll(p);
  }

  private leavePlayer(slot: number): void {
    const p = this.s.players[slot];
    if (!p || !p.active) return;
    this.removeRagdoll(slot);
    const kept = { kills: p.kills, deaths: p.deaths };
    Object.assign(p, this.blankPlayer(slot), kept);
  }

  /** Remove every body part (attached or severed) and the sword of a slot. */
  private removeRagdoll(slot: number): void {
    for (const e of this.s.entities.filter((x) => x.slot === slot && (x.kind === 'body' || x.kind === 'sword'))) {
      this.removeEntity(e);
    }
  }

  /** Arm IK pole (world): elbows point down, out and a little back. */
  private armPole(yaw: number, side: 1 | -1): V3 {
    return qRotate(yawQuat(yaw), v3(side * 0.6, -1, -0.5));
  }

  /** IK pose of an arm reaching for `hand` (world): centres + orientations of upper arm and forearm. */
  private armPose(shoulder: V3, hand: V3, yaw: number, side: 1 | -1) {
    const { mid: elbow, end, normal } = twoBoneIK(shoulder, hand, UPPER_ARM_LEN, FOREARM_LEN, this.armPole(yaw, side));
    const yu = norm(sub(shoulder, elbow));
    const yf = norm(sub(elbow, end));
    // hinge axis = normal of the arm plane (same X on both bones keeps the elbow hinge consistent).
    // Taken from the IK pole frame: cross(yf, yu) flipped sign whenever the arm went straight,
    // which rolled the upper arm 180 degrees and bent the elbow backwards.
    const xh = normal;
    return {
      elbow, hand: end,
      upper: { pos: scale(add(shoulder, elbow), 0.5), rot: qFromYX(yu, xh) },
      fore: { pos: scale(add(elbow, end), 0.5), rot: qFromYX(yf, xh) },
    };
  }

  private spawnRagdoll(p: PlayerState): void {
    const t = this.tuning;
    const sp = SPAWNS[p.slot]!;
    p.alive = true;
    p.yaw = sp.yaw;
    p.aimU = 0;
    p.aimV = 0;
    p.swU = 0;
    p.swV = 0;
    p.swVU = 0;
    p.swVV = 0;
    p.edge = v3(0, -1, 0);
    p.prevHand = null;
    p.prevTargetCom = null;
    p.prevTargetRot = null;
    p.fallenTicks = 0;
    p.gait = 0;
    p.guarding = false;
    p.guardStart = -1000;
    p.power = 'idle';
    p.stunTicks = 0;
    p.protectTicks = Math.round(this.tuning.combat.spawnProtectSeconds * TICK_RATE);
    p.airTicks = 0;
    p.slideTicks = 0;
    p.jumpCd = 0;
    p.prevBtn = 0;
    const yq = yawQuat(p.yaw);
    const ground = v3(sp.x, 0.03, sp.z);
    const toWorld = (l: V3): V3 => add(ground, qRotate(yq, l));

    // sword pose first: the arms are posed to hold it
    const pelvisPos = toWorld(BONE.pelvis.rest);
    const target = this.swordTarget(p, pelvisPos, swingPose(t, p.stance, 0, 0), false);
    const gripR = add(target.pos, qRotate(target.rot, v3(0, GRIP_R, 0)));
    const gripL = add(target.pos, qRotate(target.rot, v3(0, GRIP_L, 0)));
    const armL = this.armPose(toWorld(BONE.upperArmL.joint!), gripL, p.yaw, 1);
    const armR = this.armPose(toWorld(BONE.upperArmR.joint!), gripR, p.yaw, -1);
    const pose: Partial<Record<Bone, { pos: V3; rot: Q4 }>> = {
      upperArmL: armL.upper, forearmL: armL.fore, upperArmR: armR.upper, forearmR: armR.fore,
    };

    const ents = new Map<Bone, EntityState>();
    for (const d of SKELETON) {
      const ps = pose[d.bone] ?? { pos: toWorld(d.rest), rot: yq };
      const mass = (d.massFrac / MASS_FRAC_TOTAL) * t.body.mass;
      const e = this.meshBody(d.mesh, ps.pos, ps.rot, false, mass / meshVolume(d.mesh), {
        kind: 'body', slot: p.slot, bone: d.bone, end: d.end, tip: d.end ? v3(0, -d.halfLen, 0) : null,
        attached: true, role: d.bone === 'head' ? 'head' : 'body', groups: bodyGroups(p.slot), ccd: false,
        vis: { desc: { t: 'bone', bone: d.bone }, cuts: [], off: v3() },
      })!;
      ents.set(d.bone, e);
    }
    p.pelvisEnt = ents.get('pelvis')!.id;

    const sBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(target.pos.x, target.pos.y, target.pos.z).setRotation(target.rot)
        .setCcdEnabled(true).setCanSleep(false));
    const se = this.addEntity({ kind: 'sword', slot: p.slot, body: sBody.handle, colliders: [], parts: [] });
    p.swordEnt = se.id;
    this.rebuildSword(p);

    // joints from actual placements (so nothing snaps on creation)
    const jointWorld = (b: Bone): V3 =>
      b === 'forearmL' ? armL.elbow : b === 'forearmR' ? armR.elbow : toWorld(BONE[b].joint!);
    for (const d of SKELETON) {
      if (!d.parent) continue;
      const a = ents.get(d.parent)!, c = ents.get(d.bone)!;
      const jw = jointWorld(d.bone);
      this.addJoint(d.hinge ? 'hinge' : 'ball', a, c, this.toLocal(a, jw), this.toLocal(c, jw));
    }
    for (const [bone, hand] of [['forearmL', armL.hand], ['forearmR', armR.hand]] as const) {
      const fe = ents.get(bone)!;
      this.addJoint('grip', fe, se, this.toLocal(fe, hand), this.toLocal(se, hand));
    }
    p.arms = 2;
    p.legs = 2;
  }

  /** World point -> entity-local point (using the live body pose). */
  private toLocal(e: EntityState, w: V3): V3 {
    const b = this.body(e);
    const t = b.translation(), r = b.rotation();
    return qRotate(qConj({ x: r.x, y: r.y, z: r.z, w: r.w }), sub(w, { x: t.x, y: t.y, z: t.z }));
  }

  private toWorldOf(e: EntityState, l: V3): V3 {
    const b = this.body(e);
    const t = b.translation(), r = b.rotation();
    return add({ x: t.x, y: t.y, z: t.z }, qRotate({ x: r.x, y: r.y, z: r.z, w: r.w }, l));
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

  /** Player-local direction -> world direction (local frame is left-handed: x = right). */
  private localToWorld(yaw: number, l: V3): V3 {
    const s = dsin(yaw), c = dcos(yaw);
    return v3(-c * l.x + s * l.z, l.y, s * l.x + c * l.z);
  }

  /** Player-local pose the sword should take this tick (stance swing, guard or power move). */
  private localPose(p: PlayerState): LocalPose {
    const t = this.tuning;
    const m = t.moves;
    if (p.power === 'charge') return powerPose(p.powerStance, 'charge', 0, m.powerSpeed);
    if (p.power === 'release') return powerPose(p.powerStance, 'release', p.powerTicks, m.powerSpeed);
    const base = p.guarding ? guardPose(t, p.guardAngle, p.guardLift) : swingPose(t, p.stance, p.swU, p.swV);
    if (p.power === 'recover') {
      const rec = Math.max(1, Math.round(m.recoverSeconds * TICK_RATE));
      const end = powerPose(p.powerStance, 'release', 1e9, m.powerSpeed);
      const f = Math.min(1, p.powerTicks / rec);
      return blendPose(end, base, f * f * (3 - 2 * f)); // ease in/out: no snap back to the stance
    }
    return base;
  }

  /** World sword target (grip centre + orientation) for a player-local pose, relative to the pelvis. */
  private swordTarget(p: PlayerState, base: V3, pose: LocalPose, updateEdge: boolean, bladeVel?: V3): { pos: V3; rot: Q4 } {
    const a = this.tuning.aim;
    const hand = pose.hand;
    if (updateEdge) {
      const motion = p.prevHand ? sub(hand, p.prevHand) : v3();
      p.prevHand = hand;
      if (pose.edge) p.edge = norm(lerp(p.edge, pose.edge, 0.5), pose.edge);
      else {
        // the blade PLANE follows the motion; take whichever edge sign is closer so reversing a swing
        // doesn't demand a 180-degree wrist roll (cuts are judged on the plane, not the edge sign)
        const toward = (d: V3): V3 => (dot(d, p.edge) < 0 ? scale(d, -1) : d);
        if (len(motion) / DT > a.edgeMinSpeed) {
          p.edge = norm(lerp(p.edge, toward(norm(motion)), Math.min(1, Math.max(0, a.edgeTurnRate))), p.edge);
        }
        // edge assist: turn the edge into where the blade is actually going (world velocity -> player-local),
        // so fast swings land edge-first instead of slapping with the flat
        if (bladeVel && a.edgeAssist > 0) {
          const s = dsin(p.yaw), c = dcos(p.yaw);
          const bl = v3(-c * bladeVel.x + s * bladeVel.z, bladeVel.y, s * bladeVel.x + c * bladeVel.z);
          const perp = sub(bl, scale(pose.axis, dot(bl, pose.axis) / Math.max(1e-6, dot(pose.axis, pose.axis))));
          const sp = len(perp);
          if (sp > a.edgeMinSpeed) {
            const k = Math.min(1, a.edgeAssist) * Math.min(1, sp / Math.max(0.1, this.tuning.cutting.cutSpeedThreshold));
            p.edge = norm(lerp(p.edge, toward(scale(perp, 1 / sp)), k), p.edge);
          }
        }
      }
    }
    const axisLocal = pose.axis;
    let edgePerp = sub(p.edge, scale(axisLocal, dot(p.edge, axisLocal)));
    if (len(edgePerp) < 1e-3) {
      const fb = v3(0, -1, 0.3);
      edgePerp = sub(fb, scale(axisLocal, dot(fb, axisLocal)));
    }
    edgePerp = norm(edgePerp, v3(0, -1, 0));
    const Yw = norm(this.localToWorld(p.yaw, axisLocal));
    const Zw = norm(this.localToWorld(p.yaw, edgePerp));
    const Xw = norm(cross(Yw, Zw));
    return { pos: add(base, this.localToWorld(p.yaw, hand)), rot: qFromBasis(Xw, Yw, cross(Xw, Yw)) };
  }

  // ------------------------------------------------------------ step

  /** Advance one tick. `inputs[slot]` for each player slot (missing => empty input). */
  step(inputs: readonly (Partial<InputFrame> | undefined)[]): void {
    const t = this.tuning;
    const W = this.world;
    const frames = Array.from({ length: MAX_PLAYERS }, (_, i) => sanitizeInput(inputs[i] ?? emptyInput()));

    for (const c of frames[0]!.cmds ?? []) this.applyCommand(c);
    this.syncBots();
    for (const p of this.s.players) if (p.active && p.bot) frames[p.slot] = this.botInput(p);

    W.gravity = { x: 0, y: t.physics.gravity, z: 0 };
    W.numSolverIterations = Math.max(1, Math.round(t.physics.solverIterations));
    W.maxCcdSubsteps = Math.max(1, Math.round(t.physics.maxCcdSubsteps));

    this.expireGhosts();
    this.syncHingeLimits();

    // forces persist in Rapier until reset: clear every actuated body first
    for (const e of this.s.entities) {
      if (e.kind !== 'body' && e.kind !== 'sword') continue;
      const b = this.body(e);
      b.resetForces(false);
      b.resetTorques(false);
    }

    const pre: (PreStep | null)[] = [];
    for (const p of this.s.players) {
      pre.push(null);
      if (!p.active) continue;
      if (swordGeomKey(t) !== p.swordKey) this.rebuildSword(p);
      const sword = this.body(this.byId.get(p.swordEnt)!);
      if (p.alive) this.stepFighter(p, frames[p.slot]!);
      sword.setLinearDamping(t.sword.linearDamping);
      sword.setAngularDamping(t.sword.angularDamping);
      const l = sword.linvel(), a = sword.angvel(), c = sword.worldCom();
      pre[p.slot] = { lin: { x: l.x, y: l.y, z: l.z }, ang: { x: a.x, y: a.y, z: a.z }, com: { x: c.x, y: c.y, z: c.z } };
    }

    W.step();
    this.s.tick++;

    this.processParries(pre);
    this.processClashes(pre);
    this.processWorldHits(pre);
    this.processCuts(pre);
    this.processRespawns();
    this.processProps();
    this.syncEntities();
  }

  /** Collision groups an entity normally has. */
  private baseGroups(e: EntityState): number {
    return e.kind === 'body' ? bodyGroups(e.slot) : GROUPS_PROP;
  }

  /** Fresh cut pieces stop colliding with the cutting sword for a moment, so the swing carries through. */
  private ghostFrom(e: EntityState, slot: number, ticks: number): void {
    if (ticks <= 0 || slot < 0) return;
    const g = this.baseGroups(e);
    const masked = ((g & 0xffff0000) | (g & 0xffff & ~G_SWORD(slot))) >>> 0;
    for (const h of e.colliders) this.world.getCollider(h).setCollisionGroups(masked);
    e.ghostUntil = this.s.tick + ticks;
    e.ghostSlot = slot;
  }

  private expireGhosts(): void {
    for (const e of this.s.entities) {
      if (e.ghostSlot < 0 || this.s.tick < e.ghostUntil) continue;
      const g = this.baseGroups(e);
      for (const h of e.colliders) this.world.getCollider(h).setCollisionGroups(g);
      e.ghostSlot = -1;
      e.ghostUntil = 0;
    }
  }

  private applyCommand(c: SimCommand): void {
    if (c.t === 'join') this.joinPlayer(c.slot);
    else if (c.t === 'leave') this.leavePlayer(c.slot);
    else {
      for (const p of this.s.players) {
        if (!p.active || !p.bot) continue;
        this.removeRagdoll(p.slot);
        Object.assign(p, this.blankPlayer(p.slot), { active: true, bot: true, kills: p.kills, deaths: p.deaths });
        this.spawnRagdoll(p);
      }
    }
  }

  /** Solo: keep `bots.count` AI dummies in slots 1..3. */
  /**
   * Keep `bots.count` AI dummies in free slots 1..3. Online they only stay while the host is alone,
   * unless `bots.online` is on; a joining human evicts the dummy in their slot.
   */
  private syncBots(): void {
    const humans = this.s.players.filter((p) => p.active && !p.bot).length;
    const allowed = this.s.bots && (humans <= 1 || this.tuning.bots.online >= 0.5);
    const want = allowed ? Math.max(0, Math.min(MAX_PLAYERS - 1, Math.round(this.tuning.bots.count))) : 0;
    let have = this.s.players.filter((p) => p.active && p.bot).length;
    for (let slot = MAX_PLAYERS - 1; slot >= 1 && have > want; slot--) {
      const p = this.s.players[slot]!;
      if (p.active && p.bot) {
        this.leavePlayer(slot);
        have--;
      }
    }
    for (let slot = 1; slot < MAX_PLAYERS && have < want; slot++) {
      const p = this.s.players[slot]!;
      if (p.active) continue;
      this.joinPlayer(slot);
      p.bot = true;
      have++;
    }
  }

  /** Attached body pieces of a slot by bone (first piece wins). */
  private boneMap(slot: number): Map<Bone, EntityState> {
    const m = new Map<Bone, EntityState>();
    for (const e of this.s.entities) {
      if (e.slot === slot && e.kind === 'body' && e.attached && e.bone && !m.has(e.bone)) m.set(e.bone, e);
    }
    return m;
  }

  /** PD torque that turns `e` toward `target` (world). */
  private drive(e: EntityState, target: Q4, freq: number, damping: number, maxTorque: number, parent?: EntityState): void {
    const b = this.body(e);
    let qe = qMul(target, qConj(b.rotation()));
    if (qe.w < 0) qe = { x: -qe.x, y: -qe.y, z: -qe.z, w: -qe.w };
    const av = b.angvel();
    const acc = pdAcc(v3(2 * qe.x, 2 * qe.y, 2 * qe.z), v3(-av.x, -av.y, -av.z), freq, damping);
    const I = b.effectiveAngularInertia();
    const tq = clampLen(v3(
      I.m11 * acc.x + I.m12 * acc.y + I.m13 * acc.z,
      I.m21 * acc.x + I.m22 * acc.y + I.m23 * acc.z,
      I.m31 * acc.x + I.m32 * acc.y + I.m33 * acc.z,
    ), maxTorque);
    b.addTorque(tq, true);
    // internal torque: the parent pushes back, like a real muscle (scaled; 0 = pure balance assist)
    const r = this.tuning.body.reaction;
    if (parent && r > 0) this.body(parent).addTorque(scale(tq, -r), true);
  }

  /** Low friction on legs + pelvis while knee-sliding. */
  private setSlideFriction(bones: Map<Bone, EntityState>, friction: number): void {
    for (const b of ['pelvis', 'thighL', 'thighR', 'shinL', 'shinR'] as const) {
      const e = bones.get(b);
      if (e) for (const h of e.colliders) this.world.getCollider(h).setFriction(friction);
    }
  }

  private stepFighter(p: PlayerState, input: InputFrame): void {
    const t = this.tuning;
    const B = t.body;
    const M = t.moves;
    const bones = this.boneMap(p.slot);
    const pelvis = bones.get('pelvis');
    if (!pelvis) return;
    const pb = this.body(pelvis);

    // ---- buttons / timers
    const btn = input.btn;
    const pressed = btn & ~p.prevBtn;
    p.prevBtn = btn;
    const stunned = p.stunTicks > 0;
    if (stunned) p.stunTicks--;
    if (p.protectTicks > 0) p.protectTicks--;
    if (p.jumpCd > 0) p.jumpCd--;
    if (p.airTicks > 0) p.airTicks--;
    if (input.stance >= 1 && input.stance <= 4 && p.power === 'idle') p.stance = input.stance;

    // ---- guard (RMB): pressing it opens the parry window
    const guardHeld = (btn & BTN.GUARD) !== 0 && !stunned && p.arms > 0 && p.power !== 'release';
    if (guardHeld && !p.guarding) p.guardStart = p.bot && !p.botParry ? -1000 : this.s.tick;
    if (p.bot && p.botParry) p.guardStart = this.s.tick;
    p.botParry = false;
    p.guarding = guardHeld;

    // ---- stance power move (Mouse5 / F): hold = wind up, release = strike
    if (stunned || p.arms === 0) {
      p.power = 'idle';
    } else if (p.power === 'idle' || p.power === 'charge') {
      if ((btn & BTN.POWER) !== 0 && !p.guarding) {
        if (p.power === 'idle') {
          p.power = 'charge';
          p.powerStance = p.stance;
          p.powerTicks = 0;
        } else {
          p.powerTicks++;
        }
      } else if (p.power === 'charge') {
        const ready = p.powerTicks >= Math.round(M.powerMinCharge * TICK_RATE);
        p.power = ready ? 'release' : 'idle';
        p.powerTicks = 0;
      }
    } else if (p.power === 'release') {
      if (++p.powerTicks >= powerTicks(p.powerStance, M.powerSpeed)) {
        p.power = 'recover';
        p.powerTicks = 0;
      }
    } else if (++p.powerTicks >= Math.max(1, Math.round(M.recoverSeconds * TICK_RATE))) {
      p.power = 'idle';
    }

    // ---- mouse: guard angle, free swing (LMB) or drift back to the stance pose
    const ax = input.aimDX / MOUSE_FIXED, ay = input.aimDY / MOUSE_FIXED;
    if (p.guarding) {
      p.guardAngle = Math.max(-1.4, Math.min(1.4, p.guardAngle + ax * M.guardSensitivity));
      p.guardLift = Math.max(-0.35, Math.min(0.4, p.guardLift - ay * M.guardSensitivity * 0.5));
    } else if ((btn & BTN.SWING) !== 0 && p.power === 'idle') {
      p.aimU += ax * t.aim.sensitivity;
      p.aimV -= ay * t.aim.sensitivity;
      if (t.aim.returnToCenter > 0) {
        const k = Math.min(1, t.aim.returnToCenter * DT);
        p.aimU -= p.aimU * k;
        p.aimV -= p.aimV * k;
      }
      const r2 = p.aimU * p.aimU + p.aimV * p.aimV;
      if (r2 > 1) {
        const r = Math.sqrt(r2);
        p.aimU /= r;
        p.aimV /= r;
      }
    } else {
      const k = Math.min(1, M.idleReturn * DT);
      p.aimU -= p.aimU * k;
      p.aimV -= p.aimV * k;
    }
    this.followSwing(p);
    const pose = this.localPose(p);

    // ---- heading
    p.yaw -= (input.lookDX / MOUSE_FIXED) * t.player.lookSensitivity;
    p.yaw -= input.turn * t.player.turnKeySpeed * DT;
    while (p.yaw > PI) p.yaw -= TAU;
    while (p.yaw < -PI) p.yaw += TAU;
    const yq = yawQuat(p.yaw);
    const left = qRotate(yq, AXIS_X);

    // ---- balance: hover spring holds the pelvis up, horizontal force walks
    let mass = 0;
    for (const e of bones.values()) mass += this.body(e).mass();
    const pp = pb.translation();
    const pv = pb.linvel();
    const legFactor = p.legs >= 2 ? 1 : p.legs === 1 ? B.oneLegSpeed : B.noLegSpeed;
    const hStand = p.legs >= 2 ? B.standHeight : p.legs === 1 ? B.kneelHeight : B.crawlHeight;
    const hit = this.world.castRay(new RAPIER.Ray({ x: pp.x, y: pp.y, z: pp.z }, { x: 0, y: -1, z: 0 }),
      B.standHeight + 0.5, true, undefined, GROUND_RAY);
    const grounded = hit !== null && hit.timeOfImpact < hStand + 0.25;
    const up = qRotate(pb.rotation(), AXIS_Y);
    p.fallenTicks = up.y < 0.6 ? p.fallenTicks + 1 : 0;
    let move = this.localToWorld(p.yaw, v3(input.moveX, 0, input.moveZ));
    move = clampLen(move, 1);
    const hSpeed = Math.sqrt(pv.x * pv.x + pv.z * pv.z);

    // jump: launch every attached part so the whole body leaves the ground together
    if ((pressed & BTN.JUMP) !== 0 && grounded && p.jumpCd === 0 && p.legs > 0 && !stunned) {
      for (const e of bones.values()) {
        const b = this.body(e);
        b.applyImpulse(v3(0, b.mass() * (M.jumpSpeed - b.linvel().y), 0), true);
      }
      p.airTicks = Math.round(M.airSeconds * TICK_RATE);
      p.jumpCd = Math.round(M.jumpCooldown * TICK_RATE);
      if (p.slideTicks > 0) {
        p.slideTicks = 0;
        this.setSlideFriction(bones, 0.5);
      }
    }
    // knee slide: needs speed; boosts forward, then glides with low friction
    if ((pressed & BTN.SLIDE) !== 0 && grounded && p.slideTicks === 0 && hSpeed >= M.slideMinSpeed && p.legs > 0 && p.airTicks === 0) {
      const dir = scale(v3(pv.x, 0, pv.z), 1 / hSpeed);
      for (const e of bones.values()) {
        const b = this.body(e);
        b.applyImpulse(scale(dir, b.mass() * M.slideBoost), true);
      }
      p.slideTicks = Math.round(M.slideSeconds * TICK_RATE);
      this.setSlideFriction(bones, M.slideFriction);
    }
    const sliding = p.slideTicks > 0;
    if (sliding && --p.slideTicks === 0) this.setSlideFriction(bones, 0.5);

    const sprint = (btn & BTN.SPRINT) !== 0 && p.legs >= 2 ? M.sprintMul : 1;
    const vt = scale(move, t.player.moveSpeed * legFactor * sprint);
    if (hit && p.airTicks === 0) {
      const height = hit.timeOfImpact;
      const hTarget = sliding ? M.slideHeight : hStand;
      let fy = mass * (pdAcc(v3(0, hTarget - height, 0), v3(0, -pv.y, 0), B.hoverFrequency, B.hoverDamping).y - t.physics.gravity);
      fy = Math.max(0, Math.min(fy, mass * 40));
      const fh = sliding
        ? v3(-mass * M.slideDrag * pv.x, 0, -mass * M.slideDrag * pv.z)
        : clampLen(v3(mass * B.moveGain * (vt.x - pv.x), 0, mass * B.moveGain * (vt.z - pv.z)), B.maxMoveForce);
      pb.addForce(v3(fh.x, fy, fh.z), true);
    } else if (!hit || p.airTicks > 0) {
      const fh = clampLen(v3(mass * B.moveGain * M.airControl * (vt.x - pv.x), 0, mass * B.moveGain * M.airControl * (vt.z - pv.z)),
        B.maxMoveForce * M.airControl);
      pb.addForce(fh, true);
    }
    p.gait += hSpeed * B.gaitFrequency * DT;
    if (p.gait > TAU) p.gait -= TAU;

    // ---- posture
    const getUp = 1 + B.getUpBoost * Math.min(1, p.fallenTicks / Math.max(1, B.getUpSeconds * TICK_RATE));
    const twist = -pose.hand.x * B.torsoTwist; // sword to the right => torso turns right
    const lean = sliding ? qAxisAngle(left, -0.3) : IDENTITY; // lean back on the knees
    this.drive(pelvis, yq, B.uprightFrequency, B.uprightDamping, B.maxUprightTorque * getUp);
    // extra heading hold: foot friction off the centre line yawed the hips ~25 degrees per stride
    if (B.yawHoldFrequency > 0 && p.fallenTicks === 0) {
      const f = qRotate(pb.rotation(), v3(0, 0, 1));
      const fl = Math.sqrt(f.x * f.x + f.z * f.z);
      if (fl > 0.3) {
        const tx = dsin(p.yaw), tz = dcos(p.yaw);
        const sinErr = (f.z * tx - f.x * tz) / fl; // (actual x target).y on the ground plane
        const wy = pb.angvel().y;
        const acc = pdAcc(v3(0, sinErr, 0), v3(0, -wy, 0), B.yawHoldFrequency, 1).y;
        const I = pb.effectiveAngularInertia();
        const ty = Math.max(-B.maxUprightTorque, Math.min(B.maxUprightTorque, I.m22 * acc * 4));
        pb.addTorque(v3(0, ty, 0), true);
      }
    }
    const torso = bones.get('torso');
    if (torso) this.drive(torso, qMul(lean, yawQuat(p.yaw + twist)), B.uprightFrequency, B.uprightDamping, B.maxUprightTorque * getUp);
    const head = bones.get('head');
    if (head && torso) this.drive(head, yawQuat(p.yaw + twist * 0.5), B.limbFrequency, B.limbDamping, B.limbMaxTorque, torso);

    // legs: gait, kneeling slide, or tucked in the air
    const stride = Math.min(1, hSpeed / Math.max(0.1, t.player.moveSpeed));
    for (const [thighB, shinB, phase] of [['thighL', 'shinL', 0], ['thighR', 'shinR', PI]] as const) {
      let sw: number, knee: number;
      if (sliding) {
        sw = 0.25;
        knee = 1.75;
      } else if (p.airTicks > 0) {
        sw = phase === 0 ? 0.6 : 0.2;
        knee = 1.1;
      } else {
        sw = dsin(p.gait + phase) * B.gaitSwing * stride;
        knee = 0.08 + B.kneeBend * stride * Math.max(0, dsin(p.gait + phase + PI / 2));
      }
      const thigh = bones.get(thighB), shin = bones.get(shinB);
      if (thigh) this.drive(thigh, qMul(qAxisAngle(left, -sw), yq), B.limbFrequency, B.limbDamping, B.limbMaxTorque, pelvis);
      if (shin) this.drive(shin, qMul(qAxisAngle(left, -sw + knee), yq), B.limbFrequency, B.limbDamping, B.limbMaxTorque, thigh);
    }

    // ---- sword + arms
    const phaseMul = p.power === 'release' ? M.powerBoost : p.power === 'recover' ? M.recoverStrength : 1;
    const strength = (stunned ? 0.2 : 1) * phaseMul;
    const target = this.stepSword(p, { x: pp.x, y: pp.y, z: pp.z }, pose, strength);
    if (target && torso) {
      const armTorque = B.armMaxTorque * (stunned ? 0.3 : 1) * phaseMul;
      for (const [side, upB, foreB, gripY] of [[1, 'upperArmL', 'forearmL', GRIP_L], [-1, 'upperArmR', 'forearmR', GRIP_R]] as const) {
        const upper = bones.get(upB);
        if (!upper) continue;
        const shoulder = this.toWorldOf(torso, sub(BONE[upB].joint!, BONE.torso.rest));
        const grip = add(target.pos, qRotate(target.rot, v3(0, gripY, 0)));
        const ap = this.armPose(shoulder, grip, p.yaw, side);
        this.drive(upper, ap.upper.rot, B.armFrequency, B.limbDamping, armTorque, torso);
        const fore = bones.get(foreB);
        if (fore) this.drive(fore, ap.fore.rot, B.armFrequency, B.limbDamping, armTorque, upper);
      }
    }
  }

  /**
   * The swing point chases the mouse aim like a body would: a critically damped spring with capped
   * acceleration and speed. Fast flicks become a wind-up, a committed arc and a deceleration instead
   * of an instant teleport of the target (which made swings too quick and wobbly).
   */
  private followSwing(p: PlayerState): void {
    const a = this.tuning.aim;
    if (a.swingFollow <= 0) {
      p.swU = p.aimU;
      p.swV = p.aimV;
      p.swVU = 0;
      p.swVV = 0;
      return;
    }
    const w = 2 * PI * a.swingFollow;
    const kp = w * w, kd = 2 * w;
    const den = 1 + kd * DT + kp * DT * DT;
    let au = (kp * (p.aimU - p.swU) - (kp * DT + kd) * p.swVU) / den;
    let av = (kp * (p.aimV - p.swV) - (kp * DT + kd) * p.swVV) / den;
    const al = Math.sqrt(au * au + av * av);
    if (al > a.swingAccel && al > 0) {
      au *= a.swingAccel / al;
      av *= a.swingAccel / al;
    }
    let vu = p.swVU + au * DT, vv = p.swVV + av * DT;
    const vl = Math.sqrt(vu * vu + vv * vv);
    if (vl > a.swingSpeed && vl > 0) {
      vu *= a.swingSpeed / vl;
      vv *= a.swingSpeed / vl;
    }
    p.swVU = vu;
    p.swVV = vv;
    p.swU += vu * DT;
    p.swV += vv * DT;
  }

  /** Sword PD toward the pose. Returns the world target (null when disarmed). */
  private stepSword(p: PlayerState, base: V3, pose: LocalPose, strengthMul: number): { pos: V3; rot: Q4 } | null {
    const t = this.tuning;
    const pd = t.pd;
    const se = this.byId.get(p.swordEnt)!;
    const body = this.body(se);
    // blade velocity at ~2/3 of its length (where most cuts land)
    const cop = this.toWorldOf(se, v3(0, t.sword.gripLength / 2 + 0.024 + t.sword.bladeLength * 0.65, 0));
    const bv = body.velocityAtPoint(cop);
    const target = this.swordTarget(p, base, pose, true, p.arms > 0 ? { x: bv.x, y: bv.y, z: bv.z } : undefined);
    const d = this.debug[p.slot]!;
    d.targetPos = target.pos;
    d.targetRot = target.rot;
    d.aimU = p.aimU;
    d.aimV = p.aimV;
    if (p.arms <= 0) {
      d.forceUsed = 0;
      d.torqueUsed = 0;
      p.prevTargetCom = null;
      p.prevTargetRot = null;
      return null;
    }
    const strength = (p.arms >= 2 ? 1 : t.body.oneArmForce) * strengthMul;

    // the sword drags the arms along: count part of their mass so the PD gains still mean "how fast"
    let armMass = 0;
    for (const e of this.s.entities) {
      if (e.slot === p.slot && e.kind === 'body' && e.attached && (e.bone.startsWith('upperArm') || e.bone.startsWith('forearm'))) {
        armMass += this.body(e).mass();
      }
    }
    const mass = body.mass() + armMass * pd.armMassComp;
    const com = body.worldCom();
    const targetCom = add(target.pos, qRotate(target.rot, body.localCom()));
    const targetVel = p.prevTargetCom ? scale(sub(targetCom, p.prevTargetCom), pd.velocityFeedforward / DT) : v3();
    p.prevTargetCom = targetCom;
    let force = scale(pdAcc(sub(targetCom, com), sub(targetVel, body.linvel()), pd.posFrequency, pd.posDampingRatio), mass);
    force = { x: force.x, y: force.y - body.mass() * t.physics.gravity * pd.gravityComp, z: force.z };
    force = clampLen(force, pd.maxForce * strength);

    let qe = qMul(target.rot, qConj(body.rotation()));
    if (qe.w < 0) qe = { x: -qe.x, y: -qe.y, z: -qe.z, w: -qe.w };
    const rotErr = v3(2 * qe.x, 2 * qe.y, 2 * qe.z);
    let targetAngVel = v3();
    if (p.prevTargetRot) {
      let qd = qMul(target.rot, qConj(p.prevTargetRot));
      if (qd.w < 0) qd = { x: -qd.x, y: -qd.y, z: -qd.z, w: -qd.w };
      targetAngVel = scale(v3(qd.x, qd.y, qd.z), (2 * pd.velocityFeedforward) / DT);
    }
    p.prevTargetRot = target.rot;
    const angAcc = pdAcc(rotErr, sub(targetAngVel, body.angvel()), pd.rotFrequency, pd.rotDampingRatio);
    const I = body.effectiveAngularInertia();
    const torque = clampLen(v3(
      I.m11 * angAcc.x + I.m12 * angAcc.y + I.m13 * angAcc.z,
      I.m21 * angAcc.x + I.m22 * angAcc.y + I.m23 * angAcc.z,
      I.m31 * angAcc.x + I.m32 * angAcc.y + I.m33 * angAcc.z,
    ), pd.maxTorque * strength);

    body.addForce(force, true);
    body.addTorque(add(torque, this.edgeRollTorque(body, bv, pose.edge !== null)), true);
    d.forceUsed = len(force) / Math.max(1e-6, pd.maxForce);
    d.torqueUsed = len(torque) / Math.max(1e-6, pd.maxTorque);
    return target;
  }

  /**
   * Wrist roll: extra torque about the blade's ACTUAL axis that turns its edge (either side) into
   * the blade's real velocity. The main PD lags in roll during fast swings, which made hard hits
   * land flat and bounce off.
   */
  private edgeRollTorque(body: RAPIER.RigidBody, vel: V3, forcedEdge: boolean): V3 {
    const a = this.tuning.aim;
    if (a.edgeAssist <= 0 || forcedEdge) return v3();
    const r = body.rotation();
    const A = qRotate(r, AXIS_Y);
    const E = qRotate(r, v3(0, 0, 1));
    const vp = sub(vel, scale(A, dot(vel, A)));
    const sp = len(vp);
    if (sp < a.edgeMinSpeed) return v3();
    let e = scale(vp, 1 / sp);
    if (dot(e, E) < 0) e = scale(e, -1);
    const sinErr = dot(cross(E, e), A);
    const w = body.angvel();
    const wAxis = dot({ x: w.x, y: w.y, z: w.z }, A);
    const gain = Math.min(1, a.edgeAssist) * Math.min(1, sp / Math.max(0.1, this.tuning.cutting.cutSpeedThreshold));
    const acc = pdAcc(scale(A, sinErr), scale(A, -wAxis), a.edgeRollFrequency, 1);
    const I = body.effectiveAngularInertia();
    const tq = v3(
      I.m11 * acc.x + I.m12 * acc.y + I.m13 * acc.z,
      I.m21 * acc.x + I.m22 * acc.y + I.m23 * acc.z,
      I.m31 * acc.x + I.m32 * acc.y + I.m33 * acc.z,
    );
    // keep only the roll component (inertia can mix axes)
    return scale(A, dot(tq, A) * gain);
  }

  // ------------------------------------------------------------ AI dummies (deterministic, solo only)

  /** Sword tip position + velocity of a slot, read straight from the bodies (never from `debug`). */
  private swordTip(p: PlayerState): { pos: V3; vel: V3 } | null {
    const se = this.byId.get(p.swordEnt);
    if (!se) return null;
    const pos = this.toWorldOf(se, this.tipLocal());
    const v = this.body(se).velocityAtPoint(pos);
    return { pos, vel: { x: v.x, y: v.y, z: v.z } };
  }

  private botInput(p: PlayerState): InputFrame {
    const f = emptyInput();
    const B = this.tuning.bots;
    const M = this.tuning.moves;
    if (p.botCd > 0) p.botCd--;
    if (!p.alive) return f;
    const me = this.byId.get(p.pelvisEnt);
    if (!me) return f;
    const mePos = this.toWorldOf(me, v3());
    // nearest living human
    let target: PlayerState | undefined;
    let best = Infinity;
    for (const o of this.s.players) {
      if (!o.active || !o.alive || o.bot) continue;
      const oe = this.byId.get(o.pelvisEnt);
      if (!oe) continue;
      const d = sub(oe.pos, mePos);
      const d2 = d.x * d.x + d.z * d.z;
      if (d2 < best) {
        best = d2;
        target = o;
      }
    }
    const tp = target ? this.byId.get(target.pelvisEnt) : undefined;
    if (!target || !tp) return f;
    const to = sub(this.toWorldOf(tp, v3()), mePos);
    to.y = 0;
    const dist = len(to);
    const fwd = v3(dsin(p.yaw), 0, dcos(p.yaw));
    const right = v3(-dcos(p.yaw), 0, dsin(p.yaw));
    const side = dot(to, right), ahead = dot(to, fwd);
    f.turn = ahead < 0 ? 1 : side > 0.12 * dist ? 1 : side < -0.12 * dist ? -1 : 0;
    if (B.approach >= 0.5) f.moveZ = dist > 1.6 ? 1 : dist < 0.9 ? -1 : 0;

    // threat = the player's blade tip close and moving fast
    const tip = this.swordTip(target);
    const threatDist = tip ? len(sub(tip.pos, mePos)) : 99;
    const threatSpeed = tip ? len(tip.vel) : 0;
    const threat = threatDist < 1.7 && threatSpeed > 3;
    p.botThreat = threat ? p.botThreat + 1 : 0;
    const attacking = !(threat && tip && (B.block >= 0.5 || B.parry >= 0.5)) && B.attack >= 0.5 && dist < 2 && p.botCd === 0;
    if (!attacking && p.botCharge > 0) {
      // an interrupted attack starts over next time (no resuming mid-swing)
      p.botCharge = 0;
      p.botSlash = 0;
    }
    if (threat && tip && (B.block >= 0.5 || B.parry >= 0.5)) {
      f.btn |= BTN.GUARD;
      const rel = sub(tip.pos, mePos);
      const angle = Math.max(-1.2, Math.min(1.2, dot(rel, right) * 2.5));
      const lift = Math.max(-0.3, Math.min(0.35, (rel.y - M.guardHeight) * 0.8));
      const sens = Math.max(1e-4, M.guardSensitivity);
      f.aimDX = Math.round(((angle - p.guardAngle) / sens) * MOUSE_FIXED);
      f.aimDY = Math.round((-(lift - p.guardLift) / (sens * 0.5)) * MOUSE_FIXED);
      const react = Math.max(1, Math.round(B.reactionSeconds * TICK_RATE));
      if (B.parry >= 0.5 && p.botThreat === react && this.rng.next() < B.parryChance) p.botParry = true;
    } else if (B.attack >= 0.5 && dist < 2 && p.botCd === 0) {
      if (p.botCharge === 0) {
        // pick: a free LMB slash (pattern 1..4) or a stance power move (0)
        p.botSlash = this.rng.next() < 0.6 ? 1 + Math.floor(this.rng.next() * BOT_SLASHES.length) : 0;
        if (p.botSlash === 0) f.stance = 1 + Math.floor(this.rng.next() * 4);
      }
      p.botCharge++;
      const done = (): void => {
        p.botCharge = 0;
        p.botSlash = 0;
        p.botCd = Math.round(B.attackCooldown * TICK_RATE * (0.7 + 0.6 * this.rng.next()));
      };
      if (p.botSlash > 0) {
        // wind up to the start of the cut, then drive the aim through it
        const [u0, v0, u1, v1] = BOT_SLASHES[p.botSlash - 1]!;
        const wind = 16, strike = 8;
        const [tu, tv] = p.botCharge <= wind ? [u0, v0] : [u1, v1];
        const steps = p.botCharge <= wind ? 4 : 2;
        const sens = Math.max(1e-5, this.tuning.aim.sensitivity);
        f.btn |= BTN.SWING;
        f.aimDX = Math.round((((tu - p.aimU) / steps) / sens) * MOUSE_FIXED);
        f.aimDY = Math.round(((-(tv - p.aimV) / steps) / sens) * MOUSE_FIXED);
        if (p.botCharge >= wind + strike + 10) done();
      } else if (p.botCharge < 18) {
        f.btn |= BTN.POWER; // wind up a power move, release after ~0.3 s
      } else {
        done();
      }
    }
    return f;
  }

  // ------------------------------------------------------------ blade contacts

  /**
   * World contact points between a blade and another collider, taken on the OTHER collider's surface.
   * Manifold points are collider-local from the narrow phase (before integration); mapping them with
   * the blade's post-step pose shifted them by the whole swing distance of that tick.
   */
  private bladeContacts(blade: RAPIER.Collider, other: RAPIER.Collider): V3[] {
    const pts: V3[] = [];
    const ot = other.translation(), or = other.rotation();
    this.world.contactPair(blade, other, (m, flipped) => {
      for (let i = 0; i < m.numContacts(); i++) {
        if (m.contactDist(i) > 0.01) continue;
        const lp = flipped ? m.localContactPoint1(i) : m.localContactPoint2(i);
        if (!lp) continue;
        pts.push(add({ x: ot.x, y: ot.y, z: ot.z }, qRotate(or, lp)));
      }
    });
    return pts;
  }

  private static velAt(pre: PreStep, pt: V3): V3 {
    return add(pre.lin, cross(pre.ang, sub(pt, pre.com)));
  }

  /** Guard pressed shortly before an enemy blade hits your sword = parry: attacker stunned + disarmed swing. */
  private processParries(pre: (PreStep | null)[]): void {
    const M = this.tuning.moves;
    const win = Math.max(1, Math.round(M.parryWindow * TICK_RATE));
    for (const d of this.s.players) {
      const pd = pre[d.slot];
      if (!d.active || !d.alive || !d.guarding || !pd || this.s.tick - d.guardStart > win) continue;
      const ds = this.byId.get(d.swordEnt);
      if (!ds) continue;
      for (const a of this.s.players) {
        const pa = pre[a.slot];
        if (a === d || !a.active || !a.alive || a.stunTicks > 0 || !pa) continue;
        const as = this.byId.get(a.swordEnt);
        if (!as) continue;
        const aBlade = this.world.getCollider(as.colliders[2]!);
        let hitPt: V3 | null = null;
        for (const h of ds.colliders) {
          const pts = this.bladeContacts(aBlade, this.world.getCollider(h));
          if (pts.length) {
            hitPt = pts[0]!;
            break;
          }
        }
        if (!hitPt) continue;
        const va = Sim.velAt(pa, hitPt);
        if (len(sub(va, Sim.velAt(pd, hitPt))) < M.parrySpeed) continue;
        a.stunTicks = Math.max(1, Math.round(M.stunSeconds * TICK_RATE));
        a.power = 'idle';
        const away = norm(add(scale(norm(va), -1), v3(0, 0.6, 0)), v3(0, 1, 0));
        this.body(as).applyImpulse(scale(away, M.parryImpulse), true);
        this.emit({ t: 'parry', tick: this.s.tick, pos: hitPt, slot: d.slot });
        d.parries++;
        d.guardStart = -1000; // one parry per press
        break;
      }
    }
  }

  /** Blade-on-sword contacts at speed: events only (sparks / clang), no gameplay effect. */
  private processClashes(pre: (PreStep | null)[]): void {
    const P = this.s.players;
    for (let i = 0; i < P.length; i++) {
      const pa = P[i]!, va = pre[i];
      if (!pa.active || !va) continue;
      const sa = this.byId.get(pa.swordEnt);
      if (!sa) continue;
      const blade = this.world.getCollider(sa.colliders[2]!);
      for (let j = 0; j < P.length; j++) {
        const pb = P[j]!, vb = pre[j];
        if (j === i || !pb.active || !vb) continue;
        const sb = this.byId.get(pb.swordEnt);
        if (!sb) continue;
        // blade i vs every collider of sword j; for blade-on-blade only report once (i < j)
        for (let k = 0; k < sb.colliders.length; k++) {
          if (k === 2 && j < i) continue;
          const pts = this.bladeContacts(blade, this.world.getCollider(sb.colliders[k]!));
          if (!pts.length) continue;
          const speed = len(sub(Sim.velAt(va, pts[0]!), Sim.velAt(vb, pts[0]!)));
          if (speed > 2.5) this.emit({ t: 'clash', tick: this.s.tick, pos: pts[0]!, speed, a: i, b: j });
          break;
        }
      }
    }
  }

  /** Blade striking posts / the ground: events only (sparks, clank). */
  private processWorldHits(pre: (PreStep | null)[]): void {
    for (const p of this.s.players) {
      const ps = pre[p.slot];
      if (!p.active || !ps) continue;
      const se = this.byId.get(p.swordEnt);
      if (!se) continue;
      const blade = this.world.getCollider(se.colliders[2]!);
      const hits: EntityState[] = [];
      this.world.contactPairsWith(blade, (other) => {
        const parent = other.parent();
        const e = parent ? this.byBody.get(parent.handle) : undefined;
        if (e && (e.kind === 'post' || e.kind === 'ground') && !hits.includes(e)) hits.push(e);
      });
      hits.sort((A, B) => A.id - B.id);
      for (const e of hits) {
        const pts = this.bladeContacts(blade, this.world.getCollider(e.colliders[0]!));
        if (!pts.length) continue;
        const speed = len(Sim.velAt(ps, pts[0]!));
        if (speed > 3) this.emit({ t: 'hit', tick: this.s.tick, pos: pts[0]!, speed, role: e.kind === 'post' ? 'post' : 'ground' });
      }
    }
  }

  private processCuts(pre: (PreStep | null)[]): void {
    const c = this.tuning.cutting;
    const M = this.tuning.moves;
    for (const p of this.s.players) {
      const ps = pre[p.slot];
      if (!p.active || !p.alive || !ps) continue;
      const se = this.byId.get(p.swordEnt);
      if (!se) continue;
      const blade = this.world.getCollider(se.colliders[2]!);
      const swordBody = this.body(se);
      const sr = swordBody.rotation();
      const axis = qRotate(sr, AXIS_Y);
      const flat = qRotate(sr, AXIS_X);
      const tipAlong = this.tipLocal().y;

      const cands: EntityState[] = [];
      this.world.contactPairsWith(blade, (other) => {
        const parent = other.parent();
        const e = parent ? this.byBody.get(parent.handle) : undefined;
        if (e && (e.kind === 'prop' || e.kind === 'body') && e.cuttable && e.mesh && !cands.includes(e)) cands.push(e);
      });
      cands.sort((A, B) => A.id - B.id);

      let cuts = 0;
      for (const e of cands) {
        if (cuts >= 3 || this.s.entities.length + 2 > c.maxEntities) break;
        if (!this.byId.has(e.id)) continue;
        // training dummies with attacks off only block: their sword never wounds;
        // freshly spawned fighters can't be cut for a moment
        if (e.kind === 'body' && p.bot && this.tuning.bots.attack < 0.5) continue;
        if (e.kind === 'body' && (this.s.players[e.slot]?.protectTicks ?? 0) > 0) continue;
        const targetBody = this.body(e);
        const pts = this.bladeContacts(blade, this.world.getCollider(e.colliders[0]!));
        if (pts.length === 0) continue;
        const pt = pts[0]!;
        const tv = targetBody.velocityAtPoint(pt);
        const rel = sub(Sim.velAt(ps, pt), { x: tv.x, y: tv.y, z: tv.z });
        const speed = len(rel);
        if (speed < 1e-6) continue;
        const dir = scale(rel, 1 / speed);

        // impale: tip-first hit along the blade on a body part
        const along = dot(sub(pt, this.toWorldOf(se, v3())), axis);
        if (e.kind === 'body' && tipAlong - along < 0.18 && dot(dir, axis) >= M.thrustAlign && speed >= M.thrustSpeed) {
          const victim = this.s.players[e.slot];
          if (e.bone && BONE[e.bone].vital && e.attached && victim?.alive) {
            this.kill(victim, p.slot);
            this.emit({ t: 'cut', tick: this.s.tick, pos: pt, normal: axis, vel: rel, role: 'body', slot: e.slot, by: p.slot });
            this.body(e).applyImpulse(scale(axis, speed * 2), true);
            cuts++;
          } else {
            // sever across the limb at the hit point
            const plane = { point: pt, normal: qRotate(targetBody.rotation(), AXIS_Y) };
            if (this.cutEntity(e, plane, rel, p.slot)) {
              cuts++;
              p.lastCut = plane;
            }
          }
          continue;
        }

        const role = e.parts[0]?.role ?? 'box';
        const blunt = (): void => {
          if (speed > 2) this.emit({ t: 'hit', tick: this.s.tick, pos: pt, speed, role });
        };
        if (speed < c.cutSpeedThreshold) {
          blunt();
          continue;
        }
        // flat of the blade = just a slap; the harder the hit, the more off-angle it may be and still cut
        const fast = Math.min(1, Math.max(0, (speed - c.cutSpeedThreshold) / Math.max(1e-3, c.fastCutSpeed - c.cutSpeedThreshold)));
        const tol = c.edgeTolerance + (Math.max(c.edgeTolerance, c.fastEdgeTolerance) - c.edgeTolerance) * fast;
        if (Math.abs(dot(dir, flat)) > tol) {
          blunt();
          continue;
        }
        // cut along the blade's own plane (through its centre line); if that misses the target
        // (glancing contact), fall back to the plane the blade sweeps (axis x motion), through the
        // centre line and then through the contact point
        const bt = blade.translation();
        const centre = { x: bt.x, y: bt.y, z: bt.z };
        const planes: Plane[] = [{ point: centre, normal: flat }];
        const n = cross(axis, dir);
        if (len(n) > 1e-3) planes.push({ point: centre, normal: norm(n) }, { point: pt, normal: norm(n) });
        for (const plane of planes) {
          if (this.cutEntity(e, plane, rel, p.slot)) {
            cuts++;
            p.lastCut = plane;
            break;
          }
        }
      }
      if (cuts > 0) {
        const k = 1 - c.cutDrag;
        swordBody.setLinvel(scale(ps.lin, k), true);
        swordBody.setAngvel(scale(ps.ang, k), true);
      }
    }
  }

  /** Slice a prop or body part by a world-space plane. Returns false if the cut was rejected. */
  private cutEntity(e: EntityState, plane: Plane, bladeVel: V3, attacker: number): boolean {
    const c = this.tuning.cutting;
    const body = this.body(e);
    const tp = body.translation(), tr = body.rotation();
    const tPos = { x: tp.x, y: tp.y, z: tp.z };
    const tRot = { x: tr.x, y: tr.y, z: tr.z, w: tr.w };
    const inv = qConj(tRot);
    const local: Plane = { point: qRotate(inv, sub(plane.point, tPos)), normal: qRotate(inv, plane.normal) };
    const halves = sliceConvexMesh(e.mesh!, local);
    if (!halves) return false;
    const vf = meshVolume(halves.front), vb = meshVolume(halves.back);
    const isBody = e.kind === 'body';
    const minVol = isBody ? c.minLimbFraction * (vf + vb) : c.minPieceVolume;
    if (vf < minVol || vb < minVol) return false;
    const side = (l: V3): boolean => dot(sub(l, local.point), local.normal) >= 0; // true = front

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
    const pvis = e.parts[0]?.vis;
    const groupsOf = isBody ? bodyGroups(e.slot) : GROUPS_PROP;

    const made: { ent: EntityState; centre: V3; front: boolean }[] = [];
    for (const [half, sign, rooted] of [[halves.front, 1, frontRooted], [halves.back, -1, wasFixed && !frontRooted]] as const) {
      const centre = meshCentroid(half);
      const mesh = translateMesh(half, centre);
      const pos = add(tPos, qRotate(tRot, centre));
      const front = sign === 1;
      const hasTip = e.tip !== null && side(e.tip) === front;
      const vis: VisRef | undefined = pvis && {
        desc: pvis.desc,
        cuts: [...pvis.cuts, { point: add(local.point, pvis.off), normal: scale(local.normal, sign) }],
        off: add(pvis.off, centre),
      };
      const piece = this.meshBody(mesh, pos, tRot, rooted, e.density, {
        kind: e.kind, slot: e.slot, role, groups: groupsOf, ccd: !isBody, vis,
        // seg is kept on every piece (render: leaves on the top segment); only rooted ones keep the group
        stalk: rooted ? e.stalk : -1, seg: e.seg,
        bone: e.bone, end: hasTip ? e.end : '', tip: hasTip ? sub(e.tip!, centre) : null, attached: e.attached,
      });
      if (!piece) {
        for (const m of made) this.removeEntity(m.ent);
        return false;
      }
      made.push({ ent: piece, centre, front });
      this.ghostFrom(piece, attacker, Math.round(c.ghostSeconds * TICK_RATE));
      if (!rooted) {
        const pb = this.body(piece);
        const base = wasFixed ? v3() : add({ x: lin.x, y: lin.y, z: lin.z }, cross({ x: ang.x, y: ang.y, z: ang.z }, sub(pos, tPos)));
        pb.setLinvel(add(add(base, scale(plane.normal, sign * c.separation)), scale(bladeVel, 0.1)), true);
        pb.setAngvel({ x: ang.x, y: ang.y, z: ang.z }, true);
      }
    }

    this.markCut(e);
    if (wasFixed && e.stalk >= 0) {
      for (const o of this.s.entities) {
        if (o.stalk === e.stalk && o.seg > e.seg) {
          const ob = this.body(o);
          if (ob.isFixed()) ob.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
          o.stalk = -1;
        }
      }
    }

    // joints of a body part move to whichever piece holds their anchor
    const oldJoints = this.s.joints.filter((j) => j.a === e.id || j.b === e.id);
    this.removeEntity(e);
    const pieceFor = (l: V3) => made.find((m) => m.front === side(l))!;
    for (const j of oldJoints) {
      const onA = j.a === e.id;
      const anchor = onA ? j.la : j.lb;
      const pc = pieceFor(anchor);
      const other = this.byId.get(onA ? j.b : j.a);
      if (!other) continue;
      const moved = sub(anchor, pc.centre);
      if (onA) this.addJoint(j.kind, pc.ent, other, moved, j.lb);
      else this.addJoint(j.kind, other, pc.ent, j.la, moved);
    }

    // event at the middle of the cut face (target origin projected onto the plane)
    const n = plane.normal;
    const mid = sub(tPos, scale(n, dot(sub(tPos, plane.point), n)));
    this.emit({ t: 'cut', tick: this.s.tick, pos: mid, normal: n, vel: bladeVel, role, slot: isBody ? e.slot : -1, by: attacker });
    if (isBody) this.afterBodyCut(e, attacker);
    return true;
  }

  /** Recompute what is still attached to the victim's pelvis; apply limb effects / death. */
  private afterBodyCut(cut: EntityState, attacker: number): void {
    const victim = this.s.players[cut.slot];
    if (!victim) return;
    const parts = this.s.entities.filter((x) => x.slot === cut.slot && x.kind === 'body');
    const root = parts.find((x) => x.bone === 'pelvis' && x.attached) ?? parts.find((x) => x.bone === 'pelvis');
    const reach = new Set<number>();
    if (root) {
      reach.add(root.id);
      for (let grew = true; grew; ) {
        grew = false;
        for (const j of this.s.joints) {
          if (j.kind === 'grip') continue;
          if (reach.has(j.a) && !reach.has(j.b)) { reach.add(j.b); grew = true; }
          if (reach.has(j.b) && !reach.has(j.a)) { reach.add(j.a); grew = true; }
        }
      }
    }
    for (const x of parts) x.attached = reach.has(x.id);
    // hands that left the body let go of the sword
    for (const j of this.s.joints.filter((j) => j.kind === 'grip')) {
      const hand = this.byId.get(j.a);
      if (hand && !hand.attached) this.removeJoint(j);
    }
    const has = (tag: EndTag): boolean => parts.some((x) => x.attached && x.end === tag);
    victim.arms = (has('handL') ? 1 : 0) + (has('handR') ? 1 : 0);
    victim.legs = (has('footL') ? 1 : 0) + (has('footR') ? 1 : 0);
    if (victim.arms === 0) for (const j of this.s.joints.filter((j) => j.kind === 'grip' && j.b === victim.swordEnt)) this.removeJoint(j);

    if (victim.alive && cut.bone && BONE[cut.bone].vital) this.kill(victim, attacker);
  }

  private kill(v: PlayerState, attacker: number): void {
    const pe = this.byId.get(v.pelvisEnt);
    this.emit({ t: 'kill', tick: this.s.tick, pos: pe ? pe.pos : v3(), slot: v.slot, by: attacker });
    v.alive = false;
    v.respawnTicks = Math.max(1, Math.round(this.tuning.combat.respawnSeconds * TICK_RATE));
    v.deaths++;
    v.lastKiller = attacker;
    const a = this.s.players[attacker];
    if (a && a !== v) a.kills++;
  }

  private processRespawns(): void {
    for (const p of this.s.players) {
      if (!p.active || p.alive) continue;
      if (--p.respawnTicks > 0) continue;
      this.removeRagdoll(p.slot);
      this.spawnRagdoll(p);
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
      const se = p.active ? this.byId.get(p.swordEnt) : undefined;
      if (!se) continue;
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
    groups: js.groups,
    limitKey: js.limitKey,
    rng: js.rng,
    // nested objects inside entities/players are never mutated in place, so shallow copies suffice;
    // the joints array is replaced (never mutated) and its records are immutable
    entities: js.entities.map((e) => ({ ...e })),
    players: js.players.map((p) => ({ ...p })),
    joints: js.joints,
    bots: js.bots,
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
