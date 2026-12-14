// Render-only scenery around the arena: gradient sky, distant hills, grass, cherry trees, falling
// petals and a torii gate. None of it exists in the simulation, so it all stays outside the play
// area (posts ring at r = 7, groves at ~3.4) or is too small to read as an obstacle (grass).
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

export class Scenery {
  private readonly petals: THREE.InstancedMesh;
  private readonly petalState: { p: THREE.Vector3; v: THREE.Vector3; spin: THREE.Euler; w: THREE.Vector3 }[] = [];
  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3(1, 1, 1);
  private readonly center = new THREE.Vector3();
  private t = 0;

  constructor(scene: THREE.Scene, sunDir: THREE.Vector3) {
    const rnd = seeded(42);

    // ---- sky dome: vertical gradient + soft sun glow
    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(240, 32, 16),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        uniforms: { sun: { value: sunDir.clone().normalize() } },
        vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
        fragmentShader: `
          varying vec3 vDir; uniform vec3 sun;
          void main(){
            float h = clamp(vDir.y, -0.1, 1.0);
            vec3 horizon = vec3(0.86, 0.86, 0.82);
            vec3 zenith = vec3(0.36, 0.55, 0.80);
            vec3 col = mix(horizon, zenith, pow(max(h, 0.0), 0.55));
            float g = max(dot(normalize(vDir), sun), 0.0);
            col += vec3(1.0, 0.86, 0.62) * (pow(g, 220.0) * 1.6 + pow(g, 9.0) * 0.18);
            gl_FragColor = vec4(col, 1.0);
          }`,
      }),
    );
    sky.renderOrder = -1;
    scene.add(sky);

    // ---- ground beyond the arena (the physics ground is 80 x 80)
    const far = new THREE.Mesh(new THREE.CircleGeometry(230, 48), new THREE.MeshStandardMaterial({ color: 0x5e6a4f, roughness: 1 }));
    far.rotation.x = -Math.PI / 2;
    far.position.y = -0.02;
    far.receiveShadow = true;
    scene.add(far);

    // ---- distant hills: a ring of flattened low-poly cones, lost in the fog
    const hillMat = new THREE.MeshStandardMaterial({ color: 0x5d7457, roughness: 1, flatShading: true });
    const hills: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 26; i++) {
      const a = (i / 26) * Math.PI * 2 + rnd() * 0.2;
      const r = 130 + rnd() * 70;
      const h = 10 + rnd() * 18;
      const g = new THREE.ConeGeometry(18 + rnd() * 22, h, 7, 1).toNonIndexed();
      g.scale(1, 1, 0.6 + rnd() * 0.6);
      g.rotateY(rnd() * Math.PI);
      g.translate(Math.sin(a) * r, h / 2 - 1, Math.cos(a) * r);
      hills.push(g);
    }
    scene.add(new THREE.Mesh(mergeGeometries(hills)!, hillMat));

    // ---- grass tufts (instanced, no shadows); keep a bare patch where people fight
    // a tuft = a few leaning blades merged into one geometry
    const blades: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 6; k++) {
      const b = new THREE.ConeGeometry(0.008, 0.11 + rnd() * 0.07, 3, 1);
      b.translate(0, 0.07, 0);
      b.rotateZ((rnd() - 0.5) * 0.7);
      b.rotateY((k / 6) * Math.PI * 2);
      b.translate((rnd() - 0.5) * 0.04, 0, (rnd() - 0.5) * 0.04);
      blades.push(b);
    }
    const tuft = mergeGeometries(blades)!;
    const grassN = 5000;
    const grass = new THREE.InstancedMesh(tuft, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 }), grassN);
    const col = new THREE.Color();
    let n = 0;
    for (let i = 0; i < grassN * 2 && n < grassN; i++) {
      const r = 2.2 + Math.sqrt(rnd()) * 30;
      const a = rnd() * Math.PI * 2;
      const x = Math.sin(a) * r, z = Math.cos(a) * r;
      if (Math.abs(Math.abs(x) - 3.4) < 1.1 && Math.abs(Math.abs(z) - 3.4) < 1.1) continue; // groves
      this.q.setFromEuler(new THREE.Euler((rnd() - 0.5) * 0.5, rnd() * Math.PI, (rnd() - 0.5) * 0.5));
      const sc = 0.6 + rnd() * 1.1;
      this.m.compose(new THREE.Vector3(x, 0, z), this.q, new THREE.Vector3(sc, sc * (0.7 + rnd() * 0.8), sc));
      grass.setMatrixAt(n, this.m);
      grass.setColorAt(n, col.setHSL(0.2 + rnd() * 0.07, 0.3 + rnd() * 0.2, 0.42 + rnd() * 0.14));
      n++;
    }
    grass.count = n;
    grass.receiveShadow = true;
    scene.add(grass);

    // ---- cherry trees outside the post ring
    const bark = new THREE.MeshStandardMaterial({ color: 0x4a3226, roughness: 0.95 });
    const bloom = new THREE.MeshStandardMaterial({ color: 0xf2b6c6, roughness: 0.8, flatShading: true });
    const trunks: THREE.BufferGeometry[] = [], blooms: THREE.BufferGeometry[] = [];
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2 + 0.35 + rnd() * 0.3;
      const r = 12 + rnd() * 6;
      const base = new THREE.Vector3(Math.sin(a) * r, 0, Math.cos(a) * r);
      if (Math.abs(base.x) < 3 && base.z > 0) continue; // keep the torii view clear
      const h = 2.2 + rnd() * 1.2;
      const trunk = new THREE.CylinderGeometry(0.1, 0.18, h, 8).toNonIndexed();
      trunk.translate(0, h / 2, 0);
      trunk.rotateZ((rnd() - 0.5) * 0.25);
      trunk.translate(base.x, 0, base.z);
      trunks.push(trunk);
      for (let k = 0; k < 7; k++) {
        const blob = new THREE.IcosahedronGeometry(0.7 + rnd() * 0.6, 1);
        blob.scale(1, 0.7, 1);
        blob.translate(base.x + (rnd() - 0.5) * 2.2, h + (rnd() - 0.2) * 0.9, base.z + (rnd() - 0.5) * 2.2);
        blooms.push(blob);
      }
    }
    const trunkMesh = new THREE.Mesh(mergeGeometries(trunks)!, bark);
    const bloomMesh = new THREE.Mesh(mergeGeometries(blooms)!, bloom);
    trunkMesh.castShadow = bloomMesh.castShadow = true;
    scene.add(trunkMesh, bloomMesh);

    // ---- torii gate behind the north edge
    const red = new THREE.MeshStandardMaterial({ color: 0xb8382a, roughness: 0.6 });
    const black = new THREE.MeshStandardMaterial({ color: 0x1a1513, roughness: 0.7 });
    const torii = new THREE.Group();
    for (const sx of [-1.6, 1.6]) {
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.19, 4, 16), red);
      pillar.position.set(sx, 2, 0);
      pillar.castShadow = true;
      torii.add(pillar);
      const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 0.3, 16), black);
      foot.position.set(sx, 0.15, 0);
      torii.add(foot);
    }
    const kasagi = new THREE.Mesh(new THREE.BoxGeometry(4.8, 0.26, 0.42), black);
    kasagi.position.y = 4.15;
    const shimaki = new THREE.Mesh(new THREE.BoxGeometry(4.4, 0.22, 0.36), red);
    shimaki.position.y = 3.9;
    const nuki = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.18, 0.2), red);
    nuki.position.y = 3.2;
    for (const b of [kasagi, shimaki, nuki]) {
      b.castShadow = true;
      torii.add(b);
    }
    torii.position.set(0, 0, 13.5);
    scene.add(torii);

    // ---- falling petals around the camera
    const petalGeo = new THREE.PlaneGeometry(0.035, 0.025);
    this.petals = new THREE.InstancedMesh(petalGeo, new THREE.MeshStandardMaterial({ color: 0xf7c6d3, side: THREE.DoubleSide, roughness: 0.7 }), 260);
    this.petals.frustumCulled = false;
    for (let i = 0; i < 260; i++) {
      this.petalState.push({
        p: new THREE.Vector3((rnd() - 0.5) * 30, rnd() * 6, (rnd() - 0.5) * 30),
        v: new THREE.Vector3(0.25 + rnd() * 0.3, -(0.25 + rnd() * 0.35), 0.1 + rnd() * 0.2),
        spin: new THREE.Euler(rnd() * 6, rnd() * 6, rnd() * 6),
        w: new THREE.Vector3(rnd() * 3, rnd() * 3, rnd() * 3),
      });
    }
    scene.add(this.petals);
  }

  update(dtMs: number, camPos: THREE.Vector3): void {
    const dt = Math.min(0.05, dtMs / 1000);
    this.t += dt;
    this.center.set(camPos.x, 0, camPos.z);
    for (let i = 0; i < this.petalState.length; i++) {
      const s = this.petalState[i]!;
      const sway = Math.sin(this.t * 1.3 + i) * 0.25;
      s.p.x += (s.v.x + sway) * dt;
      s.p.y += s.v.y * dt;
      s.p.z += s.v.z * dt;
      s.spin.x += s.w.x * dt;
      s.spin.y += s.w.y * dt;
      // recycle petals that land or drift away from the camera
      if (s.p.y < 0.01 || Math.abs(s.p.x - this.center.x) > 16 || Math.abs(s.p.z - this.center.z) > 16) {
        s.p.set(this.center.x + (Math.random() - 0.5) * 30, 4 + Math.random() * 3, this.center.z + (Math.random() - 0.5) * 30);
      }
      this.q.setFromEuler(s.spin);
      this.m.compose(s.p, this.q, this.s);
      this.petals.setMatrixAt(i, this.m);
    }
    this.petals.instanceMatrix.needsUpdate = true;
  }
}
