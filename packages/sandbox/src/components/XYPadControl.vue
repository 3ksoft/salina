<!-- src/components/XYPadControl.vue -->
<template>
  <div class="xy-pad-container">
    <div class="xy-pad-header">
      <span class="pad-title">INTERACTION PAD</span>
      <div class="pad-hud">
        <span class="hud-item">PITCH: <strong>{{ baseNoteName }} (MIDI: {{ currentMidi }})</strong></span>
        <span class="hud-item">CUTOFF: <strong>{{ Math.round(currentCutoff) }} Hz</strong></span>
        <span class="hud-item">TENSION: <strong>{{ tension }}</strong></span>
      </div>
    </div>

    <div 
      ref="padRef" 
      class="xy-pad-surface"
      @mousedown="handleStart"
      @mousemove="handleMove"
      @mouseup="handleEnd"
      @mouseleave="handleEnd"
      @touchstart.prevent="handleStart"
      @touchmove.prevent="handleMove"
      @touchend.prevent="handleEnd"
      @touchcancel.prevent="handleEnd"
    >
      <div 
        class="xy-cursor" 
        :style="{ left: `${cursorX * 100}%`, top: `${cursorY * 100}%` }"
      >
        <div class="cursor-ping"></div>
      </div>
      
      <span class="axis-label axis-x">X: Pitch (Tone) →</span>
      <span class="axis-label axis-y">↑ Y: Cutoff (Filter)</span>
    </div>

    <div class="active-chord-bar">
      <span>CHORD NOTES:</span>
      <div class="note-badges">
        <span v-for="n in activeNotesNames" :key="n" class="note-badge">{{ n }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue';
import { ModelVSynth } from '../../../engine/src/audio';
import { ProceduralChordEngine, type  ScaleType } from '../../../engine/src/audio';

const props = defineProps<{
  synth: ModelVSynth;
  scale?: ScaleType;
  tension?: number;
}>();

const padRef = ref<HTMLDivElement | null>(null);
const isDragging = ref(false);
const cursorX = ref(0.3);
const cursorY = ref(0.6);

const activeMidiChord = ref<number[]>([]);

const currentMidi = computed(() => Math.floor(36 + cursorX.value * 24)); // C2 do C4
const baseNoteName = computed(() => ProceduralChordEngine.midiToNoteName(currentMidi.value));
const currentCutoff = computed(() => 150 + (1 - cursorY.value) * 4800); 
const activeNotesNames = computed(() => activeMidiChord.value.map(ProceduralChordEngine.midiToNoteName));

// --- BEZPIECZNE WYŁĄCZANIE AKORDU ---
const stopActiveChord = () => {
  if (activeMidiChord.value.length > 0) {
    activeMidiChord.value.forEach(note => props.synth.noteOff(note));
    activeMidiChord.value = [];
  }
};

const updateSynthAndPlay = (x: number, y: number, forceTrigger = false) => {
  cursorX.value = x;
  cursorY.value = y;

  // 1. Zawsze aktualizujemy Cutoff w czasie rzeczywistym
  props.synth.params.filterCutoff = currentCutoff.value;
  props.synth.updateParameters();

  const newMidi = currentMidi.value;
  const lastMidi = activeMidiChord.value[0];

  // 2. Akord wyzwalamy TYLKO jeśli zmieniła się nuta bazowa LUB po pierwszym kliknięciu
  if (forceTrigger || newMidi !== lastMidi || activeMidiChord.value.length === 0) {
    stopActiveChord(); // Wyłączamy stary akord przed włączeniem nowego!

    const chord = ProceduralChordEngine.generateChord(
      newMidi, 
      props.scale || 'dorian', 
      props.tension || 3
    );

    activeMidiChord.value = chord;
    props.synth.playChord(chord, 35);
  }
};

const handleStart = (e: MouseEvent | TouchEvent) => {
  isDragging.value = true;
  processCoords(e, true);
};

const handleMove = (e: MouseEvent | TouchEvent) => {
  if (!isDragging.value) return;
  processCoords(e, false);
};

const handleEnd = () => {
  if (isDragging.value) {
    isDragging.value = false;
    stopActiveChord(); // <-- TO ROZWIAZUJE PROBLEM "GRA NA ZAWSZE"!
  }
};

const processCoords = (e: MouseEvent | TouchEvent, forceTrigger = false) => {
  if (!padRef.value) return;
  const rect = padRef.value.getBoundingClientRect();
  const clientX = 'touches' in e ? e.touches[0].clientX : e.clientX;
  const clientY = 'touches' in e ? e.touches[0].clientY : e.clientY;

  const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));

  updateSynthAndPlay(x, y, forceTrigger);
};
</script>

<style scoped>
.xy-pad-container {
  background: #121216;
  border: 1px solid #333344;
  border-radius: 8px;
  padding: 12px;
  font-family: monospace;
}

.xy-pad-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.pad-title {
  color: #00ffcc;
  font-weight: bold;
  font-size: 11px;
}

.pad-hud {
  display: flex;
  gap: 12px;
  font-size: 11px;
  color: #aaa;
}

.hud-item strong {
  color: #fff;
}

.xy-pad-surface {
  height: 180px;
  background: radial-gradient(circle at center, #1a1a24 0%, #0d0d12 100%);
  border: 1px solid #2a2a3a;
  border-radius: 6px;
  position: relative;
  cursor: crosshair;
  overflow: hidden;
}

.xy-cursor {
  position: absolute;
  width: 16px;
  height: 16px;
  background: #00ffcc;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  box-shadow: 0 0 12px #00ffcc;
  pointer-events: none;
}

.cursor-ping {
  position: absolute;
  width: 100%;
  height: 100%;
  border-radius: 50%;
  border: 2px solid #00ffcc;
  animation: ping 1.2s cubic-bezier(0, 0, 0.2, 1) infinite;
}

@keyframes ping {
  75%, 100% { transform: scale(2.5); opacity: 0; }
}

.axis-label {
  position: absolute;
  font-size: 9px;
  color: #555;
  pointer-events: none;
}
.axis-x { bottom: 6px; right: 8px; }
.axis-y { top: 6px; left: 8px; }

.active-chord-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 10px;
  font-size: 11px;
  color: #888;
}

.note-badges {
  display: flex;
  gap: 6px;
}

.note-badge {
  background: #00ffcc22;
  color: #00ffcc;
  border: 1px solid #00ffcc55;
  padding: 2px 8px;
  border-radius: 4px;
  font-weight: bold;
}
</style>