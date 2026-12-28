<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import Icon from './Icon.vue';
const props = defineProps({ label: String, modelValue: Array, options: Array, empty: { type: String, default: 'Any' }, disabled: Boolean });
const emit = defineEmits(['update:modelValue']);
const container = ref(), search = ref('');
const shown = computed(() => props.options.filter(option => option.label.toLowerCase().includes(search.value.toLowerCase())));
const summary = computed(() => props.modelValue.length ? props.options.filter(option => props.modelValue.includes(option.value)).map(option => option.label).join(', ') : props.empty);
function toggle(value, checked) { emit('update:modelValue', checked ? [...props.modelValue, value] : props.modelValue.filter(item => item !== value)); }
// Pressing on a name inside a dialog moves focus to the dialog. That is not leaving the list, and closing it mid-click crashes Chrome.
function close(event) { if (container.value && !container.value.contains(event.target) && !(event.type === 'focusin' && event.target.contains(container.value))) container.value.open = false; }
// Escape closes an open list only. Preventing the default also keeps a surrounding dialog open.
function escape(event) { if (event.key === 'Escape' && container.value.open) { event.preventDefault(); event.stopPropagation(); container.value.open = false; container.value.querySelector('summary').focus(); } }
onMounted(() => { document.addEventListener('pointerdown', close); document.addEventListener('focusin', close); });
onUnmounted(() => { document.removeEventListener('pointerdown', close); document.removeEventListener('focusin', close); });
</script>
<template>
  <div class="multi-filter" :class="{ disabled }"><span class="filter-label">{{ label }}</span><details ref="container" name="report-filters" :inert="disabled" @keydown="escape">
    <summary :aria-label="`${label}: ${modelValue.length ? modelValue.length + ' selected' : empty}`" :aria-disabled="disabled ? 'true' : undefined"><span class="filter-summary">{{ summary }}</span><span v-if="modelValue.length" class="filter-count">{{ modelValue.length }}</span><Icon name="chevron"/></summary>
    <div class="filter-options"><div class="row between"><strong>{{ label }}</strong><button type="button" @click="emit('update:modelValue', [])">Clear</button></div>
      <input v-if="options.length > 8" v-model="search" type="search" :aria-label="`Search ${label.toLowerCase()}`" placeholder="Find a person">
      <fieldset><legend class="sr-only">{{ label }}</legend><label v-for="option in shown" :key="option.value"><input type="checkbox" :checked="modelValue.includes(option.value)" @change="toggle(option.value, $event.target.checked)"><span>{{ option.label }}</span></label></fieldset>
      <p v-if="!shown.length" class="muted">No matching options.</p>
    </div>
  </details></div>
</template>
