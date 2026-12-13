import RAPIER from '@dimforge/rapier3d-deterministic-compat';
import { dcos, dsin, PI, TAU } from './dmath';
import { MOUSE_FIXED, sanitizeInput, type InputFrame } from './input';
import { Rng } from './rng';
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
  | { type: 'capsule'; halfHeight: number; radius: number };

export type PartRole = 'ground' | 'post' | 'box' | 'player' | 'grip' | 'guard' | 'blade';

export interface ShapePart {
  shape: ShapeDesc;
  /** offset of the part in the entity's local frame */
  offset: V3;
  role: PartRole;
}

export type EntityKind = 'ground' | 'post' | 'box' | 'player' | 'sword';

/** Read-only view of an entity for the client. */
export interface EntityView {
  readonly id: number;
  readonly kind: EntityKind;
  /** Bumped whenever `parts` change so the client can rebuild meshes. */
  readonly shapeVersion: number;
  readonly parts: readonly ShapePart[];
  readonly pos: Readonly<V3>;
  readonly rot: Readonly<Q4>;
}

interface Entity extends EntityView {
  shapeVersion: number;
  parts: ShapePart[];
  pos: V3;
  rot: Q4;
  body: RAPIER.RigidBody;
}

export interface SwordDebug {
  /** where the PD controller wants the grip to be (world) */
  targetPos: V3;
  targetRot: Q4;
  tipPos: V3;
  tipVel: V3;
  tipSpeed: number;
  /** normalized aim point on the swing disc, [-1,1]^2 */
  aimU: number;
  aimV: number;
  forceUsed: number;
  torqueUsed: number;
  /** last cut plane (Milestone 2); null until something is cut */
  lastCutPlane: { point: V3; normal: V3 } | null;
}

// ---------------------------------------------------------------- collision groups

const G_WORLD = 0x1;
const G_PLAYER = 0x2;
const G_SWORD = 0x4;
const G_PROP = 0x8;
const groups = (member: number, filter: number): number => ((member << 16) | filter) >>> 0;
const GROUPS_WORLD = groups(G_WORLD, 0xffff);
const GROUPS_PROP = groups(G_PROP, 0xffff);
const GROUPS_PLAYER = groups(G_PLAYER, G_WORLD | G_PROP);
const GROUPS_SWORD = groups(G_SWORD, G_WORLD | G_PROP);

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

// ---------------------------------------------------------------- Sim

export class Sim {
  readonly seed: number;
  tick = 0;
  tuning: Tuning;
  readonly debug: SwordDebug;

  private readonly world: RAPIER.World;
  private readonly rng: Rng;
  private readonly ents: Entity[] = [];
  private nextId = 1;

  // player
  private player!: Entity;
  private playerCollider!: RAPIER.Collider;
  private readonly controller: RAPIER.KinematicCharacterController;
  private yaw = 0;
  private vy = 0;
  private playerKey = '';

  // sword / aim
  private sword!: Entity;
  private swordColliders: RAPIER.Collider[] = [];
  private swordKey = '';
  private aimU = 0;
  private aimV = 0;
  private edgeLocal: V3 = v3(0, -1, 0);
  private prevHandLocal: V3 | null = null;
  private prevTargetCom: V3 | null = null;
  private prevTargetRot: Q4 | null = null;

  /** call `await initPhysics()` first */
  constructor(tuning: Tuning, seed = 1) {
    this.tuning = tuning;
    this.seed = seed;
    this.rng = new Rng(seed);
    this.world = new RAPIER.World({ x: 0, y: tuning.physics.gravity, z: 0 });
    this.world.timestep = DT;
    this.controller = this.world.createCharacterController(0.02);
    this.controller.setApplyImpulsesToDynamicBodies(true);
    this.controller.enableSnapToGround(0.2);
    this.controller.setMaxSlopeClimbAngle(0.8);
    this.debug = {
      targetPos: v3(), targetRot: { x: 0, y: 0, z: 0, w: 1 }, tipPos: v3(), tipVel: v3(), tipSpeed: 0,
      aimU: 0, aimV: 0, forceUsed: 0, torqueUsed: 0, lastCutPlane: null,
    };
    this.buildLevel();
    this.syncEntities();
  }

  /** Entities in stable (creation / id) order. */
  get entities(): readonly EntityView[] {
    return this.ents;
  }

  get playerId(): number {
    return this.player.id;
  }
  get swordId(): number {
    return this.sword.id;
  }

  /** Swap in a new tuning object (e.g. after HMR). Geometry changes apply next step. */
  setTuning(t: Tuning): void {
    this.tuning = t;
  }

  // ------------------------------------------------------------ level

  private addEntity(kind: EntityKind, body: RAPIER.RigidBody, parts: ShapePart[], cgroups: number,
    opts: { friction?: number; restitution?: number; mass?: number } = {}): Entity {
    for (const p of parts) {
      const desc = colliderFor(p.shape)
        .setTranslation(p.offset.x, p.offset.y, p.offset.z)
        .setCollisionGroups(cgroups)
        .setFriction(opts.friction ?? 0.6)
        .setRestitution(opts.restitution ?? 0.05);
      if (opts.mass !== undefined) desc.setMass(opts.mass / parts.length);
      this.world.createCollider(desc, body);
    }
    const e: Entity = {
      id: this.nextId++, kind, shapeVersion: 1, parts, body,
      pos: v3(), rot: { x: 0, y: 0, z: 0, w: 1 },
    };
    this.ents.push(e);
    return e;
  }

  private buildLevel(): void {
    const t = this.tuning;
    const W = this.world;

    // ground: top surface at y = 0
    this.addEntity('ground', W.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -0.5, 0)),
      [{ shape: { type: 'box', hx: 40, hy: 0.5, hz: 40 }, offset: v3(), role: 'ground' }], GROUPS_WORLD, { friction: 0.9 });

    // static posts in an arc in front of the player (player faces +Z)
    const postCount = 5;
    for (let i = 0; i < postCount; i++) {
      const a = -0.9 + (1.8 * i) / (postCount - 1);
      const r = 3.2 + this.rng.range(-0.3, 0.3);
      const h = 1.6 + this.rng.range(-0.2, 0.4);
      const x = dsin(a) * r;
      const z = dcos(a) * r;
      const round = i % 2 === 0;
      const shape: ShapeDesc = round
        ? { type: 'cylinder', halfHeight: h / 2, radius: 0.12 }
        : { type: 'box', hx: 0.11, hy: h / 2, hz: 0.11 };
      this.addEntity('post', W.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(x, h / 2, z)),
        [{ shape, offset: v3(), role: 'post' }], GROUPS_WORLD);
    }

    // dynamic box to swing at
    const s = t.props.boxSize / 2;
    this.addEntity('box',
      W.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0.6, s, 1.9).setCcdEnabled(true)),
      [{ shape: { type: 'box', hx: s, hy: s, hz: s }, offset: v3(), role: 'box' }], GROUPS_PROP,
      { mass: t.props.boxMass, friction: 0.7 });

    // player capsule (kinematic, moved by the character controller)
    const ph = t.player.halfHeight + t.player.radius;
    const pBody = W.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, ph + 0.02, 0));
    this.player = this.addEntity('player', pBody, [], GROUPS_PLAYER);
    this.rebuildPlayer();

    // sword: dynamic body, origin = grip centre (where the hand holds it)
    const handStart = add(pBody.translation(), this.handLocalToWorld(this.handLocal()));
    const sBody = W.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(handStart.x, handStart.y, handStart.z)
        .setCcdEnabled(true)
        .setCanSleep(false),
    );
    this.sword = this.addEntity('sword', sBody, [], GROUPS_SWORD);
    this.rebuildSword();
  }

  private rebuildPlayer(): void {
    const t = this.tuning;
    if (this.playerCollider) this.world.removeCollider(this.playerCollider, false);
    const shape: ShapeDesc = { type: 'capsule', halfHeight: t.player.halfHeight, radius: t.player.radius };
    this.playerCollider = this.world.createCollider(
      colliderFor(shape).setCollisionGroups(GROUPS_PLAYER).setFriction(0), this.player.body);
    this.player.parts = [{ shape, offset: v3(), role: 'player' }];
    this.player.shapeVersion++;
    // make sure the new capsule is not sunk into the floor
    const p = this.player.body.translation();
    const minY = t.player.halfHeight + t.player.radius + 0.02;
    if (p.y < minY) this.player.body.setTranslation({ x: p.x, y: minY, z: p.z }, true);
    this.playerKey = playerGeomKey(t);
  }

  private rebuildSword(): void {
    const s = this.tuning.sword;
    for (const c of this.swordColliders) this.world.removeCollider(c, false);
    this.swordColliders = [];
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
    parts.forEach((p, i) => {
      const desc = colliderFor(p.shape)
        .setTranslation(p.offset.x, p.offset.y, p.offset.z)
        .setCollisionGroups(GROUPS_SWORD)
        .setFriction(s.friction)
        .setRestitution(s.restitution)
        .setMass(masses[i] ?? 0.1);
      this.swordColliders.push(this.world.createCollider(desc, this.sword.body));
    });
    this.sword.parts = parts;
    this.sword.shapeVersion++;
    this.swordKey = swordGeomKey(this.tuning);
  }

  /** Blade tip in sword-local coordinates. */
  private tipLocal(): V3 {
    const s = this.tuning.sword;
    return v3(0, s.gripLength / 2 + 0.024 + s.bladeLength, 0);
  }

  // ------------------------------------------------------------ aim helpers

  /** Hand position in player-local space (x right, y up, z forward; origin = capsule centre). */
  private handLocal(): V3 {
    const a = this.tuning.aim;
    const u = this.aimU, v = this.aimV;
    return v3(a.shoulderX + u * a.reachX, a.shoulderY + v * a.reachY, a.reachZ - a.arcDepth * (u * u + v * v));
  }

  private basis(): { right: V3; up: V3; fwd: V3 } {
    const s = dsin(this.yaw), c = dcos(this.yaw);
    return { right: v3(-c, 0, s), up: v3(0, 1, 0), fwd: v3(s, 0, c) };
  }

  /** Player-local direction -> world direction (note: local frame is left-handed). */
  private handLocalToWorld(l: V3): V3 {
    const { right, up, fwd } = this.basis();
    return add(add(scale(right, l.x), scale(up, l.y)), scale(fwd, l.z));
  }

  // ------------------------------------------------------------ step

  step(rawInput: Partial<InputFrame>): void {
    const input = sanitizeInput(rawInput);
    const t = this.tuning;
    const W = this.world;

    W.gravity = { x: 0, y: t.physics.gravity, z: 0 };
    W.numSolverIterations = Math.max(1, Math.round(t.physics.solverIterations));
    W.maxCcdSubsteps = Math.max(1, Math.round(t.physics.maxCcdSubsteps));
    if (playerGeomKey(t) !== this.playerKey) this.rebuildPlayer();
    if (swordGeomKey(t) !== this.swordKey) this.rebuildSword();

    this.stepPlayer(input);
    this.stepSword(input);

    W.step();
    this.tick++;
    this.syncEntities();
  }

  private stepPlayer(input: InputFrame): void {
    const t = this.tuning;
    this.yaw -= (input.lookDX / MOUSE_FIXED) * t.player.lookSensitivity;
    this.yaw -= input.turn * t.player.turnKeySpeed * DT;
    while (this.yaw > PI) this.yaw -= TAU;
    while (this.yaw < -PI) this.yaw += TAU;

    const { right, fwd } = this.basis();
    let move = add(scale(right, input.moveX), scale(fwd, input.moveZ));
    move = clampLen(move, 1);
    move = scale(move, t.player.moveSpeed * DT);

    this.vy += t.physics.gravity * DT;
    const desired = v3(move.x, this.vy * DT, move.z);
    this.controller.computeColliderMovement(this.playerCollider, desired,
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, GROUPS_PLAYER);
    const m = this.controller.computedMovement();
    if (this.controller.computedGrounded() && this.vy < 0) this.vy = 0;

    const p = this.player.body.translation();
    this.player.body.setNextKinematicTranslation({ x: p.x + m.x, y: p.y + m.y, z: p.z + m.z });
    this.player.body.setNextKinematicRotation(yawQuat(this.yaw));
  }

  private stepSword(input: InputFrame): void {
    const t = this.tuning;
    const a = t.aim;
    const pd = t.pd;
    const body = this.sword.body;

    // --- move the aim point across the swing disc
    this.aimU += (input.aimDX / MOUSE_FIXED) * a.sensitivity;
    this.aimV -= (input.aimDY / MOUSE_FIXED) * a.sensitivity;
    if (a.returnToCenter > 0) {
      const k = Math.min(1, a.returnToCenter * DT);
      this.aimU -= this.aimU * k;
      this.aimV -= this.aimV * k;
    }
    const r2 = this.aimU * this.aimU + this.aimV * this.aimV;
    if (r2 > 1) {
      const r = Math.sqrt(r2);
      this.aimU /= r;
      this.aimV /= r;
    }

    // --- hand target + blade orientation (player-local)
    const hand = this.handLocal();
    const motion = this.prevHandLocal ? sub(hand, this.prevHandLocal) : v3();
    this.prevHandLocal = hand;
    const handSpeed = len(motion) / DT;
    if (handSpeed > a.edgeMinSpeed) {
      // the edge leads: it turns toward the direction the hand is moving
      this.edgeLocal = norm(lerp(this.edgeLocal, norm(motion), Math.min(1, Math.max(0, a.edgeTurnRate))), this.edgeLocal);
    }
    const axisLocal = norm(add(sub(hand, v3(0, a.shoulderY, 0)), v3(0, a.bladeUpBias, a.bladeForwardBias)), v3(0, 0, 1));
    let edgePerp = sub(this.edgeLocal, scale(axisLocal, dot(this.edgeLocal, axisLocal)));
    if (len(edgePerp) < 1e-3) {
      // edge parallel to blade: fall back to "edge down/forward"
      edgePerp = sub(v3(0, -1, 0.3), scale(axisLocal, dot(v3(0, -1, 0.3), axisLocal)));
    }
    edgePerp = norm(edgePerp, v3(0, -1, 0));

    // --- to world. Y = blade axis, Z = edge, X = flat normal
    const Yw = norm(this.handLocalToWorld(axisLocal));
    const Zw = norm(this.handLocalToWorld(edgePerp));
    const Xw = norm(cross(Yw, Zw));
    const targetRot = qFromBasis(Xw, Yw, cross(Xw, Yw));
    const playerNext = this.player.body.nextTranslation();
    const targetPos = add(playerNext, this.handLocalToWorld(hand));

    // --- linear PD on the centre of mass
    const mass = body.mass();
    const com = body.worldCom();
    const targetCom = add(targetPos, qRotate(targetRot, body.localCom()));
    const targetVel = this.prevTargetCom
      ? scale(sub(targetCom, this.prevTargetCom), pd.velocityFeedforward / DT)
      : v3();
    this.prevTargetCom = targetCom;

    const wp = 2 * PI * pd.posFrequency;
    const kp = wp * wp;
    const kd = 2 * pd.posDampingRatio * wp;
    const lin = body.linvel();
    let force = scale(add(scale(sub(targetCom, com), kp), scale(sub(targetVel, lin), kd)), mass);
    force.y -= mass * t.physics.gravity * pd.gravityComp;
    force = clampLen(force, pd.maxForce);

    // --- angular PD
    const rot = body.rotation();
    let qe = qMul(targetRot, qConj(rot));
    if (qe.w < 0) qe = { x: -qe.x, y: -qe.y, z: -qe.z, w: -qe.w };
    const rotErr = v3(2 * qe.x, 2 * qe.y, 2 * qe.z);
    let targetAngVel = v3();
    if (this.prevTargetRot) {
      let qd = qMul(targetRot, qConj(this.prevTargetRot));
      if (qd.w < 0) qd = { x: -qd.x, y: -qd.y, z: -qd.z, w: -qd.w };
      targetAngVel = scale(v3(qd.x, qd.y, qd.z), (2 * pd.velocityFeedforward) / DT);
    }
    this.prevTargetRot = targetRot;
    const wr = 2 * PI * pd.rotFrequency;
    const kpr = wr * wr;
    const kdr = 2 * pd.rotDampingRatio * wr;
    const angAcc = add(scale(rotErr, kpr), scale(sub(targetAngVel, body.angvel()), kdr));
    const I = body.effectiveAngularInertia();
    let torque = v3(
      I.m11 * angAcc.x + I.m12 * angAcc.y + I.m13 * angAcc.z,
      I.m21 * angAcc.x + I.m22 * angAcc.y + I.m23 * angAcc.z,
      I.m31 * angAcc.x + I.m32 * angAcc.y + I.m33 * angAcc.z,
    );
    torque = clampLen(torque, pd.maxTorque);

    body.setLinearDamping(t.sword.linearDamping);
    body.setAngularDamping(t.sword.angularDamping);
    body.resetForces(true);
    body.resetTorques(true);
    body.addForce(force, true);
    body.addTorque(torque, true);

    const d = this.debug;
    d.targetPos = targetPos;
    d.targetRot = targetRot;
    d.aimU = this.aimU;
    d.aimV = this.aimV;
    d.forceUsed = len(force) / Math.max(1e-6, pd.maxForce);
    d.torqueUsed = len(torque) / Math.max(1e-6, pd.maxTorque);
  }

  private syncEntities(): void {
    for (const e of this.ents) {
      const p = e.body.translation();
      const r = e.body.rotation();
      e.pos = { x: p.x, y: p.y, z: p.z };
      e.rot = { x: r.x, y: r.y, z: r.z, w: r.w };
    }
    const sb = this.sword.body;
    const tip = add(this.sword.pos, qRotate(this.sword.rot, this.tipLocal()));
    const tv = sb.velocityAtPoint(tip);
    this.debug.tipPos = tip;
    this.debug.tipVel = { x: tv.x, y: tv.y, z: tv.z };
    this.debug.tipSpeed = len(this.debug.tipVel);
  }

  // ------------------------------------------------------------ debug / determinism

  /** Rapier debug wireframe buffers (line segment pairs, RGBA colours). */
  debugLines(): { vertices: Float32Array; colors: Float32Array } {
    const b = this.world.debugRender();
    return { vertices: b.vertices, colors: b.colors };
  }

  /** FNV-1a hash of the full physics snapshot + sim state. Equal on every machine if deterministic. */
  stateHash(): string {
    const bytes = this.world.takeSnapshot();
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i]!;
      h = Math.imul(h, 0x01000193);
    }
    const extra = [this.tick, this.yaw, this.vy, this.aimU, this.aimV, this.rng.state];
    const f = new Float64Array(extra);
    const u8 = new Uint8Array(f.buffer);
    for (let i = 0; i < u8.length; i++) {
      h ^= u8[i]!;
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  dispose(): void {
    this.world.free();
  }
}

function colliderFor(s: ShapeDesc): RAPIER.ColliderDesc {
  switch (s.type) {
    case 'box':
      return RAPIER.ColliderDesc.cuboid(s.hx, s.hy, s.hz);
    case 'cylinder':
      return RAPIER.ColliderDesc.cylinder(s.halfHeight, s.radius);
    case 'capsule':
      return RAPIER.ColliderDesc.capsule(s.halfHeight, s.radius);
  }
}
