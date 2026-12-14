import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { EntityView, PartRole, ShapePart, Sim, Tuning, VisRef } from '../sim';
import { Fx } from './fx';
import { Scenery } from './scenery';
import { bambooLeaves, coreGeometry, endEffector, faceDetails, scabbard, SHARED, swordPart, visGeometry } from './models';

const ROLE_COLOR: Record<PartRole, number> = {
  ground: 0x596152,
  post: 0x8a6a48,
  box: 0xc8873a,
  bamboo: 0x6f9a3a,
  mat: 0xc9b170,
  body: 0x5b7bb3,
  head: 0xd9b38c,
  grip: 0x2b2018,
  guard: 0xb8963c,
  blade: 0xd6dde6,
};
const CUT_FACE: Partial<Record<PartRole, number>> = { mat: 0xe2d29a, bamboo: 0xe8dca0, box: 0xf0c890, body: 0x9a1b1b, head: 0x9a1b1b };
export const SLOT_COLORS = [0x5b7bb3, 0xc0504d, 0x5fa55a, 0xd8b84a];
export const SLOT_CSS = ['#7fa3e0', '#e07a76', '#86cf80', '#f0d470'];

interface Tracked {
  obj: THREE.Object3D;
  kind: string;
  slot: number;
  /** grow-in start (ms) for props that (re)spawn mid-match */
  grow?: number;
  parts: readonly ShapePart[];
  prevP: THREE.Vector3;
  prevQ: THREE.Quaternion;
  curP: THREE.Vector3;
  curQ: THREE.Quaternion;
}

/** Draws sim entities, interpolating between the last two captured sim states. Never writes to the sim. */
export class Renderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private readonly sun: THREE.DirectionalLight;
  private tracked = new Map<number, Tracked>();
  /** every entity id ever drawn (for one-shot effects that must not repeat on rollback rebuilds) */
  private everSeen = new Set<number>();
  readonly fx: Fx;
  private readonly scenery: Scenery;
  private captures = 0;
  /** blood on each slot's blade, 0..1, fades over time */
  private readonly blood = [0, 0, 0, 0];
  /** spawn protection per slot (glow) */
  private readonly protect = [false, false, false, false];
  /** blade glint: 1 inside the parry window, -1 while stunned, 0 otherwise */
  private readonly bladeState = [0, 0, 0, 0];
  private readonly steel = new THREE.Color(1, 1, 1);
  private readonly gore = new THREE.Color(0.55, 0.05, 0.04);

  /** A flesh cut by `slot`: smear its blade. */
  bloodySword(slot: number, amount: number): void {
    if (slot >= 0 && slot < this.blood.length) this.blood[slot] = Math.min(1, this.blood[slot]! + amount);
  }
  /** despawned props shrinking away: object + start time */
  private dying: { obj: THREE.Object3D; t0: number }[] = [];
  private followId = -1;
  private localSlot = 0;

  private readonly tmpP = new THREE.Vector3();
  private readonly playerP = new THREE.Vector3();
  private readonly camFollow = new THREE.Vector3(0, 1, -100);
  private prevYaw: number | null = null;
  private curYaw: number | null = null;
  private lastCamTime = performance.now();
  /** camera pitch from vertical mouse in look mode (client only) */
  private pitch = 0;

  addPitch(rad: number): void {
    this.pitch = Math.max(-0.5, Math.min(0.9, this.pitch + rad));
  }

  constructor(container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(65, window.innerWidth / window.innerHeight, 0.05, 300);
    this.scene.background = new THREE.Color(0xd6d8d0);
    this.scene.fog = new THREE.Fog(0xd2d6cf, 30, 170);

    // soft image-based light so metal (the blade) has something to reflect
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.45;
    pmrem.dispose();
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.scene.add(new THREE.HemisphereLight(0xdde8ff, 0x4a4a3a, 0.9));
    this.sun = new THREE.DirectionalLight(0xffffff, 2.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -12; sc.right = 12; sc.top = 12; sc.bottom = -12; sc.near = 1; sc.far = 40;
    this.sun.shadow.bias = -0.0005;
    this.scene.add(this.sun, this.sun.target);
    this.fx = new Fx(this.scene);
    this.scenery = new Scenery(this.scene, new THREE.Vector3(6, 12, 4));

    const grid = new THREE.GridHelper(80, 40, 0x4a5243, 0x56604d);
    grid.position.y = 0.003;
    (grid.material as THREE.Material).opacity = 0.35;
    (grid.material as THREE.Material).transparent = true;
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

  /** Which player slot is "me" (see-through body, camera follow). -1 = spectator. */
  setLocalSlot(slot: number): void {
    if (slot === this.localSlot) return;
    this.localSlot = slot;
    this.clear(); // rebuild materials (transparency) next capture
  }

  clear(): void {
    for (const t of this.tracked.values()) this.disposeObj(t.obj);
    this.tracked.clear();
    for (const d of this.dying) this.disposeObj(d.obj);
    this.dying = [];
    this.captures = 0;
    this.everSeen.clear();
    this.fx.reset();
  }

  /** Shift current -> previous and read the sim's current entity transforms. */
  capture(sim: Sim): void {
    // keep following the last known pelvis while dead (it may have been cut away)
    const followSlot = this.localSlot >= 0 ? this.localSlot : 0;
    const follow = sim.playerEntityId(followSlot);
    if (follow >= 0) this.followId = follow;
    // camera heading = the player's intended yaw (smooth), not the wobbling pelvis
    const pl = sim.players[followSlot];
    this.deadCam = !!pl?.active && !pl.alive;
    if (pl?.active) {
      this.prevYaw = this.curYaw ?? pl.yaw;
      this.curYaw = pl.yaw;
    }
    const win = Math.max(1, Math.round(sim.tuning.moves.parryWindow * 60));
    for (const p of sim.players) {
      this.protect[p.slot] = p.active && p.alive && p.protectTicks > 0;
      this.bladeState[p.slot] = !p.active || !p.alive ? 0 : p.stunTicks > 0 ? -1 : p.guarding && sim.tick - p.guardStart <= win ? 1 : 0;
    }
    const seen = new Set<number>();
    const fresh: VisRef[] = [];
    for (const e of sim.entities) {
      seen.add(e.id);
      let t = this.tracked.get(e.id);
      if (!t || t.parts !== e.parts) {
        if (t) this.disposeObj(t.obj);
        const obj = this.buildObject(e);
        const p = new THREE.Vector3(e.pos.x, e.pos.y, e.pos.z);
        const q = new THREE.Quaternion(e.rot.x, e.rot.y, e.rot.z, e.rot.w);
        const fv = e.parts[0]?.vis;
        if (fv) fresh.push(fv);
        t = { obj, kind: e.kind, slot: e.slot, parts: e.parts, prevP: t ? t.curP.clone() : p.clone(), prevQ: t ? t.curQ.clone() : q.clone(), curP: p, curQ: q };
        this.tracked.set(e.id, t);
        this.scene.add(obj);
        if (!this.everSeen.has(e.id)) {
          this.everSeen.add(e.id);
          const v0 = e.parts[0]?.vis;
          if (this.captures > 0 && e.kind === 'prop' && v0 && v0.cuts.length === 0) t.grow = performance.now();
          if (this.captures > 0 && e.kind === 'body' && e.bone === 'pelvis' && v0 && v0.cuts.length === 0) {
            this.fx.spawnPuff(e.pos.x, e.pos.y, e.pos.z);
          }
          // freshly severed flesh bleeds from its cut face
          const vis = e.parts[0]?.vis;
          const cut = vis?.cuts[vis.cuts.length - 1];
          if (e.kind === 'body' && vis && cut) {
            // the kept side is +normal, so -normal points out of the cut face; torso / neck stumps spurt
            const trunk = e.bone === 'torso' || e.bone === 'pelvis' || e.bone === 'head';
            const out = trunk ? new THREE.Vector3(-cut.normal.x, -cut.normal.y, -cut.normal.z) : null;
            // drip point = the piece origin projected onto its cut plane (the plane's own point may be
            // the blade centre, off to the side of the limb)
            const n = cut.normal;
            const k = (cut.point.x - vis.off.x) * n.x + (cut.point.y - vis.off.y) * n.y + (cut.point.z - vis.off.z) * n.z;
            this.fx.addDrip(obj, new THREE.Vector3(n.x * k, n.y * k, n.z * k), performance.now(), out);
          }
        }
        continue;
      }
      t.prevP.copy(t.curP);
      t.prevQ.copy(t.curQ);
      t.curP.set(e.pos.x, e.pos.y, e.pos.z);
      t.curQ.set(e.rot.x, e.rot.y, e.rot.z, e.rot.w);
    }
    for (const [id, t] of this.tracked) {
      if (!seen.has(id)) {
        // debris despawn: shrink away instead of popping (cut pieces are replaced, not despawned:
        // their parent id simply vanishes while the halves appear, so only shrink uncut-looking ends)
        if (t.kind === 'prop' && this.captures > 0 && !this.replacedByCut(t, fresh)) this.dying.push({ obj: t.obj, t0: performance.now() });
        else this.disposeObj(t.obj);
        this.tracked.delete(id);
      }
    }
    this.captures++;
  }

  private slowMs = 0;
  private qualityStep = 0;
  /** Adaptive quality: sustained low frame rate steps down pixel ratio, then shadow resolution. */
  adapt(dtMs: number): void {
    if (this.qualityStep >= 2 || document.hidden) return;
    this.slowMs = dtMs > 1000 / 45 ? this.slowMs + dtMs : Math.max(0, this.slowMs - dtMs * 2);
    if (this.slowMs < 3000) return;
    this.slowMs = 0;
    this.qualityStep++;
    if (this.qualityStep === 1 && this.renderer.getPixelRatio() > 1) {
      this.renderer.setPixelRatio(1);
    } else {
      this.qualityStep = 2;
      this.sun.shadow.mapSize.set(1024, 1024);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
    }
    console.info(`[quality] stepped down to level ${this.qualityStep}`);
  }

  /** bamboo segments per stalk (from tuning; leaves go on the top one) */
  private segments = 4;

  render(alpha: number, tuning: Tuning, dtMs = 16): void {
    this.segments = tuning.bamboo.segments;
    const a = Math.min(1, Math.max(0, alpha));
    const now = performance.now();
    const sw = tuning.sword;
    const baseY = sw.gripLength / 2 + 0.024 + 0.08;
    const tipY = sw.gripLength / 2 + 0.024 + sw.bladeLength;
    const swords = new Set<number>();
    const pulse = 0.08 + 0.06 * Math.sin(now / 90);
    for (const [id, t] of this.tracked) {
      t.obj.position.lerpVectors(t.prevP, t.curP, a);
      t.obj.quaternion.slerpQuaternions(t.prevQ, t.curQ, a);
      if (t.kind === 'body') {
        // spawn protection: soft pulsing glow on the skin material
        const k = this.protect[t.slot] ? pulse : 0;
        const mesh = t.obj.children[0] as THREE.Mesh | undefined;
        const mats = mesh?.material;
        const skin = Array.isArray(mats) ? (mats[0] as THREE.MeshStandardMaterial) : undefined;
        if (skin && skin.emissive.r !== k) skin.emissive.setRGB(k, k * 0.95, k * 0.8);
      }
      if (t.kind === 'sword') {
        swords.add(id);
        this.fx.swordFrame(id, t.obj, baseY, tipY, now, 0xffffff);
        const b = this.blood[t.slot] ?? 0;
        const blade = t.obj.getObjectByName('blade') as THREE.Mesh | undefined;
        if (blade) {
          const m = blade.material as THREE.MeshStandardMaterial;
          m.color.copy(this.steel).lerp(this.gore, b * 0.85);
          m.roughness = 0.22 + b * 0.4;
          const st = this.bladeState[t.slot] ?? 0;
          // parry window: bright glint; stunned: dull blade
          m.emissive.setRGB(st > 0 ? 0.55 : 0, st > 0 ? 0.6 : 0, st > 0 ? 0.75 : 0);
          if (st < 0) m.color.multiplyScalar(0.45);
        }
      }
    }
    this.fx.pruneTrails(swords);
    for (let s = 0; s < this.blood.length; s++) this.blood[s] = Math.max(0, this.blood[s]! - (dtMs / 1000) / 25);
    for (const t of this.tracked.values()) {
      if (t.grow === undefined) continue;
      const k = Math.min(1, (now - t.grow) / 900);
      const e = 1 - (1 - k) * (1 - k) * (1 - k);
      t.obj.scale.set(0.3 + 0.7 * e, e, 0.3 + 0.7 * e);
      if (k >= 1) t.grow = undefined;
    }
    this.dying = this.dying.filter((d) => {
      const k = (now - d.t0) / 500;
      if (k >= 1) {
        this.disposeObj(d.obj);
        return false;
      }
      d.obj.scale.setScalar(1 - k * k);
      return true;
    });
    this.fx.update(dtMs, now);
    this.scenery.update(dtMs, this.camera.position);
    this.updateCamera(a, tuning);
    const sh = this.fx.takeShake(dtMs / 1000);
    if (sh > 0) {
      const k = sh * sh * 0.05;
      this.camera.position.x += (Math.random() - 0.5) * k;
      this.camera.position.y += (Math.random() - 0.5) * k;
      this.camera.position.z += (Math.random() - 0.5) * k;
    }
    this.renderer.render(this.scene, this.camera);
  }

  private deadCam = false;
  private orbit = 0;

  private updateCamera(alpha: number, tuning: Tuning): void {
    const t = this.tracked.get(this.followId);
    if (!t || this.curYaw === null) return;
    const c = tuning.camera;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.lastCamTime) / 1000);
    this.lastCamTime = now;

    if (this.deadCam) {
      // death cam: slow orbit around what's left of you
      this.orbit += dt * 0.35;
      this.playerP.lerpVectors(t.prevP, t.curP, alpha);
      this.camFollow.lerp(this.playerP, 1 - Math.exp(-3 * dt));
      const a = this.curYaw + Math.PI + this.orbit;
      const target = new THREE.Vector3(this.camFollow.x + Math.sin(a) * 3.2, Math.max(0.6, this.camFollow.y) + 1.4, this.camFollow.z + Math.cos(a) * 3.2);
      this.camera.position.lerp(target, 1 - Math.exp(-4 * dt));
      this.camera.lookAt(this.camFollow.x, this.camFollow.y * 0.5, this.camFollow.z);
      return;
    }
    this.orbit = 0;

    // heading: interpolate the intended yaw between ticks (shortest way round)
    let dy = this.curYaw - (this.prevYaw ?? this.curYaw);
    if (dy > Math.PI) dy -= Math.PI * 2;
    if (dy < -Math.PI) dy += Math.PI * 2;
    const yaw = (this.prevYaw ?? this.curYaw) + dy * alpha;
    const fwd = this.tmpP.set(Math.sin(yaw), 0, Math.cos(yaw));
    const right = new THREE.Vector3(-fwd.z, 0, fwd.x);

    // position: low-pass the pelvis so gait sway and hover bounce don't shake the view
    this.playerP.lerpVectors(t.prevP, t.curP, alpha);
    if (this.camFollow.distanceToSquared(this.playerP) > 9) this.camFollow.copy(this.playerP); // respawn: snap
    const kxz = 1 - Math.exp(-c.followSmoothing * dt);
    const ky = 1 - Math.exp(-c.followSmoothing * 0.5 * dt);
    this.camFollow.x += (this.playerP.x - this.camFollow.x) * kxz;
    this.camFollow.z += (this.playerP.z - this.camFollow.z) * kxz;
    this.camFollow.y += (this.playerP.y - this.camFollow.y) * ky;
    const p = this.camFollow;
    this.camera.position.copy(p).addScaledVector(fwd, -c.distance).addScaledVector(right, c.shoulderOffset);
    this.camera.position.y = p.y + c.height + this.pitch * c.distance;
    const look = new THREE.Vector3().copy(p).addScaledVector(fwd, c.lookAhead).addScaledVector(right, c.shoulderOffset * 0.5);
    look.y = p.y + c.lookHeight - this.pitch * c.lookAhead * 0.5;
    this.camera.lookAt(look);
    if (this.camera.fov !== c.fov) {
      this.camera.fov = c.fov;
      this.camera.updateProjectionMatrix();
    }
    this.sun.position.set(p.x + 6, 12, p.z + 4);
    this.sun.target.position.set(p.x, 0, p.z);
  }

  /** A prop that vanished because it was sliced: a piece created this capture extends its cut history. */
  private replacedByCut(t: Tracked, fresh: VisRef[]): boolean {
    const pv = t.parts[0]?.vis;
    if (!pv) return false;
    return fresh.some((nv) => nv.desc === pv.desc && nv.cuts.length === pv.cuts.length + 1 && pv.cuts.every((c, i) => nv.cuts[i] === c));
  }

  private buildObject(e: EntityView): THREE.Object3D {
    const group = new THREE.Group();
    group.name = `${e.kind}#${e.id}`;
    // my own head/torso are see-through so they never hide the sword
    const seeThrough = e.slot >= 0 && e.slot === this.localSlot && e.kind === 'body' && e.attached &&
      (e.bone === 'head' || e.bone === 'torso');
    for (const part of e.parts) group.add(this.buildPart(part, e.slot, seeThrough));
    const vis = e.parts[0]?.vis;
    if (vis) {
      // top segment of a stalk (or a fallen piece cut from one) keeps its leaves
      const segs = Math.max(1, Math.round(this.segments));
      const isTop = vis.desc.t === 'bamboo' && e.seg === segs - 1;
      const extra = isTop ? bambooLeaves(vis, Math.round(Math.abs(vis.cuts[0]?.point.x ?? e.pos.x) * 1000)) : scabbard(vis);
      if (extra) group.add(extra);
    }
    if (e.kind === 'body' && e.end && e.tip) {
      const fx = endEffector(e.end);
      if (fx) {
        fx.position.set(e.tip.x, e.tip.y, e.tip.z);
        fx.castShadow = true;
        fx.receiveShadow = true;
        group.add(fx);
      }
    }
    return group;
  }

  private groundTexture(): THREE.Texture {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 256;
    const g = cv.getContext('2d')!;
    g.fillStyle = '#5d6853';
    g.fillRect(0, 0, 256, 256);
    // deterministic speckle (render-only, so Math.random would be fine too)
    let s = 12345;
    const rnd = (): number => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 2600; i++) {
      const v = rnd();
      g.fillStyle = v < 0.5 ? `rgba(40,52,34,${0.25 + rnd() * 0.3})` : `rgba(138,150,104,${0.15 + rnd() * 0.25})`;
      const x = rnd() * 256, y = rnd() * 256;
      g.fillRect(x, y, 1 + rnd() * 2.5, 1 + rnd() * 5);
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(40, 40);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  private buildPart(part: ShapePart, slot: number, seeThrough: boolean): THREE.Object3D {
    const s = part.shape;
    if ((part.role === 'grip' || part.role === 'guard' || part.role === 'blade') && s.type === 'box') {
      const o = swordPart(part.role, s.hx, s.hy, s.hz);
      o.position.set(part.offset.x, part.offset.y, part.offset.z);
      o.traverse((m) => {
        m.castShadow = true;
        m.receiveShadow = true;
      });
      return o;
    }
    if (part.vis) {
      const team = new THREE.Color(SLOT_COLORS[slot] ?? 0x888888);
      const skin = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: part.role === 'bamboo' ? 0.55 : 0.8,
        transparent: seeThrough,
        opacity: seeThrough ? 0.45 : 1,
        depthWrite: !seeThrough,
      });
      const cut = new THREE.MeshStandardMaterial({ color: CUT_FACE[part.role] ?? 0xf0e0b0, roughness: 0.9 });
      const mesh = new THREE.Mesh(visGeometry(part.vis, { team }), [skin, cut]);
      mesh.position.set(part.offset.x, part.offset.y, part.offset.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const core = part.role === 'body' || part.role === 'head' ? coreGeometry(part.vis) : null;
      if (core) {
        // drawn over the coplanar red cut face; the rest of it hides inside the limb
        const bone = new THREE.Mesh(core, new THREE.MeshStandardMaterial({
          color: 0xeee6d0, roughness: 0.6, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
        }));
        mesh.add(bone);
      }
      const face = part.role === 'head' && !seeThrough ? faceDetails(part.vis) : null;
      if (face) mesh.add(face);
      return mesh;
    }
    let color = ROLE_COLOR[part.role];
    if (slot >= 0 && (part.role === 'body' || part.role === 'grip')) color = SLOT_COLORS[slot] ?? color;
    const mat = new THREE.MeshStandardMaterial({
      color,
      roughness: part.role === 'blade' ? 0.25 : 0.8,
      metalness: part.role === 'blade' || part.role === 'guard' ? 0.7 : 0,
      transparent: seeThrough,
      opacity: seeThrough ? 0.45 : 1,
      depthWrite: !seeThrough,
    });
    let geo: THREE.BufferGeometry;
    let material: THREE.Material | THREE.Material[] = mat;
    switch (s.type) {
      case 'box':
        geo = new THREE.BoxGeometry(s.hx * 2, s.hy * 2, s.hz * 2);
        if (part.role === 'ground') {
          mat.map = this.groundTexture();
          mat.color.set(0xffffff);
        }
        break;
      case 'cylinder':
        geo = new THREE.CylinderGeometry(s.radius, s.radius, s.halfHeight * 2, 40);
        break;
      case 'capsule':
        geo = new THREE.CapsuleGeometry(s.radius, s.halfHeight * 2, 6, 16);
        break;
      case 'mesh': {
        // flat-shaded non-indexed geometry; group 0 = outer skin, group 1 = cut faces
        const { positions, indices, capStart } = s.mesh;
        const flat = new Float32Array(indices.length * 3);
        for (let i = 0; i < indices.length; i++) {
          const v = indices[i]! * 3;
          flat[i * 3] = positions[v]!;
          flat[i * 3 + 1] = positions[v + 1]!;
          flat[i * 3 + 2] = positions[v + 2]!;
        }
        geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(flat, 3));
        geo.computeVertexNormals();
        geo.addGroup(0, capStart, 0);
        geo.addGroup(capStart, indices.length - capStart, 1);
        const cut = new THREE.MeshStandardMaterial({ color: CUT_FACE[part.role] ?? 0xf0e0b0, roughness: 0.9 });
        material = [mat, cut];
        break;
      }
    }
    const mesh = new THREE.Mesh(geo, material);
    mesh.position.set(part.offset.x, part.offset.y, part.offset.z);
    mesh.castShadow = part.role !== 'ground';
    mesh.receiveShadow = true;
    return mesh;
  }

  private disposeObj(obj: THREE.Object3D): void {
    this.scene.remove(obj);
    obj.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        if (!SHARED.has(o.geometry)) o.geometry.dispose();
        const m = o.material as THREE.Material | THREE.Material[];
        for (const x of Array.isArray(m) ? m : [m]) {
          if (SHARED.has(x)) continue;
          const map = (x as THREE.MeshStandardMaterial).map;
          if (map && !SHARED.has(map)) map.dispose();
          x.dispose();
        }
      }
    });
  }
}
