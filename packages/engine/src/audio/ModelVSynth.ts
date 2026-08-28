
// --- DEFAULT PRESETS ---
export const DEFAULT_PRESETS: Record<string, SynthParams> = {
  "Moog Bass": {
    name: "Moog Bass",
    osc1Wave: "sawtooth", osc1Octave: -1, osc1Gain: 0.9,
    osc2Wave: "square", osc2Octave: -1, osc2Detune: 8, osc2Gain: 0.7,
    filterCutoff: 450, filterReso: 6, filterEnvAmt: 3200,
    filterAttack: 0.005, filterDecay: 0.25, filterSustain: 0.1, filterRelease: 0.2,
    ampAttack: 0.005, ampDecay: 0.3, ampSustain: 0.8, ampRelease: 0.2,
    lfoRate: 5, lfoDepth: 0, lfoTarget: "filter",
    delayTime: 0.1, delayFeedback: 0.0, masterGain: 0.8
  },
  "Classic 80s Lead": {
    name: "Classic 80s Lead",
    osc1Wave: "sawtooth", osc1Octave: 0, osc1Gain: 0.8,
    osc2Wave: "sawtooth", osc2Octave: 0, osc2Detune: 12, osc2Gain: 0.7,
    filterCutoff: 1800, filterReso: 3.5, filterEnvAmt: 2000,
    filterAttack: 0.02, filterDecay: 0.4, filterSustain: 0.5, filterRelease: 0.4,
    ampAttack: 0.01, ampDecay: 0.4, ampSustain: 0.8, ampRelease: 0.4,
    lfoRate: 5.5, lfoDepth: 25, lfoTarget: "pitch",
    delayTime: 0.3, delayFeedback: 0.35, masterGain: 0.8
  },
  "Warm Lush Pad": {
    name: "Warm Lush Pad",
    osc1Wave: "triangle", osc1Octave: 0, osc1Gain: 0.7,
    osc2Wave: "sawtooth", osc2Octave: 0, osc2Detune: 10, osc2Gain: 0.5,
    filterCutoff: 800, filterReso: 1.5, filterEnvAmt: 1200,
    filterAttack: 0.8, filterDecay: 1.2, filterSustain: 0.6, filterRelease: 1.8,
    ampAttack: 0.6, ampDecay: 1.0, ampSustain: 0.8, ampRelease: 1.5,
    lfoRate: 1.5, lfoDepth: 180, lfoTarget: "filter",
    delayTime: 0.45, delayFeedback: 0.5, masterGain: 0.8
  },
  "Retro Sci-Fi Arp": {
    name: "Retro Sci-Fi Arp",
    osc1Wave: "square", osc1Octave: 1, osc1Gain: 0.8,
    osc2Wave: "sine", osc2Octave: 0, osc2Detune: 0, osc2Gain: 0.5,
    filterCutoff: 2200, filterReso: 12.0, filterEnvAmt: 4500,
    filterAttack: 0.001, filterDecay: 0.15, filterSustain: 0.0, filterRelease: 0.1,
    ampAttack: 0.001, ampDecay: 0.18, ampSustain: 0.2, ampRelease: 0.1,
    lfoRate: 8, lfoDepth: 0, lfoTarget: "filter",
    delayTime: 0.2, delayFeedback: 0.4, masterGain: 0.8
  }
};


export interface SynthParams {
  name: string;
  osc1Wave: OscillatorType;
  osc1Octave: number;
  osc1Gain: number;
  osc2Wave: OscillatorType;
  osc2Octave: number;
  osc2Detune: number;
  osc2Gain: number;
  filterCutoff: number;
  filterReso: number;
  filterEnvAmt: number;
  filterAttack: number;
  filterDecay: number;
  filterSustain: number;
  filterRelease: number;
  ampAttack: number;
  ampDecay: number;
  ampSustain: number;
  ampRelease: number;
  lfoRate: number;
  lfoDepth: number;
  lfoTarget: 'filter' | 'pitch';
  delayTime: number;
  delayFeedback: number;
  masterGain: number;
}

export interface ActiveVoice {
  osc1: OscillatorNode;
  osc2: OscillatorNode;
  filter1: BiquadFilterNode;
  filter2: BiquadFilterNode;
  ampGain: GainNode;
}

export class ModelVSynth {
  public ctx: AudioContext | null = null;
  public params: SynthParams;
  
  private masterGainNode: GainNode | null = null;
  private lfoNode: OscillatorNode | null = null;
  private lfoGainNode: GainNode | null = null;
  private delayNode: DelayNode | null = null;
  private delayFeedbackNode: GainNode | null = null;
  private recorderNode: ScriptProcessorNode | null = null;

  private activeVoices = new Map<number, ActiveVoice>();
  private isRecording = false;
  private recordedBuffersLeft: Float32Array[] = [];
  private recordedBuffersRight: Float32Array[] = [];

  constructor(initialPreset = "Moog Bass") {
    this.params = { ...(DEFAULT_PRESETS[initialPreset] || DEFAULT_PRESETS["Moog Bass"]) };
  }

  public initAudio(): void {
    if (this.ctx) return;
    const AudioCtxClass = window.AudioContext || (window as any).webkitAudioContext;
    this.ctx = new AudioCtxClass();

    this.masterGainNode = this.ctx.createGain();
    this.masterGainNode.gain.value = this.params.masterGain;

    // LFO
    this.lfoNode = this.ctx.createOscillator();
    this.lfoGainNode = this.ctx.createGain();
    this.lfoNode.frequency.value = this.params.lfoRate;
    this.lfoGainNode.gain.value = this.params.lfoDepth;
    this.lfoNode.connect(this.lfoGainNode);
    this.lfoNode.start();

    // Delay
    this.delayNode = this.ctx.createDelay();
    this.delayFeedbackNode = this.ctx.createGain();
    this.delayNode.delayTime.value = this.params.delayTime;
    this.delayFeedbackNode.gain.value = this.params.delayFeedback;

    this.masterGainNode.connect(this.delayNode);
    this.delayNode.connect(this.delayFeedbackNode);
    this.delayFeedbackNode.connect(this.delayNode);
    this.delayNode.connect(this.ctx.destination);
    this.masterGainNode.connect(this.ctx.destination);

    // Recorder
    this.recorderNode = this.ctx.createScriptProcessor(4096, 2, 2);
    this.recorderNode.onaudioprocess = (e) => {
      if (!this.isRecording) return;
      this.recordedBuffersLeft.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      this.recordedBuffersRight.push(new Float32Array(e.inputBuffer.getChannelData(1)));
    };
    this.masterGainNode.connect(this.recorderNode);
    this.recorderNode.connect(this.ctx.destination);
  }

  public ensureContext(): void {
    if (!this.ctx) this.initAudio();
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  public updateParameters(): void {
    if (!this.ctx || !this.lfoNode || !this.lfoGainNode || !this.delayNode || !this.delayFeedbackNode || !this.masterGainNode) return;

    this.lfoNode.frequency.setTargetAtTime(this.params.lfoRate, this.ctx.currentTime, 0.01);
    this.lfoGainNode.gain.setTargetAtTime(this.params.lfoDepth, this.ctx.currentTime, 0.01);
    this.delayNode.delayTime.setTargetAtTime(this.params.delayTime, this.ctx.currentTime, 0.01);
    this.delayFeedbackNode.gain.setTargetAtTime(this.params.delayFeedback, this.ctx.currentTime, 0.01);
    this.masterGainNode.gain.setTargetAtTime(this.params.masterGain, this.ctx.currentTime, 0.01);
  }

  public noteOn(midiNote: number, time?: number): void {
    this.ensureContext();
    if (!this.ctx || !this.masterGainNode || !this.lfoGainNode) return;

    if (this.activeVoices.has(midiNote)) {
      this.noteOff(midiNote, time);
    }

    const now = time ?? this.ctx.currentTime;
    const freq = 440 * Math.pow(2, (midiNote - 69) / 12);

    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const osc1Gain = this.ctx.createGain();
    const osc2Gain = this.ctx.createGain();

    osc1.type = this.params.osc1Wave;
    osc1.frequency.value = freq * Math.pow(2, this.params.osc1Octave);
    osc1Gain.gain.value = this.params.osc1Gain;

    osc2.type = this.params.osc2Wave;
    osc2.frequency.value = freq * Math.pow(2, this.params.osc2Octave);
    osc2.detune.value = this.params.osc2Detune;
    osc2Gain.gain.value = this.params.osc2Gain;

    if (this.params.lfoTarget === 'pitch') {
      this.lfoGainNode.connect(osc1.frequency);
      this.lfoGainNode.connect(osc2.frequency);
    }

    // 24dB Filter
    const filter1 = this.ctx.createBiquadFilter();
    const filter2 = this.ctx.createBiquadFilter();
    filter1.type = 'lowpass';
    filter2.type = 'lowpass';
    filter1.Q.value = Math.sqrt(this.params.filterReso);
    filter2.Q.value = Math.sqrt(this.params.filterReso);

    const baseCutoff = Math.max(10, Math.min(20000, this.params.filterCutoff));
    const peakCutoff = Math.min(20000, baseCutoff + this.params.filterEnvAmt);
    const sustainCutoff = Math.min(20000, baseCutoff + (this.params.filterEnvAmt * this.params.filterSustain));

    [filter1, filter2].forEach(f => {
      f.frequency.cancelScheduledValues(now);
      f.frequency.setValueAtTime(baseCutoff, now);
      f.frequency.linearRampToValueAtTime(peakCutoff, now + Math.max(0.001, this.params.filterAttack));
      f.frequency.exponentialRampToValueAtTime(Math.max(10, sustainCutoff), now + this.params.filterAttack + this.params.filterDecay);
    });

    if (this.params.lfoTarget === 'filter') {
      this.lfoGainNode.connect(filter1.frequency);
      this.lfoGainNode.connect(filter2.frequency);
    }

    // Amp Env
    const ampGain = this.ctx.createGain();
    ampGain.gain.setValueAtTime(0.0001, now);
    ampGain.gain.linearRampToValueAtTime(1.0, now + Math.max(0.001, this.params.ampAttack));
    ampGain.gain.exponentialRampToValueAtTime(Math.max(0.0001, this.params.ampSustain), now + this.params.ampAttack + this.params.ampDecay);

    // Routing
    osc1.connect(osc1Gain);
    osc2.connect(osc2Gain);
    osc1Gain.connect(filter1);
    osc2Gain.connect(filter1);
    filter1.connect(filter2);
    filter2.connect(ampGain);
    ampGain.connect(this.masterGainNode);

    osc1.start(now);
    osc2.start(now);

    this.activeVoices.set(midiNote, { osc1, osc2, filter1, filter2, ampGain });
  }

  public noteOff(midiNote: number, time?: number): void {
    const voice = this.activeVoices.get(midiNote);
    if (!voice || !this.ctx) return;

    const now = time ?? this.ctx.currentTime;
    const releaseAmp = Math.max(0.001, this.params.ampRelease);
    const releaseFilter = Math.max(0.001, this.params.filterRelease);

    voice.ampGain.gain.cancelScheduledValues(now);
    voice.ampGain.gain.setValueAtTime(voice.ampGain.gain.value, now);
    voice.ampGain.gain.exponentialRampToValueAtTime(0.0001, now + releaseAmp);

    [voice.filter1, voice.filter2].forEach(f => {
      const currentVal = f.frequency.value;
      f.frequency.cancelScheduledValues(now);
      f.frequency.setValueAtTime(currentVal, now);
      f.frequency.exponentialRampToValueAtTime(Math.max(10, this.params.filterCutoff), now + releaseFilter);
    });

    setTimeout(() => {
      voice.osc1.stop();
      voice.osc2.stop();
      voice.osc1.disconnect();
      voice.osc2.disconnect();
      voice.filter1.disconnect();
      voice.filter2.disconnect();
      voice.ampGain.disconnect();
    }, Math.max(releaseAmp, releaseFilter) * 1000 + 100);

    this.activeVoices.delete(midiNote);
  }

  // Wygodna metoda dla muzyki proceduralnej - gracz akord z opóźnieniem (strumming)
  public playChord(midiNotes: number[], strumMs = 30): void {
    if (!this.ctx) this.ensureContext();
    const now = this.ctx!.currentTime;
    midiNotes.forEach((note, idx) => {
      this.noteOn(note, now + (idx * (strumMs / 1000)));
    });
  }
}