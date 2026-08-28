// src/audio/ProceduralChordEngine.ts

export type ScaleType = 'dorian' | 'minorPentatonic' | 'lydian' | 'aeolian' | 'major';

const SCALES: Record<ScaleType, number[]> = {
  dorian: [0, 2, 3, 5, 7, 9, 10, 12, 14],
  minorPentatonic: [0, 3, 5, 7, 10, 12, 15],
  lydian: [0, 2, 4, 6, 7, 9, 11, 12, 14],
  aeolian: [0, 2, 3, 5, 7, 8, 10, 12, 14],
  major: [0, 2, 4, 5, 7, 9, 11, 12, 14]
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export class ProceduralChordEngine {
  public static midiToNoteName(midi: number): string {
    const note = NOTE_NAMES[midi % 12];
    const octave = Math.floor(midi / 12) - 1;
    return `${note}${octave}`;
  }

  public static generateChord(rootMidi: number, scaleType: ScaleType, tension: number): number[] {
    const scale = SCALES[scaleType] || SCALES.dorian;
    const chord: number[] = [rootMidi]; // Root

    // Podstawowy trójdźwięk
    chord.push(rootMidi + scale[2]); // Tercja
    chord.push(rootMidi + scale[4]); // Kwinta

    // Poziom Tension 2: Septyma
    if (tension >= 2) {
      chord.push(rootMidi + scale[6]);
    }
    // Poziom Tension 3: Nona (9th) o oktawę wyżej
    if (tension >= 3) {
      chord.push(rootMidi + scale[1] + 12);
    }
    // Poziom Tension 4: Seksta/Sekstakord
    if (tension >= 4) {
      chord.push(rootMidi + scale[5] + 12);
    }

    return chord;
  }
}