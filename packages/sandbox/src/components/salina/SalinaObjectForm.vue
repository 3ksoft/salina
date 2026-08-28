<script setup lang="ts">
import { computed } from "vue";
import type { SalinaObjectSchema } from "@/loader/salinaCustomData";
import { getDefaultValueForField } from "@/loader/salinaCustomData";
import SalinaPropertyEditor from "./SalinaPropertyEditor.vue";

const props = defineProps<{
  schema: SalinaObjectSchema;
  value: Record<string, unknown>;
}>();

const emit = defineEmits<{
  set: [key: string, value: unknown];
  replace: [value: Record<string, unknown>];
}>();

const valueOf = (key: string) => {
  const current = props.value?.[key];
  if (current !== undefined) return current;
  return getDefaultValueForField(props.schema[key]!);
};

// Warunkowa widoczność pól (SalinaField.visibleIf) — np. buoyancy tylko przy field=gravity.
// Predykat dostaje EFEKTYWNE propsy (z defaultami), żeby świeży element też filtrował poprawnie.
const visibleSchema = computed<SalinaObjectSchema>(() => {
  const effective: Record<string, unknown> = {};
  for (const key of Object.keys(props.schema)) effective[key] = valueOf(key);
  const out: SalinaObjectSchema = {};
  for (const [key, field] of Object.entries(props.schema)) {
    if (field.visibleIf && !field.visibleIf(effective)) continue;
    out[key] = field;
  }
  return out;
});
</script>

<template>
  <div class="form">
    <div v-for="(field, key) in visibleSchema" :key="key" class="field-row">
      <span class="field-label" :title="field.description">{{ field.label ?? key }}</span>
      <SalinaPropertyEditor :field="field" :value="valueOf(String(key))" @update:value="emit('set', String(key), $event)" />
    </div>
    <div v-if="Object.keys(schema).length === 0" class="empty">No editable properties.</div>
  </div>
</template>

<style scoped>
.form {
  display: grid;
  gap: 5px;
}

.field-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.field-label {
  flex: 1;
  min-width: 0;
  color: #d9d9e1;
  font: 11px/1.3 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.empty {
  color: #888;
  font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-style: italic;
}
</style>
