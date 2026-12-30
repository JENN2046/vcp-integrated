import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type * as UtilsModule from "@/utils";

type EnvEntry = {
  key: string | null;
  value: string;
  isCommentOrEmpty: boolean;
  isMultilineQuoted: boolean;
};

const { mockGetPlugins, mockSavePluginConfig, mockParseEnvToList, mockShowMessage } =
  vi.hoisted(() => ({
    mockGetPlugins: vi.fn(async () => []),
    mockSavePluginConfig: vi.fn<() => Promise<{state:string} | undefined>>(),
    mockParseEnvToList: vi.fn<(content: string) => EnvEntry[]>(),
    mockShowMessage: vi.fn<(message: string, type: string) => void>(),
  }));

vi.mock("@/api", () => ({
  pluginApi: {
    getPlugins: (...args: unknown[]) => mockGetPlugins(...args),
    savePluginConfig: (...args: unknown[]) => mockSavePluginConfig(...args),
    saveInvocationCommandDescription: vi.fn(async () => undefined),
    togglePlugin: vi.fn(async () => ({ success: true })),
  },
}));

vi.mock("@/utils", async () => {
  const actual = await vi.importActual<typeof UtilsModule>("@/utils");
  return {
    ...actual,
    parseEnvToList: (content: string) => mockParseEnvToList(content),
    showMessage: (...args: [string, string]) => mockShowMessage(...args),
  };
});

import { usePluginConfigStore } from "@/stores/pluginConfig";

describe("plugin config store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it("keeps distributed settings off the Core plugin write endpoint", async () => {
    const store = usePluginConfigStore();
    mockGetPlugins.mockResolvedValueOnce([{
      manifest: { name: "DesktopTool" }, enabled: true, isDistributed: true
    }]);
    mockParseEnvToList.mockReturnValue([]);
    await store.loadPluginConfig("DesktopTool");
    await store.savePluginConfig("DesktopTool");
    expect(mockSavePluginConfig).not.toHaveBeenCalled();
    expect(mockShowMessage).toHaveBeenCalledWith(expect.stringContaining("插件管理器"), "warning");
  });

  it("loads plugin config and infers entry types", async () => {
    const store = usePluginConfigStore();

    mockGetPlugins.mockResolvedValueOnce([
      {
        manifest: {
          name: "calendar",
          configSchema: {
            ENABLED: { type: "boolean", group: " Schedule " },
            RETRIES: { type: "integer", group: "Schedule" },
            TITLE: "string",
          },
          defaults: {
            TITLE: "DefaultTitle",
          },
          capabilities: {
            invocationCommands: [
              {
                commandIdentifier: "calendar.refresh",
                description: "refresh cmd",
              },
            ],
          },
        },
        enabled: true,
        configEnvContent: "ENABLED=true\nRETRIES=3\nCUSTOM_KEY=abc",
      },
    ]);

    mockParseEnvToList.mockReturnValue([
      {
        key: "ENABLED",
        value: "true",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
      {
        key: "RETRIES",
        value: "3",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
      {
        key: "CUSTOM_KEY",
        value: "abc",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
    ]);

    await store.loadPluginConfig("calendar");

    expect(store.pluginData?.manifest.name).toBe("calendar");
    expect(store.hasConfigSchema).toBe(true);
    expect(store.schemaGroups.map(({ name, entries }) => [name, entries.map(({ key, type, value }) => [key, type, value])])).toEqual([
      ["Schedule", [["ENABLED", "boolean", true], ["RETRIES", "integer", 3]]],
      ["Schema 定义的配置", [["TITLE", "string", "DefaultTitle"]]],
    ]);

    const enabledEntry = store.schemaEntries.find((entry) => entry.key === "ENABLED");
    const retriesEntry = store.schemaEntries.find((entry) => entry.key === "RETRIES");
    const customEntry = store.configEntries.find((entry) => entry.key === "CUSTOM_KEY");

    expect(enabledEntry?.type).toBe("boolean");
    expect(enabledEntry?.value).toBe(true);
    expect(retriesEntry?.type).toBe("integer");
    expect(retriesEntry?.value).toBe(3);
    expect(customEntry?.type).toBe("string");
    expect(store.commandDescriptions["calendar.refresh"]).toBe("refresh cmd");
  });

  it("saves merged schema and custom config entries", async () => {
    const store = usePluginConfigStore();

    const pluginList = [
      {
        manifest: {
          name: "calendar",
          configSchema: {
            ENABLED: "boolean",
            RETRIES: "integer",
            TITLE: "string",
          },
          defaults: {
            TITLE: "DefaultTitle",
          },
        },
        enabled: true,
        configEnvContent: '# comment\nENABLED=true\nRETRIES=2\nCUSTOM_KEY=abc',
      },
    ];

    mockGetPlugins.mockResolvedValue(pluginList);
    mockSavePluginConfig.mockResolvedValueOnce({state:"loaded"});

    mockParseEnvToList.mockReturnValue([
      {
        key: null,
        value: "# comment",
        isCommentOrEmpty: true,
        isMultilineQuoted: false,
      },
      {
        key: "ENABLED",
        value: "true",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
      {
        key: "RETRIES",
        value: "2",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
      {
        key: "CUSTOM_KEY",
        value: "abc",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
    ]);

    await store.loadPluginConfig("calendar");

    const retriesEntry = store.configEntries.find((entry) => entry.key === "RETRIES");
    const customEntry = store.configEntries.find((entry) => entry.key === "CUSTOM_KEY");

    if (!retriesEntry || !customEntry) {
      throw new Error("test setup failed: expected entries not found");
    }

    retriesEntry.value = 5;
    customEntry.value = 'overridden "quoted"\nnext';

    await store.savePluginConfig("calendar");

    expect(mockSavePluginConfig).toHaveBeenCalledTimes(1);
    const saveCall = mockSavePluginConfig.mock.calls[0] as [
      string,
      string,
      { loadingKey: string }
    ];
    expect(saveCall[0]).toBe("calendar");
    expect(saveCall[2]).toEqual({ loadingKey: "plugin-config.save" });
    expect(saveCall[1]).toContain("# comment");
    expect(saveCall[1]).toContain("ENABLED=true");
    expect(saveCall[1]).toContain("RETRIES=5");
    expect(saveCall[1]).toContain("TITLE=DefaultTitle");
    const { parseEnvToList } = await vi.importActual<typeof UtilsModule>("@/utils");
    expect(parseEnvToList(saveCall[1]).find(entry => entry.key === "CUSTOM_KEY")?.value).toBe(customEntry.value);
    expect(mockShowMessage).toHaveBeenCalledWith("配置已保存，Core 已加载该版本。", "success");
  });

  it("omits unset optional schema keys without defaults when saving so global env values are inherited", async () => {
    const store = usePluginConfigStore();

    const pluginList = [
      {
        manifest: {
          name: "GPTImageGen",
          configSchema: {
            OPENAI_API_KEY: "string",
            USE_PUBLIC_URL: "string",
            HTTP_PROXY: "string",
            DebugMode: "boolean",
          },
        },
        enabled: true,
        configEnvContent: "OPENAI_API_KEY=sk-test",
      },
    ];

    mockGetPlugins.mockResolvedValue(pluginList);
    mockSavePluginConfig.mockResolvedValueOnce(undefined);

    mockParseEnvToList.mockReturnValue([
      {
        key: "OPENAI_API_KEY",
        value: "sk-test",
        isCommentOrEmpty: false,
        isMultilineQuoted: false,
      },
    ]);

    await store.loadPluginConfig("GPTImageGen");
    await store.savePluginConfig("GPTImageGen");

    expect(mockSavePluginConfig).toHaveBeenCalledTimes(1);
    const saveCall = mockSavePluginConfig.mock.calls[0] as [
      string,
      string,
      { loadingKey: string }
    ];
    expect(saveCall[1]).toContain("OPENAI_API_KEY=sk-test");
    expect(saveCall[1]).not.toContain("USE_PUBLIC_URL=");
    expect(saveCall[1]).not.toContain("HTTP_PROXY=");
    expect(saveCall[1]).not.toContain("DebugMode=");
    expect(mockShowMessage).toHaveBeenCalledWith(expect.stringContaining("未能确认"), "warning");
  });
});
