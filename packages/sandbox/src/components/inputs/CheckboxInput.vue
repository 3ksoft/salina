<script setup lang="ts">
defineProps<{
  modelValue: boolean;
  label?: string;
  description?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [v: boolean] }>();
</script>

<template>
  <label class="field" :title="description">
    <input
      type="checkbox"
      class="ctrl"
      :checked="modelValue"
      @change="emit('update:modelValue', ($event.target as HTMLInputElement).checked)"
    />
    <span class="label">{{ label }}</span>
  </label>
</template>

<style scoped>
.field {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
  font: 12px/1.4 monospace;
  cursor: pointer;
}
.label {
  flex: 1;
  color: #ddd;
}
.ctrl {
  accent-color: #6af;
}
</style>
