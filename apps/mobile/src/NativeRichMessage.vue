<script setup>
import { ref, watch, onMounted, onBeforeUnmount } from 'vue';
import { mountNativeRichContent } from './nativeRichContent.js';

const props = defineProps({ text: String, parts: Array, base: String, chartBase: String, messageId: String, streaming: Boolean, preserveScroll: Function });
const emit = defineEmits(['open-report', 'prepare-action']);
const root = ref(null);
let cleanup, renderTimer;
function refresh() {
    const restoreScroll = props.streaming ? props.preserveScroll?.() : undefined;
    cleanup?.();
    if (root.value) cleanup = mountNativeRichContent(root.value, props, {
        openReport: taskId => emit('open-report', props.messageId, taskId),
        prepareAction: value => emit('prepare-action', value),
    });
    restoreScroll?.();
}
onMounted(refresh);
watch(() => [props.text, props.parts, props.base, props.chartBase, props.messageId, props.streaming], () => {
    if (!props.streaming) {
        clearTimeout(renderTimer);
        renderTimer = undefined;
        refresh();
    } else if (!renderTimer) {
        renderTimer = setTimeout(() => { renderTimer = undefined; refresh(); }, 100);
    }
}, { flush:'post' });
onBeforeUnmount(() => { clearTimeout(renderTimer); cleanup?.(); });
</script>

<template><div ref="root" class="native-rich-message"></div></template>
