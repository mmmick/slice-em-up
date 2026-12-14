# slice em up — project notes

Status (2026-12-14): **M1 sword feel + M2 bamboo cutting + online multiplayer (rollback, P2P, up to 4)
+ M3 active-ragdoll fighters with dismemberment + M4 moveset (stances, power moves, guard/parry, impale,
jump/sprint/knee slide) and solo AI dummies implemented. M5: hi-res render models (simple hull colliders)
+ cutting fix (hard hits no longer bounce off bamboo).** Moveset feel not yet playtested.

## Progress

| Milestone | State | Verified by |
|---|---|---|
| M1 sword feel (PD sword, mouse aim, posts/box) | done, user approved | user playtest |
| M2 bamboo + convex slicer (recut, min size) | done | headless, browser |
| Multiplayer: P2P WebRTC, rollback, 4 slots, spectators, desync resync | done, user approved | nettest, 2 real tabs, live Pages |
| M3 active ragdoll + dismemberment + limb effects | done | headless duel, console cuts in browser |
| Camera bob fix (intended yaw + smoothed follow) | done | measured 0 heading sway |
| M4 moveset: stances 1-4, power moves, guard/parry, impale, jump/sprint/slide | done, **not playtested** | headless tests, browser screenshots |
| Solo AI dummies (approach/block/parry/attack, reset) | done, **not playtested** | headless + determinism check |
| Idle sword buzz fix (stable PD, armMassComp 0.3) | done; may have changed sword feel | idle tip 9.3 → 0.01 m/s |
| M5 cutting fix: edge assist + wrist roll, speed-scaled edge tolerance, blade-plane cuts, ghosted pieces, contact-point bug | done, **not playtested** | headless swing sweeps (cuts up, flat rejects down) |
| M5 hi-res models: fighters (gi/hakama/headband), round bamboo w/ nodes, crates, straight blade + tsuba + wrapped grip, hands/feet, env lighting | done | Node frame check (≤4 mm vs hulls), browser screenshots |
| LMB swing smoothing: swing point chases mouse aim (critically damped, capped speed/accel); sword PD ζ 0.85→1 | done, **not playtested** | edge-to-edge flick tip 40→14 m/s, velocity reversals 2-4→0 |
| Power moves: Bezier through keys (no mid-strike kink), powerSpeed 0.6, eased + weaker recovery (`recoverStrength`) | done, **not playtested** | strikes 42-54 → 22-28 m/s, no recovery whip |
| FX: sim events (cut/clash/parry/kill) → blood/chip/spark particles, ground blood splats, stump drips, sword trails, camera shake | done | browser screenshots |
| Procedural audio: swoosh by tip speed, cut (flesh/bamboo/wood), steel clash/parry, kill; M = mute | done, not heard by a human | browser (AudioContext running, no errors) |
| Joint limits: elbows [-elbowFlex, elbowHyper], knees [-kneeHyper, kneeFlex] (revolute setLimits); IK hinge normal from the pole frame (no 180° flips); Waki wind-up pulled in | done | live elbow range ±180° → -161..33° |
| Bamboo/crate regrow (`bamboo.regrowSeconds`) + debris despawn (`debrisSeconds`, oldest first near maxEntities); client grow-in / shrink-out | done | 6000-tick run returns to the full grove |
| Solo slow-mo on kills involving you (`camera.slowmoScale/slowmoSeconds`, client time scale, never in MP) | done | |
| Blunt `hit` events (below threshold / flat): thud / tok / knock + chips | done | |
| Unit tests (`npm test`) in CI; pure templates split into `src/client/templates.ts` (no DOM) | done | CI |
| Scenery (render-only, `src/client/scenery.ts`): gradient sky + sun glow, far ground, fogged hills, grass tufts, cherry trees, torii at z=13.5, falling petals | done | screenshots |
| Attacking dummies mix free LMB slashes (4 patterns: wind-up then committed cut, `BOT_SLASHES`) with power moves | done | headless: 7 kills/min on an idle player |
| Dummies online: host sims allow bots; they fill free slots while the host is alone (or always with `bots.online`); a joining human evicts the dummy in their slot (`freeSlot` treats bot slots as free); bots target the nearest human | done | nettest with 3 attacking bots online: 0 desyncs |
| Kill feed (top right), solo hit-stop on flesh cuts (`camera.hitStopMs`), blade-on-post/ground hits (sparks + clank) | done | screenshot |
| Bone cores: render-only bone/spine cylinder per body piece, clipped by the same cut history, drawn over the red cut face (polygonOffset); blood splats stretch along impact velocity | done | unit test |
| Tameshigiri combo (client: your cuts within 0.9 s chain, "×N" pop + HUD cuts / best combo), wind ambience | done | |
| Lobby "Dummies" preset select (Off / Training / Sparring / Duel x3; host picking one also sets bots.online), respawn petal puff, eyes/brows | done | screenshot |
| Bamboo leaf fans on the top segment (cut pieces keep `seg`; EntityView exposes it), empty saya at the left hip, bloody blades | done | screenshots |
| Spawn protection (`combat.spawnProtectSeconds` 1.5, body uncuttable, pulsing glow) | done | screenshot |
| Tatami straw mats (3 on stands north of centre, spawn-group type 'mat', 2 fixed segments, `mats.*` tuning, straw template/colours/cut face/chips/sound) | done | screenshot: ×5 combo |
| Lobby "Blade" preset (Katana / Nodachi / Wakizashi; sword tuning, rebuilt live), HUD cleanup (F3 stats, H help), title card | done | headless swap test; real 2-tab WebRTC: 0 desyncs |
| Pelvis heading hold (`body.yawHoldFrequency` 3 Hz, yaw-only PD): stride yaw sway 17.7° → ~5° (≥ 4.5 Hz goes unstable with the joint chain) | done | clear-path walk/sprint measure |
| Arterial spurts from torso/neck stumps; per-player Sens slider | done | screenshots |
| Review fixes: regrow waits if a fighter/sword is in the spot and clears debris there; bots restart interrupted attacks; hinge limits follow live tuning (`limitKey` in state); shared GPU resources never disposed (`SHARED`), textures freed; cut/hit FX dedupe by place buckets; storage access can't throw | done | tests, headless, nettest, regrow run |
| Background music (`src/client/music.ts`): procedural lo-fi boom-bap (86 BPM swung drums, EP jazz chords Am9-Fmaj9-Dm9-E7sus + B section, sine bass, vinyl crackle, lo-fi bus) + Karplus-Strong shamisen improvising in miyako-bushi on E; N toggles, M mutes all | done, not heard by a human | analyser: no clipping, balanced spectrum |
| Firefox fix: no AudioParams on AudioListener (legacy setPosition/setOrientation); audio errors can't stop the frame loop | done | Chrome with those APIs stripped |
| Block-only dummies can't wound (was: dummy guard killed you ~10x/40 s in ?demo) | done | headless |

## Next steps

Waiting on user playtest of M4 + M5. Likely tuning asks:
- LMB swing pace: `aim.swingSpeed` (12 disc units/s = top speed), `aim.swingAccel` (80 = how fast it gets
  there), `aim.swingFollow` (3.5 Hz = how tightly it chases the mouse; 0 = old instant behaviour).
- Cut ease: `cutting.cutSpeedThreshold` (6), `fastCutSpeed` (14) / `fastEdgeTolerance` (0.97) = how off-angle a hard
  hit may be and still cut, `ghostSeconds`, `aim.edgeAssist` / `aim.edgeRollFrequency` (wrist roll strength).
- Power strikes are very fast (chop/rising/sweep tip 44-55 m/s, thrust ~11): `moves.powerBoost`, `moves.powerSpeed`.
- Parry window fairness (`moves.parryWindow` 0.2 s), stun length, dummy reaction/parry chance.
- Sword feel after the stable-PD switch (`pd.*`); stance poses (`stance1..4`), guard pose.
- Mouse5 untested on real hardware (F is the fallback).

Known gaps / ideas (not requested yet — ask before doing):
- Shoulders/hips/neck/waist are unlimited ball joints.
- Rollback cost: 4 ragdolls ≈ 0.76 ms/tick, worst 15-tick rollback ≈ 17 ms, serialized state ~685 KB
  with 4 players (was 762 before the 8-sided bamboo hulls; bamboo hulls are a big part). Optimise if MP stutters.
- Determinism only verified Chrome + Node (Windows x64, Linux CI). Firefox/Safari/ARM untested.
- No TURN relay (strict NATs can fail), no host migration, host tuning change = brief resync hitch.
- Bots only pick the nearest human; they never fight each other. No sound/art/menus (out of scope per brief).
- Slicer/moves unit tests live only as scratch scripts; consider adding them to CI.

## Controls

N = music on/off. Lobby bar: Sens slider (per-player mouse multiplier, client-side before quantisation, localStorage), Dummies + Blade presets (solo / host). M = mute. F3 = dev stats (fps, tip speed, PD bars, net). H = controls sheet. Mouse = look/turn (camera pitch is client-only). Hold LMB = mouse swings the sword. Hold RMB = guard
(mouse tilts/raises it; pressing it ≤ parryWindow before an enemy blade hits = parry). Mouse5 or F =
stance power move (hold = wind up, release = strike). 1-4 stances (Chudan/Jodan/Gedan/Waki). WASD,
Q/E turn, Shift sprint, Space jump, C knee slide (while running). Tab panel → bots section + "Reset dummies".

Live: https://mmmick.github.io/slice-em-up/ (repo `mmmick/slice-em-up`, public).
Every push to `main` deploys via `.github/workflows/deploy.yml` (npm ci → headless determinism run →
nettest → build → Pages). The Save button only exists in dev; on Pages use "Copy JSON".

## Commands

- `npm run dev` — Vite dev server (tuning panel Save works only here)
- `npm run typecheck` — tsc over 3 projects: client (DOM), sim+net (no DOM, no node types), node scripts
- `npm run build` — typecheck + production build to `dist/` (base `./`)
- `npm run headless -- [ticks] [seed]` — sim in Node: walks to bamboo and slashes; checks that
  save→load and serialize→deserialize replay to the same hash. Exit 1 on divergence.
- `npm test` — `scripts/unittest.ts`: slicer + hi-res template volume conservation, power-move smoothness,
  scenario (cuts happen, elbows stay in range, visual pieces match hulls ≤ 12 mm), swing speed cap. Runs in CI.
- `npm run nettest -- [seconds] [latencyMs] [jitterMs]` — host + 5 guests on a fake lossless,
  ordered, laggy network (late joins, a leave, a spectator, mixed frame rates). Fails on any desync.
- URL: `?demo` = scripted slashes; `#room=CODE` = join room; `#room=CODE&host` = (re)host room.
- Dev console: `__game.session`, `__game.sim`, `__game.tuning`, `__game.overlay`.

## Versions (installed Dec 2026)

three 0.187, @dimforge/rapier3d-deterministic-compat 0.21.0, trystero 0.27 (nostr strategy),
tweakpane 4.0.5 (+ @tweakpane/core 2 for types), vite 8.4 (rolldown), typescript 7.0 (native tsc), tsx 4.23.

## Determinism

- Rapier docs (JS 0.21): WASM build is "fully cross-platform deterministic" given same version, same
  initial conditions, same add/remove order. Rust docs say that needs `enhanced-determinism`; we use
  **`@dimforge/rapier3d-deterministic-compat`** (enhanced-determinism build, same API) to be safe.
- Verified: snapshot → `World.restoreSnapshot` → step is bit-identical to never restoring; and two
  Chrome tabs over real WebRTC matched every 120-tick hash. Not yet verified across different
  CPUs/browsers (desync detector + auto-resync covers it if not).
- Inputs to Rapier must come from + - \* / sqrt only. Use `dsin/dcos` (src/sim/dmath.ts), never
  Math.sin/cos/atan2/pow/hypot. The slicer sorts cap points with a pseudo-angle, not atan2.
- Mouse deltas quantized to 1/16 px ints; `sanitizeInput` clamps everything (also network input).
- Seeded PRNG `src/sim/rng.ts`. No Date/performance.now/Math.random in sim or net.
- Rollback state copies are shallow: **never mutate nested objects of EntityState/PlayerState in
  place** (replace them). MeshData is immutable and shared between saved states.

## Architecture

- `src/sim/` — pure simulation (Rapier only). `Sim.step(inputs[4])` at DT 1/60. Slots 0..3; slot 0's
  input may carry `cmds` (join/leave). `saveState/loadState` (Rapier snapshot + shallow-copied JS state,
  ~0.1 ms each), `serializeState/deserializeState` (binary for network), `hashState` (meshes excluded).
  Bodies/colliders referenced by **handle** only (wrappers die on restore).
- `src/sim/skeleton.ts` — 11-bone ragdoll definition in the BODY frame (+X = fighter's LEFT, +Y up,
  +Z forward; every bone's local +Y points distal→proximal so rest pose = identity). Meshes, mass fractions,
  joint points, hinge flags, end tags (handL/R, footL/R), vital bones (pelvis/torso/head).
- `src/sim/moves.ts` — button bits (BTN), stance base poses (tuning stance1..4), guard pose, power move
  keyframes (3 keys each, player-local), pose blending. Poses are {hand, axis, edge?} in player-local space.
- `src/client/models.ts` — hi-res render models. Sliceable parts carry `ShapePart.vis` = {desc (template id:
  bamboo/box/bone), cuts (plane history in template frame, keep +normal side), off (template→piece offset)}.
  The client slices the hi-res template by those planes (same slicer) → visual matches physics cuts; colliders stay
  simple hulls (bamboo 8-gon equal-area, bones = boxes / 8-sided cylinders). Smooth normals on skin (hard edges
  > ~44°), flat cut faces, vertex colours from template coords (gi/obi/hakama/skin/hair/headband, bamboo nodes).
  Hands/feet are render-only extras at the piece holding the `end` tag. Sword visual is built from collider dims.
- `Sim.drainEvents()` — render/audio events, NOT rollback state (re-simulated ticks re-emit; `Fx.handle`
  dedupes by type+tick+place, clashes throttled per sword pair, events > 30 ticks old dropped). Buffer capped 256.
- `src/client/fx.ts` — instanced particles, blood decals, drips (new body pieces with a cut, once per entity id),
  sword trails (interpolated blade base/tip samples, additive ribbon, visible above ~5 m/s), camera shake.
- `src/client/audio.ts` — WebAudio synth; unlocked on the click-to-play gesture; positional (camera = listener).
- `src/sim/slicer.ts` — convex mesh plane slicer on plain arrays: clip triangles, cap with sorted
  intersection ring (collinear points dropped), `fixConvexWinding`. MeshData.capStart marks cut-face tris.
- `src/net/rollback.ts` — GGPO core: actual inputs per tick/slot, prediction = repeat last input
  (cmds stripped), states[t] before tick t, rollback on mismatching late input, prune below confirmed.
- `src/net/session.ts` — NetSession roles solo/host/guest over a `Transport` interface (no DOM).
- `src/client/transport.ts` — Trystero (WebRTC, Nostr relays for signalling). Actions `m` (JSON string)
  and `s` (state bytes + metadata). appId `slice-em-up.mmmick.v1`.
- `src/client/` — main loop drives `session.update(dt)`; a Web Worker timer keeps updating while the
  tab is hidden (rAF stops in background tabs → host alt-tab would freeze everyone otherwise).
  Renderer rebuilds an entity's meshes when its `parts` array identity changes.
- `vite.config.ts` — dev-only `POST /__tuning/save`.
- Tuning HMR: deep-assigns into the live tuning object. Solo sim uses it directly. Host: panel/HMR
  changes call `session.tuningChanged()` → resync state + tuning to guests. Guests' panel is locked.

## Netcode design (star, host-authoritative inputs)

- Host = room creator, always slot 0. Guest: hello → host sends state at min(confirmed+1, tick) + known
  inputs → guest catches up (time scale up to 3x) → `ready` → host assigns free slot s, join tick
  J = tick+2+12, puts `{join s}` in its own input at J → guest sends inputs from J (empties to fill gaps).
- Guests send inputs to host; host relays them raw to everyone immediately and broadcasts `cf` rows
  (all 4 slots) once a tick is complete. Host fills empty inputs for unowned slots.
- Leave: host takes over the slot's input stream (empties) from lastReceived+1 and issues `{leave s}`.
  Room full (4) → extra guests spectate.
- INPUT_DELAY 2 ticks. Host stalls if 15 ticks unconfirmed, guest at 24. Guests pace to the host clock
  (estimate from host input ticks + RTT/2, time scale 0.75–1.25).
- Every 120 ticks guests send state hash; mismatch (or a correction older than the rollback window)
  → host re-sends full state ("resync"). Host leaving ends the match for guests (no host migration).

## Active ragdoll (M3)

- Every fighter = 11 dynamic convex-hull bodies (no capsule, no character controller). Ball joints at
  waist/neck/shoulders/hips, revolute (local X) at elbows/knees, contacts between jointed bodies off,
  and a slot's own parts/sword never collide with each other (collision groups).
- Balance assist on the pelvis: ground raycast + hover spring (height = standHeight / kneelHeight /
  crawlHeight by legs left) + horizontal force toward WASD velocity. Upright PD torques on pelvis + torso
  (torso twists toward aimU), capped so big hits can knock you over; getUpBoost ramps up while fallen.
- Limb PD (`drive`): torque toward a target world orientation; `body.reaction` = fraction applied back
  to the parent (0 = pure assist; >0 made the pelvis tip over during slashes).
- Legs: gait phase advanced by speed, thigh swing + knee bend about the yaw-frame left axis.
- Arms: two-bone IK (sqrt only) from the shoulder to the sword's TARGET grip points; hinge axis =
  arm-plane normal so the elbow revolute stays consistent. Both forearms are ball-jointed to the sword
  grip (`grip` joints) = two-handed katana. Sword PD uses sword mass + armMassComp·arm mass.
- Spawn: sword target first, arms IK'd to it, all joints built from actual placements (no snapping).
  Respawn removes the slot's whole ragdoll + severed pieces + sword and spawns fresh.
- Perf (Node): 4 ragdolls step 0.76 ms, save 0.35 ms, load 0.56 ms, snapshot ~475 KB; worst 15-tick
  rollback ≈ 17 ms.

## Moveset (M4)

- InputFrame carries `btn` (bitmask) and `stance` (1-4) → networked + predicted like everything else.
- Per-player state machine in `stepFighter`: guard (rising edge sets guardStart), power
  idle→charge→release→recover (release boosts sword/arm force by powerBoost), aim disc only moves while LMB
  held, otherwise eases back to the stance pose (idleReturn). Torso twist follows the target hand x.
- Jump = upward impulse on every attached part + hover off for airSeconds. Slide = forward impulse,
  low friction on legs/pelvis, hover at slideHeight, drag only. Sprint = moveSpeed × sprintMul.
- Parry (`processParries`): defender guarding within the window, enemy blade touches defender's sword at
  ≥ parrySpeed → attacker stunned (sword force ×0.2, arms ×0.3, no guard/power) + impulse on their sword.
- Impale (in `processCuts`): blade contact within 0.18 m of the tip, motion along the blade ≥ thrustAlign,
  speed ≥ thrustSpeed → vital bone = kill, limb = cut across the bone axis at the hit point.
- AI dummies (solo only, `SimOptions.bots` stored in state): slots 1..bots.count, inputs generated inside
  the sim (`botInput`) from state + sim RNG only → deterministic. Toggles: approach/block/parry/attack.
  Bots must never read `debug` (not rollback state) — use bodies directly.
- All PDs use the implicit "stable PD" form (`pdAcc`). Explicit PD + armMassComp 0.6 made the sword buzz
  at ~9 m/s while idle (velocity flipped sign every tick), which cut anything that touched it.
  armMassComp is now 0.3.

## Combat / cutting rules

- Cut: blade collider touching a cuttable prop, relative speed at contact ≥ cutting.cutSpeedThreshold,
  and not a flat hit: |dir·bladeFlatNormal| ≤ tol, tol ramps edgeTolerance → fastEdgeTolerance between the
  threshold and fastCutSpeed (hard hits cut even off-angle). Planes tried in order: blade plane through its
  centre line, swept plane (axis × dir) through the centre line, swept plane through the contact point.
- Contact points come from the OTHER collider's local manifold point + its pose. (Mapping the blade-local point
  with the post-step blade pose shifted it by the whole tick's swing → planes missed → bounces.)
- Edge: the blade PLANE follows motion, sign-agnostic (no 180° wrist flips on swing reversal), plus `edgeAssist`
  lerps the edge target toward the blade's real velocity and an extra roll torque about the actual blade axis
  (`edgeRollTorque`, `aim.edgeRollFrequency`) turns the flat ⟂ velocity. Before: fast swings landed flat (|flat|≈1).
- Fresh pieces ignore the cutting sword for `ghostSeconds` (collider groups, restored in `expireGhosts`) so the
  swing follows through instead of snagging on the halves.
- Pieces become convex-hull bodies (density kept), get velocity + separation; blade keeps
  (1 − cutDrag) of its pre-step velocity. Pieces with volume ≥ 2·minPieceVolume stay cuttable. ≤3 cuts
  per sword per tick, capped by cutting.maxEntities.
- Spawn groups (`JsState.groups`, immutable records): each bamboo stalk / crate. Entities keep `stalk` = group id
  while in place, -1 once debris. First cut sets `cutTick`; after regrowSeconds the group's leftovers are removed
  and it respawns. Debris (dynamic props with stalk -1) despawns after debrisSeconds.
- Revolute limits must be set with `RevoluteImpulseJoint.setLimits` after creation (JointData.limits was ignored).
  Angle = relative rotation of the two bodies about their shared local X (0 = straight limb).
- Bamboo: 4 groves × stalksPerGrove stalks × segments, all fixed. Cutting a rooted segment keeps the
  lower piece fixed and makes everything above dynamic.
- Body parts are cut by the same rule; each piece must keep ≥ minLimbFraction of the part's volume
  (so grazes don't sever). Joints of the cut part move to whichever piece holds their anchor; the
  hand/foot `tip` point decides which piece keeps the end tag. Then reachability from the pelvis
  (non-grip joints) sets `attached`; detached hands release the sword.
- Effects: cut through head/torso/pelvis = death (attacker +1 kill). 1 arm left = sword force × oneArmForce;
  0 arms = sword dropped. 1 leg = kneel + oneLegSpeed; 0 legs = crawl. Dead = all motors off (limp ragdoll).
- Collision groups: per-slot body/sword bits; own sword ignores own body; swords clash.

## Sword control (Milestone 1 design)

- Player: kinematic capsule + KinematicCharacterController. Local frame x=right, y=up, z=forward
  (LEFT-handed in world; cross products are done in world). yaw 0 faces +Z; right = (-cos yaw, 0, sin yaw).
- Aim: mouse moves (aimU,aimV) on a unit disc = intent. The swing point (swU,swV) chases it (`followSwing`:
  stable spring, accel clamp `swingAccel`, speed clamp `swingSpeed`) and drives the pose. Hand target (player-local) =
  (shoulderX + u·reachX, shoulderY + v·reachY, reachZ − arcDepth·(u²+v²)).
- Blade axis = normalize(hand − shoulder + (0, bladeUpBias, bladeForwardBias)). Edge (sword local +Z)
  turns toward the hand's motion direction, projected ⟂ to the axis → blade plane = future cut plane.
- PD: force on COM = m·(ω²·posErr + 2ζω·(targetVel − v)) + gravity comp, clamped to maxForce;
  torque = I_world·(ωr²·rotErr + 2ζrωr·(targetAngVel − ω)), clamped to maxTorque; ω = 2π·frequency.

## Decisions log

- 2026-12-14: user skipped the plan-approval step; M1 built directly. Public repo + Pages via Actions.
- 2026-12-14: user asked "continue with mvp, also add multiplayer" and chose: P2P WebRTC (no server),
  rollback netcode, Bushido-style 1-hit kills, up to 4 players. Star topology through host, join via
  host command, spectate when full, auto-resync on desync, worker timer for hidden tabs = my calls.
- 2026-12-14: user approved sword feel, asked for limbed bodies with ragdoll physics and chose: active
  ragdoll (Half Sword style), limb effects (head/torso cut kills, arm loss weakens/disarms, leg loss
  kneels/crawls), cuts anywhere along a limb, two-handed katana. Balance assist via hover spring +
  capped upright torque, reaction torque default 0, arm-mass compensation = my calls.
- 2026-12-14: user asked for jump, knee slide, moveset, thrust/parry/block, stances 1-4, solo dummies.
  Their control choice: mouse looks by default, LMB-hold swings, RMB guard/parry, thrust → Mouse5; chose
  impale (vital = kill, limb = sever) and per-stance power moves. F as Mouse5 fallback, Space/Shift/C keys,
  dummies inside the deterministic sim, and the stable-PD fix = my calls. Net PROTOCOL = 3.
- 2026-12-14: user: "higher res models, simple hitboxes; with sufficient force the sword should cut bamboo
  with ease, it bounces off". My calls: render templates + cut-plane history (not hi-res meshes in sim state),
  samurai-ish palette, straight double-bevel blade (edge is sign-agnostic now, a curved one-edged katana would
  visibly swing spine-first), block-only dummies can't wound. Net PROTOCOL = 4. Dev-only `window.__script =
  (tick) => Partial<InputFrame>` hook for automated browser checks.
- 2026-12-14: user: LMB swings "too quick and wobbly, should look closer to proper swings". Swing follower
  + critically damped sword PD = my calls; power moves left as they were. Net PROTOCOL = 5.
- 2026-12-14: user: "keep iterating, go wild". My picks: power moves brought in line with the new swing pace,
  blood/chips/sparks/trails, procedural audio (no asset files), then joint limits + bamboo regrow, unit tests,
  solo kill slow-mo, blunt-hit sounds. PROTOCOL 15.
- Out of scope still: menus beyond the tiny lobby bar.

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
