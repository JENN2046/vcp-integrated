<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { mountNativeRichContent } from './nativeRichContent.js';

const props = defineProps({ text: String, parts: Array, base: String });
const root = ref(null);
let cleanup;
function refresh() {
    cleanup?.();
    if (root.value) cleanup = mountNativeRichContent(root.value, props);
}
onMounted(refresh);
watch(() => [props.text, props.parts, props.base], refresh, { flush:'post' });
onBeforeUnmount(() => cleanup?.());
</script>

<template><div ref="root" class="native-rich-message"></div></template>
