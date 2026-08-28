<script setup lang="ts">
defineProps<{
  modelValue: string;
  label?: string;
  description?: string;
  placeholder?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [v: string] }>();
</script>

<template>
  <label class="field">
    <span class="label" :title="description">{{ label }}</span>
    <input
      type="text"
      class="ctrl"
      :value="modelValue"
      :placeholder="placeholder"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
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
  width: 160px;
  background: #222;
  color: #eee;
  border: 1px solid #444;
  padding: 2px 4px;
  font: inherit;
}
</style>
