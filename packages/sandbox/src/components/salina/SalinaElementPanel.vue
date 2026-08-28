<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  createSalinaData,
  getDefaultProps,
  readSalinaData,
  SALINA_KIND_LABELS,
  SALINA_KIND_OPTIONS,
  SALINA_SCHEMAS,
  type SalinaCustomData,
  type SalinaKind,
} from "@/loader/salinaCustomData";
import SalinaObjectForm from "./SalinaObjectForm.vue";

const props = defineProps<{
  element: any | null;
  selectedCount: number;
}>();

const emit = defineEmits<{
  "update:data": [data: SalinaCustomData];
}>();

const suggestedKindForElement = (element: any | null): SalinaKind => {
  if (!element) return "solid";
  if (element.type === "arrow") return "emitter";
  if (element.type === "ellipse") return "fluid";
  if (element.type === "diamond") return "heater";
  if (element.type === "rectangle") return "solid";
  if (element.type === "line") return "solid";
  return "solid";
};

// Idiotoodporność: kindy dozwolone dla danego typu elementu. Strzałki = emitter/fan
// (kierunkowe), linie = geometria fizyczna (łańcuch/wielokąt), shapes = strefy + geometria.
// Force Zone celowo NIEDOSTĘPNY dla line — loader i tak by go odrzucił.
const allowedKindsForElement = (element: any | null): SalinaKind[] => {
  switch (element?.type) {
    case "arrow":
      return ["emitter", "fan"];
    case "image":
      // Obrazek → wektoryzacja do solid mesh (kontur z alfy/chroma-key).
      return ["solid"];
    case "line":
      return ["solid", "fluid", "gas", "hole"];
    case "rectangle":
      return ["solid", "fluid", "gas", "force", "heater", "absorber", "hole", "gamearea"];
    case "ellipse":
    case "diamond":
      return ["solid", "fluid", "gas", "force", "heater", "absorber", "hole"];
    default:
      return SALINA_KIND_OPTIONS.map((o) => o.value as SalinaKind);
  }
};

const kindOptions = computed(() => {
  const allowed = allowedKindsForElement(props.element);
  // Kind już przypięty (np. legacy scena) zawsze widoczny — inaczej select pokazałby złą wartość.
  const current = currentData.value?.kind;
  return SALINA_KIND_OPTIONS.filter(
    (o) => allowed.includes(o.value as SalinaKind) || o.value === current,
  );
});

const selectedKind = ref<SalinaKind>("solid");

const currentData = computed(() => (props.element ? readSalinaData(props.element) : null));
const effectiveData = computed<SalinaCustomData>(() => currentData.value ?? createSalinaData(selectedKind.value));
const schema = computed(() => SALINA_SCHEMAS[effectiveData.value.kind]);
const isAttached = computed(() => !!currentData.value);

watch(
  () => props.element?.id,
  () => {
    const data = currentData.value;
    const kind = data?.kind ?? suggestedKindForElement(props.element);
    selectedKind.value = kind;
    // Auto-attach: świeży element z palety excalidraw (bez customData) od razu dostaje sugerowany
    // kind → importuje się bez ręcznego przełączania Kind (który przy tym samym value nie odpalał).
    if (!data && props.element) {
      emit("update:data", { version: 1, kind, props: getDefaultProps(kind) });
    }
  },
  { immediate: true },
);

const setKind = (raw: string) => {
  const kind = raw as SalinaKind;
  selectedKind.value = kind;
  emit("update:data", {
    version: 1,
    kind,
    props: getDefaultProps(kind),
  });
};

const setProp = (key: string, value: unknown) => {
  const data = effectiveData.value;
  emit("update:data", {
    version: 1,
    kind: data.kind,
    props: { ...data.props, [key]: value },
  });
};

// Zwijanie panelu (dużo miejsca w trybie split) — nagłówek zostaje, właściwości chowają się.
const collapsed = ref(false);
</script>

<template>
  <aside v-if="selectedCount > 0" class="panel">
    <template v-if="selectedCount !== 1">
      <header>Physics Properties</header>
      <p class="hint">Select one object.</p>
    </template>

    <template v-else-if="element">
      <header class="clickable" @click="collapsed = !collapsed" title="Collapse/expand panel">
        <span class="chevron">{{ collapsed ? "▸" : "▾" }}</span>
        <span>Physics</span>
        <span v-if="collapsed" class="collapsed-kind">{{ SALINA_KIND_LABELS[effectiveData.kind] }}</span>
        <span class="badge">{{ element.type }}</span>
      </header>

      <template v-if="!collapsed">
        <label class="kind-row">
          <span>Kind</span>
          <select class="kind-select" :value="effectiveData.kind" @change="setKind(($event.target as HTMLSelectElement).value)">
            <option v-for="option in kindOptions" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
        </label>

        <p v-if="!isAttached" class="hint">
          Editing any field will attach <code>customData.salina</code>.
        </p>

        <SalinaObjectForm :schema="schema" :value="effectiveData.props" @set="setProp" />
      </template>
    </template>
  </aside>
</template>

<style scoped>
.panel {
  position: absolute;
  right: 12px;
  top: 72px;
  z-index: 4; /* pod panelem Library excalidraw (który ma wyższy z-index) */
  width: 248px;
  max-height: calc(100% - 92px);
  overflow-y: auto;
  background: rgba(20, 20, 22, 0.94);
  border: 1px solid #3b3b44;
  border-radius: 8px;
  color: #ececf4;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32);
  padding: 8px 10px;
}

header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  color: #8cbcff;
  font: 700 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

header.clickable {
  cursor: pointer;
  user-select: none;
  margin-bottom: 4px;
}

header.clickable:hover {
  color: #b3d2ff;
}

.chevron {
  width: 10px;
  color: #7a7a85;
}

.collapsed-kind {
  color: #d9d9e1;
  text-transform: none;
  font-weight: 500;
}

.badge {
  margin-left: auto;
  color: #aaa;
  border: 1px solid #3b3b44;
  border-radius: 4px;
  padding: 1px 5px;
  text-transform: none;
  font-weight: 500;
}

.kind-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.kind-row span {
  flex: 1;
  color: #d9d9e1;
}

.kind-select {
  width: 140px;
  height: 26px;
  background: #222229;
  color: #ececf4;
  border: 1px solid #3b3b44;
  border-radius: 4px;
  padding: 2px 6px;
  font: inherit;
}

.hint {
  margin: 6px 0 10px;
  color: #999;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

code {
  color: #b9d3ff;
}
</style>
