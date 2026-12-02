<script setup>
import { ref, watch } from 'vue';

const props = defineProps({
    url: { type: String, required: true },
    kind: { type: String, required: true },
    name: { type: String, required: true }
});
const requested = ref(false);
const failed = ref(false);

watch(() => props.url, () => {
    requested.value = false;
    failed.value = false;
});

function retry() {
    failed.value = false;
    requested.value = true;
}

function playbackFailed() {
    requested.value = false;
    failed.value = true;
}
</script>

<template>
    <div class="inline-attachment-media">
        <audio v-if="requested && kind === 'audio/wav'" :src="url" :aria-label="name" controls preload="metadata" @error="playbackFailed" />
        <video v-else-if="requested && kind === 'video/mp4'" :src="url" :aria-label="name" controls preload="metadata" playsinline @error="playbackFailed" />
        <button v-else type="button" class="quiet-button" @click="retry">{{ failed ? '播放失败，重试' : kind === 'audio/wav' ? '打开音频播放器' : '打开视频播放器' }}</button>
    </div>
</template>
