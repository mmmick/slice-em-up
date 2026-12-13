# slice em up — project notes

Status: **Milestone 1 (sword feel) implemented, waiting for user feel-test + tuning.**
Milestone 2 (bamboo cutting / slicer) not started.

Live: https://mmmick.github.io/slice-em-up/ (repo `mmmick/slice-em-up`, public).
Every push to `main` deploys via `.github/workflows/deploy.yml` (npm ci → headless
smoke run → build → Pages). The Save button only exists in dev; on Pages use "Copy JSON".

## Commands

- `npm run dev` — Vite dev server (tuning panel Save works only here)
- `npm run typecheck` — tsc over 3 projects: client (DOM), sim (no DOM, no node types), node scripts
- `npm run build` — typecheck + production build to `dist/` (base `./`)
- `npm run headless -- [ticks] [seed]` — runs the sim in Node, prints state hash.
  Same args must print the same hash every time (determinism smoke test).
- `?demo` URL param — scripted back-and-forth slashes, for testing without a mouse.
- Dev console: `__game.sim`, `__game.tuning`, `__game.overlay`.

## Versions (installed Dec 2026)

three 0.187, @dimforge/rapier3d-deterministic-compat 0.21.0, tweakpane 4.0.5
(+ @tweakpane/core 2 for types), vite 8.4 (rolldown), typescript 7.0 (native tsc), tsx 4.23.

## Determinism

- Rapier docs (JS 0.21): the WASM build is "fully cross-platform deterministic" given the
  same Rapier version, same initial conditions, same body/collider add/remove order.
  The Rust docs say cross-platform determinism needs the `enhanced-determinism` feature;
  we use **`@dimforge/rapier3d-deterministic-compat`** (the enhanced-determinism build,
  same API as rapier3d-compat) to be safe. Not yet verified across two machines —
  compare `npm run headless` hashes on two machines/browsers before building netcode on it.
- Inputs to Rapier must come from + - * / sqrt only. `Math.sin/cos/atan2/pow/hypot/exp` are
  implementation-approximated, so the sim uses `src/sim/dmath.ts` (`dsin`, `dcos`, polynomial).
  Quaternions are built from bases with Shepperd's method (sqrt only). Don't use Math.hypot.
- Mouse deltas are quantized to 1/16 px ints in `InputFrame`; `sanitizeInput` clamps everything.
- Seeded PRNG: `src/sim/rng.ts` (mulberry32). No Date/performance.now in sim.
- Tuning values are part of the deterministic input. For netcode, tuning must be
  identical on all peers (later: hash it into the session).

## Architecture

- `src/sim/` — pure simulation (Rapier only). `Sim` class: `step(InputFrame)`, fixed DT = 1/60,
  `entities` (stable id order, plain pos/rot + `parts` shape descriptions + `shapeVersion`),
  `debug` (target, tip pos/vel, PD saturation, last cut plane), `debugLines()`, `stateHash()`.
  Sim imports only the *type* of tuning.json; the host passes the live object.
- `src/client/` — `main.ts` fixed-step accumulator loop (max 8 ticks/frame, 0.25 s clamp),
  `renderer.ts` (builds meshes from `parts`, interpolates prev→cur tick with lerp/slerp,
  over-the-shoulder camera), `input.ts` (pointer lock → InputFrame), `debugPanel.ts`
  (Tweakpane, slider ranges table), `debugOverlay.ts` (F1/F2), `tuning.ts` (live tuning + HMR).
- `vite.config.ts` — dev-only `POST /__tuning/save` endpoint, validates number tree, writes src/tuning.json.
- Tuning HMR: `tuning.ts` accepts `../tuning.json` updates and deep-assigns into the same object
  the sim holds → no reload, no scene reset. Sword/player geometry or mass changes rebuild
  their colliders on the next tick (`shapeVersion` bump → client rebuilds mesh).
  `props.*` apply on scene reset (R).

## Sword control (Milestone 1 design)

- Player: kinematic capsule + Rapier KinematicCharacterController. Local frame x=right,
  y=up, z=forward (this frame is LEFT-handed in world space; cross products are done in world).
  yaw 0 faces +Z; right = (-cos yaw, 0, sin yaw).
- Aim: mouse moves (u,v) on a unit disc. Hand target (player-local) =
  (shoulderX + u·reachX, shoulderY + v·reachY, reachZ − arcDepth·(u²+v²)).
- Blade axis = normalize(hand − shoulder + (0, bladeUpBias, bladeForwardBias)).
  Edge (sword local +Z) turns toward the hand's motion direction (rate edgeTurnRate, only when
  hand speed > edgeMinSpeed), projected ⟂ to the axis. So the edge leads the swipe and the
  blade plane = axis × velocity = the future cut plane.
- Sword body: origin = grip centre; colliders grip / guard / blade (thin cuboid), CCD on, can't sleep.
  Collision groups: sword ignores player.
- PD (every tick, resetForces/resetTorques then add): force on COM =
  m·(ω²·posErr + 2ζω·(targetVel − v)) + gravity compensation, clamped to maxForce;
  torque = I_world·(ωr²·rotErr + 2ζrωr·(targetAngVel − ω)), rotErr = 2·vec(q_t·q⁻¹), clamped to maxTorque.
  ω = 2π·frequency. Target velocities are finite differences × velocityFeedforward.

## Decisions log

- 2026-12-14: user skipped the plan-approval step ("start creating it"); M1 built directly.
- 2026-12-14: hosted as public repo mmmick/slice-em-up, Pages deploy via Actions on push to main.
- Mouse = sword; hold RMB (or Q/E) to turn. Player capsule is drawn semi-transparent so it
  never hides the sword.
- Headless tests verified: sword follows target; fast slash into a post gets stopped and
  deflected (tip 29 → 9 m/s on impact), no tunneling.

---

# Original brief

I want to build an MVP of a physics-based sword fighting game for the browser,
with multiplayer later. Inspiration: Bushido Blade (PS1), Metal Gear Rising's
free-blade cutting, and Half Sword's physics-driven combat. The player controls
the direction and speed of sword swings with the mouse.

STACK

- TypeScript (strict mode), Vite, Three.js, Rapier (@dimforge/rapier3d or
  @dimforge/rapier3d-compat), and Tweakpane or lil-gui for debug UI.
- Do NOT trust your memory for package versions or APIs. Install current
  versions with npm, then check the installed type definitions and docs before
  writing code against them. Rapier's JS API in particular has changed over time.
- Confirm whether the Rapier JS build you use is cross-platform deterministic,
  and note the answer in CLAUDE.md.

ARCHITECTURE RULES (we'll add server-authoritative or rollback netcode later)

- Split the code into /src/sim (game simulation + physics, NO Three.js or DOM
  imports, must be able to run in Node) and /src/client (rendering, input, UI).
  The client reads sim state to draw; the sim never knows about rendering.
- All gameplay and physics run in a fixed 60 Hz timestep with an accumulator.
  Rendering interpolates between sim states.
- Keep the sim deterministic: no Math.random (use a seeded PRNG), no
  frame-dependent dt, no Date/performance.now inside the sim, and stable
  iteration order over entities.
- Input is gathered into a plain serializable object each tick, which the sim
  consumes (so it can later be sent over the network).
- Add a tiny Node script that runs the sim headless for N ticks, to prove it
  has no browser dependencies.

TUNING (most important for the dev loop)

- Every gameplay number (sword mass, spring/damping strength, max force, mouse
  sensitivity, cut velocity threshold, etc.) lives in src/tuning.json and is
  hot-reloaded via Vite HMR without restarting the scene.
- A debug panel (toggle with Tab) shows every tuning value as a slider.
  A "Save" button writes the values back to tuning.json through a small
  dev-only Vite plugin endpoint.
- F1 toggles Rapier debug wireframes. F2 shows a debug overlay of the sword
  target point, blade tip velocity and last cut plane.

MILESTONE 1 - Sword feel

- Flat ground, simple lighting, third-person camera behind the player.
- Player is a simple capsule for now (no ragdoll yet), moved with WASD.
- The sword is a dynamic rigid body (blade + hilt colliders) held by an invisible
  "hand". Each tick a PD controller (spring + damper, capped max force/torque)
  pulls it toward a target position and orientation.
- Mouse controls the target: with pointer lock, mouse movement moves the target
  point across an arc/plane in front of the player, and the blade orients along
  the direction of motion, so a fast swipe = a fast slash in that direction.
- Because the sword is physical, it must have weight, lag behind fast motion,
  and get stopped or deflected by solid objects instead of passing through them.
  Enable CCD on the blade so fast swings don't tunnel.
- Add a few static posts and a dynamic box to swing at.

MILESTONE 2 - Cutting bamboo

- Spawn a small grove of bamboo stalks (cylinders, a few segments each).
- When the blade edge hits a cuttable object with tip speed above the threshold,
  cut it along the plane defined by the blade's axis and its velocity direction.
- Write a general convex-mesh plane slicer in /src/sim (operating on plain
  vertex/index arrays, not Three.js geometry): split the mesh, cap the cut face,
  build convex hull colliders for both halves, carry over velocity from the hit.
  The client turns the result into Three.js meshes. Bamboo is the first user,
  but it should also work on boxes and other convex props.
- Cut pieces must be cuttable again (with a minimum piece size limit).
- Slow or blunt hits should just push or knock the object instead of cutting it.

OUT OF SCOPE FOR NOW: ragdoll characters, enemies, networking, art, sound, menus.
Primitives and flat colors only.

PROCESS

1. First, propose a plan: package versions, folder layout, and how the PD
   controller and the slicer will work. Wait for my OK.
2. Implement Milestone 1, make sure `npm run dev` works and `tsc` passes with
   no errors, then stop and tell me what to test. I'll report back on how it
   feels and we'll tune it before moving on.
3. Then Milestone 2, same way.
4. Keep a CLAUDE.md in the repo with architecture notes, commands and the
   decisions we've made, so future sessions have context.
