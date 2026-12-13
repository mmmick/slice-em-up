import * as THREE from 'three';
import type { Sim } from '../sim';

/**
 * F1: Rapier debug wireframes.
 * F2: sword target point + target blade axis, blade tip velocity arrow, last cut plane.
 */
export class DebugOverlay {
  physicsLines = false;
  swordOverlay = false;

  private readonly lines: THREE.LineSegments;
  private readonly target: THREE.Mesh;
  private readonly targetAxis: THREE.Line;
  private readonly tipArrow: THREE.ArrowHelper;
  private readonly cutPlane: THREE.Mesh;
  private readonly swordGroup = new THREE.Group();

  constructor(scene: THREE.Scene) {
    const lg = new THREE.BufferGeometry();
    this.lines = new THREE.LineSegments(
      lg,
      new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false, transparent: true }),
    );
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 999;
    this.lines.visible = false;
    scene.add(this.lines);

    const onTop = { depthTest: false, transparent: true };
    this.target = new THREE.Mesh(
      new THREE.SphereGeometry(0.035, 12, 8),
      new THREE.MeshBasicMaterial({ color: 0xff3366, ...onTop }),
    );
    const axisGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]);
    this.targetAxis = new THREE.Line(axisGeo, new THREE.LineBasicMaterial({ color: 0xff3366, ...onTop }));
    this.tipArrow = new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 1, 0x33ddff, 0.08, 0.05);
    this.cutPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(0.8, 0.8),
      new THREE.MeshBasicMaterial({ color: 0xffee55, side: THREE.DoubleSide, opacity: 0.35, ...onTop }),
    );
    this.cutPlane.visible = false;
    for (const o of [this.target, this.targetAxis, this.tipArrow, this.cutPlane]) o.renderOrder = 1000;
    this.swordGroup.add(this.target, this.targetAxis, this.tipArrow, this.cutPlane);
    this.swordGroup.visible = false;
    scene.add(this.swordGroup);
  }

  toggleLines(): void {
    this.physicsLines = !this.physicsLines;
    this.lines.visible = this.physicsLines;
  }

  toggleSword(): void {
    this.swordOverlay = !this.swordOverlay;
    this.swordGroup.visible = this.swordOverlay;
  }

  update(sim: Sim, slot: number, bladeReach: number): void {
    if (this.physicsLines) {
      const { vertices, colors } = sim.debugLines();
      const g = this.lines.geometry;
      g.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
      g.setAttribute('color', new THREE.BufferAttribute(colors, 4));
      g.computeBoundingSphere();
    }
    if (this.swordOverlay) {
      const d = sim.debug[slot];
      if (!d) return;
      this.target.position.set(d.targetPos.x, d.targetPos.y, d.targetPos.z);
      this.targetAxis.position.copy(this.target.position);
      this.targetAxis.quaternion.set(d.targetRot.x, d.targetRot.y, d.targetRot.z, d.targetRot.w);
      this.targetAxis.scale.setScalar(bladeReach);

      this.tipArrow.position.set(d.tipPos.x, d.tipPos.y, d.tipPos.z);
      const v = new THREE.Vector3(d.tipVel.x, d.tipVel.y, d.tipVel.z);
      const speed = v.length();
      this.tipArrow.visible = speed > 0.05;
      if (speed > 0.05) {
        this.tipArrow.setDirection(v.divideScalar(speed));
        this.tipArrow.setLength(Math.min(3, speed * 0.1), 0.08, 0.05);
      }

      const cp = d.lastCutPlane;
      this.cutPlane.visible = cp !== null;
      if (cp) {
        this.cutPlane.position.set(cp.point.x, cp.point.y, cp.point.z);
        this.cutPlane.lookAt(cp.point.x + cp.normal.x, cp.point.y + cp.normal.y, cp.point.z + cp.normal.z);
      }
    }
  }
}
