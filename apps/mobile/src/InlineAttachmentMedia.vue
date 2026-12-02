<script setup>
import { ref, watch, onBeforeUnmount } from 'vue';
import { cleanupChatMedia } from '../../desktop/modules/renderer/mediaLifecycle.js';

const props = defineProps({
    url: { type: String, required: true },
    kind: { type: String, required: true },
    name: { type: String, required: true }
});
const requested = ref(false);
const failed = ref(false);
const player = ref(null);
onBeforeUnmount(() => cleanupChatMedia(player.value));

watch(() => props.url, () => {
    cleanupChatMedia(player.value);
    requested.value = false;
    failed.value = false;
});

function retry() {
    failed.value = false;
    requested.value = true;
}

function playbackFailed() {
    if (failed.value) return;
    requested.value = false;
    failed.value = true;
}
</script>

<template>
    <div class="inline-attachment-media">
        <audio ref="player" v-if="requested && kind === 'audio/wav'" :src="url" :aria-label="name" controls preload="metadata" @error="playbackFailed" />
        <video ref="player" v-else-if="requested && kind === 'video/mp4'" :src="url" :aria-label="name" controls preload="metadata" playsinline @error="playbackFailed" />
        <button v-else type="button" class="quiet-button" @click="retry">{{ failed ? '播放失败，重试' : kind === 'audio/wav' ? '打开音频播放器' : '打开视频播放器' }}</button>
    </div>
</template>
