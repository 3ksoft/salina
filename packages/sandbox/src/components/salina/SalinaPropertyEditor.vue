<script setup lang="ts">
import type { SalinaField } from "@/loader/salinaCustomData";

const props = defineProps<{
  field: SalinaField;
  value: unknown;
}>();

const emit = defineEmits<{ "update:value": [value: unknown] }>();

const clampNumber = (value: number): number => {
  if (props.field.type !== "number") return value;
  let out = value;
  if (typeof props.field.min === "number" && out < props.field.min) out = props.field.min;
  if (typeof props.field.max === "number" && out > props.field.max) out = props.field.max;
  return props.field.integer ? Math.round(out) : out;
};

const onNumberInput = (event: Event) => {
  const raw = (event.target as HTMLInputElement).value;
  const next = props.field.type === "number" && props.field.integer ? parseInt(raw, 10) : parseFloat(raw);
  if (Number.isFinite(next)) emit("update:value", clampNumber(next));
};

const updateObjectField = (key: string, value: unknown) => {
  const base = props.value && typeof props.value === "object" && !Array.isArray(props.value) ? props.value : {};
  emit("update:value", { ...(base as Record<string, unknown>), [key]: value });
};
</script>

<template>
  <input
    v-if="field.type === 'number'"
    class="salina-input number"
    type="number"
    :value="value as number"
    :min="field.min"
    :max="field.max"
    :step="field.step"
    :title="field.description"
    @input="onNumberInput"
  />

  <label v-else-if="field.type === 'boolean'" class="salina-check" :title="field.description">
    <input
      type="checkbox"
      :checked="!!value"
      @change="emit('update:value', ($event.target as HTMLInputElement).checked)"
    />
  </label>

  <select
    v-else-if="field.type === 'enum'"
    class="salina-input"
    :value="value as string"
    :title="field.description"
    @change="emit('update:value', ($event.target as HTMLSelectElement).value)"
  >
    <option v-for="option in field.options" :key="option.value" :value="option.value">
      {{ option.label }}
    </option>
  </select>

  <input
    v-else-if="field.type === 'string'"
    class="salina-input"
    type="text"
    :value="value as string"
    :title="field.description"
    @input="emit('update:value', ($event.target as HTMLInputElement).value)"
  />

  <div v-else-if="field.type === 'object'" class="nested">
    <div v-for="(child, key) in field.fields" :key="key" class="field-row">
      <span class="field-label" :title="child.description">{{ child.label ?? key }}</span>
      <SalinaPropertyEditor
        :field="child"
        :value="(value as any)?.[key]"
        @update:value="updateObjectField(String(key), $event)"
      />
    </div>
  </div>
</template>

<style scoped>
.salina-input {
  width: 130px;
  height: 26px;
  background: #222229;
  color: #ececf4;
  border: 1px solid #3b3b44;
  border-radius: 4px;
  padding: 2px 6px;
  font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.salina-input.number {
  width: 96px;
}

.salina-check {
  width: 130px;
  display: flex;
  align-items: center;
  height: 26px;
}

.salina-check input {
  accent-color: #6af;
}

.nested {
  width: 100%;
  display: grid;
  gap: 6px;
  padding: 6px 0 4px 10px;
  border-left: 1px solid #3b3b44;
}

.field-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.field-label {
  flex: 1;
  min-width: 0;
  color: #c8c8d0;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
</style>
