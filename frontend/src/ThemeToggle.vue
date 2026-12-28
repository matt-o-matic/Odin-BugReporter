<script setup>
import { computed, onUnmounted, ref } from 'vue';
import Icon from './Icon.vue';
import { themeChoice, saveThemeChoice, applyTheme } from './preferences.js';

const systemDark = matchMedia('(prefers-color-scheme: dark)');
const choice = ref(themeChoice()), dark = ref(systemDark.matches);
const followSystem = event => { dark.value = event.matches; };
systemDark.addEventListener('change', followSystem);
onUnmounted(() => systemDark.removeEventListener('change', followSystem));

const active = computed(() => choice.value === 'system' ? (dark.value ? 'dark' : 'light') : choice.value);
const label = computed(() => active.value === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
// Picking the theme the system already uses clears the override, so the page follows the system again.
function toggle() {
  const next = active.value === 'dark' ? 'light' : 'dark';
  choice.value = next === (dark.value ? 'dark' : 'light') ? 'system' : next;
  saveThemeChoice(choice.value);
  applyTheme(choice.value);
}
</script>
<template><button type="button" class="icon-button theme-toggle" :aria-label="label" @click="toggle"><Icon :name="active === 'dark' ? 'sun' : 'moon'"/><span class="control-tooltip" aria-hidden="true">{{ label }}</span></button></template>
