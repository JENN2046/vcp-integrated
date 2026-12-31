import {
  requestWithUi,
  type RequestUiOptions,
} from "./requestWithUi";
import type {
  PluginInfo,
  PluginListResponse,
  PluginReadmeResponse,
} from "@/types/api.plugin";

const DEFAULT_READ_UI_OPTIONS: RequestUiOptions = { showLoader: false };

const PLUGIN_LIST_CACHE_TTL_MS = 10 * 1000;

let pluginListCache: {
  data: PluginInfo[];
  expiresAt: number;
} | null = null;

let pluginListInflight: Promise<PluginInfo[]> | null = null;

function normalizePluginList(response: PluginListResponse | PluginInfo[]): PluginInfo[] {
  if (Array.isArray(response)) {
    return response;
  }
  return response.plugins || [];
}

function invalidatePluginListCache(): void {
  pluginListCache = null;
  pluginListInflight = null;
}

type ScopeStatus = {
  savedCount: number;
  activeCount: number | null;
  matches: boolean | null;
};
type ConfigReceipt = {
  state: 'loaded' | 'pending' | 'unknown' | 'rejected';
  scope?: ScopeStatus;
};

export const pluginApi = {
  async getPlugins(
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS,
    { bypassCache = false } = {}
  ): Promise<PluginInfo[]> {
    const now = Date.now();

    if (!bypassCache && pluginListCache && pluginListCache.expiresAt > now) {
      return pluginListCache.data;
    }

    if (pluginListInflight) {
      return pluginListInflight;
    }

    pluginListInflight = requestWithUi<PluginListResponse | PluginInfo[]>(
      {
        url: "/admin_api/plugins",
      },
      uiOptions
    )
      .then((response) => {
        const data = normalizePluginList(response);
        pluginListCache = {
          data,
          expiresAt: Date.now() + PLUGIN_LIST_CACHE_TTL_MS,
        };
        return data;
      })
      .finally(() => {
        pluginListInflight = null;
      });

    return pluginListInflight;
  },

  // The navigation list may have an earlier GET in flight. Never use it for
  // a reopened editor after a write, or populate either cache with this read.
  async readConfigSnapshot(): Promise<PluginInfo[]> {
    return normalizePluginList(await requestWithUi<PluginListResponse | PluginInfo[]>(
      { url: "/admin_api/plugins", query: { settled: 1 }, retry: { maxRetries: 0 } },
      { showLoader: false, suppressErrorMessage: true }
    ));
  },

  async getPluginReadme(
    pluginName: string,
    uiOptions: RequestUiOptions = DEFAULT_READ_UI_OPTIONS
  ): Promise<PluginReadmeResponse> {
    return requestWithUi<PluginReadmeResponse>(
      {
        url: `/admin_api/plugins/${encodeURIComponent(pluginName)}/readme`,
      },
      uiOptions
    );
  },

  async savePluginConfig(
    pluginName: string,
    content: string,
    uiOptions: RequestUiOptions = {}
  ): Promise<ConfigReceipt> {
    const url = `/admin_api/plugins/${encodeURIComponent(pluginName)}`;
    const configRevision = crypto.randomUUID();
    try {
      await requestWithUi(
        { url: url + "/config", method: "POST", body: { content, configRevision }, retry: {maxRetries: 0} },
        { ...uiOptions, suppressErrorMessage: true }
      );
    } catch (error) {
      const refusal = error as {status?: number; details?: {code?: string; configRevision?: string}};
      if (refusal?.status === 400 && refusal.details?.code === 'PLUGIN_CONFIG_NOT_ACCEPTED' &&
          refusal.details.configRevision === configRevision) return {state: 'rejected'};
    } finally {
      invalidatePluginListCache();
    }
    try {
      const current = await requestWithUi<{savedRevision?: string; loadedRevision?: string; scope?: ScopeStatus}>(
        { url: url + "/config-status", retry: {maxRetries: 0} },
        { showLoader: false, suppressErrorMessage: true }
      );
      if (current.savedRevision === configRevision) {
        const loaded = current.loadedRevision === configRevision &&
          (!current.scope || current.scope.matches === true);
        return {state: loaded ? 'loaded' : 'pending', scope: current.scope};
      }
    } catch {
      // The original request may have committed. Never issue a second POST.
    }
    return {state: 'unknown'};
  },

  async togglePlugin(
    pluginName: string,
    enable: boolean,
    uiOptions: RequestUiOptions = {}
  ): Promise<{ success: boolean; message?: string }> {
    try {
      return await requestWithUi(
        {
          url: `/admin_api/plugins/${encodeURIComponent(pluginName)}/toggle`,
          method: "POST",
          body: { enable },
        },
        uiOptions
      );
    } finally {
      invalidatePluginListCache();
    }
  },

  async saveInvocationCommandExample(
    pluginName: string,
    commandIdentifier: string,
    example: string | null,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    try {
      await requestWithUi(
        {
          url: `/admin_api/plugins/${encodeURIComponent(pluginName)}/commands/${encodeURIComponent(commandIdentifier)}/metadata`,
          method: "POST",
          body: { example },
        },
        uiOptions
      );
    } finally {
      invalidatePluginListCache();
    }
  },

  async saveInvocationCommandDescription(
    pluginName: string,
    commandIdentifier: string,
    description: string,
    uiOptions: RequestUiOptions = {}
  ): Promise<void> {
    await requestWithUi(
      {
        url: `/admin_api/plugins/${encodeURIComponent(pluginName)}/commands/${encodeURIComponent(commandIdentifier)}/description`,
        method: "POST",
        body: { description },
      },
      uiOptions
    );
  },
};

