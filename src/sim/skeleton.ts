// Ragdoll skeleton definition (pure data + deterministic math, no Rapier).
//
// Coordinates are in the BODY frame: right-handed, +X = the fighter's LEFT, +Y up, +Z forward,
// origin on the ground under the pelvis. World = groundPos + rotate(yawQuat(yaw), local).
// Every segment's local +Y points from its distal end to its proximal end, so the standing
// rest pose is the identity rotation for all bones.

import { boxMesh, cylinderMesh, type MeshData } from './slicer';
import { v3, type V3 } from './vec';

export type Bone =
  | 'pelvis' | 'torso' | 'head'
  | 'upperArmL' | 'upperArmR' | 'forearmL' | 'forearmR'
  | 'thighL' | 'thighR' | 'shinL' | 'shinR';

/** End effectors carried by the distal piece of a limb (tracks which pieces are hands/feet). */
export type EndTag = '' | 'handL' | 'handR' | 'footL' | 'footR';

export interface BoneDef {
  bone: Bone;
  parent: Bone | null;
  /** half length along local Y */
  halfLen: number;
  /** rest centre in the body frame */
  rest: V3;
  /** joint to parent, in the body frame (rest pose) */
  joint: V3 | null;
  hinge: boolean;
  /** mass fraction of the whole body */
  massFrac: number;
  mesh: MeshData;
  end: EndTag;
  /** cutting this bone kills */
  vital: boolean;
}

const SHOULDER_X = 0.23;
const HIP_X = 0.09;

function def(
  bone: Bone, parent: Bone | null, halfLen: number, rest: V3, joint: V3 | null, hinge: boolean,
  massFrac: number, mesh: MeshData, end: EndTag = '', vital = false,
): BoneDef {
  return { bone, parent, halfLen, rest, joint, hinge, massFrac, mesh, end, vital };
}

/** Bones in creation order (parents first). Stable order matters for determinism. */
export const SKELETON: readonly BoneDef[] = [
  def('pelvis', null, 0.08, v3(0, 0.97, 0), null, false, 0.15, boxMesh(0.15, 0.08, 0.1), '', true),
  def('torso', 'pelvis', 0.24, v3(0, 1.29, 0), v3(0, 1.05, 0), false, 0.33, boxMesh(0.17, 0.24, 0.11), '', true),
  def('head', 'torso', 0.11, v3(0, 1.66, 0), v3(0, 1.55, 0), false, 0.08, boxMesh(0.09, 0.11, 0.1), '', true),
  def('upperArmL', 'torso', 0.15, v3(SHOULDER_X, 1.34, 0), v3(SHOULDER_X, 1.49, 0), false, 0.03, cylinderMesh(0.05, 0.15, 8)),
  def('upperArmR', 'torso', 0.15, v3(-SHOULDER_X, 1.34, 0), v3(-SHOULDER_X, 1.49, 0), false, 0.03, cylinderMesh(0.05, 0.15, 8)),
  def('forearmL', 'upperArmL', 0.16, v3(SHOULDER_X, 1.03, 0), v3(SHOULDER_X, 1.19, 0), true, 0.025, cylinderMesh(0.042, 0.16, 8), 'handL'),
  def('forearmR', 'upperArmR', 0.16, v3(-SHOULDER_X, 1.03, 0), v3(-SHOULDER_X, 1.19, 0), true, 0.025, cylinderMesh(0.042, 0.16, 8), 'handR'),
  def('thighL', 'pelvis', 0.22, v3(HIP_X, 0.69, 0), v3(HIP_X, 0.91, 0), false, 0.1, cylinderMesh(0.07, 0.22, 8)),
  def('thighR', 'pelvis', 0.22, v3(-HIP_X, 0.69, 0), v3(-HIP_X, 0.91, 0), false, 0.1, cylinderMesh(0.07, 0.22, 8)),
  def('shinL', 'thighL', 0.235, v3(HIP_X, 0.235, 0), v3(HIP_X, 0.47, 0), true, 0.055, cylinderMesh(0.055, 0.235, 8), 'footL'),
  def('shinR', 'thighR', 0.235, v3(-HIP_X, 0.235, 0), v3(-HIP_X, 0.47, 0), true, 0.055, cylinderMesh(0.055, 0.235, 8), 'footR'),
];

export const BONE: Readonly<Record<Bone, BoneDef>> = Object.fromEntries(SKELETON.map((b) => [b.bone, b])) as Record<Bone, BoneDef>;

export const MASS_FRAC_TOTAL = SKELETON.reduce((s, b) => s + b.massFrac, 0);

/** Shoulder joint (body frame). */
export const shoulderRest = (side: 'L' | 'R'): V3 => BONE[side === 'L' ? 'upperArmL' : 'upperArmR'].joint!;

export const UPPER_ARM_LEN = BONE.upperArmL.halfLen * 2;
export const FOREARM_LEN = BONE.forearmL.halfLen * 2;

/** Sword grip points (sword-local Y) where the hands hold the katana. */
export const GRIP_R = 0.06;
export const GRIP_L = -0.07;
