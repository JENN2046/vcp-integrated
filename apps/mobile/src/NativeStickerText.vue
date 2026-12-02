<script setup>
import { computed, reactive } from 'vue';
import { nativeStickerUnavailable as unavailable, nativeStickerFallback, nativeStickerUrl } from './nativeStickerPresentation.js';

const props = defineProps({ parts: Array, fallback: String, base: String });
const failed = reactive(new Set());
const segments = computed(() => props.parts || [{text: nativeStickerFallback(props.fallback)}]);
</script>

<template>
 <span class="native-sticker-text"><template v-for="(part,index) in segments" :key="index"><template v-if="part.text!==undefined">{{part.text}}</template><img v-else-if="nativeStickerUrl(base,part.sticker)&&!failed.has(part.sticker)"
   class="native-sticker" :src="nativeStickerUrl(base,part.sticker)" alt="表情包" loading="lazy" @error="failed.add(part.sticker)"><span v-else class="native-sticker-unavailable">{{unavailable}}</span></template></span>
</template>

<style scoped>
.native-sticker{display:inline-block;vertical-align:middle;max-width:min(10rem,100%);max-height:10rem;object-fit:contain}
.native-sticker-unavailable{color:var(--muted)}
</style>
