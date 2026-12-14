// Procedural sound (WebAudio, no assets): blade swoosh driven by tip speed, cut / clash / parry /
// kill one-shots from Sim events. Everything is positional (listener = camera).
import type * as THREE from 'three';
import { MAX_PLAYERS, type SimEvent, type V3 } from '../sim';
import { readStore, writeStore } from './input';
import { Music } from './music';

interface Swoosh {
  gain: GainNode;
  filter: BiquadFilterNode;
  panner: PannerNode;
}

const MUTE_KEY = 'slice-em-up.muted';

/** PannerNode position with a fallback for browsers without the AudioParam form. */
function setPannerPos(p: PannerNode, x: number, y: number, z: number): void {
  if (p.positionX) {
    p.positionX.value = x;
    p.positionY.value = y;
    p.positionZ.value = z;
  } else {
    (p as unknown as { setPosition(x: number, y: number, z: number): void }).setPosition(x, y, z);
  }
}

export class Sfx {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private swooshes: Swoosh[] = [];
  muted = readStore(MUTE_KEY) === '1';
  private music: Music | null = null;
  musicOn = readStore('slice-em-up.music') !== '0';

  /** N key: background music on/off (remembered). */
  toggleMusic(): boolean {
    this.musicOn = !this.musicOn;
    writeStore('slice-em-up.music', this.musicOn ? '1' : '0');
    this.music?.setOn(this.musicOn);
    return this.musicOn;
  }

  /** Must be called from a user gesture (browsers block audio before one). */
  unlock(): void {
    if (this.ctx) {
      void this.ctx.resume();
      return;
    }
    const ctx = new AudioContext();
    this.ctx = ctx;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    comp.connect(ctx.destination);
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.8;
    this.master.connect(comp);
    const len = ctx.sampleRate * 2;
    this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    // ambience: soft wind = low-passed noise whose level and colour drift slowly
    {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 380;
      const g = ctx.createGain();
      g.gain.value = 0.05;
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.07;
      const lfoAmt = ctx.createGain();
      lfoAmt.gain.value = 0.03;
      lfo.connect(lfoAmt).connect(g.gain);
      const lfo2 = ctx.createOscillator();
      lfo2.frequency.value = 0.043;
      const lfo2Amt = ctx.createGain();
      lfo2Amt.gain.value = 160;
      lfo2.connect(lfo2Amt).connect(lp.frequency);
      src.connect(lp).connect(g).connect(this.master);
      src.start();
      lfo.start();
      lfo2.start();
    }
    this.music = new Music(ctx, this.master, this.noise, this.musicOn);
    this.music.start();
    for (let s = 0; s < MAX_PLAYERS; s++) {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      src.loopStart = Math.random();
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.value = 1.4;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const panner = this.panner();
      src.connect(filter).connect(gain).connect(panner).connect(this.master);
      src.start(0, Math.random());
      this.swooshes.push({ gain, filter, panner });
    }
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    writeStore(MUTE_KEY, this.muted ? '1' : '0');
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(this.muted ? 0 : 0.8, this.ctx.currentTime, 0.05);
    return this.muted;
  }

  private panner(): PannerNode {
    const p = this.ctx!.createPanner();
    p.panningModel = 'equalpower';
    p.distanceModel = 'inverse';
    p.refDistance = 2.5;
    p.rolloffFactor = 1.2;
    return p;
  }

  private at(pos: V3): PannerNode {
    const p = this.panner();
    setPannerPos(p, pos.x, pos.y, pos.z);
    p.connect(this.master!);
    return p;
  }

  /** Per frame: listener follows the camera; each sword's swoosh follows its tip speed. */
  frame(camera: THREE.Camera, tips: ({ pos: V3; speed: number } | null)[]): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    const L = ctx.listener;
    const e = camera.matrixWorld.elements;
    if (L.positionX) {
      L.positionX.setValueAtTime(e[12]!, t);
      L.positionY.setValueAtTime(e[13]!, t);
      L.positionZ.setValueAtTime(e[14]!, t);
      L.forwardX.setValueAtTime(-e[8]!, t);
      L.forwardY.setValueAtTime(-e[9]!, t);
      L.forwardZ.setValueAtTime(-e[10]!, t);
      L.upX.setValueAtTime(e[4]!, t);
      L.upY.setValueAtTime(e[5]!, t);
      L.upZ.setValueAtTime(e[6]!, t);
    } else {
      // Firefox: no AudioParams on the listener, only the legacy setters
      L.setPosition(e[12]!, e[13]!, e[14]!);
      L.setOrientation(-e[8]!, -e[9]!, -e[10]!, e[4]!, e[5]!, e[6]!);
    }
    for (let s = 0; s < this.swooshes.length; s++) {
      const w = this.swooshes[s]!;
      const tip = tips[s];
      const sp = tip ? tip.speed : 0;
      const k = Math.min(1, Math.max(0, (sp - 3.5) / 18));
      w.gain.gain.setTargetAtTime(k * k * 0.9, t, 0.03);
      w.filter.frequency.setTargetAtTime(250 + sp * 55, t, 0.03);
      if (tip) {
        if (w.panner.positionX) {
          w.panner.positionX.setTargetAtTime(tip.pos.x, t, 0.02);
          w.panner.positionY.setTargetAtTime(tip.pos.y, t, 0.02);
          w.panner.positionZ.setTargetAtTime(tip.pos.z, t, 0.02);
        } else {
          setPannerPos(w.panner, tip.pos.x, tip.pos.y, tip.pos.z);
        }
      }
    }
  }

  // ------------------------------------------------------------ one-shots

  private noiseBurst(out: AudioNode, type: BiquadFilterType, freq: number, q: number, dur: number, vol: number, delay = 0): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    src.connect(f).connect(g).connect(out);
    src.start(t, Math.random() * 1.5, dur + 0.05);
  }

  private tone(out: AudioNode, type: OscillatorType, f0: number, f1: number, dur: number, vol: number, delay = 0): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime + delay;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0006, t + dur);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + dur + 0.05);
  }

  /**
   * Struck steel, modal style: a short noise strike excites a bank of narrow resonators at inharmonic,
   * per-hit randomised frequencies (like a real blade's bending modes), so it rings noisy and metallic
   * instead of as clean sine tones. `len` = ring time, `bright` shifts the modes up.
   */
  private ring(out: AudioNode, base: number, vol: number, len: number, bright = 1): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    // excitation: ~12 ms of noise
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const ex = ctx.createGain();
    ex.gain.setValueAtTime(1, t);
    ex.gain.exponentialRampToValueAtTime(0.001, t + 0.012);
    src.connect(ex);
    src.start(t, Math.random() * 1.5, 0.05);
    // blade-like mode ratios (free bar ~ (2n+1)^2 spacing, squashed) with jitter
    const ratios = [1, 1.52, 2.31, 2.94, 3.71, 4.66, 5.83, 7.1];
    for (let i = 0; i < ratios.length; i++) {
      const f = base * bright * ratios[i]! * (0.97 + Math.random() * 0.06);
      if (f > 15000) continue;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = f;
      bp.Q.value = 60 + Math.random() * 90; // narrow = longer ring
      const g = ctx.createGain();
      const amp = vol * 9 * (i === 0 ? 0.5 : 1) / (1 + i * 0.35);
      const dec = len * (0.25 + Math.random() * 0.75) / (1 + i * 0.25);
      g.gain.setValueAtTime(amp, t);
      g.gain.exponentialRampToValueAtTime(0.0005, t + dec);
      ex.connect(bp).connect(g).connect(out);
    }
    this.noiseBurst(out, 'highpass', 2500, 0.7, 0.035, vol * 1.1); // the crack of contact
  }

  /** Steel on steel: strike crack + body knock + modal ring + a short edge scrape. */
  private clang(out: AudioNode, v: number, parry: boolean): void {
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    this.tone(out, 'sine', 380 + Math.random() * 80, 220, 0.07, (parry ? 0.55 : 0.35) * v); // body knock
    this.ring(out, 1300 + Math.random() * 700, parry ? 0.85 : 0.25 + 0.4 * v, parry ? 1.4 : 0.35 + 0.6 * v, parry ? 1.15 : 1);
    // scrape: band-limited noise sliding down as the edges grind past each other
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 6;
    const dur = 0.08 + Math.random() * 0.12;
    bp.frequency.setValueAtTime(5200 + Math.random() * 1500, t);
    bp.frequency.exponentialRampToValueAtTime(2400, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime((parry ? 0.6 : 0.45) * v, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
    src.connect(bp).connect(g).connect(out);
    src.start(t, Math.random() * 1.5, dur + 0.05);
  }

  event(e: SimEvent): void {
    if (!this.ctx || this.ctx.state !== 'running' || !this.noise) return;
    const out = this.at(e.pos);
    switch (e.t) {
      case 'cut': {
        const sp = Math.hypot(e.vel.x, e.vel.y, e.vel.z);
        const v = Math.min(1, 0.35 + sp / 25);
        this.noiseBurst(out, 'highpass', 4200, 0.8, 0.09, 0.35 * v); // the "shing" of the edge
        if (e.role === 'body' || e.role === 'head') {
          this.noiseBurst(out, 'lowpass', 900, 0.9, 0.28, 0.9 * v);
          this.tone(out, 'sine', 110, 45, 0.22, 0.8 * v);
          this.noiseBurst(out, 'bandpass', 380, 2, 0.35, 0.4 * v, 0.03);
        } else if (e.role === 'mat') {
          // dense straw: a crisp tearing hiss over a soft thump
          this.noiseBurst(out, 'bandpass', 2600, 1.1, 0.16, 0.75 * v);
          this.noiseBurst(out, 'highpass', 6000, 0.7, 0.07, 0.4 * v, 0.02);
          this.tone(out, 'sine', 170, 90, 0.1, 0.35 * v);
        } else if (e.role === 'bamboo') {
          this.tone(out, 'triangle', 720 + Math.random() * 160, 420, 0.07, 0.55 * v);
          this.noiseBurst(out, 'bandpass', 2400, 3, 0.06, 0.5 * v);
          this.tone(out, 'sine', 240, 160, 0.12, 0.3 * v, 0.005);
        } else {
          this.noiseBurst(out, 'bandpass', 520, 1.5, 0.14, 0.7 * v);
          this.tone(out, 'sine', 150, 80, 0.12, 0.5 * v);
        }
        break;
      }
      case 'clash': {
        const v = Math.min(1, e.speed / 14);
        this.clang(out, v, false);
        break;
      }
      case 'parry':
        this.clang(out, 1, true);
        break;
      case 'hit': {
        const v = Math.min(1, e.speed / 10);
        if (e.role === 'bamboo') {
          this.tone(out, 'triangle', 520 + Math.random() * 120, 330, 0.09, 0.45 * v);
          this.tone(out, 'sine', 180, 120, 0.18, 0.3 * v);
        } else if (e.role === 'post') {
          this.noiseBurst(out, 'bandpass', 700, 2, 0.08, 0.6 * v);
          this.tone(out, 'triangle', 260, 140, 0.12, 0.45 * v);
          this.ring(out, 2100 + Math.random() * 300, 0.08 * v, 0.4);
        } else if (e.role === 'ground') {
          this.noiseBurst(out, 'lowpass', 900, 0.7, 0.1, 0.55 * v);
          this.ring(out, 2400 + Math.random() * 400, 0.06 * v, 0.3);
        } else if (e.role === 'box') {
          this.noiseBurst(out, 'bandpass', 380, 1.4, 0.1, 0.6 * v);
          this.tone(out, 'sine', 130, 70, 0.12, 0.5 * v);
        } else {
          this.noiseBurst(out, 'lowpass', 500, 0.8, 0.12, 0.7 * v);
          this.tone(out, 'sine', 95, 55, 0.14, 0.6 * v);
        }
        break;
      }
      case 'kill':
        this.tone(out, 'sine', 70, 35, 0.6, 0.9);
        this.noiseBurst(out, 'lowpass', 300, 0.7, 0.5, 0.6);
        break;
    }
  }
}
