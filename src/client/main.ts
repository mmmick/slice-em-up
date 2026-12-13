import { DT, MOUSE_FIXED, Sim, initPhysics } from '../sim';
import { DebugOverlay } from './debugOverlay';
import { DebugPanel } from './debugPanel';
import { InputGatherer } from './input';
import { Renderer } from './renderer';
import { onTuningReloaded, tuning } from './tuning';

const MAX_FRAME = 0.25; // s, avoid spiral of death after tab switch
const MAX_TICKS_PER_FRAME = 8;
const SEED = 1;
const DEMO = new URLSearchParams(location.search).has('demo');

const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el;
};

async function main(): Promise<void> {
  await initPhysics();

  const renderer = new Renderer($('app'));
  const overlay = new DebugOverlay(renderer.scene);
  const input = new InputGatherer(renderer.canvas);
  const hud = $('hud');
  const stats = $('stats');
  const clickToPlay = $('clickToPlay');

  let sim = new Sim(tuning, SEED);
  renderer.capture(sim);

  const reset = (): void => {
    sim.dispose();
    sim = new Sim(tuning, SEED);
    renderer.clear();
    renderer.capture(sim);
  };

  const panel = new DebugPanel($('pane'), tuning, { reset });
  if (import.meta.env.DEV) {
    // console access for debugging: __game.sim.debug, __game.tuning
    (window as unknown as { __game: unknown }).__game = { get sim() { return sim; }, tuning, overlay };
  }
  onTuningReloaded(() => panel.refresh());

  input.onKey = (code) => {
    switch (code) {
      case 'Tab':
        panel.toggle();
        if (panel.visible) input.releaseLock();
        break;
      case 'F1':
        overlay.toggleLines();
        break;
      case 'F2':
        overlay.toggleSword();
        break;
      case 'KeyR':
        reset();
        break;
    }
  };
  input.onLockChange = (locked) => {
    clickToPlay.style.display = locked ? 'none' : 'flex';
  };
  clickToPlay.addEventListener('click', () => input.requestLock());
  renderer.canvas.addEventListener('click', () => {
    if (!input.locked) input.requestLock();
  });

  hud.textContent = [
    'mouse      swing sword (move target)',
    'RMB+mouse  turn      Q/E turn',
    'WASD       move      R reset',
    'Tab tuning   F1 physics wires   F2 sword debug',
  ].join('\n');

  // ---- fixed-step loop with interpolation
  let acc = 0;
  let last = performance.now();
  let fpsT = 0, fpsN = 0, fps = 0;

  const frame = (now: number): void => {
    let dt = (now - last) / 1000;
    last = now;
    if (dt > MAX_FRAME) dt = MAX_FRAME;
    acc += dt;

    let n = 0;
    while (acc >= DT && n < MAX_TICKS_PER_FRAME) {
      const frameInput = input.takeFrame();
      if (DEMO) {
        // ?demo: scripted diagonal slashes back and forth, for testing without a mouse
        const phase = Math.floor(sim.tick / 40) % 4;
        const dir = [[1, 1], [-1, 0], [1, -1], [-1, 0]][phase]!;
        frameInput.aimDX += dir[0]! * 9 * MOUSE_FIXED;
        frameInput.aimDY += dir[1]! * 9 * MOUSE_FIXED;
      }
      sim.step(frameInput);
      renderer.capture(sim);
      acc -= DT;
      n++;
    }
    if (n === MAX_TICKS_PER_FRAME) acc = 0;

    const alpha = acc / DT;
    overlay.update(sim, tuning.sword.gripLength / 2 + tuning.sword.bladeLength);
    renderer.render(alpha, tuning);

    fpsT += dt; fpsN++;
    if (fpsT >= 0.5) { fps = fpsN / fpsT; fpsT = 0; fpsN = 0; }
    const d = sim.debug;
    const bar = (x: number): string => '█'.repeat(Math.round(Math.min(1, x) * 10)).padEnd(10, '·');
    stats.textContent =
      `fps ${fps.toFixed(0)}  tick ${sim.tick}\n` +
      `tip  ${d.tipSpeed.toFixed(1).padStart(5)} m/s ${d.tipSpeed >= tuning.props.cutSpeedThreshold ? 'CUT' : ''}\n` +
      `force  ${bar(d.forceUsed)}\n` +
      `torque ${bar(d.torqueUsed)}\n` +
      `aim ${d.aimU.toFixed(2)}, ${d.aimV.toFixed(2)}${input.lookMode ? '  [look]' : ''}`;

    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

main().catch((err: unknown) => {
  console.error(err);
  document.body.insertAdjacentHTML('beforeend', `<pre style="color:#f66;position:fixed;top:40%;left:20px">${String(err)}</pre>`);
});
