<script setup lang="ts">
import { computed, reactive, watch } from "vue";
import { type FieldMeta, SimulationParamsMeta } from "../../../engine/src/util";
import type { SimulationParams } from "../../../engine/src/util";
import SchemaField from "./inputs/SchemaField.vue";

const props = defineProps<{ params: SimulationParams }>();
const emit = defineEmits<{ close: [] }>();

// Lokalny draft — kontrolki modyfikują tylko jego. Live `params` jest tknięty dopiero
// po Apply; Cancel po prostu resetuje draft do bieżącego stanu live i zamyka panel.
const draft = reactive<Record<string, unknown>>({ ...(props.params as any) });

// Gdy live params zmieni się z zewnątrz (np. reset z innego miejsca), odśwież draft.
watch(
  () => props.params,
  (p) => Object.assign(draft, p),
  { deep: true },
);

const byCategory = computed(() => {
  const groups: Record<string, FieldMeta[]> = {};
  for (const f of SimulationParamsMeta.fields) {
    const cat = f.category ?? "other";
    (groups[cat] ??= []).push(f);
  }
  return groups;
});

// Czy draft różni się od live params — używane do dim'owania przycisku Apply.
const isDirty = computed(() => {
  for (const f of SimulationParamsMeta.fields) {
    if ((draft as any)[f.name] !== (props.params as any)[f.name]) return true;
  }
  return false;
});

// Clamp do meta.min/max — bool/string nie ma sensu clampować.
const clamp = (m: FieldMeta, v: unknown): unknown => {
  if (typeof v !== "number") return v;
  let out = v;
  if (typeof m.min === "number" && out < m.min) out = m.min;
  if (typeof m.max === "number" && out > m.max) out = m.max;
  return out;
};

const updateField = (m: FieldMeta, value: unknown) => {
  (draft as any)[m.name] = clamp(m, value);
};

const apply = () => {
  for (const f of SimulationParamsMeta.fields) {
    const v = clamp(f, (draft as any)[f.name]);
    (props.params as any)[f.name] = v;
    (draft as any)[f.name] = v;
  }
};

const cancel = () => {
  Object.assign(draft, props.params);
  emit("close");
};

const resetDefaults = () => {
  for (const f of SimulationParamsMeta.fields) {
    if (f.default !== undefined) (draft as any)[f.name] = f.default;
  }
};
</script>

<template>
  <div class="panel">
    <header>
      <span>Simulation Params</span>
      <button class="close" @click="cancel" title="Close (Esc / F1)">×</button>
    </header>
    <div class="body">
      <section v-for="(fields, cat) in byCategory" :key="cat">
        <h4>{{ cat }}</h4>
        <SchemaField
          v-for="f in fields"
          :key="f.name"
          :meta="f"
          :modelValue="draft[f.name]"
          @update:modelValue="updateField(f, $event)"
        />
      </section>
    </div>
    <footer>
      <button class="btn ghost" @click="resetDefaults" title="Reset draft to schema defaults">
        Defaults
      </button>
      <div class="spacer" />
      <button class="btn" @click="cancel">Cancel</button>
      <button class="btn primary" :disabled="!isDirty" @click="apply">Apply</button>
    </footer>
  </div>
</template>

<style scoped>
.panel {
  position: fixed;
  top: 16px;
  right: 16px;
  width: 340px;
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
  background: rgba(20, 20, 22, 0.96);
  border: 1px solid #444;
  border-radius: 6px;
  color: #ddd;
  z-index: 1000;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
}
header {
  display: flex;
  align-items: center;
  font: bold 13px/1.4 monospace;
  color: #6af;
  border-bottom: 1px solid #333;
  padding: 8px 12px;
}
header span {
  flex: 1;
}
.close {
  background: transparent;
  border: none;
  color: #888;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  padding: 0 4px;
}
.close:hover {
  color: #ddd;
}
.body {
  padding: 8px 12px;
  overflow-y: auto;
  flex: 1;
}
section {
  margin-bottom: 10px;
}
h4 {
  font: 10px/1.4 monospace;
  color: #888;
  text-transform: uppercase;
  letter-spacing: 0.5px;
  margin: 6px 0 4px;
}
footer {
  display: flex;
  gap: 6px;
  padding: 8px 12px;
  border-top: 1px solid #333;
  background: rgba(0, 0, 0, 0.2);
}
.spacer {
  flex: 1;
}
.btn {
  background: #2a2a30;
  color: #ddd;
  border: 1px solid #444;
  border-radius: 4px;
  padding: 4px 12px;
  font: 12px/1.4 monospace;
  cursor: pointer;
}
.btn:hover:not(:disabled) {
  background: #353540;
}
.btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.btn.primary {
  background: #2c5f8d;
  border-color: #3d80b8;
  color: #fff;
}
.btn.primary:hover:not(:disabled) {
  background: #357aab;
}
.btn.ghost {
  background: transparent;
}
</style>
