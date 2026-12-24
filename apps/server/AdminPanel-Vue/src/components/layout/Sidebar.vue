<template>
  <aside class="sidebar" aria-label="管理模块启动台"
    :class="{ 'mobile-active': isMobileMenuOpen, collapsed: isSidebarCollapsed, hovering: isHoveringSidebar }">
    <div v-if="!isExpandedState" class="rail">
      <button type="button" aria-label="展开启动台" title="启动台" @click="emit('expand')">
        <span class="material-symbols-outlined" aria-hidden="true">apps</span>
      </button>
      <button v-for="item in favorites" :key="item.target" type="button" :title="item.label" :aria-label="item.label"
        :aria-current="isActiveRoute(item.target) ? 'page' : undefined" @click="navigateTo(item.target)">
        <span class="material-symbols-outlined" aria-hidden="true">{{ item.icon }}</span>
      </button>
    </div>
    <section v-else class="launchpad">
      <header><h2>启动台</h2>
        <button type="button" aria-label="收起启动台" title="收起启动台" @click="emit('collapse')">
          <span class="material-symbols-outlined" aria-hidden="true">dock_to_right</span>
        </button>
      </header>
      <div class="categories" role="group" aria-label="筛选管理模块">
        <button v-for="name in groups" :key="name" type="button" :aria-pressed="category===name"
          @click="choose(name)">{{ name }}</button>
      </div>
      <TopBarSearch :model-value="sidebarSearchQuery" @update:model-value="emit('update:sidebarSearchQuery',$event)"
        @open-command-palette="emit('openCommandPalette')" />
      <div ref="scroller" class="scroll">
        <nav class="tiles" aria-label="管理模块">
          <button v-for="(item,index) in tiles" :key="item.target" type="button" class="tile"
            :data-target="item.target" :data-tint="color(item,index)" :title="item.label"
            :aria-current="isActiveRoute(item.target,item.pluginName) ? 'page' : undefined"
            @click="navigateTo(item.target,item.pluginName)">
            <span class="app-icon" aria-hidden="true">
              <svg v-if="item.target && shortcuts.has(item.target)" viewBox="0 0 38 38" fill="none"
                stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
            <g v-if="item.target === 'dashboard'"><rect x="5" y="6" width="13" height="27" rx="3" fill="currentColor" opacity=".22" stroke="none"/><rect x="22" y="6" width="11" height="11" rx="3"/><rect x="22" y="21" width="11" height="12" rx="3"/><path d="M9 24l3-6 3 2"/></g>
            <g v-if="item.target === 'base-config'"><path d="M7 10h24M7 19h24M7 28h24"/><circle cx="13" cy="10" r="3" fill="#f3f5fa"/><circle cx="23" cy="19" r="3" fill="#f3f5fa"/><circle cx="16" cy="28" r="3" fill="#f3f5fa"/></g>
            <g v-if="item.target === 'agent-files-editor'"><path d="M9 29c0-6 4-10 10-10s10 4 10 10" fill="currentColor" opacity=".18" stroke="none"/><circle cx="17" cy="13" r="5"/><path d="M6 29a11 11 0 0 1 22 0M29 7v9m-4.5-4.5h9"/></g>
            <g v-if="item.target === 'semantic-model-router-editor'"><path d="m19 5 13 7v14l-13 7-13-7V12z" fill="currentColor" opacity=".15" stroke="none"/><path d="m19 5 13 7v14l-13 7-13-7V12zM6 12l13 7 13-7M19 19v14M12.5 8.5l13 7"/></g>
            <g v-if="item.target === 'plugins'"><path d="M8 8h8a4 4 0 1 1 8 0h7v8a4 4 0 1 0 0 8v7H8v-8a4 4 0 1 0 0-8z" fill="currentColor" fill-opacity=".19"/></g>
            <g v-if="item.target === 'tool-call-records-manager'"><rect x="9" y="5" width="20" height="28" rx="4" fill="currentColor" opacity=".17" stroke="none"/><rect x="9" y="5" width="20" height="28" rx="4"/><path d="M14 13h10m-10 6h10m-10 6h6"/></g>
              </svg>
              <span v-else class="material-symbols-outlined">{{ item.pluginName ? 'extension' : item.icon || 'apps' }}</span>
            </span>
            <span>{{ item.target && shortcuts.get(item.target) || item.label }}{{ item.pluginName && !item.enabled ? '（已禁用）' : '' }}</span>
          </button>
        </nav>
        <p v-if="!tiles.length" role="status">没有匹配的入口</p>
        <SidebarRecentVisits v-if="!sidebarSearchQuery && category==='全部'" :recent-visits="recentVisits"
          :is-sidebar-collapsed="false" :is-hovering-sidebar="false" :is-recent-visits-collapsed="isRecentVisitsCollapsed"
          @toggle-recent="isRecentVisitsCollapsed=!isRecentVisitsCollapsed" @navigate-to="navigateTo"/>
      </div>
      <footer><span>{{ tiles.length }} 个入口</span><button type="button" @click="emit('openCommandPalette')">全局搜索 · Ctrl K</button></footer>
    </section>
  </aside>
</template>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { stripAppRouterBase } from "@/app/routes/base";
import { APP_ROUTE_MANIFEST } from "@/app/routes/manifest";
import { useAppStore, type NavItem } from "@/stores/app";
import { useLocalStorage } from "@/composables/useLocalStorage";
import type { RecentVisit } from "@/composables/useRecentVisits";
import type { PluginInfo } from "@/types/api.plugin";
import SidebarRecentVisits from "./sidebar/SidebarRecentVisits.vue";
import TopBarSearch from "./TopBarSearch.vue";

interface Props {
  isMobileMenuOpen: boolean;
  isSidebarCollapsed: boolean;
  isHoveringSidebar: boolean;
  isHoverEnabled: boolean;
  recentVisits: readonly RecentVisit[];
  sidebarSearchQuery: string;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: "navigateTo", target: string, pluginName?: string): void;
  (e: "collapse"): void;
  (e: "expand"): void;
  (e: "update:sidebarSearchQuery", value: string): void;
  (e: "openCommandPalette"): void;
}>();

const route = useRoute();
const appStore = useAppStore();

const navItems = computed(() => appStore.navItems);
const plugins = computed(() => appStore.plugins);
const isExpandedState = computed(
  () => !props.isSidebarCollapsed || props.isHoveringSidebar || props.isMobileMenuOpen
);
const isRecentVisitsCollapsed = useLocalStorage<boolean>(
  "sidebarRecentCollapsed",
  false
);

const filteredNavItems = computed(() => {
  const searchTerm = props.sidebarSearchQuery.toLowerCase().trim();
  if (!searchTerm) {
    return appendPinnedPluginItems(navItems.value);
  }

  const matchedCoreNav = filterCategorizedNavItems(navItems.value, searchTerm);
  const matchedPlugins = buildPluginSearchItems(searchTerm);

  if (matchedPlugins.length === 0) {
    return matchedCoreNav;
  }

  return [...matchedCoreNav, ...matchedPlugins];
});

function filterCategorizedNavItems(
  items: readonly NavItem[],
  searchTerm: string
): NavItem[] {
  const result: NavItem[] = [];
  let pendingCategory: NavItem | null = null;

  for (const item of items) {
    if (item.category) {
      pendingCategory = item;
      continue;
    }

    if (!item.label?.toLowerCase().includes(searchTerm)) {
      continue;
    }

    if (pendingCategory) {
      result.push(pendingCategory);
      pendingCategory = null;
    }

    result.push(item);
  }

  return result;
}

function matchesPlugin(plugin: PluginInfo, searchTerm: string): boolean {
  const label = appStore
    .getPluginDisplayName(plugin.manifest.name)
    .toLowerCase();
  const pluginName = plugin.manifest.name.toLowerCase();
  const description = plugin.manifest.description?.toLowerCase() || "";

  return (
    label.includes(searchTerm) ||
    pluginName.includes(searchTerm) ||
    description.includes(searchTerm)
  );
}

function buildPluginSearchItems(searchTerm: string): NavItem[] {
  const matchedPlugins = [...plugins.value]
    .filter((plugin) => matchesPlugin(plugin, searchTerm))
    .sort((a, b) => {
      const pinDelta =
        Number(appStore.isPluginPinned(b.manifest.name)) -
        Number(appStore.isPluginPinned(a.manifest.name));
      if (pinDelta !== 0) {
        return pinDelta;
      }

      return appStore
        .getPluginDisplayName(a.manifest.name)
        .localeCompare(appStore.getPluginDisplayName(b.manifest.name), "zh-CN", {
          sensitivity: "base",
        });
    })
    .slice(0, 8)
    .map<NavItem>((plugin) => ({
      target: `plugin-${plugin.manifest.name}-config`,
      label: appStore.getPluginDisplayName(plugin.manifest.name),
      icon: plugin.manifest.icon || "extension",
      pluginName: plugin.manifest.name,
      enabled: plugin.enabled,
    }));

  if (matchedPlugins.length === 0) {
    return [];
  }

  return [{ category: "插件搜索结果" }, ...matchedPlugins];
}

function buildPinnedPluginItems(): NavItem[] {
  if (appStore.pinnedPlugins.length === 0) {
    return [];
  }

  return [
    { category: "固定插件" },
    ...appStore.pinnedPlugins.map<NavItem>((plugin) => ({
      target: `plugin-${plugin.manifest.name}-config`,
      label: appStore.getPluginDisplayName(plugin.manifest.name),
      icon: plugin.manifest.icon || "extension",
      pluginName: plugin.manifest.name,
      enabled: plugin.enabled,
    })),
  ];
}

function appendPinnedPluginItems(items: readonly NavItem[]): NavItem[] {
  return [...items, ...buildPinnedPluginItems()];
}

function navigateTo(target: string | undefined, pluginName?: string) {
  if (!target) {
    return;
  }

  emit("navigateTo", target, pluginName);
}

function isActiveRoute(target: string | undefined, pluginName?: string): boolean {
  if (!target) {
    return false;
  }

  if (pluginName) {
    return (
      route.name === "PluginConfig" &&
      String(route.params.pluginName || "") === pluginName
    );
  }

  const currentPath = stripAppRouterBase(route.path);
  if (target === "dashboard") {
    return currentPath === "/" || currentPath === "/dashboard";
  }

  return currentPath === `/${target}`;
}


const shortcuts=new Map([['dashboard','概览'],['base-config','全局配置'],['agent-files-editor','Agent'],
  ['semantic-model-router-editor','模型'],['plugins','插件'],['tool-call-records-manager','调用记录']]);
const order=Array.from(shortcuts.keys());
const groups=['全部','系统','智能','工具'];
const category=ref('全部');
const scroller=ref<HTMLElement>();
const favorites=computed(()=>order.flatMap(target=>navItems.value.filter(item=>item.target===target)));
function group(item:NavItem){
  if(item.pluginName)return '工具';
  if(item.target==='semantic-model-router-editor')return '智能';
  const section=APP_ROUTE_MANIFEST.find(r=>r.id===item.target)?.navGroup;
  return section==='core'?'系统':section==='toolsPlugins'?'工具':'智能';
}
function rank(item:NavItem){
  const i=order.indexOf(item.target||'');
  return i<0?order.length:i;
}
function color(item:NavItem,index:number){return rank(item)===order.length?index%6:rank(item);}
const tiles=computed(()=>filteredNavItems.value.filter(item=>item.target &&
  (category.value==='全部'||group(item)===category.value)).sort((a,b)=>rank(a)-rank(b)));
function choose(name:string){category.value=name;}
watch(isExpandedState, open => { if (!open) category.value="全部"; });
watch([category,()=>props.sidebarSearchQuery],()=>scroller.value?.scrollTo(0,0));
defineExpose({filteredNavItems});
</script>

<style scoped>
.sidebar{width:var(--app-sidebar-width-icon,72px);height:100%;display:flex;flex-direction:column;min-width:0;box-sizing:border-box;padding:10px 6px;overflow:hidden}
.sidebar:not(.collapsed),.sidebar.hovering,.sidebar.mobile-active{width:min(484px,calc(100vw - 20px));padding:10px}
.sidebar button{font:inherit;cursor:pointer;border:0;background:transparent;color:inherit}
.sidebar button:focus-visible{outline:3px solid var(--button-bg,#225cca);outline-offset:-3px}
.rail,.launchpad{display:flex;flex-direction:column;color:var(--primary-text);border-radius:24px;border:1px solid color-mix(in srgb,var(--primary-text) 8%,transparent);background:linear-gradient(135deg,color-mix(in srgb,var(--primary-bg) 87%,#9292df),color-mix(in srgb,var(--primary-bg) 88%,#88bbde));box-shadow:0 8px 28px #22305020,inset 0 1px 1px #fff9}
.rail{padding:6px 3px;align-items:center;border-radius:18px;gap:4px;overflow:auto}
.rail button,header button{display:grid;place-items:center;min-height:40px;width:100%;border-radius:12px}
.rail button:hover,.rail button[aria-current],header button{background:#a3b8ee40}
.rail button:first-child{border-bottom:1px solid var(--border-color)}
.launchpad{height:100%;min-height:0;padding:25px 22px 12px;box-sizing:border-box;gap:14px}
header,footer{display:flex;justify-content:space-between;align-items:center;gap:8px}
header h2{font-size:32px;font-weight:720;letter-spacing:-.045em;margin:0}
header button{width:36px;min-height:32px;border-radius:9px}
.categories{display:flex;align-self:flex-start;background:#74748018;gap:2px;padding:3px;border-radius:10px}
.categories button{font-size:13px;padding:5px 13px;border-radius:7px}
.categories button[aria-pressed=true]{background:var(--primary-bg);box-shadow:0 1px 4px #262d3922}
.scroll{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin}
.tiles{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px 5px;padding:5px 1px 12px}
.tiles .tile{display:flex;align-items:center;flex-direction:column;justify-content:center;gap:10px;min-height:110px;padding:7px 2px;border-radius:17px;font-size:13px;font-weight:550;overflow-wrap:anywhere}
.tile:hover,.tile[aria-current]{background:#ffffff45}
.app-icon{display:grid;place-items:center;width:70px;height:70px;border-radius:19px;color:var(--glyph);background:radial-gradient(ellipse at 22% 10%,white,transparent 68%),linear-gradient(145deg,#f8fbff,var(--tint));box-shadow:inset 0 1px 1px white,0 5px 13px #25274917,0 1px 2px #25274915}
.tile[aria-current] .app-icon{box-shadow:0 0 0 1px #7786a1,0 0 0 3px white,0 6px 17px #2735551d}
.app-icon svg{width:33px;height:33px}
.app-icon span{font-size:32px}
.tile[data-tint="0"]{--glyph:#345ab8;--tint:#d7e1ff}
.tile[data-tint="1"]{--glyph:#4b576a;--tint:#e4e7ee}
.tile[data-tint="2"]{--glyph:#714599;--tint:#eacff7}
.tile[data-tint="3"]{--glyph:#197b73;--tint:#caece6}
.tile[data-tint="4"]{--glyph:#2b58c3;--tint:#cadcff}
.tile[data-tint="5"]{--glyph:#9b5125;--tint:#ffe6cf}
footer{border-top:1px solid var(--border-color);padding-top:10px;font-size:12px}
@media(max-width:768px){
 .sidebar{position:fixed;inset:var(--app-top-bar-height,60px) auto 0 0;height:auto;transform:translateX(-110%);z-index:999;visibility:hidden}
 .sidebar.mobile-active{transform:none;visibility:visible}
}
@media(max-width:520px){
 .launchpad{padding:16px 10px 10px;gap:10px}
 .app-icon{width:54px;height:54px;border-radius:15px}
 .categories button{padding:5px 9px}
 .tiles .tile{min-height:95px;font-size:12px}
 header h2{font-size:26px}
}
</style>
