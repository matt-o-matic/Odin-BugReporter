<script setup>
import { icon } from '../../shared/icons.js';
defineProps({ name: String });
</script>
<template><span class="icon-wrap" aria-hidden="true" v-html="icon(name)"></span></template>
