export interface ModalPreset {
  frequencies: readonly number[];
  gains: readonly number[];
  decay: number;
  pitchJitter: number;
  noise: number;
}

export const SOLID_AUDIO_PRESETS: Record<string, ModalPreset> = {
  wood: {
    frequencies: [145, 285, 470],
    gains: [1, 0.52, 0.22],
    decay: 0.1,
    pitchJitter: 0.045,
    noise: 0.08,
  },
  rock: {
    frequencies: [105, 225, 405],
    gains: [1, 0.42, 0.2],
    decay: 0.15,
    pitchJitter: 0.025,
    noise: 0.16,
  },
  glass: {
    frequencies: [1480, 2210, 3290],
    gains: [1, 0.5, 0.24],
    decay: 0.4,
    pitchJitter: 0.018,
    noise: 0.025,
  },
  metal: {
    frequencies: [610, 1010, 1590],
    gains: [1, 0.68, 0.32],
    decay: 0.34,
    pitchJitter: 0.012,
    noise: 0.04,
  },
  rubber: {
    frequencies: [88, 168],
    gains: [1, 0.42],
    decay: 0.16,
    pitchJitter: 0.065,
    noise: 0.03,
  },
  styrofoam: {
    frequencies: [190, 530, 980],
    gains: [0.7, 0.28, 0.12],
    decay: 0.065,
    pitchJitter: 0.09,
    noise: 0.3,
  },
};

export type MpmAudioFraction = "granular" | "fluid" | "gas";

export const MPM_FRACTION_PRESETS = {
  granular: { filter: "bandpass" as BiquadFilterType, frequency: 720, q: 1.4, gain: 0.065 },
  fluid: { filter: "bandpass" as BiquadFilterType, frequency: 1250, q: 0.7, gain: 0.12 },
  gas: { filter: "highpass" as BiquadFilterType, frequency: 2400, q: 0.8, gain: 0.09 },
} satisfies Record<
  MpmAudioFraction,
  {
    filter: BiquadFilterType;
    frequency: number;
    q: number;
    gain: number;
  }
>;
