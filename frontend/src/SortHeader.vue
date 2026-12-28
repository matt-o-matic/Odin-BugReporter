<script setup>
import Icon from './Icon.vue';

const props = defineProps({
  label: { type: String, required: true },
  column: { type: String, required: true },
  active: { type: Boolean, default: false },
  direction: { type: String, default: 'ascending' },
});
defineEmits(['sort']);

const ariaSort = () => props.active ? props.direction : 'none';
</script>

<template>
  <th :aria-sort="ariaSort()" class="sortable-heading">
    <button type="button" :aria-label="`Sort by ${label}${active ? `, currently ${direction}` : ''}`" @click="$emit('sort', column)">
      <span>{{ label }}</span>
      <Icon :name="active ? (direction === 'ascending' ? 'sort-up' : 'sort-down') : 'sort'"/>
    </button>
  </th>
</template>
