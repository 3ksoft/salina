import { MPM_FRACTION_PRESETS, SOLID_AUDIO_PRESETS } from "./presets";

export type Vec2 = readonly [number, number];

export type SoundEvent =
  | { kind: "impact"; position: Vec2; material: string; energy: number }
  | { kind: "splash"; position: Vec2; amount: number }
  | { kind: "explosion"; position: Vec2; energy: number };

export type SoundEmitter =
  | { kind: "pour"; position: Vec2; intensity: number; material: string }
  | { kind: "drag"; position: Vec2; speed: number; material: string }
  | { kind: "steam"; position: Vec2; intensity: number };

export interface SoundListener {
  position: Vec2;
  halfWidth: number;
}

type LiveEmitter = {
  source: AudioBufferSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  pan: StereoPannerNode;
  kind: SoundEmitter["kind"];
};

type SoundBus = "solid" | "fluid" | "ambient";

type ActiveVoice = {
  id: number;
  startedAt: number;
  level: number;
  sources: AudioScheduledSourceNode[];
  nodes: AudioNode[];
  cleanupTimer: number | null;
};

type RecentEvent = { time: number; position: Vec2 };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const MAX_VOICES = 14;
/** Master level of the layer at full player volume. */
const MASTER_LEVEL = 0.55;

/** Lightweight procedural Web Audio layer. It owns audio nodes, never physics state. */
export class Soundblaster {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private buses: Record<SoundBus, GainNode> | null = null;
  private noise: AudioBuffer | null = null;
  private muted = false;
  private volume = 1;
  private disposed = false;
  private listener: SoundListener = { position: [0, 0], halfWidth: 25 };
  private emitters = new Map<string, SoundEmitter>();
  private liveEmitters = new Map<string, LiveEmitter>();
  private activeVoices = new Map<number, ActiveVoice>();
  private recentEvents = new Map<string, RecentEvent>();
  private nextVoiceId = 1;

  async unlock(): Promise<void> {
    if (this.disposed) return;
    try {
      if (!this.context) this.createGraph();
      if (this.context?.state === "suspended") await this.context.resume();
      for (const [id, emitter] of this.emitters) this.syncEmitter(id, emitter);
    } catch {
      // Autoplay policies differ between mobile browsers. A later gesture may retry.
    }
  }

  setListener(listener: SoundListener) {
    this.listener = listener;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.syncMaster();
  }

  /** Player volume 0..1 on top of the layer's own level (settings screen). */
  setVolume(volume: number) {
    this.volume = clamp01(volume);
    this.syncMaster();
  }

  private masterGain(): number {
    return this.muted ? 0 : MASTER_LEVEL * this.volume;
  }

  private syncMaster() {
    if (!this.context || !this.master) return;
    this.master.gain.setTargetAtTime(this.masterGain(), this.context.currentTime, 0.015);
  }

  emit(event: SoundEvent) {
    const ctx = this.context;
    if (!ctx || ctx.state !== "running" || this.muted) return;
    if (
      event.kind === "impact" &&
      this.isDuplicate(`impact:${event.material}`, event.position, 0.055, 2.5)
    )
      return;
    if (event.kind === "explosion") this.playExplosion(event.position, event.energy);
    else if (event.kind === "splash") this.playSplash(event.position, event.amount);
    else this.playImpact(event.position, event.material, event.energy);
  }

  setEmitter(id: string | number, emitter: SoundEmitter | null) {
    const key = String(id);
    if (!emitter) {
      this.emitters.delete(key);
      this.stopEmitter(key);
      return;
    }
    this.emitters.set(key, emitter);
    this.syncEmitter(key, emitter);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.emitters.clear();
    for (const id of [...this.liveEmitters.keys()]) this.stopEmitter(id, true);
    for (const id of [...this.activeVoices.keys()]) this.stopVoice(id);
    void this.context?.close();
    this.context = null;
    this.master = null;
    this.buses = null;
    this.noise = null;
  }

  private createGraph() {
    const AudioContextClass =
      window.AudioContext ??
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass({ latencyHint: "interactive" });
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 12;
    compressor.ratio.value = 8;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.18;
    const master = ctx.createGain();
    master.gain.value = this.masterGain();
    const solid = ctx.createGain();
    const fluid = ctx.createGain();
    const ambient = ctx.createGain();
    solid.gain.value = 0.9;
    fluid.gain.value = 0.78;
    ambient.gain.value = 0.68;
    solid.connect(master);
    fluid.connect(master);
    ambient.connect(master);
    master.connect(compressor).connect(ctx.destination);
    this.context = ctx;
    this.master = master;
    this.buses = { solid, fluid, ambient };
    this.noise = this.makeNoise(ctx);
  }

  private makeNoise(ctx: AudioContext): AudioBuffer {
    const buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  private panner(position: Vec2): StereoPannerNode {
    const pan = this.context!.createStereoPanner();
    const halfWidth = Math.max(1, this.listener.halfWidth);
    pan.pan.value = Math.max(
      -0.85,
      Math.min(0.85, (position[0] - this.listener.position[0]) / halfWidth),
    );
    return pan;
  }

  private connectVoice(output: AudioNode, position: Vec2, bus: SoundBus): StereoPannerNode {
    const pan = this.panner(position);
    output.connect(pan).connect(this.buses![bus]);
    return pan;
  }

  private reserveVoice(level: number): number {
    while (this.activeVoices.size >= MAX_VOICES) {
      const victim = [...this.activeVoices.values()].sort(
        (a, b) => a.level - b.level || a.startedAt - b.startedAt,
      )[0];
      if (!victim) break;
      this.stopVoice(victim.id);
    }
    const id = this.nextVoiceId++;
    this.activeVoices.set(id, {
      id,
      startedAt: this.context!.currentTime,
      level,
      sources: [],
      nodes: [],
      cleanupTimer: null,
    });
    return id;
  }

  private trackVoice(
    id: number,
    sources: AudioScheduledSourceNode[],
    nodes: AudioNode[],
    duration: number,
  ) {
    const voice = this.activeVoices.get(id);
    if (!voice) {
      for (const source of sources) this.safeStop(source);
      return;
    }
    voice.sources = sources;
    voice.nodes = nodes;
    voice.cleanupTimer = window.setTimeout(() => this.forgetVoice(id), duration * 1000 + 100);
  }

  private forgetVoice(id: number) {
    const voice = this.activeVoices.get(id);
    if (!voice) return;
    if (voice.cleanupTimer !== null) clearTimeout(voice.cleanupTimer);
    for (const source of voice.sources) source.disconnect();
    for (const node of voice.nodes) node.disconnect();
    this.activeVoices.delete(id);
  }

  private stopVoice(id: number) {
    const voice = this.activeVoices.get(id);
    if (!voice) return;
    if (voice.cleanupTimer !== null) clearTimeout(voice.cleanupTimer);
    for (const source of voice.sources) this.safeStop(source);
    for (const node of voice.nodes) node.disconnect();
    this.activeVoices.delete(id);
  }

  private safeStop(source: AudioScheduledSourceNode) {
    try {
      source.stop();
    } catch {
      // A naturally ended source is already stopped.
    }
    source.disconnect();
  }

  private isDuplicate(key: string, position: Vec2, windowSeconds: number, radius: number) {
    const now = this.context!.currentTime;
    const previous = this.recentEvents.get(key);
    this.recentEvents.set(key, { time: now, position });
    if (!previous || now - previous.time > windowSeconds) return false;
    return (
      Math.hypot(position[0] - previous.position[0], position[1] - previous.position[1]) < radius
    );
  }

  private playExplosion(position: Vec2, energy: number) {
    const ctx = this.context!;
    const now = ctx.currentTime;
    const level = 0.24 + clamp01(energy) * 0.5;
    const voiceId = this.reserveVoice(level);

    // Szeroki, bardzo krótki crack daje początek fali uderzeniowej bez tonalnego „stuk”.
    const crack = ctx.createBufferSource();
    crack.buffer = this.noise;
    const crackFilter = ctx.createBiquadFilter();
    crackFilter.type = "highpass";
    crackFilter.frequency.value = 900;
    const crackGain = ctx.createGain();
    crackGain.gain.setValueAtTime(level * 0.9, now);
    crackGain.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
    crack.connect(crackFilter).connect(crackGain);
    const crackPan = this.connectVoice(crackGain, position, "solid");
    crack.start(now);
    crack.stop(now + 0.07);

    // Gęsty środek: szum zaczyna się szeroko i szybko zapada w dół pasma.
    const body = ctx.createBufferSource();
    body.buffer = this.noise;
    const bodyFilter = ctx.createBiquadFilter();
    bodyFilter.type = "lowpass";
    bodyFilter.Q.value = 0.55;
    bodyFilter.frequency.setValueAtTime(3200, now);
    bodyFilter.frequency.exponentialRampToValueAtTime(150, now + 0.85);
    const bodyGain = ctx.createGain();
    bodyGain.gain.setValueAtTime(level * 0.72, now);
    bodyGain.gain.exponentialRampToValueAtTime(0.001, now + 0.95);
    body.connect(bodyFilter).connect(bodyGain);
    const bodyPan = this.connectVoice(bodyGain, position, "solid");
    body.start(now);
    body.stop(now + 1);

    // Opóźniony niski rumble dodaje masy i ogona, ale pozostaje szumowy, nie „bębenkowy”.
    const rumble = ctx.createBufferSource();
    rumble.buffer = this.noise;
    rumble.playbackRate.value = 0.55;
    const rumbleFilter = ctx.createBiquadFilter();
    rumbleFilter.type = "lowpass";
    rumbleFilter.frequency.value = 135;
    const rumbleGain = ctx.createGain();
    rumbleGain.gain.setValueAtTime(0.001, now);
    rumbleGain.gain.linearRampToValueAtTime(level * 0.38, now + 0.035);
    rumbleGain.gain.exponentialRampToValueAtTime(0.001, now + 1.15);
    rumble.connect(rumbleFilter).connect(rumbleGain);
    const rumblePan = this.connectVoice(rumbleGain, position, "solid");
    rumble.start(now);
    rumble.stop(now + 1.2);

    // Sub tylko podpiera impuls; niski poziom usuwa skojarzenie z bongosem.
    const sub = ctx.createOscillator();
    sub.type = "triangle";
    sub.frequency.setValueAtTime(68, now);
    sub.frequency.exponentialRampToValueAtTime(29, now + 0.5);
    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(level * 0.22, now);
    subGain.gain.exponentialRampToValueAtTime(0.001, now + 0.52);
    sub.connect(subGain);
    const subPan = this.connectVoice(subGain, position, "solid");
    sub.start(now);
    sub.stop(now + 0.55);
    this.trackVoice(
      voiceId,
      [crack, body, rumble, sub],
      [
        crackFilter,
        crackGain,
        crackPan,
        bodyFilter,
        bodyGain,
        bodyPan,
        rumbleFilter,
        rumbleGain,
        rumblePan,
        subGain,
        subPan,
      ],
      1.2,
    );
  }

  private playSplash(position: Vec2, amount: number) {
    const ctx = this.context!;
    const now = ctx.currentTime;
    const level = 0.03 + clamp01(amount) * 0.12;
    const voiceId = this.reserveVoice(level);
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(340 + Math.random() * 180, now);
    osc.frequency.exponentialRampToValueAtTime(720 + Math.random() * 260, now + 0.07);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(level, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
    osc.connect(gain);
    const pan = this.connectVoice(gain, position, "fluid");
    osc.start(now);
    osc.stop(now + 0.12);
    this.trackVoice(voiceId, [osc], [gain, pan], 0.12);
  }

  private playImpact(position: Vec2, material: string, energy: number) {
    const ctx = this.context!;
    const now = ctx.currentTime;
    const preset = SOLID_AUDIO_PRESETS[material] ?? SOLID_AUDIO_PRESETS.rock!;
    const level = 0.025 + clamp01(energy) * 0.1;
    const voiceId = this.reserveVoice(level);
    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [];
    preset.frequencies.forEach((frequency, index) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value =
        frequency * (1 - preset.pitchJitter + Math.random() * preset.pitchJitter * 2);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(level * (preset.gains[index] ?? 1 / (index + 1)), now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + preset.decay);
      osc.connect(gain);
      const pan = this.connectVoice(gain, position, "solid");
      osc.start(now);
      osc.stop(now + preset.decay + 0.02);
      sources.push(osc);
      nodes.push(gain, pan);
    });
    if (preset.noise > 0) {
      const source = ctx.createBufferSource();
      source.buffer = this.noise;
      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.value = material === "styrofoam" ? 1450 : 850;
      filter.Q.value = material === "styrofoam" ? 0.65 : 1.1;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(level * preset.noise, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + preset.decay * 0.75);
      source.connect(filter).connect(gain);
      const pan = this.connectVoice(gain, position, "solid");
      source.start(now);
      source.stop(now + preset.decay + 0.02);
      sources.push(source);
      nodes.push(filter, gain, pan);
    }
    this.trackVoice(voiceId, sources, nodes, preset.decay + 0.02);
  }

  private syncEmitter(id: string, emitter: SoundEmitter) {
    const ctx = this.context;
    if (!ctx || ctx.state !== "running") return;
    let live = this.liveEmitters.get(id);
    if (!live || live.kind !== emitter.kind) {
      this.stopEmitter(id, true);
      const source = ctx.createBufferSource();
      source.buffer = this.noise;
      source.loop = true;
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      gain.gain.value = 0.0001;
      const pan = this.panner(emitter.position);
      const bus: SoundBus =
        emitter.kind === "pour" ? "fluid" : emitter.kind === "drag" ? "solid" : "ambient";
      source.connect(filter).connect(gain).connect(pan).connect(this.buses![bus]);
      source.start();
      live = { source, filter, gain, pan, kind: emitter.kind };
      this.liveEmitters.set(id, live);
    }

    const intensity = emitter.kind === "drag" ? clamp01(emitter.speed) : clamp01(emitter.intensity);
    const settings =
      emitter.kind === "pour"
        ? {
            type: MPM_FRACTION_PRESETS.fluid.filter,
            frequency: MPM_FRACTION_PRESETS.fluid.frequency,
            q: MPM_FRACTION_PRESETS.fluid.q,
            gain: MPM_FRACTION_PRESETS.fluid.gain,
          }
        : emitter.kind === "steam"
          ? {
              type: MPM_FRACTION_PRESETS.gas.filter,
              frequency: MPM_FRACTION_PRESETS.gas.frequency,
              q: MPM_FRACTION_PRESETS.gas.q,
              gain: MPM_FRACTION_PRESETS.gas.gain,
            }
          : {
              type: "bandpass" as BiquadFilterType,
              frequency: 420 + intensity * 1100,
              q: 2.2,
              gain: 0.07,
            };
    live.filter.type = settings.type;
    live.filter.frequency.setTargetAtTime(settings.frequency, ctx.currentTime, 0.025);
    live.filter.Q.setTargetAtTime(settings.q, ctx.currentTime, 0.025);
    live.gain.gain.setTargetAtTime(0.0001 + intensity * settings.gain, ctx.currentTime, 0.035);
    live.pan.pan.setTargetAtTime(this.pannerValue(emitter.position), ctx.currentTime, 0.025);
  }

  private pannerValue(position: Vec2): number {
    const halfWidth = Math.max(1, this.listener.halfWidth);
    return Math.max(-0.85, Math.min(0.85, (position[0] - this.listener.position[0]) / halfWidth));
  }

  private stopEmitter(id: string, immediate = false) {
    const live = this.liveEmitters.get(id);
    if (!live || !this.context) return;
    this.liveEmitters.delete(id);
    const now = this.context.currentTime;
    if (immediate) {
      live.source.stop(now);
      live.source.disconnect();
      live.filter.disconnect();
      live.gain.disconnect();
      live.pan.disconnect();
      return;
    }
    live.gain.gain.cancelScheduledValues(now);
    live.gain.gain.setTargetAtTime(0.0001, now, 0.025);
    live.source.stop(now + 0.15);
    window.setTimeout(() => {
      live.source.disconnect();
      live.filter.disconnect();
      live.gain.disconnect();
      live.pan.disconnect();
    }, 200);
  }
}
