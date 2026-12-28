<script setup>
import { ref, watch, nextTick } from 'vue';
import Icon from './Icon.vue';
const props = defineProps({ open: Boolean, heading: String, wide: Boolean, large: Boolean, busy: Boolean });
const emit = defineEmits(['close']);
const dialog = ref();
watch(() => props.open, async open => { await nextTick(); if (open && !dialog.value.open) dialog.value.showModal(); else if (!open && dialog.value.open) dialog.value.close(); });
</script>
<template>
  <dialog ref="dialog" :class="{ wide, large }" aria-labelledby="modal-heading" @cancel.prevent="!busy && emit('close')">
    <header class="modal-head"><h2 id="modal-heading">{{ heading }}</h2><button :disabled="busy" class="icon-button" aria-label="Close dialog" @click="emit('close')"><Icon name="close"/><span class="control-tooltip" aria-hidden="true">Close</span></button></header>
    <slot />
  </dialog>
</template>
