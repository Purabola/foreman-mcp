// Synthesised WebAudio for GAME.md section 17. Every node the game creates is
// counted in `game.audio.created`, even when the context stays suspended (as
// it does in headless browsers). If there is no AudioContext at all, the engine
// still records `lastSound`.

import type { Game, SoundName } from "./engine.ts";

export class SoundEngine {
  private game: Game;
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;

  constructor(game: Game) {
    this.game = game;
  }

  // "Create the AudioContext lazily on the first key press."
  unlock(): void {
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      try {
        this.ctx = new Ctor();
      } catch {
        this.ctx = null;
        return;
      }
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => undefined);
    }
  }

  play(name: SoundName): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const master = this.masterNode(ctx);
    switch (name) {
      case "hit":
        this.hit(ctx, master);
        break;
      case "smash":
        this.smash(ctx, master);
        break;
      case "thud":
        this.thud(ctx, master);
        break;
      case "net":
        this.net(ctx, master);
        break;
      case "crowd":
        this.crowd(ctx, master);
        break;
    }
  }

  private node<T extends AudioNode>(node: T): T {
    this.game.audio.created += 1;
    return node;
  }

  private masterNode(ctx: AudioContext): GainNode {
    if (!this.master) {
      this.master = this.node(ctx.createGain());
      this.master.gain.value = 0.7;
      this.master.connect(ctx.destination);
    }
    return this.master;
  }

  private noiseBuffer(ctx: AudioContext, seconds: number): AudioBuffer {
    const rate = ctx.sampleRate;
    const length = Math.max(1, Math.floor(rate * seconds));
    const buffer = ctx.createBuffer(1, length, rate);
    const data = buffer.getChannelData(0);
    let last = 0;
    for (let i = 0; i < length; i++) {
      // Pinkish noise: a simple one-pole low pass over white noise.
      const white = Math.random() * 2 - 1;
      last = last * 0.72 + white * 0.28;
      data[i] = last;
    }
    return buffer;
  }

  private hit(ctx: AudioContext, master: AudioNode): void {
    const now = ctx.currentTime;
    const source = this.node(ctx.createBufferSource());
    source.buffer = this.noiseBuffer(ctx, 0.08);
    const band = this.node(ctx.createBiquadFilter());
    band.type = "bandpass";
    band.frequency.value = 1900;
    band.Q.value = 0.9;
    const gain = this.node(ctx.createGain());
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.5, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    source.connect(band).connect(gain).connect(master);
    source.start(now);
    source.stop(now + 0.1);

    const osc = this.node(ctx.createOscillator());
    osc.type = "triangle";
    osc.frequency.setValueAtTime(760, now);
    osc.frequency.exponentialRampToValueAtTime(320, now + 0.06);
    const oscGain = this.node(ctx.createGain());
    oscGain.gain.setValueAtTime(0.22, now);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);
    osc.connect(oscGain).connect(master);
    osc.start(now);
    osc.stop(now + 0.08);
  }

  private smash(ctx: AudioContext, master: AudioNode): void {
    const now = ctx.currentTime;
    const source = this.node(ctx.createBufferSource());
    source.buffer = this.noiseBuffer(ctx, 0.16);
    const filter = this.node(ctx.createBiquadFilter());
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(4200, now);
    filter.frequency.exponentialRampToValueAtTime(900, now + 0.14);
    const gain = this.node(ctx.createGain());
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.75, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.17);
    source.connect(filter).connect(gain).connect(master);
    source.start(now);
    source.stop(now + 0.18);

    const osc = this.node(ctx.createOscillator());
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(320, now);
    osc.frequency.exponentialRampToValueAtTime(90, now + 0.12);
    const oscGain = this.node(ctx.createGain());
    oscGain.gain.setValueAtTime(0.35, now);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
    osc.connect(oscGain).connect(master);
    osc.start(now);
    osc.stop(now + 0.14);
  }

  private thud(ctx: AudioContext, master: AudioNode): void {
    const now = ctx.currentTime;
    const osc = this.node(ctx.createOscillator());
    osc.type = "sine";
    osc.frequency.setValueAtTime(160, now);
    osc.frequency.exponentialRampToValueAtTime(52, now + 0.2);
    const gain = this.node(ctx.createGain());
    gain.gain.setValueAtTime(0.5, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.26);
    osc.connect(gain).connect(master);
    osc.start(now);
    osc.stop(now + 0.28);

    const source = this.node(ctx.createBufferSource());
    source.buffer = this.noiseBuffer(ctx, 0.04);
    const filter = this.node(ctx.createBiquadFilter());
    filter.type = "lowpass";
    filter.frequency.value = 700;
    const noiseGain = this.node(ctx.createGain());
    noiseGain.gain.setValueAtTime(0.3, now);
    noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05);
    source.connect(filter).connect(noiseGain).connect(master);
    source.start(now);
    source.stop(now + 0.06);
  }

  private net(ctx: AudioContext, master: AudioNode): void {
    const now = ctx.currentTime;
    const source = this.node(ctx.createBufferSource());
    source.buffer = this.noiseBuffer(ctx, 0.2);
    const filter = this.node(ctx.createBiquadFilter());
    filter.type = "highpass";
    filter.frequency.setValueAtTime(600, now);
    filter.frequency.exponentialRampToValueAtTime(1900, now + 0.18);
    const gain = this.node(ctx.createGain());
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.24, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    source.connect(filter).connect(gain).connect(master);
    source.start(now);
    source.stop(now + 0.22);

    const osc = this.node(ctx.createOscillator());
    osc.type = "sine";
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(140, now + 0.12);
    const oscGain = this.node(ctx.createGain());
    oscGain.gain.setValueAtTime(0.12, now);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
    osc.connect(oscGain).connect(master);
    osc.start(now);
    osc.stop(now + 0.15);
  }

  private crowd(ctx: AudioContext, master: AudioNode): void {
    const now = ctx.currentTime;
    const source = this.node(ctx.createBufferSource());
    source.buffer = this.noiseBuffer(ctx, 1.1);
    const filter = this.node(ctx.createBiquadFilter());
    filter.type = "bandpass";
    filter.frequency.value = 900;
    filter.Q.value = 0.6;
    const gain = this.node(ctx.createGain());
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.3, now + 0.18);
    gain.gain.linearRampToValueAtTime(0.24, now + 0.6);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.05);
    source.connect(filter).connect(gain).connect(master);
    source.start(now);
    source.stop(now + 1.1);

    for (const frequency of [148, 187, 231]) {
      const osc = this.node(ctx.createOscillator());
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(frequency, now);
      const voice = this.node(ctx.createGain());
      voice.gain.setValueAtTime(0.0001, now);
      voice.gain.linearRampToValueAtTime(0.05, now + 0.25);
      voice.gain.exponentialRampToValueAtTime(0.0001, now + 0.95);
      osc.connect(voice).connect(master);
      osc.start(now);
      osc.stop(now + 1);
    }
  }
}
