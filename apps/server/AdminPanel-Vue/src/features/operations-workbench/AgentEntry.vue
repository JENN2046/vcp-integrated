<template>
  <nav  class="agent-mode" aria-label="Agent 工作方式">
    <RouterLink :to="{ query: {} }" :aria-current="showGrid ? 'page' : undefined">{{ hasCopy ? '角色副本' : '角色浏览' }}</RouterLink>
    <RouterLink :to="{ query: { view: 'original' } }" :aria-current="!showGrid ? 'page' : undefined">{{ isIsolated ? '原版工具（隔离只读）' : '原版工具' }}</RouterLink>
  </nav>
  <AgentCopyPanel v-if="showGrid" :state="state" :open="open" :back="back" :clear-missing="clearMissing" />
  <AgentFilesEditor v-else />
</template>

<script setup lang="ts">
import { computed, reactive } from "vue";
import { useRoute, useRouter } from "vue-router";
import AgentFilesEditor from "@/views/AgentFilesEditor.vue";
import AgentCopyPanel from "./AgentCopyPanel.vue";
import { getAppRoutePath } from "@/app/routes/manifest";

const route = useRoute();
const router = useRouter();
const isIsolated = location.hostname === "127.0.0.1" && document.documentElement.dataset.workbenchFixture === "true";
const hasCopy = isIsolated && document.documentElement.dataset.agentCopy === "on";
const showGrid = computed(() => route.query.view !== "original");
const internal = { query: "", drafts: new Map<string, { content: string; previous: string; version: string }>(), notices: new Map<string, string>() };
const picked = computed(() => typeof route.query.role === "string" && /^role-[a-f0-9]{64}$/.test(route.query.role) ? route.query.role : null);
const state = reactive({
  ...internal,
  get selected() { return picked.value; },
  get directFromOverview() { return route.query.from === "overview" && route.query.check !== "missing"; },
  get missingOnly() { return route.query.check === "missing"; },
});
function open(key: string) {
  const query = route.query.check === "missing" ? { role: key, check: "missing", ...(route.query.from === "overview" ? { from: "overview" } : {}) } : { role: key };
  void router.push({ query });
}
function clearMissing() { void router.replace({ query: {} }); }
function back() {
  if (picked.value && !state.directFromOverview) {
    void router.replace({ query: state.missingOnly ? { check: "missing", ...(route.query.from === "overview" ? { from: "overview" } : {}) } : {} });
  } else {
    void router.push({ path: getAppRoutePath("dashboard"), query: route.query.from === "overview" ? { focus: "role-alert" } : {} });
  }
}
</script>

<style scoped>
.agent-mode { display: flex; gap: 5px; flex-wrap: wrap; max-width: 820px; margin: 0 auto 12px; }
.agent-mode a { padding: 8px 12px; border-radius: 8px; color: var(--secondary-text); text-decoration: none; }
.agent-mode a[aria-current="page"] { background: var(--secondary-bg); color: var(--primary-text); border: 1px solid var(--border-color); }
.agent-mode a:focus-visible { outline: 2px solid currentColor; outline-offset: 3px; }
</style>
