<script setup lang="ts">
const props = defineProps<{
  modelValue: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  label?: string;
  description?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [v: number] }>();

const clamp = (n: number) => {
  let out = n;
  if (typeof props.min === "number" && out < props.min) out = props.min;
  if (typeof props.max === "number" && out > props.max) out = props.max;
  return out;
};

const onInput = (e: Event) => {
  const raw = (e.target as HTMLInputElement).value;
  const n = props.integer ? parseInt(raw, 10) : parseFloat(raw);
  if (!Number.isNaN(n)) emit("update:modelValue", clamp(n));
};
</script>

<template>
  <label class="field">
    <span class="label" :title="description">{{ label }}</span>
    <input
      type="number"
      class="ctrl"
      :value="modelValue"
      :min="min"
      :max="max"
      :step="step"
      @input="onInput"
    />
  </label>
</template>

<style scoped>
.field {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  font: 12px/1.4 monospace;
}
.label {
  flex: 1;
  color: #ddd;
}
.ctrl {
  width: 96px;
  background: #222;
  color: #eee;
  border: 1px solid #444;
  padding: 2px 4px;
  font: inherit;
}
</style>
