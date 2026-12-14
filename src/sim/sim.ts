import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import { dcos, dsin, PI, TAU } from './dmath';
import { emptyInput, MAX_PLAYERS, MOUSE_FIXED, sanitizeInput, type InputFrame, type SimCommand } from './input';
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

export type PartRole = 'ground' | 'post' | 'box' | 'bamboo' | 'body' | 'head' | 'grip' | 'guard' | 'blade';

export interface ShapePart {
  shape: ShapeDesc;
  /** offset of the part in the entity's local frame */
  offset: V3;
  role: PartRole;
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
  /** bamboo stalk id / segment index, -1 if none */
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
  pos: V3;
  rot: Q4;
}

/** Read-only view of an entity for the client. `parts` identity changes => rebuild mesh. */
export type EntityView = Readonly<Pick<EntityState, 'id' | 'kind' | 'slot' | 'parts' | 'pos' | 'rot' | 'bone' | 'attached'>>;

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
  aimU: number;
  aimV: number;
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
}

export type PlayerView = Readonly<PlayerState>;

interface JsState {
  tick: number;
  nextId: number;
  nextStalk: number;
  rng: number;
  entities: EntityState[];
  players: PlayerState[];
  joints: JointRec[];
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

/** Two-bone IK with only sqrt: returns elbow/knee and the (reach-clamped) end point. */
function twoBoneIK(root: V3, target: V3, l1: number, l2: number, pole: V3): { mid: V3; end: V3 } {
  const d = sub(target, root);
  const dir = norm(d, v3(0, -1, 0));
  let dist = len(d);
  const lo = Math.abs(l1 - l2) + 1e-3, hi = l1 + l2 - 1e-3;
  dist = dist < lo ? lo : dist > hi ? hi : dist;
  const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
  let perp = sub(pole, scale(dir, dot(pole, dir)));
  perp = norm(perp, Math.abs(dir.y) < 0.9 ? v3(0, -1, 0) : v3(0, 0, -1));
  return { mid: add(add(root, scale(dir, a)), scale(perp, h)), end: add(root, scale(dir, dist)) };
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
      tick: 0, nextId: 1, nextStalk: 1, rng: this.rng.state, entities: [], joints: [],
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
      yaw: 0, aimU: 0, aimV: 0, edge: v3(0, -1, 0), prevHand: null, prevTargetCom: null, prevTargetRot: null,
      swordEnt: -1, pelvisEnt: -1, swordKey: '', lastCut: null, gait: 0, fallenTicks: 0, arms: 0, legs: 0,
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
    extra: Partial<EntityState> & { role: PartRole; groups: number; ccd?: boolean }): EntityState | null {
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
    const { role, groups: _g, ccd: _c, ...rest } = extra;
    return this.addEntity({
      kind: 'prop', ...rest, body: body.handle, colliders: [c.handle],
      parts: [{ shape: { type: 'mesh', mesh }, offset: v3(), role }], mesh, density, cuttable: true,
    });
  }

  private addJoint(kind: JointKind, a: EntityState, b: EntityState, la: V3, lb: V3): void {
    const data = kind === 'hinge' ? RAPIER.JointData.revolute(la, lb, AXIS_X) : RAPIER.JointData.spherical(la, lb);
    const j = this.world.createImpulseJoint(data, this.body(a), this.body(b), true);
    j.setContactsEnabled(false);
    this.s.joints = [...this.s.joints, { h: j.handle, a: a.id, b: b.id, kind, la, lb }];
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

    const s = t.props.boxSize / 2;
    const bm = boxMesh(s, s, s);
    const boxDensity = t.props.boxMass / meshVolume(bm);
    this.meshBody(bm, v3(0.8, s, -1.4), IDENTITY, false, boxDensity, { role: 'box', groups: GROUPS_PROP });
    this.meshBody(bm, v3(-1.0, s, 1.1), yawQuat(0.5), false, boxDensity, { role: 'box', groups: GROUPS_PROP });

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
          this.meshBody(segMesh, v3(x, y, z), IDENTITY, true, b.density, { role: 'bamboo', groups: GROUPS_PROP, stalk, seg: k });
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
    const { mid: elbow, end } = twoBoneIK(shoulder, hand, UPPER_ARM_LEN, FOREARM_LEN, this.armPole(yaw, side));
    const yu = norm(sub(shoulder, elbow));
    const yf = norm(sub(elbow, end));
    const left = qRotate(yawQuat(yaw), AXIS_X);
    // hinge axis = normal of the arm plane (same X on both bones keeps the elbow hinge consistent)
    const xh = add(cross(yf, yu), scale(left, 0.05));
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
    p.edge = v3(0, -1, 0);
    p.prevHand = null;
    p.prevTargetCom = null;
    p.prevTargetRot = null;
    p.fallenTicks = 0;
    p.gait = 0;
    const yq = yawQuat(p.yaw);
    const ground = v3(sp.x, 0.03, sp.z);
    const toWorld = (l: V3): V3 => add(ground, qRotate(yq, l));

    // sword pose first: the arms are posed to hold it
    const pelvisPos = toWorld(BONE.pelvis.rest);
    const target = this.swordTarget(p, pelvisPos, false);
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

  /** Hand position in player-local space (x right, y up from the pelvis, z forward). */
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

  /** Sword target (grip centre + orientation), relative to the pelvis position. */
  private swordTarget(p: PlayerState, base: V3, updateEdge: boolean): { pos: V3; rot: Q4 } {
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
    return { pos: add(base, this.localToWorld(p.yaw, hand)), rot: qFromBasis(Xw, Yw, cross(Xw, Yw)) };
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

    this.processCuts(pre);
    this.processRespawns();
    this.syncEntities();
  }

  private applyCommand(c: SimCommand): void {
    if (c.t === 'join') this.joinPlayer(c.slot);
    else this.leavePlayer(c.slot);
  }

  /** Attached body pieces of a slot by bone (first piece wins). */
  private boneMap(slot: number): Map<Bone, EntityState> {
    const m = new Map<Bone, EntityState>();
    for (const e of this.s.entities) {
      if (e.slot === slot && e.kind === 'body' && e.attached && e.bone && !m.has(e.bone)) m.set(e.bone, e);
    }
    return m;
  }

  /** PD torque that turns `e` toward `target` (world). Returns the torque applied. */
  private drive(e: EntityState, target: Q4, freq: number, damping: number, maxTorque: number, parent?: EntityState): void {
    const b = this.body(e);
    let qe = qMul(target, qConj(b.rotation()));
    if (qe.w < 0) qe = { x: -qe.x, y: -qe.y, z: -qe.z, w: -qe.w };
    const w = 2 * PI * freq;
    const av = b.angvel();
    const acc = sub(scale(v3(2 * qe.x, 2 * qe.y, 2 * qe.z), w * w), scale({ x: av.x, y: av.y, z: av.z }, 2 * damping * w));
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

  private stepFighter(p: PlayerState, input: InputFrame): void {
    const t = this.tuning;
    const B = t.body;
    const bones = this.boneMap(p.slot);
    const pelvis = bones.get('pelvis');
    if (!pelvis) return;
    const pb = this.body(pelvis);

    // ---- heading
    p.yaw -= (input.lookDX / MOUSE_FIXED) * t.player.lookSensitivity;
    p.yaw -= input.turn * t.player.turnKeySpeed * DT;
    while (p.yaw > PI) p.yaw -= TAU;
    while (p.yaw < -PI) p.yaw += TAU;
    const yq = yawQuat(p.yaw);

    // ---- balance: hover spring holds the pelvis up, horizontal force walks
    let mass = 0;
    for (const e of bones.values()) mass += this.body(e).mass();
    const pp = pb.translation();
    const pv = pb.linvel();
    const legFactor = p.legs >= 2 ? 1 : p.legs === 1 ? B.oneLegSpeed : B.noLegSpeed;
    const hTarget = p.legs >= 2 ? B.standHeight : p.legs === 1 ? B.kneelHeight : B.crawlHeight;
    const hit = this.world.castRay(new RAPIER.Ray({ x: pp.x, y: pp.y, z: pp.z }, { x: 0, y: -1, z: 0 }),
      B.standHeight + 0.5, true, undefined, GROUND_RAY);
    const up = qRotate(pb.rotation(), AXIS_Y);
    p.fallenTicks = up.y < 0.6 ? p.fallenTicks + 1 : 0;
    let move = this.localToWorld(p.yaw, v3(input.moveX, 0, input.moveZ));
    move = clampLen(move, 1);
    if (hit) {
      const height = hit.timeOfImpact;
      const w = 2 * PI * B.hoverFrequency;
      let fy = mass * (w * w * (hTarget - height) - 2 * B.hoverDamping * w * pv.y - t.physics.gravity);
      fy = Math.max(0, Math.min(fy, mass * 40));
      const vt = scale(move, t.player.moveSpeed * legFactor);
      const fh = clampLen(v3(mass * B.moveGain * (vt.x - pv.x), 0, mass * B.moveGain * (vt.z - pv.z)), B.maxMoveForce);
      pb.addForce(v3(fh.x, fy, fh.z), true);
    }
    const speed = Math.sqrt(pv.x * pv.x + pv.z * pv.z);
    p.gait += speed * B.gaitFrequency * DT;
    if (p.gait > TAU) p.gait -= TAU;

    // ---- posture
    const getUp = 1 + B.getUpBoost * Math.min(1, p.fallenTicks / Math.max(1, B.getUpSeconds * TICK_RATE));
    const twist = -p.aimU * B.torsoTwist; // aim right => torso turns right (yaw decreases)
    this.drive(pelvis, yq, B.uprightFrequency, B.uprightDamping, B.maxUprightTorque * getUp);
    const torso = bones.get('torso');
    if (torso) this.drive(torso, yawQuat(p.yaw + twist), B.uprightFrequency, B.uprightDamping, B.maxUprightTorque * getUp);
    const head = bones.get('head');
    if (head && torso) this.drive(head, yawQuat(p.yaw + twist * 0.5), B.limbFrequency, B.limbDamping, B.limbMaxTorque, torso);

    // legs: simple gait (thigh swing + knee bend) in the yaw frame
    const stride = Math.min(1, speed / Math.max(0.1, t.player.moveSpeed));
    const left = qRotate(yq, AXIS_X);
    for (const [thighB, shinB, phase] of [['thighL', 'shinL', 0], ['thighR', 'shinR', PI]] as const) {
      const sw = dsin(p.gait + phase) * B.gaitSwing * stride;
      const knee = 0.08 + B.kneeBend * stride * Math.max(0, dsin(p.gait + phase + PI / 2));
      const thigh = bones.get(thighB), shin = bones.get(shinB);
      if (thigh) this.drive(thigh, qMul(qAxisAngle(left, -sw), yq), B.limbFrequency, B.limbDamping, B.limbMaxTorque, pelvis);
      if (shin) this.drive(shin, qMul(qAxisAngle(left, -sw + knee), yq), B.limbFrequency, B.limbDamping, B.limbMaxTorque, thigh);
    }

    // ---- sword + arms
    const target = this.stepSword(p, input, { x: pp.x, y: pp.y, z: pp.z });
    if (target && torso) {
      for (const [side, upB, foreB, gripY] of [[1, 'upperArmL', 'forearmL', GRIP_L], [-1, 'upperArmR', 'forearmR', GRIP_R]] as const) {
        const upper = bones.get(upB);
        if (!upper) continue;
        const shoulder = this.toWorldOf(torso, sub(BONE[upB].joint!, BONE.torso.rest));
        const grip = add(target.pos, qRotate(target.rot, v3(0, gripY, 0)));
        const pose = this.armPose(shoulder, grip, p.yaw, side);
        this.drive(upper, pose.upper.rot, B.armFrequency, B.limbDamping, B.armMaxTorque, torso);
        const fore = bones.get(foreB);
        if (fore) this.drive(fore, pose.fore.rot, B.armFrequency, B.limbDamping, B.armMaxTorque, upper);
      }
    }
  }

  /** Sword PD toward the aim target. Returns the target (null when disarmed). */
  private stepSword(p: PlayerState, input: InputFrame, base: V3): { pos: V3; rot: Q4 } | null {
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
    const target = this.swordTarget(p, base, true);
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
    const strength = p.arms >= 2 ? 1 : t.body.oneArmForce;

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
    const wp = 2 * PI * pd.posFrequency;
    let force = scale(add(scale(sub(targetCom, com), wp * wp), scale(sub(targetVel, body.linvel()), 2 * pd.posDampingRatio * wp)), mass);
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
    const wr = 2 * PI * pd.rotFrequency;
    const angAcc = add(scale(rotErr, wr * wr), scale(sub(targetAngVel, body.angvel()), 2 * pd.rotDampingRatio * wr));
    const I = body.effectiveAngularInertia();
    const torque = clampLen(v3(
      I.m11 * angAcc.x + I.m12 * angAcc.y + I.m13 * angAcc.z,
      I.m21 * angAcc.x + I.m22 * angAcc.y + I.m23 * angAcc.z,
      I.m31 * angAcc.x + I.m32 * angAcc.y + I.m33 * angAcc.z,
    ), pd.maxTorque * strength);

    body.addForce(force, true);
    body.addTorque(torque, true);
    d.forceUsed = len(force) / Math.max(1e-6, pd.maxForce);
    d.torqueUsed = len(torque) / Math.max(1e-6, pd.maxTorque);
    return target;
  }

  // ------------------------------------------------------------ blade contacts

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
      const se = this.byId.get(p.swordEnt);
      if (!se) continue;
      const blade = this.world.getCollider(se.colliders[2]!);
      const swordBody = this.body(se);
      const sr = swordBody.rotation();
      const axis = qRotate(sr, AXIS_Y);
      const flat = qRotate(sr, AXIS_X);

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
        if (len(n) < 1e-3) continue;
        const plane = { point: pt, normal: norm(n) };
        if (this.cutEntity(e, plane, rel, p.slot)) {
          cuts++;
          p.lastCut = plane;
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
    const groupsOf = isBody ? bodyGroups(e.slot) : GROUPS_PROP;

    const made: { ent: EntityState; centre: V3; front: boolean }[] = [];
    for (const [half, sign, rooted] of [[halves.front, 1, frontRooted], [halves.back, -1, wasFixed && !frontRooted]] as const) {
      const centre = meshCentroid(half);
      const mesh = translateMesh(half, centre);
      const pos = add(tPos, qRotate(tRot, centre));
      const front = sign === 1;
      const hasTip = e.tip !== null && side(e.tip) === front;
      const piece = this.meshBody(mesh, pos, tRot, rooted, e.density, {
        kind: e.kind, slot: e.slot, role, groups: groupsOf, ccd: !isBody,
        stalk: rooted ? e.stalk : -1, seg: rooted ? e.seg : -1,
        bone: e.bone, end: hasTip ? e.end : '', tip: hasTip ? sub(e.tip!, centre) : null, attached: e.attached,
      });
      if (!piece) {
        for (const m of made) this.removeEntity(m.ent);
        return false;
      }
      made.push({ ent: piece, centre, front });
      if (!rooted) {
        const pb = this.body(piece);
        const base = wasFixed ? v3() : add({ x: lin.x, y: lin.y, z: lin.z }, cross({ x: ang.x, y: ang.y, z: ang.z }, sub(pos, tPos)));
        pb.setLinvel(add(add(base, scale(plane.normal, sign * c.separation)), scale(bladeVel, 0.1)), true);
        pb.setAngvel({ x: ang.x, y: ang.y, z: ang.z }, true);
      }
    }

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
    rng: js.rng,
    // nested objects inside entities/players are never mutated in place, so shallow copies suffice;
    // the joints array is replaced (never mutated) and its records are immutable
    entities: js.entities.map((e) => ({ ...e })),
    players: js.players.map((p) => ({ ...p })),
    joints: js.joints,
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
