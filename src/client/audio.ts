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

  /** Struck steel: a few inharmonic partials with different decays. */
  private ring(out: AudioNode, base: number, vol: number, len: number): void {
    const parts: [number, number, number][] = [[1, 1, 1], [2.32, 0.6, 0.7], [3.86, 0.4, 0.5], [5.41, 0.25, 0.35], [8.1, 0.12, 0.2]];
    for (const [r, v, d] of parts) this.tone(out, 'sine', base * r, base * r * 0.995, len * d, vol * v);
    this.noiseBurst(out, 'highpass', 3500, 0.7, 0.03, vol * 1.2);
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
        this.ring(out, 1150 + Math.random() * 500, 0.12 + 0.35 * v, 0.5 + v * 0.8);
        break;
      }
      case 'parry':
        this.ring(out, 1650 + Math.random() * 200, 0.6, 1.6);
        this.ring(out, 2470, 0.25, 1.1);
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
