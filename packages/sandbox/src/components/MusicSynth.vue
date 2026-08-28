<script setup lang="ts">
import { ref, reactive, watch, onMounted, onUnmounted } from 'vue';
import { ModelVSynth, DEFAULT_PRESETS, type SynthParams } from "../../../engine/src/audio";
import XYPadControl from './XYPadControl.vue';

interface NoteItem {
  note: number;
  name: string;
  type: 'white' | 'black';
  keyChar: string;
}

// --- INITIALIZE AUDIO ENGINE CLASS ---
const synth = new ModelVSynth("Moog Bass");

// --- REACTIVE STATE SYNCED WITH SYNTH ENGINE ---
const currentPresetName = ref('Moog Bass');
const presetsList = ref<string[]>(Object.keys(DEFAULT_PRESETS));
const params = reactive<SynthParams>({ ...synth.params });

const activeMidiNotes = reactive(new Set<number>());
const isRecording = ref(false);
const recordedWavBlob = ref<Blob | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

// Synchronizacja reaktywnych parametrów Vue z silnikiem audio
watch(params, () => {
  Object.assign(synth.params, params);
  synth.updateParameters();
}, { deep: true });

// --- KEYBOARD LAYOUT DATA ---
const notes: NoteItem[] = [
  { note: 48, name: 'C3', type: 'white', keyChar: 'Z' },
  { note: 49, name: 'C#3', type: 'black', keyChar: 'S' },
  { note: 50, name: 'D3', type: 'white', keyChar: 'X' },
  { note: 51, name: 'D#3', type: 'black', keyChar: 'D' },
  { note: 52, name: 'E3', type: 'white', keyChar: 'C' },
  { note: 53, name: 'F3', type: 'white', keyChar: 'V' },
  { note: 54, name: 'F#3', type: 'black', keyChar: 'G' },
  { note: 55, name: 'G3', type: 'white', keyChar: 'B' },
  { note: 56, name: 'G#3', type: 'black', keyChar: 'H' },
  { note: 57, name: 'A3', type: 'white', keyChar: 'N' },
  { note: 58, name: 'A#3', type: 'black', keyChar: 'J' },
  { note: 59, name: 'B3', type: 'white', keyChar: 'M' },
  { note: 60, name: 'C4', type: 'white', keyChar: 'Q' },
  { note: 61, name: 'C#4', type: 'black', keyChar: '2' },
  { note: 62, name: 'D4', type: 'white', keyChar: 'W' },
  { note: 63, name: 'D#4', type: 'black', keyChar: '3' },
  { note: 64, name: 'E4', type: 'white', keyChar: 'E' },
  { note: 65, name: 'F4', type: 'white', keyChar: 'R' },
  { note: 66, name: 'F#4', type: 'black', keyChar: '5' },
  { note: 67, name: 'G4', type: 'white', keyChar: 'T' },
  { note: 68, name: 'G#4', type: 'black', keyChar: '6' },
  { note: 69, name: 'A4', type: 'white', keyChar: 'Y' },
  { note: 70, name: 'A#4', type: 'black', keyChar: '7' },
  { note: 71, name: 'B4', type: 'white', keyChar: 'U' },
  { note: 72, name: 'C5', type: 'white', keyChar: 'I' },
];

const keyCharMap: Record<string, number> = {};
notes.forEach(n => { keyCharMap[n.keyChar.toLowerCase()] = n.note; });

// --- SOUND ENGINE DELEGATION ---
const noteOn = (midiNote: number) => {
  synth.noteOn(midiNote);
  activeMidiNotes.add(midiNote);
};

const noteOff = (midiNote: number) => {
  synth.noteOff(midiNote);
  activeMidiNotes.delete(midiNote);
};

const handleMouseDown = (note: number) => noteOn(note);
const handleMouseUp = (note: number) => noteOff(note);

// Computer Keyboard Handlers
const pressedKeys = new Set<string>();

const handleKeyDown = (e: KeyboardEvent) => {
  if (e.repeat || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  const key = e.key.toLowerCase();
  if (keyCharMap[key] !== undefined) {
    pressedKeys.add(key);
    noteOn(keyCharMap[key]);
  }
};

const handleKeyUp = (e: KeyboardEvent) => {
  const key = e.key.toLowerCase();
  if (pressedKeys.has(key)) {
    pressedKeys.delete(key);
    noteOff(keyCharMap[key]);
  }
};

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown);
  window.addEventListener('keyup', handleKeyUp);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown);
  window.removeEventListener('keyup', handleKeyUp);
});

// --- PRESETS & JSON IMPORT/EXPORT ---
const loadPreset = () => {
  if (DEFAULT_PRESETS[currentPresetName.value]) {
    Object.assign(params, DEFAULT_PRESETS[currentPresetName.value]);
  }
};

const savePreset = () => {
  const name = prompt("Enter custom preset name:", "Custom Lead");
  if (name) {
    params.name = name;
    DEFAULT_PRESETS[name] = { ...params };
    presetsList.value = Object.keys(DEFAULT_PRESETS);
    currentPresetName.value = name;
  }
};

const exportPresetJSON = () => {
  const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(params, null, 2));
  const anchor = document.createElement('a');
  anchor.href = dataStr;
  anchor.download = `${params.name.toLowerCase().replace(/\s+/g, '_')}_preset.json`;
  anchor.click();
};

const triggerFileInput = () => fileInputRef.value?.click();

const importPresetJSON = (e: Event) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (event) => {
    try {
      const imported: SynthParams = JSON.parse(event.target?.result as string);
      if (imported.name && imported.osc1Wave) {
        DEFAULT_PRESETS[imported.name] = imported;
        presetsList.value = Object.keys(DEFAULT_PRESETS);
        currentPresetName.value = imported.name;
        Object.assign(params, imported);
      }
    } catch {
      alert("Invalid Preset JSON file.");
    }
  };
  reader.readAsText(file);
};

// --- WAV ENCODING & RECORDING DELEGATION ---
const toggleRecording = () => {
  synth.ensureContext();
  if (!isRecording.value) {
    isRecording.value = true;
    recordedWavBlob.value = null;
  } else {
    isRecording.value = false;
  }
};

const downloadWAV = () => {
  if (!recordedWavBlob.value) return;
  const url = URL.createObjectURL(recordedWavBlob.value);
  const a = document.createElement('a');
  a.href = url;
  a.download = `synth_sample_${Date.now()}.wav`;
  a.click();
  URL.revokeObjectURL(url);
};
</script>

<template>
  <div class="synth-casing">
    <div class="synth-panel">
      
      <!-- Top Controls & Preset Header -->
      <div class="top-bar">
        <div class="brand-title">
          <h1>Model-V</h1>
          <span>ANALOG SYNTH</span>
        </div>

        <div class="header-controls">
          <label for="preset-select">Preset:</label>
          <select id="preset-select" v-model="currentPresetName" @change="loadPreset">
            <option v-for="pName in presetsList" :key="pName" :value="pName">
              {{ pName }}
            </option>
          </select>

          <button @click="savePreset">Save New</button>
          <button @click="exportPresetJSON">Export JSON</button>
          <button @click="triggerFileInput">Import JSON</button>
          <input ref="fileInputRef" type="file" class="hidden-file-input" accept=".json" @change="importPresetJSON" />

          <div class="divider"></div>

          <button 
            :class="['record-btn', { recording: isRecording }]" 
            @click="toggleRecording"
          >
            {{ isRecording ? '■ Stop Recording' : '● Record' }}
          </button>
          <button :disabled="!recordedWavBlob" @click="downloadWAV">
            Download WAV
          </button>
        </div>
      </div>

      <!-- Synth Parameter Modules -->
      <div class="modules-grid">
        
        <!-- OSCILLATOR 1 -->
        <div class="module">
          <div class="module-title">Oscillator 1</div>
          
          <div class="control-group">
            <div class="control-header"><span>Waveform</span></div>
            <select v-model="params.osc1Wave">
              <option value="sawtooth">Sawtooth</option>
              <option value="square">Square</option>
              <option value="triangle">Triangle</option>
              <option value="sine">Sine</option>
            </select>
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Octave</span>
              <span class="control-value">{{ params.osc1Octave }}</span>
            </div>
            <input type="range" min="-2" max="2" step="1" v-model.number="params.osc1Octave" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Gain</span>
              <span class="control-value">{{ params.osc1Gain }}</span>
            </div>
            <input type="range" min="0" max="1" step="0.01" v-model.number="params.osc1Gain" />
          </div>
        </div>

        <!-- OSCILLATOR 2 -->
        <div class="module">
          <div class="module-title">Oscillator 2</div>
          
          <div class="control-group">
            <div class="control-header"><span>Waveform</span></div>
            <select v-model="params.osc2Wave">
              <option value="sawtooth">Sawtooth</option>
              <option value="square">Square</option>
              <option value="triangle">Triangle</option>
              <option value="sine">Sine</option>
            </select>
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Octave</span>
              <span class="control-value">{{ params.osc2Octave }}</span>
            </div>
            <input type="range" min="-2" max="2" step="1" v-model.number="params.osc2Octave" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Detune (Cents)</span>
              <span class="control-value">{{ params.osc2Detune }}</span>
            </div>
            <input type="range" min="-50" max="50" step="1" v-model.number="params.osc2Detune" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Gain</span>
              <span class="control-value">{{ params.osc2Gain }}</span>
            </div>
            <input type="range" min="0" max="1" step="0.01" v-model.number="params.osc2Gain" />
          </div>
        </div>

        <!-- FILTER (VCF) -->
        <div class="module">
          <div class="module-title">Filter (24dB VCF)</div>
          
          <div class="control-group">
            <div class="control-header">
              <span>Cutoff</span>
              <span class="control-value">{{ Math.round(params.filterCutoff) }}Hz</span>
            </div>
            <input type="range" min="40" max="12000" step="1" v-model.number="params.filterCutoff" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Resonance (Q)</span>
              <span class="control-value">{{ params.filterReso }}</span>
            </div>
            <input type="range" min="0.1" max="20" step="0.1" v-model.number="params.filterReso" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Env Amount</span>
              <span class="control-value">{{ params.filterEnvAmt }}</span>
            </div>
            <input type="range" min="0" max="8000" step="10" v-model.number="params.filterEnvAmt" />
          </div>
        </div>

        <!-- FILTER ENVELOPE -->
        <div class="module">
          <div class="module-title">Filter Envelope</div>
          
          <div class="control-group">
            <div class="control-header">
              <span>Attack</span>
              <span class="control-value">{{ params.filterAttack }}s</span>
            </div>
            <input type="range" min="0.001" max="3" step="0.01" v-model.number="params.filterAttack" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Decay</span>
              <span class="control-value">{{ params.filterDecay }}s</span>
            </div>
            <input type="range" min="0.01" max="3" step="0.01" v-model.number="params.filterDecay" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Sustain</span>
              <span class="control-value">{{ params.filterSustain }}</span>
            </div>
            <input type="range" min="0" max="1" step="0.01" v-model.number="params.filterSustain" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Release</span>
              <span class="control-value">{{ params.filterRelease }}s</span>
            </div>
            <input type="range" min="0.01" max="5" step="0.01" v-model.number="params.filterRelease" />
          </div>
        </div>

        <!-- AMP ENVELOPE -->
        <div class="module">
          <div class="module-title">Amp Envelope</div>
          
          <div class="control-group">
            <div class="control-header">
              <span>Attack</span>
              <span class="control-value">{{ params.ampAttack }}s</span>
            </div>
            <input type="range" min="0.001" max="3" step="0.01" v-model.number="params.ampAttack" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Decay</span>
              <span class="control-value">{{ params.ampDecay }}s</span>
            </div>
            <input type="range" min="0.01" max="3" step="0.01" v-model.number="params.ampDecay" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Sustain</span>
              <span class="control-value">{{ params.ampSustain }}</span>
            </div>
            <input type="range" min="0" max="1" step="0.01" v-model.number="params.ampSustain" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Release</span>
              <span class="control-value">{{ params.ampRelease }}s</span>
            </div>
            <input type="range" min="0.01" max="5" step="0.01" v-model.number="params.ampRelease" />
          </div>
        </div>

        <!-- LFO & EFFECTS -->
        <div class="module">
          <div class="module-title">LFO & Delay</div>
          
          <div class="control-group">
            <div class="control-header">
              <span>LFO Speed</span>
              <span class="control-value">{{ params.lfoRate }}Hz</span>
            </div>
            <input type="range" min="0.1" max="20" step="0.1" v-model.number="params.lfoRate" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>LFO Depth</span>
              <span class="control-value">{{ params.lfoDepth }}</span>
            </div>
            <input type="range" min="0" max="500" step="1" v-model.number="params.lfoDepth" />
          </div>

          <div class="control-group">
            <div class="control-header"><span>LFO Target</span></div>
            <select v-model="params.lfoTarget">
              <option value="filter">Filter Cutoff</option>
              <option value="pitch">Osc Pitch</option>
            </select>
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Delay Time</span>
              <span class="control-value">{{ params.delayTime }}s</span>
            </div>
            <input type="range" min="0.05" max="1" step="0.05" v-model.number="params.delayTime" />
          </div>

          <div class="control-group">
            <div class="control-header">
              <span>Delay Feedback</span>
              <span class="control-value">{{ Math.round(params.delayFeedback * 100) }}%</span>
            </div>
            <input type="range" min="0" max="0.85" step="0.05" v-model.number="params.delayFeedback" />
          </div>
        </div>

      </div>

      <!-- INTERAKTYWNY XY PAD Z PROCEDURALNYMI AKORDAMI -->
      <div style="margin-top: 15px;">
        <XYPadControl :synth="synth" scale="minorPentatonic" :tension="3" />
      </div>

      <!-- On-Screen Keyboard -->
      <div class="keyboard-container">
        <div class="keyboard">
          <div
            v-for="n in notes"
            :key="n.note"
            :class="['key', n.type, { active: activeMidiNotes.has(n.note) }]"
            @mousedown.prevent="handleMouseDown(n.note)"
            @mouseup.prevent="handleMouseUp(n.note)"
            @mouseleave.prevent="handleMouseUp(n.note)"
            @touchstart.prevent="handleMouseDown(n.note)"
            @touchend.prevent="handleMouseUp(n.note)"
          >
            <span class="key-label">{{ n.name }} ({{ n.keyChar }})</span>
          </div>
        </div>
        <div class="keyboard-hints">Play with Mouse or Computer Keyboard (Keys: Z-M for lower octave, Q-U for upper octave)</div>
      </div>

    </div>
  </div>
</template>


    <style>
        :root {
            --bg-color: #121214;
            --panel-bg: #1e1e24;
            --panel-border: #33333e;
            --accent-orange: #ff6b00;
            --accent-blue: #00d2ff;
            --accent-red: #ff3344;
            --wood-dark: #2a1508;
            --wood-light: #4a250e;
            --text-main: #e0e0e0;
            --text-dim: #888899;
        }

        * {
            box-sizing: border-box;
            user-select: none;
            margin: 0;
            padding: 0;
        }

        body {
            background-color: var(--bg-color);
            color: var(--text-main);
            font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
            padding: 20px;
        }

        .synth-casing {
            background: linear-gradient(to right, var(--wood-dark), var(--wood-light) 3%, var(--wood-light) 97%, var(--wood-dark));
            padding: 16px 24px;
            border-radius: 12px;
            box-shadow: 0 20px 50px rgba(0,0,0,0.8), inset 0 2px 3px rgba(255,255,255,0.1);
            max-width: 1100px;
            width: 100%;
            border: 1px solid #3a1c0b;
        }

        .synth-panel {
            background-color: var(--panel-bg);
            border: 2px solid var(--panel-border);
            border-radius: 8px;
            padding: 20px;
            display: flex;
            flex-direction: column;
            gap: 20px;
            box-shadow: inset 0 0 15px rgba(0,0,0,0.5);
        }

        /* Top Header & Presets Bar */
        .top-bar {
            display: flex;
            justify-content: space-between;
            align-items: center;
            border-bottom: 2px solid var(--panel-border);
            padding-bottom: 15px;
            flex-wrap: wrap;
            gap: 15px;
        }

        .brand-title {
            display: flex;
            align-items: baseline;
            gap: 10px;
        }

        .brand-title h1 {
            font-size: 1.6rem;
            letter-spacing: 3px;
            color: #ffffff;
            text-transform: uppercase;
            font-weight: 800;
        }

        .brand-title span {
            color: var(--accent-orange);
            font-size: 0.85rem;
            font-weight: bold;
            letter-spacing: 1px;
        }

        .header-controls {
            display: flex;
            align-items: center;
            gap: 12px;
            flex-wrap: wrap;
        }

        label {
            font-size: 0.75rem;
            text-transform: uppercase;
            color: var(--text-dim);
            font-weight: bold;
            letter-spacing: 0.5px;
        }

        select, button {
            background: #2a2a35;
            color: var(--text-main);
            border: 1px solid #444455;
            padding: 6px 12px;
            border-radius: 4px;
            font-size: 0.85rem;
            cursor: pointer;
            transition: all 0.2s ease;
        }

        select:hover, button:hover {
            border-color: var(--accent-orange);
            background: #323242;
        }

        button.primary {
            background: var(--accent-orange);
            color: #121214;
            font-weight: bold;
            border: none;
        }

        button.primary:hover {
            background: #ff8533;
        }

        button.record-btn {
            background: #3a1c1c;
            border-color: #662222;
            color: #ff8888;
        }

        button.record-btn.recording {
            background: var(--accent-red);
            color: white;
            animation: pulse 1s infinite alternate;
        }

        @keyframes pulse {
            0% { opacity: 1; }
            100% { opacity: 0.6; }
        }

        /* Module Panels Grid */
        .modules-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
            gap: 15px;
        }

        .module {
            background: rgba(0,0,0,0.25);
            border: 1px solid var(--panel-border);
            border-radius: 6px;
            padding: 12px;
            display: flex;
            flex-direction: column;
            gap: 12px;
            position: relative;
        }

        .module-title {
            font-size: 0.75rem;
            color: var(--accent-orange);
            text-transform: uppercase;
            letter-spacing: 1.5px;
            border-bottom: 1px solid rgba(255,255,255,0.08);
            padding-bottom: 4px;
            font-weight: 700;
            text-align: center;
        }

        .control-group {
            display: flex;
            flex-direction: column;
            gap: 4px;
        }

        .control-header {
            display: flex;
            justify-content: space-between;
            font-size: 0.7rem;
            color: var(--text-dim);
        }

        .control-value {
            color: var(--accent-blue);
            font-family: monospace;
        }

        /* Controls styling */
        input[type="range"] {
            -webkit-appearance: none;
            width: 100%;
            height: 5px;
            border-radius: 3px;
            background: #111116;
            outline: none;
        }

        input[type="range"]::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 14px;
            height: 14px;
            border-radius: 50%;
            background: #e0e0e0;
            cursor: pointer;
            box-shadow: 0 0 4px rgba(0,0,0,0.8);
            transition: background 0.15s ease;
        }

        input[type="range"]::-webkit-slider-thumb:hover {
            background: var(--accent-orange);
        }

        /* Piano Keyboard Styling */
        .keyboard-container {
            display: flex;
            flex-direction: column;
            gap: 8px;
            align-items: center;
            background: #0d0d10;
            padding: 15px 10px 10px 10px;
            border-radius: 6px;
            border: 1px solid #22222a;
        }

        .keyboard {
            display: flex;
            position: relative;
            height: 140px;
            justify-content: center;
            width: 100%;
            max-width: 850px;
        }

        .key {
            cursor: pointer;
            border-radius: 0 0 4px 4px;
            box-shadow: inset 0 0 2px rgba(0,0,0,0.5);
            position: relative;
            display: flex;
            align-items: flex-end;
            justify-content: center;
            padding-bottom: 8px;
            font-size: 0.75rem;
            font-weight: bold;
        }

        .key.white {
            background: linear-gradient(to bottom, #eeeeee 0%, #ffffff 100%);
            color: #333;
            width: 7.14%;
            height: 100%;
            border: 1px solid #ccc;
            border-top: none;
            z-index: 1;
        }

        .key.white.active {
            background: var(--accent-orange);
            color: white;
            box-shadow: inset 0 2px 5px rgba(0,0,0,0.5);
        }

        .key.black {
            background: linear-gradient(to bottom, #333333 0%, #111111 100%);
            color: #aaa;
            width: 4.5%;
            height: 60%;
            margin-left: -2.25%;
            margin-right: -2.25%;
            z-index: 2;
            border-radius: 0 0 3px 3px;
            border: 1px solid #000;
        }

        .key.black.active {
            background: var(--accent-blue);
            color: white;
        }

        .key-label {
            pointer-events: none;
            opacity: 0.6;
            font-size: 0.65rem;
        }

        .keyboard-hints {
            font-size: 0.7rem;
            color: var(--text-dim);
            text-align: center;
        }

        /* Utility Hidden Elements */
        #file-input {
            display: none;
        }
    </style>