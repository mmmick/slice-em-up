// Procedural background music (WebAudio, no assets): a lo-fi boom-bap bed (swung drums, jazzy
// electric-piano chords, sine bass, vinyl crackle) under a shamisen improvising in the
// miyako-bushi scale. Everything is generated live; phrases are re-rolled every few bars.

const BPM = 86;
const SWING = 0.6; // share of an 8th note taken by the first 16th
const midi = (n: number): number => 440 * Math.pow(2, (n - 69) / 12);

// A-minor-ish jazz progression, 8 bars: [bass root, chord voicing] (MIDI notes)
const PROGRESSION: [number, number[]][] = [
  [45, [57, 60, 64, 67, 71]], // Am9
  [41, [57, 60, 64, 67]], // Fmaj9 (A C E G over F)
  [38, [53, 57, 60, 64]], // Dm9 (F A C E over D)
  [40, [57, 59, 62, 65]], // E7sus(b9): A B D F over E
  [48, [55, 59, 64, 67]], // Cmaj7
  [47, [57, 62, 65, 69]], // Bm7b5
  [40, [56, 59, 62, 65]], // E7(b9)
  [45, [55, 60, 64, 71]], // Am(add9)
];

// miyako-bushi on E: E F A B C (sits inside A minor), two octaves for the shamisen
const SCALE = [64, 65, 69, 71, 72, 76, 77, 81, 83, 84];

export class Music {
  private readonly out: GainNode;
  private readonly bus: BiquadFilterNode;
  private readonly input: AudioNode;
  private noise: AudioBuffer;
  private plucks = new Map<number, AudioBuffer>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private step = 0; // 16th-note index
  private nextTime = 0;
  private phrase: { at: number; note: number; len: number; trem?: boolean }[] = [];
  private enabled = true;

  constructor(private readonly ctx: AudioContext, dest: AudioNode, noise: AudioBuffer, on: boolean) {
    this.noise = noise;
    this.out = ctx.createGain();
    this.out.gain.value = on ? 0.34 : 0;
    this.enabled = on;
    // lo-fi bus: gentle saturation + lowpass, like an old sampler
    const sat = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < curve.length; i++) {
      const x = (i / (curve.length - 1)) * 2 - 1;
      curve[i] = Math.tanh(1.6 * x) / Math.tanh(1.6);
    }
    sat.curve = curve;
    this.bus = ctx.createBiquadFilter();
    this.bus.type = 'lowpass';
    this.bus.frequency.value = 6500;
    this.bus.Q.value = 0.5;
    sat.connect(this.bus).connect(this.out).connect(dest);
    this.input = sat;
    this.startCrackle();
  }

  get on(): boolean {
    return this.enabled;
  }

  setOn(on: boolean): void {
    this.enabled = on;
    this.out.gain.setTargetAtTime(on ? 0.34 : 0, this.ctx.currentTime, 0.4);
  }

  start(): void {
    if (this.timer) return;
    this.nextTime = this.ctx.currentTime + 0.1;
    this.timer = setInterval(() => this.schedule(), 25);
  }

  // ------------------------------------------------------------ scheduler

  private schedule(): void {
    const ctx = this.ctx;
    if (ctx.state !== 'running') return;
    // fell behind (tab hidden, etc.): skip ahead instead of firing a burst of old notes
    if (this.nextTime < ctx.currentTime - 0.2) this.nextTime = ctx.currentTime + 0.05;
    while (this.nextTime < ctx.currentTime + 0.18) {
      this.playStep(this.step, this.nextTime);
      const sixteenth = 60 / BPM / 4;
      const even = this.step % 2 === 0;
      this.nextTime += sixteenth * 2 * (even ? SWING : 1 - SWING);
      this.step++;
    }
  }

  private playStep(step: number, t: number): void {
    const inBar = step % 16;
    const bar = Math.floor(step / 16) % PROGRESSION.length;
    const [root, chord] = PROGRESSION[bar]!;
    if (!this.enabled) return;

    // ---- drums: boom-bap
    const kickPat = bar % 4 === 3 ? [0, 7, 10] : [0, 10, 11];
    if (kickPat.includes(inBar)) this.kick(t, inBar === 0 ? 1 : 0.75);
    if (inBar === 4 || inBar === 12) this.snare(t, 1);
    if ((inBar === 15 && bar % 2 === 1) || (inBar === 7 && Math.random() < 0.3)) this.snare(t, 0.22); // ghosts
    if (inBar % 2 === 0) this.hat(t, inBar % 4 === 2 ? 0.55 : 0.35);
    else if (Math.random() < 0.25) this.hat(t, 0.18);

    // ---- keys: chord on the one, a pushed stab before beat 3
    if (inBar === 0) this.keys(t, chord, 0.13, 2.4);
    if (inBar === 7) this.keys(t, chord.slice(1), 0.08, 0.9);

    // ---- bass
    if (inBar === 0) this.bass(t, root, 0.9);
    if (inBar === 10) this.bass(t, root + (bar % 2 ? 7 : 0), 0.4);
    if (inBar === 14 && bar % 4 === 3) this.bass(t, root + 2, 0.25);

    // ---- shamisen: new phrase every 4 bars, rests sometimes
    // (the very first phrase always plays so the shamisen is heard right away)
    if (inBar === 0 && bar % 4 === 0) this.phrase = step < 16 || Math.random() < 0.85 ? this.makePhrase() : [];
    const local = (bar % 2) * 16 + inBar;
    for (const n of this.phrase) {
      if (n.at !== local || (bar % 4 >= 2 && Math.random() < 0.25)) continue; // second pass varies
      const note = bar % 4 >= 2 && Math.random() < 0.3 ? this.neighbour(n.note) : n.note;
      if (n.trem) for (let k = 0; k < 3; k++) this.shamisen(t + k * 0.055, note, 0.45 - k * 0.08);
      else this.shamisen(t, note, 0.62);
    }
  }

  /** A 2-bar shamisen motif on the 16th grid: mostly stepwise in the scale, some leaps and rests. */
  private makePhrase(): { at: number; note: number; len: number; trem?: boolean }[] {
    const out: { at: number; note: number; len: number; trem?: boolean }[] = [];
    let idx = 2 + Math.floor(Math.random() * 4);
    let at = Math.random() < 0.5 ? 0 : 2;
    while (at < 30) {
      out.push({ at, note: SCALE[idx]!, len: 1, trem: Math.random() < 0.12 });
      const r = Math.random();
      at += r < 0.45 ? 2 : r < 0.75 ? 1 : r < 0.9 ? 3 : 6;
      const move = Math.random();
      idx += move < 0.4 ? -1 : move < 0.8 ? 1 : move < 0.9 ? 2 : -2;
      idx = Math.max(0, Math.min(SCALE.length - 1, idx));
    }
    return out;
  }

  private neighbour(note: number): number {
    const i = SCALE.indexOf(note);
    if (i < 0) return note;
    return SCALE[Math.max(0, Math.min(SCALE.length - 1, i + (Math.random() < 0.5 ? -1 : 1)))]!;
  }

  // ------------------------------------------------------------ instruments

  private env(t: number, peak: number, attack: number, decay: number): GainNode {
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    return g;
  }

  private kick(t: number, v: number): void {
    const o = this.ctx.createOscillator();
    o.frequency.setValueAtTime(110, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    const g = this.env(t, 0.6 * v, 0.004, 0.28);
    o.connect(g).connect(this.input);
    o.start(t);
    o.stop(t + 0.4);
  }

  private noiseHit(t: number, type: BiquadFilterType, freq: number, q: number, peak: number, decay: number): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    const f = this.ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = this.env(t, peak, 0.002, decay);
    src.connect(f).connect(g).connect(this.input);
    src.start(t, Math.random() * 1.5, decay + 0.05);
  }

  private snare(t: number, v: number): void {
    this.noiseHit(t, 'bandpass', 1900, 0.8, 0.5 * v, 0.18);
    const o = this.ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(210, t);
    o.frequency.exponentialRampToValueAtTime(160, t + 0.08);
    const g = this.env(t, 0.25 * v, 0.002, 0.1);
    o.connect(g).connect(this.input);
    o.start(t);
    o.stop(t + 0.15);
  }

  private hat(t: number, v: number): void {
    this.noiseHit(t, 'highpass', 7000, 0.6, 0.22 * v, 0.05);
  }

  /** Electric-piano-ish: sine + soft 2nd partial, slow tremolo, warm lowpass. */
  private keys(t: number, notes: number[], v: number, len: number): void {
    const ctx = this.ctx;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    const trem = ctx.createGain();
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 4.2;
    const lfoAmt = ctx.createGain();
    lfoAmt.gain.value = 0.18;
    lfo.connect(lfoAmt).connect(trem.gain);
    trem.gain.value = 0.82;
    lp.connect(trem).connect(this.input);
    lfo.start(t);
    lfo.stop(t + len + 0.1);
    notes.forEach((n, i) => {
      const tt = t + i * 0.012; // slight roll
      for (const [mul, amp] of [[1, 1], [2, 0.18], [3.01, 0.05]] as const) {
        const o = ctx.createOscillator();
        o.frequency.value = midi(n) * mul;
        o.detune.value = (Math.random() - 0.5) * 8;
        const g = this.env(tt, v * amp, 0.006, len);
        o.connect(g).connect(lp);
        o.start(tt);
        o.stop(tt + len + 0.1);
      }
    });
  }

  private bass(t: number, note: number, len: number): void {
    const o = this.ctx.createOscillator();
    o.frequency.value = midi(note - 12);
    const o2 = this.ctx.createOscillator();
    o2.type = 'triangle';
    o2.frequency.value = midi(note);
    const g = this.env(t, 0.26, 0.01, len);
    const g2 = this.env(t, 0.07, 0.01, len * 0.6);
    o.connect(g).connect(this.input);
    o2.connect(g2).connect(this.input);
    o.start(t);
    o2.start(t);
    o.stop(t + len + 0.1);
    o2.stop(t + len + 0.1);
  }

  /**
   * Shamisen: Karplus-Strong string rendered once per pitch, with a buzzing "sawari" (soft clip on the
   * decaying string) and a sharp bachi (plectrum) click on the attack.
   */
  private pluckBuffer(note: number): AudioBuffer {
    let b = this.plucks.get(note);
    if (b) return b;
    const sr = this.ctx.sampleRate;
    const len = Math.floor(sr * 1.4);
    b = this.ctx.createBuffer(1, len, sr);
    const out = b.getChannelData(0);
    // Karplus-Strong: noise burst in a delay line, averaged each pass (string damping)
    const N = Math.max(2, Math.round(sr / midi(note)));
    const ring = new Float32Array(N);
    for (let i = 0; i < N; i++) ring[i] = Math.random() * 2 - 1;
    let idx = 0;
    for (let i = 0; i < len; i++) {
      const a = ring[idx]!, c = ring[(idx + 1) % N]!;
      ring[idx] = (a + c) * 0.5 * 0.996;
      idx = (idx + 1) % N;
      // sawari buzz: asymmetric soft clip, stronger early in the note
      const buzz = 1 + 1.8 * Math.exp(-i / (sr * 0.25));
      out[i] = Math.tanh(a * buzz + 0.15 * a * a) * 0.6;
    }
    // tiny fade in/out to avoid clicks
    for (let i = 0; i < 64; i++) out[i]! *= i / 64;
    for (let i = 0; i < 2000; i++) out[len - 1 - i]! *= i / 2000;
    this.plucks.set(note, b);
    return b;
  }

  private shamisen(t: number, note: number, v: number): void {
    const src = this.ctx.createBufferSource();
    src.buffer = this.pluckBuffer(note);
    const hp = this.ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 180; // thin, twangy body
    const peak = this.ctx.createBiquadFilter();
    peak.type = 'peaking';
    peak.frequency.value = 2400;
    peak.gain.value = 5;
    const g = this.ctx.createGain();
    g.gain.value = v * 0.95;
    src.connect(hp).connect(peak).connect(g).connect(this.input);
    src.start(t);
    this.noiseHit(t, 'highpass', 3000, 0.7, 0.07 * v, 0.012); // bachi click
  }

  // ------------------------------------------------------------ vinyl

  private startCrackle(): void {
    const ctx = this.ctx;
    // steady hiss
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 4000;
    f.Q.value = 0.4;
    const g = ctx.createGain();
    g.gain.value = 0.012;
    src.connect(f).connect(g).connect(this.input);
    src.start();
    // random pops
    const pop = (): void => {
      if (this.enabled && ctx.state === 'running') this.noiseHit(ctx.currentTime + 0.01, 'highpass', 2500 + Math.random() * 3000, 1, 0.05 + Math.random() * 0.08, 0.004);
      setTimeout(pop, 80 + Math.random() * 600);
    };
    pop();
  }
}
