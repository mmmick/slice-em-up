import * as THREE from 'three';
import type { EntityView, PartRole, ShapePart, Sim, Tuning } from '../sim';

const ROLE_COLOR: Record<PartRole, number> = {
  ground: 0x596152,
  post: 0x8a6a48,
  box: 0xc8873a,
  player: 0x5b7bb3,
  grip: 0x2b2018,
  guard: 0xb8963c,
  blade: 0xd6dde6,
};

interface Tracked {
  obj: THREE.Object3D;
  shapeVersion: number;
  prevP: THREE.Vector3;
  prevQ: THREE.Quaternion;
  curP: THREE.Vector3;
  curQ: THREE.Quaternion;
}

/** Draws sim entities, interpolating between the last two sim ticks. Never writes to the sim. */
export class Renderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private readonly sun: THREE.DirectionalLight;
  private tracked = new Map<number, Tracked>();
  private playerId = -1;

  // reusable temporaries
  private readonly tmpP = new THREE.Vector3();
  private readonly tmpQ = new THREE.Quaternion();
  private readonly playerP = new THREE.Vector3();
  private readonly playerQ = new THREE.Quaternion();

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.05, 300);
    this.scene.background = new THREE.Color(0x9fb4c8);
    this.scene.fog = new THREE.Fog(0x9fb4c8, 25, 70);

    this.scene.add(new THREE.HemisphereLight(0xdde8ff, 0x4a4a3a, 1.2));
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.sun.position.set(6, 12, 4);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -12; sc.right = 12; sc.top = 12; sc.bottom = -12; sc.near = 1; sc.far = 40;
    this.sun.shadow.bias = -0.0005;
    this.scene.add(this.sun, this.sun.target);

    const grid = new THREE.GridHelper(80, 80, 0x3d4438, 0x4b5346);
    grid.position.y = 0.002;
    this.scene.add(grid);

    window.addEventListener('resize', () => {
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    });
  }

  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /** Drop all meshes (scene reset). */
  clear(): void {
    for (const t of this.tracked.values()) this.disposeObj(t.obj);
    this.tracked.clear();
  }

  /** Call after every sim tick: shift current -> previous, read new current. */
  capture(sim: Sim): void {
    this.playerId = sim.playerId;
    const seen = new Set<number>();
    for (const e of sim.entities) {
      seen.add(e.id);
      let t = this.tracked.get(e.id);
      if (!t || t.shapeVersion !== e.shapeVersion) {
        if (t) this.disposeObj(t.obj);
        const obj = this.buildObject(e);
        const p = new THREE.Vector3(e.pos.x, e.pos.y, e.pos.z);
        const q = new THREE.Quaternion(e.rot.x, e.rot.y, e.rot.z, e.rot.w);
        const prevP = t ? t.curP.clone() : p.clone();
        const prevQ = t ? t.curQ.clone() : q.clone();
        t = { obj, shapeVersion: e.shapeVersion, prevP, prevQ, curP: p, curQ: q };
        this.tracked.set(e.id, t);
        this.scene.add(obj);
        continue;
      }
      t.prevP.copy(t.curP);
      t.prevQ.copy(t.curQ);
      t.curP.set(e.pos.x, e.pos.y, e.pos.z);
      t.curQ.set(e.rot.x, e.rot.y, e.rot.z, e.rot.w);
    }
    for (const [id, t] of this.tracked) {
      if (!seen.has(id)) {
        this.disposeObj(t.obj);
        this.tracked.delete(id);
      }
    }
  }

  /** Interpolated transform of an entity (alpha in [0,1] between prev and current tick). */
  interpolated(id: number, alpha: number, outP: THREE.Vector3, outQ: THREE.Quaternion): boolean {
    const t = this.tracked.get(id);
    if (!t) return false;
    outP.lerpVectors(t.prevP, t.curP, alpha);
    outQ.slerpQuaternions(t.prevQ, t.curQ, alpha);
    return true;
  }

  render(alpha: number, tuning: Tuning): void {
    for (const t of this.tracked.values()) {
      t.obj.position.lerpVectors(t.prevP, t.curP, alpha);
      t.obj.quaternion.slerpQuaternions(t.prevQ, t.curQ, alpha);
    }
    this.updateCamera(alpha, tuning);
    this.renderer.render(this.scene, this.camera);
  }

  private updateCamera(alpha: number, tuning: Tuning): void {
    if (!this.interpolated(this.playerId, alpha, this.playerP, this.playerQ)) return;
    const c = tuning.camera;
    const fwd = this.tmpP.set(0, 0, 1).applyQuaternion(this.playerQ);
    fwd.y = 0;
    fwd.normalize();
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
    const p = this.playerP;
    this.camera.position
      .copy(p)
      .addScaledVector(fwd, -c.distance)
      .addScaledVector(right, c.shoulderOffset)
      .add(new THREE.Vector3(0, c.height, 0));
    const look = new THREE.Vector3()
      .copy(p)
      .addScaledVector(fwd, c.lookAhead)
      .addScaledVector(right, c.shoulderOffset * 0.5)
      .add(new THREE.Vector3(0, c.lookHeight, 0));
    this.camera.lookAt(look);
    if (this.camera.fov !== c.fov) {
      this.camera.fov = c.fov;
      this.camera.updateProjectionMatrix();
    }
    // keep the shadow frustum around the player
    this.sun.position.set(p.x + 6, p.y + 12, p.z + 4);
    this.sun.target.position.copy(p);
  }

  private buildObject(e: EntityView): THREE.Object3D {
    const group = new THREE.Group();
    group.name = `${e.kind}#${e.id}`;
    for (const part of e.parts) group.add(this.buildPart(part));
    if (e.kind === 'player') {
      // facing marker so you can see which way the capsule points
      const nose = new THREE.Mesh(
        new THREE.BoxGeometry(0.12, 0.08, 0.18),
        new THREE.MeshStandardMaterial({ color: 0x223355 }),
      );
      nose.position.set(0, 0.45, 0.28);
      group.add(nose);
    }
    return group;
  }

  private buildPart(part: ShapePart): THREE.Mesh {
    const s = part.shape;
    let geo: THREE.BufferGeometry;
    switch (s.type) {
      case 'box':
        geo = new THREE.BoxGeometry(s.hx * 2, s.hy * 2, s.hz * 2);
        break;
      case 'cylinder':
        geo = new THREE.CylinderGeometry(s.radius, s.radius, s.halfHeight * 2, 20);
        break;
      case 'capsule':
        geo = new THREE.CapsuleGeometry(s.radius, s.halfHeight * 2, 6, 16);
        break;
    }
    const isPlayer = part.role === 'player';
    const mat = new THREE.MeshStandardMaterial({
      color: ROLE_COLOR[part.role],
      roughness: part.role === 'blade' ? 0.25 : 0.8,
      metalness: part.role === 'blade' || part.role === 'guard' ? 0.7 : 0,
      // see-through body so it never hides the sword
      transparent: isPlayer,
      opacity: isPlayer ? 0.45 : 1,
      depthWrite: !isPlayer,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(part.offset.x, part.offset.y, part.offset.z);
    mesh.castShadow = part.role !== 'ground';
    mesh.receiveShadow = true;
    return mesh;
  }

  private disposeObj(obj: THREE.Object3D): void {
    this.scene.remove(obj);
    obj.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
  }
}
