<template>
  <section class="brief" aria-labelledby="workbench-heading">
    <div class="brief-main">
      <header>
        <h2 id="workbench-heading">后台概览</h2>
        <p class="intro"><span class="material-symbols-outlined" aria-hidden="true">lock</span>{{ isFixture ? (hasCopy ? '角色来自本地副本，其余为合成样例。' : '当前是隔离合成样例，不是日用数据。') : '先核对有证据的异常，再做变更。' }}</p>
      </header>

      <section class="role-glance" aria-labelledby="primary-review-heading">
        <p class="section-name"><span class="material-symbols-outlined" aria-hidden="true">group</span>角色文件</p>
        <div class="signal-copy" aria-live="polite" :data-status="rolePhase">
          <h3 id="primary-review-heading">{{ roleHeadline }}</h3>
          <p>{{ roleDetail }}</p>
          <p v-if="rolePhase === 'ready' && roles.length" class="quiet role-count">{{ roles.length }} 个角色 · {{ roles.length - missing.length }} 个在清单中找到关联文件</p>
        </div>
        <div class="role-actions">
          <RouterLink v-if="missing.length" id="overview-role-alert" class="primary-action" :to="attentionTarget">
            {{ exactRole ? '核对「' + exactRole.name + '」' : '查看待核对角色' }} <span aria-hidden="true">›</span>
          </RouterLink>
          <button v-else-if="rolePhase !== 'ready' && rolePhase !== 'reading'" id="overview-role-alert" class="primary-action" type="button" @click="readRoles">重新核对</button>
          <RouterLink id="overview-role-list" :class="missing.length || rolePhase !== 'ready' ? 'quiet-action' : 'primary-action'" :to="agentPath">
            查看全部角色 <span v-if="!missing.length && rolePhase === 'ready'" aria-hidden="true">›</span>
          </RouterLink>
        </div>
      </section>

      <dl class="telemetry" aria-label="资源与进程采集">
        <div><dt>资源监控</dt><dd>{{ resourceText }}</dd></div>
        <div><dt>进程清单</dt><dd>{{ processText }}</dd></div>
      </dl>
    </div>
    <nav class="brief-destinations" aria-label="常用管理入口">
      <h3>常用入口</h3>
      <RouterLink id="overview-plugin-link" :to="pluginTarget">
        <span class="entry-icon material-symbols-outlined" aria-hidden="true">extension</span>
        <span><b>插件中心</b><small aria-live="polite">{{ pluginText }}</small></span>
        <span class="link-chevron" aria-hidden="true">›</span>
      </RouterLink>
      <RouterLink v-for="item in destinations" :key="item.id" :to="getAppRoutePath(item.id)" :data-destination="item.id">
        <span class="entry-icon material-symbols-outlined" aria-hidden="true">{{ item.icon }}</span>
        <span><b>{{ item.name }}</b><small>{{ item.description }}</small></span>
        <span class="link-chevron" aria-hidden="true">›</span>
      </RouterLink>
      <a href="#original-runtime-cards" class="runtime-shortcut" @click.prevent="openCards">
        <span class="entry-icon material-symbols-outlined" aria-hidden="true">dashboard</span>
        <span><b>运行卡片</b><small>查看原有资源、进程和其他自选卡片</small></span>
        <span class="link-chevron" aria-hidden="true">›</span>
      </a>
    </nav>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { getAppRoutePath, type AppRouteId } from "@/app/routes/manifest";
import { useAppStore } from "@/stores/app";
import { isHttpError } from "@/platform/http/errors";
import { needsPluginAttention, observedRuntime, type ReadState } from "./evidence";
import { readRoleInventory, classifyRoleRead, type RoleAssociation } from "./roleInventory";

const props = defineProps<{
  resourcesAvailable: boolean;
  resourcesError: Error | null;
  processes: { status?: string }[] | null;
  processError: Error | null;
}>();
function failureText(error: Error) {
  if (!isHttpError(error)) return "读取失败";
  if (error.status === 403 || error.status === 401) return "没有读取权限";
  if (error.code === "FIXTURE_UNCOLLECTED" || error.status === 501) return "未采集";
  return "读取失败";
}
const isFixture = document.documentElement.dataset.workbenchFixture === "true";
const hasCopy = isFixture && document.documentElement.dataset.agentCopy === "on";
const agentPath = getAppRoutePath("agent-files-editor");
const route = useRoute();
const roles = ref<RoleAssociation[]>([]);
const rolePhase = ref<ReadState>("reading");
const missing = computed(() => rolePhase.value === "ready" ? roles.value.filter(role => !role.found) : []);
const exactRole = computed(() => missing.value.length === 1 && roles.value.filter(role => role.key === missing.value[0].key).length === 1 ? missing.value[0] : undefined);
const attentionTarget = computed(() => ({ path: agentPath, query: exactRole.value ? { role: exactRole.value.key, from: "overview" } : { check: "missing", from: "overview" } }));
const roleHeadline = computed(() => {
  if (rolePhase.value === "reading") return "正在核对角色文件";
  if (rolePhase.value === "forbidden") return "没有权限核对角色文件";
  if (rolePhase.value === "uncollected") return "角色文件状态未采集";
  if (rolePhase.value === "error") return "暂时无法核对角色文件";
  if (missing.value.length) return `${missing.value.length} 个角色需要核对`;
  return roles.value.length ? "已映射角色均找到关联文件" : "暂无角色映射";
});
const roleDetail = computed(() => {
  if (rolePhase.value === "reading") return "只读取映射和文件清单，不读取正文。";
  if (rolePhase.value !== "ready") return "没有完整的映射和清单，不判定角色文件丢失。";
  if (exactRole.value) return `在文件清单中找不到「${exactRole.value.name}」关联的文件。`;
  if (missing.value.length) return "部分映射未在文件清单中找到对应文件。";
  return roles.value.length ? "只核对了清单，不代表正文可读或角色已运行。" : "这次读到空映射，没有关联文件可核对。";
});
let active: AbortController | undefined;
async function readRoles() {
  active?.abort();
  const controller = new AbortController();
  active = controller;
  rolePhase.value = "reading";
  try {
    const result = await readRoleInventory(controller.signal);
    if (controller.signal.aborted) return;
    roles.value = result;
    rolePhase.value = "ready";
  } catch (error) {
    if (!controller.signal.aborted) rolePhase.value = classifyRoleRead(error);
  }
  if (!controller.signal.aborted && route.query.focus === "role-alert") {
    await nextTick();
    (document.getElementById("overview-role-alert") || document.getElementById("overview-role-list"))?.focus({ preventScroll: true });
  }
}
function openCards() {
  const cards = document.getElementById("original-runtime-cards");
  cards?.focus({ preventScroll: true });
  cards?.scrollIntoView({ block: "start" });
}
const resourceText = computed(() => props.resourcesError ? failureText(props.resourcesError) : props.resourcesAvailable ? (isFixture ? "已取得合成样本" : "已取得监控读数") : "未采集");
const processText = computed(() => {
  if (props.processError) return failureText(props.processError);
  if (!props.processes) return "未采集";
  if (!props.processes.length) return "接口返回空清单";
  const errors = props.processes.filter((item) => item.status === "errored").length;
  return errors ? `${errors} 项报告错误${isFixture ? "（合成）" : ""} · ${props.processes.length} 项` : `已取得 ${props.processes.length} 项`;
});
const store = useAppStore();
const pluginState = ref<ReadState>("reading");
const pluginCases = computed(() => pluginState.value === "ready" ? store.plugins.filter(needsPluginAttention).length : 0);
const pluginTarget = computed(() => ({ path: getAppRoutePath("plugins"), query: pluginCases.value ? { check: "attention" } : {} }));
const pluginText = computed(() => {
  if (pluginState.value === "reading") return "正在读取插件清单";
  if (pluginState.value === "forbidden") return "清单不可读：没有权限";
  if (pluginState.value !== "ready") return "清单读取失败";
  if (pluginCases.value) return `${pluginCases.value} 项待核对${isFixture ? "（合成证据）" : ""}，点此进入已筛选清单`;
  if (!store.plugins.length) return "接口返回空清单，不代表已确认运行正常";
  const hasEvidence = store.plugins.some(plugin => observedRuntime(plugin) !== "uncollected");
  return hasEvidence ? "区分发现、配置启用与独立运行证据" : "清单可读，独立运行证据未采集";
});
const destinations: Array<{ id: AppRouteId; name: string; icon: string; description: string }> = [
  { id: "semantic-model-router-editor", name: "模型路由", icon: "route", description: "区分路由配置、目录与实际回报" },
  { id: "base-config", name: "全局配置", icon: "tune", description: "查看配置来源、字段和保存状态" },
];
async function readPlugins() {
  try {
    await store.refreshPlugins();
    pluginState.value = "ready";
  } catch (error) {
    pluginState.value = classifyRoleRead(error);
  }
}
onMounted(() => { void readRoles(); void readPlugins(); });
onBeforeUnmount(() => active?.abort());
</script>

<style scoped>
.brief {
  display: grid; grid-template-columns: minmax(0,1.6fr) minmax(235px,.92fr);
  align-items: start; gap: clamp(20px,4vw,52px);
  max-width: 1100px; margin: 0 auto 27px;
}
.brief-main {
  min-width: 0; background: var(--secondary-bg); color: var(--primary-text);
  border: 1px solid var(--border-color); border-radius: 28px;
  padding: clamp(23px,3.2vw,38px);
}
html[data-theme="light"] .brief-main {
  background: linear-gradient(146deg, #f3f7fd, #fff 53%);
  border-color: #dde3ed;
}
h2 { font-size: clamp(2.15rem,5.05vw,3.25rem); line-height: 1.10; margin: 0 0 6px; letter-spacing: -.065em; font-weight: 720; }
.intro { display: flex; align-items: baseline; gap: 6px; }
.intro .material-symbols-outlined, .section-name .material-symbols-outlined { font-size: 17px; align-self: center; flex: none; }
.intro, .signal-copy p, .quiet, .telemetry { color: var(--secondary-text); }
.intro, .signal-copy p { margin: 0; line-height: 1.6; }
.role-glance { margin-top: 27px; padding-top: 22px; border-top: 1px solid var(--border-color); }
.section-name { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; font-size: .92rem; font-weight: 680; }
.section-name .material-symbols-outlined { color: var(--button-bg); }
.signal-copy h3 { margin: 0 0 4px; line-height: 1.25; font-weight: 725; font-size: clamp(1.15rem,2.15vw,1.68rem); overflow-wrap: anywhere; }
.signal-copy[data-status="ready"]:has(.role-count) h3 { color: var(--primary-text); }
.signal-copy[data-status="error"] h3, .signal-copy[data-status="forbidden"] h3,
.role-glance:has(#overview-role-alert.primary-action[href]) h3 { color: #96500d !important; }
html[data-theme="dark"] .signal-copy[data-status="error"] h3, html[data-theme="dark"] .signal-copy[data-status="forbidden"] h3,
html[data-theme="dark"] .role-glance:has(#overview-role-alert.primary-action[href]) h3 { color: #efc080 !important; }
.signal-copy p { overflow-wrap: anywhere; }
.signal-copy .role-count { margin-top: 6px; font-size: .81rem; }
.role-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 13px; margin-top: 17px; }
.primary-action, .quiet-action { min-height: 42px; border-radius: 22px; padding: 8px 14px; display: inline-flex; gap: 8px; align-items: center; text-decoration: none; font: inherit; font-weight: 640; cursor: pointer; }
.primary-action { color: white; background: #0069cf; border: 1px solid #0069cf; }
.primary-action:hover { background: #0056ad; }
.quiet-action { border: 1px solid transparent; color: #075bb2; background: transparent; }
html[data-theme="dark"] .quiet-action { color: #83c6ff; }
.quiet-action:hover, .brief-destinations a:hover { background: color-mix(in srgb,var(--primary-text) 6%,transparent); }
.primary-action:focus-visible, .quiet-action:focus-visible, .brief-destinations a:focus-visible { outline: 2px solid var(--button-bg); outline-offset: 4px; }
.telemetry { display: flex; flex-wrap: wrap; gap: 7px 18px; margin: 18px 0 0; padding-top: 10px; border-top: 1px solid var(--border-color); font-size: .81rem; line-height: 1.5; }
.telemetry div { display: flex; gap: 5px; min-width: 0; }
.telemetry dd { margin: 0; }
.brief-destinations { min-width: 0; padding: 3px 0 0 23px; margin-top: 16px; border-left: 1px solid var(--border-color); }
.brief-destinations h3 { margin: 0 0 8px; color: var(--primary-text); font-size: 1.06rem; font-weight: 700; }
.brief-destinations a { display: grid; grid-template-columns: 36px minmax(0,1fr) auto; align-items: center; column-gap: 10px; padding: 13px 5px; border-bottom: 1px solid var(--border-color); text-decoration: none; color: var(--primary-text); }
.brief-destinations a:last-child { border-bottom: 0; }
.entry-icon { display: grid; place-items: center; height: 36px; border-radius: 11px; background: color-mix(in srgb,var(--button-bg) 12%,transparent); color: color-mix(in srgb,var(--button-bg) 74%,var(--primary-text)); font-size: 19px; }
.brief-destinations b, .brief-destinations small { display: block; line-height: 1.45; overflow-wrap: anywhere; }
.brief-destinations small, .link-chevron { color: var(--secondary-text); }
.brief-destinations small { margin-top: 3px; }
.link-chevron { font-size: 1.42rem; }
@media (max-width: 820px) {
  .brief { grid-template-columns: minmax(0,1fr); gap: 16px; }
  .brief-destinations { margin-top: 0; padding: 8px 11px 0; border-left: none; }
}
@media (max-width: 520px) {
  .brief-main { padding: 23px 20px 19px; border-radius: 21px; }
  .role-glance { margin-top: 21px; padding-top: 17px; }
  .role-actions { margin-top: 12px; gap: 3px 8px; }
  .primary-action, .quiet-action { min-height: 44px; }
}
</style>
