<script setup lang="ts">
import type { FieldMeta } from "../../../../engine/src/util";
import CheckboxInput from "./CheckboxInput.vue";
import NumberInput from "./NumberInput.vue";
import TextInput from "./TextInput.vue";

const props = defineProps<{
  meta: FieldMeta;
  modelValue: unknown;
}>();

const emit = defineEmits<{ "update:modelValue": [v: unknown] }>();

const NUMERIC_TYPES = new Set(["f32", "f64", "u8", "u16", "u32", "i8", "i16", "i32"]);
const INTEGER_TYPES = new Set(["u8", "u16", "u32", "i8", "i16", "i32"]);

// `editor` z gpu-meta.json ma pierwszeństwo nad typem schemowym — pozwala
// np. wystawić u32 jako checkbox.
const kind = (m: FieldMeta) => m.editor ?? m.type;
const label = (m: FieldMeta) => m.description ?? m.name;
</script>

<template>
  <CheckboxInput
    v-if="kind(meta) === 'bool'"
    :modelValue="!!modelValue"
    @update:modelValue="emit('update:modelValue', meta.type === 'bool' ? $event : $event ? 1 : 0)"
    :label="label(meta)"
    :description="meta.description"
  />
  <NumberInput
    v-else-if="NUMERIC_TYPES.has(kind(meta))"
    :modelValue="modelValue as number"
    @update:modelValue="emit('update:modelValue', $event)"
    :min="meta.min"
    :max="meta.max"
    :step="meta.step"
    :integer="INTEGER_TYPES.has(kind(meta))"
    :label="label(meta)"
    :description="meta.description"
  />
  <TextInput
    v-else-if="kind(meta) === 'string'"
    :modelValue="modelValue as string"
    @update:modelValue="emit('update:modelValue', $event)"
    :label="label(meta)"
    :description="meta.description"
  />
  <div v-else class="unsupported">{{ meta.name }}: unsupported type "{{ kind(meta) }}"</div>
</template>

<style scoped>
.unsupported {
  font: 11px/1.4 monospace;
  color: #f88;
  padding: 2px 0;
}
</style>
