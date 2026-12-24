import type { PluginInfo } from "@/types/api.plugin";

const runtimeLabels = {
  "loaded-synthetic": "清单已加载",
  "load-failed": "加载失败",
  blocked: "阻止加载",
  disabled: "未尝试加载",
  uncollected: "未采集",
} as const;

export type PluginRuntime = keyof typeof runtimeLabels;
export type ReadState = "reading" | "ready" | "forbidden" | "error" | "uncollected";

export interface SyntheticPluginEvidence {
  source: "synthetic-fixture";
  discovered: boolean;
  configuredEnabled: boolean;
  runtime: PluginRuntime;
}

export function syntheticEvidence(plugin: PluginInfo): SyntheticPluginEvidence | undefined {
  const item = (plugin as PluginInfo & { workbenchEvidence?: SyntheticPluginEvidence }).workbenchEvidence;
  if (item?.source === "synthetic-fixture"
    && typeof item.discovered === "boolean"
    && typeof item.configuredEnabled === "boolean"
    && Object.prototype.hasOwnProperty.call(runtimeLabels, item.runtime)) return item;
  return undefined;
}

export function observedRuntime(plugin: PluginInfo): PluginRuntime {
  return syntheticEvidence(plugin)?.runtime ?? "uncollected";
}

export function runtimeLabel(plugin: PluginInfo): string {
  return runtimeLabels[observedRuntime(plugin)];
}

export function needsPluginAttention(plugin: PluginInfo): boolean {
  const result = observedRuntime(plugin);
  return result === "load-failed" || result === "blocked";
}
