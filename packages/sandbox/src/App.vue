<script setup lang="ts">
import SandboxView from "./views/SandboxView.vue";

// W devie renderujemy przez router (sandbox/tests/benchmarks). W buildzie routera nie ma —
// zawsze pokazujemy sandbox, niezależnie od ścieżki.
const dev = import.meta.env.DEV;
</script>

<template>
  <UApp>
    <RouterView v-if="dev" />
    <SandboxView v-else />
  </UApp>
</template>

<style></style>
