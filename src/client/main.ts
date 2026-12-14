import { MOUSE_FIXED, initPhysics, type InputFrame, type Sim } from '../sim';
import { BTN, POWER_NAMES, STANCE_NAMES } from '../sim/moves';
import { NetSession, type Role } from '../net/session';
import { Sfx } from './audio';
import { DebugOverlay } from './debugOverlay';
import { DebugPanel } from './debugPanel';
import { InputGatherer } from './input';
import { Renderer, SLOT_CSS } from './renderer';
import { TrysteroTransport, newRoomCode } from './transport';
import { onTuningReloaded, tuning } from './tuning';

const SEED = 1;
const DT_MS = 1000 / 60;
const DEMO = new URLSearchParams(location.search).has('demo');

const $ = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el;
};

function roomFromHash(): string | null {
  const m = /room=([a-z0-9]{4,16})/i.exec(location.hash);
  return m ? m[1]!.toLowerCase() : null;
}

async function main(): Promise<void> {
  await initPhysics();

  const renderer = new Renderer($('app'));
  const sfx = new Sfx();
  let sfxBroken = false;
  const sfxFailed = (err: unknown): void => {
    if (!sfxBroken) console.warn('[audio] disabled after error', err);
    sfxBroken = true;
  };
  renderer.fx.onEvent = (e) => {
    if (!sfxBroken) {
      try {
        sfx.event(e);
      } catch (err) {
        sfxFailed(err);
      }
    }
    const me = session.localSlot;
    if (e.t === 'kill' && me >= 0 && (e.by === me || e.slot === me) && tuning.camera.slowmoScale < 1) {
      slowUntil = performance.now() + tuning.camera.slowmoSeconds * 1000;
    }
    // hit-stop: a few frames of near-freeze when your blade bites flesh (or theirs bites you)
    if (e.t === 'cut' && (e.role === 'body' || e.role === 'head') && me >= 0 && (e.by === me || e.slot === me)) {
      hitStopUntil = performance.now() + tuning.camera.hitStopMs;
    }
    if (e.t === 'cut' && me >= 0 && e.by === me) onMyCut(performance.now());
    if (e.t === 'cut' && (e.role === 'body' || e.role === 'head')) renderer.bloodySword(e.by, 0.45);
    if (e.t === 'kill') {
      const sim = session.sim;
      const name = (s: number): string => {
        const bot = sim?.players[s]?.bot ? ' <small style="opacity:.7">dummy</small>' : '';
        return `<span style="color:${SLOT_CSS[s] ?? '#ccc'}">${s === me ? 'You' : `P${s + 1}`}</span>${bot}`;
      };
      pushFeed(e.by >= 0 && e.by !== e.slot ? `${name(e.by)} &nbsp;⚔&nbsp; ${name(e.slot)}` : `${name(e.slot)} fell`);
    }
  };
  const overlay = new DebugOverlay(renderer.scene);
  const input = new InputGatherer(renderer.canvas);
  const hud = $('hud');
  const stats = $('stats');
  const netEl = $('net');
  const scoreEl = $('score');
  const banner = $('banner');
  const feed = $('feed');
  const comboEl = $('combo');
  // tameshigiri: your prop / body cuts chained within COMBO_WINDOW ms
  const COMBO_WINDOW = 900;
  let comboN = 0, comboLast = 0, bestCombo = 0, totalCuts = 0;
  let comboHide: ReturnType<typeof setTimeout> | undefined;
  const onMyCut = (now: number): void => {
    totalCuts++;
    comboN = now - comboLast < COMBO_WINDOW ? comboN + 1 : 1;
    comboLast = now;
    bestCombo = Math.max(bestCombo, comboN);
    if (comboN < 2) return;
    comboEl.innerHTML = `×${comboN}<small>${comboN >= 6 ? 'MASTERFUL' : comboN >= 4 ? 'CLEAN CUTS' : 'COMBO'}</small>`;
    comboEl.style.opacity = '1';
    comboEl.style.transform = 'scale(1.25)';
    setTimeout(() => (comboEl.style.transform = 'scale(1)'), 110);
    clearTimeout(comboHide);
    comboHide = setTimeout(() => (comboEl.style.opacity = '0'), COMBO_WINDOW + 300);
  };
  const pushFeed = (html: string): void => {
    const d = document.createElement('div');
    d.innerHTML = html;
    feed.prepend(d);
    while (feed.children.length > 5) feed.lastElementChild?.remove();
    setTimeout(() => (d.style.opacity = '0'), 5000);
    setTimeout(() => d.remove(), 5700);
  };
  const clickToPlay = $('clickToPlay');

  let session!: NetSession;
  let transport: TrysteroTransport | null = null;
  let roomCode: string | null = null;
  let lastSim: Sim | null = null;
  let endedAt = 0;

  const start = (role: Role, code: string | null): void => {
    session?.dispose();
    transport?.leave();
    transport = null;
    roomCode = code;
    if (role !== 'solo' && code) transport = new TrysteroTransport(code);
    session = new NetSession(role, tuning, transport, { seed: SEED });
    lastSim = null;
    endedAt = 0;
    renderer.clear();
    panel.setLocked(role === 'guest');
    renderNetUi();
  };

  const goSolo = (): void => {
    history.replaceState(null, '', location.pathname + location.search);
    start('solo', null);
  };

  let tuneTimer = 0;
  const panel = new DebugPanel($('pane'), tuning, {
    reset: () => {
      if (session.role === 'solo') start('solo', null);
    },
    resetBots: () => session.command({ t: 'resetBots' }),
    changed: () => {
      // host: push new values to guests (debounced: sliders fire continuously)
      clearTimeout(tuneTimer);
      tuneTimer = window.setTimeout(() => session.tuningChanged(), 400);
    },
  });
  onTuningReloaded(() => {
    panel.refresh();
    session.tuningChanged();
  });

  // ---- lobby UI (tiny; menus are out of scope)
  function renderNetUi(): void {
    netEl.replaceChildren();
    const btn = (label: string, fn: () => void, secondary = false): void => {
      const b = document.createElement('button');
      b.textContent = label;
      if (secondary) b.className = 'secondary';
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      netEl.append(b);
    };
    const text = (s: string): void => {
      const span = document.createElement('span');
      span.textContent = s;
      netEl.append(span);
    };
    // presets over a tuning section (host / solo only; guests can't change tuning)
    const presetSelect = <K extends 'bots' | 'sword'>(label: string, section: K, presets: Record<string, Partial<(typeof tuning)[K]>>,
      after?: (p: Partial<(typeof tuning)[K]>) => void): void => {
      const target = tuning[section] as Record<string, number>;
      const cur = Object.entries(presets).find(([, p]) => Object.entries(p).every(([k, v]) => target[k] === v))?.[0];
      const sel = document.createElement('select');
      sel.title = label;
      for (const name of Object.keys(presets)) {
        const o = document.createElement('option');
        o.value = o.textContent = name;
        sel.append(o);
      }
      if (!cur) {
        const o = document.createElement('option');
        o.value = o.textContent = 'Custom';
        sel.append(o);
      }
      sel.value = cur ?? 'Custom';
      sel.onclick = (e) => e.stopPropagation();
      sel.onchange = () => {
        const p = presets[sel.value];
        if (!p) return;
        Object.assign(target, p);
        after?.(p);
        panel.refresh();
        session.tuningChanged();
        sel.blur(); // keep keyboard shortcuts working
      };
      const lab = document.createElement('span');
      lab.textContent = label;
      lab.style.opacity = '0.75';
      netEl.append(lab, sel);
    };
    const dummySelect = (): void => {
      presetSelect('Dummies', 'bots', {
        Off: { count: 0 },
        Training: { count: 1, approach: 1, block: 1, parry: 0, attack: 0 },
        Sparring: { count: 1, approach: 1, block: 1, parry: 1, attack: 1, attackCooldown: 2.2, parryChance: 0.5 },
        'Duel x3': { count: 3, approach: 1, block: 1, parry: 1, attack: 1, attackCooldown: 1.6, parryChance: 0.6 },
      }, (p) => {
        // a host picking dummies wants them in the match with friends too
        if (session.role === 'host') tuning.bots.online = p.count ? 1 : 0;
      });
      presetSelect('Blade', 'sword', {
        Katana: { bladeLength: 0.95, bladeWidth: 0.045, bladeThickness: 0.012, gripLength: 0.25, bladeMass: 0.9, hiltMass: 0.35 },
        Nodachi: { bladeLength: 1.3, bladeWidth: 0.05, bladeThickness: 0.013, gripLength: 0.36, bladeMass: 1.45, hiltMass: 0.5 },
        Wakizashi: { bladeLength: 0.55, bladeWidth: 0.04, bladeThickness: 0.011, gripLength: 0.18, bladeMass: 0.5, hiltMass: 0.25 },
      });
    };
    // mouse sensitivity: per player, client side
    const sens = (): void => {
      const lab = document.createElement('span');
      lab.textContent = `Sens ${input.sensitivity.toFixed(2)}`;
      lab.style.opacity = '0.75';
      const rng = document.createElement('input');
      rng.type = 'range';
      rng.min = '0.2';
      rng.max = '3';
      rng.step = '0.05';
      rng.value = String(input.sensitivity);
      rng.style.width = '90px';
      rng.onclick = (e) => e.stopPropagation();
      rng.oninput = () => {
        input.setSensitivity(Number(rng.value));
        lab.textContent = `Sens ${input.sensitivity.toFixed(2)}`;
      };
      rng.onchange = () => rng.blur();
      netEl.append(lab, rng);
    };
    if (session.role === 'solo') {
      text('Solo');
      sens();
      dummySelect();
      btn('Host online match', () => {
        const code = newRoomCode();
        history.replaceState(null, '', `#room=${code}&host`);
        start('host', code);
      });
      return;
    }
    const link = `${location.origin}${location.pathname}#room=${roomCode}`;
    text(session.role === 'host' ? 'Hosting' : 'Room');
    sens();
    if (session.role === 'host') dummySelect();
    const inp = document.createElement('input');
    inp.readOnly = true;
    inp.value = link;
    inp.onclick = (e) => {
      e.stopPropagation();
      inp.select();
    };
    netEl.append(inp);
    btn('Copy invite', () => void navigator.clipboard.writeText(link));
    btn('Leave', goSolo, true);
  }

  input.onKey = (code) => {
    switch (code) {
      case 'Tab':
        panel.toggle();
        if (panel.visible) input.releaseLock();
        break;
      case 'F1':
        overlay.toggleLines();
        break;
      case 'F3':
        showDebug = !showDebug;
        break;
      case 'KeyH':
        hud.style.display = hud.style.display === 'none' ? '' : 'none';
        break;
      case 'F2':
        overlay.toggleSword();
        break;
      case 'KeyR':
        if (session.role === 'solo') start('solo', null);
        break;
      case 'KeyM':
        sfx.unlock();
        sfx.toggleMute();
        break;
      case 'KeyN':
        sfx.unlock();
        sfx.toggleMusic();
        break;
    }
  };
  input.onPitch = (dy) => renderer.addPitch(dy * tuning.player.lookSensitivity);
  input.onLockChange = (locked) => {
    // the title card lists the controls; the cheat sheet only shows while paused (H toggles it in play)
    hud.style.display = locked ? 'none' : '';
    clickToPlay.style.display = locked ? 'none' : 'flex';
  };
  clickToPlay.addEventListener('click', () => {
    sfx.unlock();
    input.requestLock();
  });
  renderer.canvas.addEventListener('click', () => {
    sfx.unlock();
    if (!input.locked) input.requestLock();
  });

  hud.textContent = [
    'mouse      look / turn          Q/E turn',
    'LMB+mouse  swing sword          RMB guard (tap just before a hit = parry)',
    'Mouse5 / F hold+release = stance move   1-4 stance',
    'WASD move  Shift sprint  Space jump  C knee slide (running)',
    'R reset (solo)  Tab tuning  F1 wires  F2 sword debug  F3 stats  H help  M mute  N music',
  ].join('\n');

  // ---- start: join a room from the URL, else solo
  const urlRoom = roomFromHash();
  start(urlRoom ? (location.hash.includes('host') ? 'host' : 'guest') : 'solo', urlRoom);

  if (import.meta.env.DEV) {
    (window as unknown as { __game: unknown }).__game = {
      get session() { return session; },
      get sim() { return session.sim; },
      tuning,
      overlay,
      renderer,
      sfx,
    };
  }

  const getInput = (): InputFrame => {
    const f = input.takeFrame();
    if (DEMO && session.sim) {
      const phase = Math.floor(session.sim.tick / 40) % 4;
      const dir = [[1, 1], [-1, 0], [1, -1], [-1, 0]][phase]!;
      f.btn |= BTN.SWING;
      f.aimDX += dir[0]! * 9 * MOUSE_FIXED;
      f.aimDY += dir[1]! * 9 * MOUSE_FIXED;
    }
    // dev-only automation hook: window.__script = (tick) => Partial<InputFrame>
    const script = import.meta.env.DEV ? (window as unknown as { __script?: (t: number) => Partial<InputFrame> }).__script : undefined;
    if (script && session.sim) Object.assign(f, script(session.sim.tick));
    return f;
  };

  // ---- frame loop: the session runs fixed 60 Hz ticks (with rollback); we interpolate
  let last = performance.now();
  let fpsT = 0, fpsN = 0, fps = 0;
  let showDebug = false;
  let sinceTick = 0;

  /** Advance the session by wall time. Returns ticks run. */
  // solo only: brief slow motion when a kill involves the local player (MP must keep real time)
  let slowUntil = 0;
  let hitStopUntil = 0;
  const timeScale = (now: number): number => {
    if (session.role !== 'solo') return 1;
    if (now < hitStopUntil) return 0.06;
    if (now >= slowUntil) return 1;
    const c = tuning.camera;
    const left = (slowUntil - now) / Math.max(1, c.slowmoSeconds * 1000);
    // hold the slow part, ease back to real time over the last 40%
    return left > 0.4 ? c.slowmoScale : 1 - (1 - c.slowmoScale) * (left / 0.4);
  };
  const pump = (now: number): number => {
    const dtMs = Math.min(250, now - last) * timeScale(now);
    last = now;
    lastDt = dtMs;
    return session.update(dtMs, now, getInput);
  };
  let lastDt = 0;

  // Hidden tabs get no requestAnimationFrame and throttled main-thread timers. A worker timer
  // keeps the simulation (and, for the host, the whole match) running while alt-tabbed.
  const ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 8)'], { type: 'text/javascript' })));
  ticker.onmessage = () => {
    if (document.hidden) pump(performance.now());
  };

  let frameLast = performance.now();
  const frame = (now: number): void => {
    const n = pump(now);
    const dtMs = lastDt;
    const sim = session.sim;
    if (session.ended && !endedAt) endedAt = now;
    if (endedAt && now - endedAt > 3000) goSolo();

    if (sim) {
      renderer.setLocalSlot(session.localSlot);
      if (sim !== lastSim) {
        renderer.clear();
        lastSim = sim;
      }
      if (n > 0) {
        renderer.capture(sim);
        sinceTick = 0;
      } else {
        sinceTick += dtMs;
      }
      const slot = session.localSlot >= 0 ? session.localSlot : 0;
      overlay.update(sim, slot, tuning.sword.gripLength / 2 + tuning.sword.bladeLength);
      renderer.fx.handle(sim.drainEvents(), now, renderer.camera.position, sim.tick);
      renderer.render(sinceTick / DT_MS, tuning, dtMs);
      renderer.adapt(now - frameLast);
      if (!sfxBroken) try {
        sfx.frame(renderer.camera, sim.players.map((p) => {
          const d = sim.debug[p.slot]!;
          return p.active ? { pos: d.tipPos, speed: d.tipSpeed } : null;
        }));
      } catch (err) {
        sfxFailed(err); // audio must never stop the game loop
      }
      drawHud(sim, now, dtMs);
    } else {
      stats.textContent = session.status;
    }
    frameLast = now;
    requestAnimationFrame(frame);
  };

  function drawHud(sim: Sim, now: number, dtMs: number): void {
    fpsT += dtMs; fpsN++;
    if (fpsT >= 500) { fps = (fpsN * 1000) / fpsT; fpsT = 0; fpsN = 0; }
    const slot = session.localSlot;
    const d = sim.debug[slot >= 0 ? slot : 0]!;
    const st = session.stats();
    const bar = (x: number): string => '█'.repeat(Math.round(Math.min(1, x) * 10)).padEnd(10, '·');
    let txt = showDebug
      ? `fps ${fps.toFixed(0)}  tick ${sim.tick}\n` +
        `tip  ${d.tipSpeed.toFixed(1).padStart(5)} m/s ${d.tipSpeed >= tuning.cutting.cutSpeedThreshold ? 'CUT' : ''}\n` +
        `force  ${bar(d.forceUsed)}\n` +
        `torque ${bar(d.torqueUsed)}\n` +
        `aim ${d.aimU.toFixed(2)}, ${d.aimV.toFixed(2)}  mouse: ${input.mouseMode}\n`
      : '';
    const meP = slot >= 0 ? sim.players[slot] : undefined;
    if (meP?.active && meP.alive) {
      const act = meP.stunTicks > 0 ? 'STUNNED' : meP.power === 'charge' ? `winding up ${POWER_NAMES[meP.powerStance]}`
        : meP.power === 'release' ? POWER_NAMES[meP.powerStance] : meP.guarding ? 'guard' : meP.slideTicks > 0 ? 'sliding'
        : meP.airTicks > 0 ? 'jump' : '';
      txt += `stance ${meP.stance} ${STANCE_NAMES[meP.stance]}  ${act}  parries ${meP.parries}`;
      txt += `\ncuts ${totalCuts}  best combo ×${bestCombo}`;
      txt += `
arms ${meP.arms}/2${meP.arms === 0 ? ' DISARMED' : meP.arms === 1 ? ' (one-handed)' : ''}  legs ${meP.legs}/2${meP.legs === 0 ? ' CRAWLING' : meP.legs === 1 ? ' (kneeling)' : ''}`;
    }
    if (st.role !== 'solo' && !showDebug) txt += `\n${st.role} · ${st.status} · ping ${st.rttMs.toFixed(0)}ms`;
    if (st.role !== 'solo' && showDebug) {
      txt +=
        `\n\n${st.role} · ${st.status}\n` +
        `peers ${st.peers}  ping ${st.rttMs.toFixed(0)}ms\n` +
        `rollback ${st.rollbackDepth}  lag ${st.confirmLag}${st.stalled ? ' STALL' : ''}  desync ${st.desyncs}` +
        (transport?.error ? `\nnet error: ${transport.error}` : '');
    }
    stats.textContent = txt;

    scoreEl.replaceChildren();
    const active = sim.players.filter((p) => p.active);
    if (active.length > 1 || st.role !== 'solo') {
      for (const p of active) {
        const s = document.createElement('span');
        s.style.color = SLOT_CSS[p.slot]!;
        s.textContent = `${p.slot === slot ? '▶' : ''}P${p.slot + 1} ${p.kills}/${p.deaths}`;
        scoreEl.append(s);
      }
    }

    const me = slot >= 0 ? sim.players[slot] : undefined;
    if (session.ended) {
      banner.style.display = 'block';
      banner.innerHTML = `${session.status}<small>back to solo…</small>`;
    } else if (me && me.active && !me.alive && input.locked) {
      banner.style.display = 'block';
      const by = me.lastKiller >= 0 ? `cut down by P${me.lastKiller + 1}` : '';
      banner.innerHTML = `YOU DIED<small>${by} · respawn in ${(me.respawnTicks / 60).toFixed(1)}s</small>`;
    } else {
      banner.style.display = 'none';
    }
    void now;
  }

  requestAnimationFrame(frame);
}

main().catch((err: unknown) => {
  console.error(err);
  document.body.insertAdjacentHTML('beforeend', `<pre style="color:#f66;position:fixed;top:40%;left:20px">${String(err)}</pre>`);
});
