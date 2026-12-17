import { beforeAll, describe, expect, it } from "vitest";

import { channelFieldInputType } from "@/channel-plugins/catalog";
import {
  channelIsRunning,
  channelSetup,
  channelStatusLabel,
} from "@/components/settings/channels/ChannelIdentity";
import { loadLocaleResources } from "@/i18n";
import type { NanobotFeatureInfo } from "@/lib/types";

function feature(overrides: Partial<NanobotFeatureInfo>): NanobotFeatureInfo {
  return {
    name: "plugin-chat",
    display_name: "Plugin Chat",
    type: "channel",
    enabled: false,
    installed: true,
    ready: false,
    status: "not_enabled",
    install_supported: true,
    requires_restart: true,
    ...overrides,
  };
}

describe("channelSetup", () => {
  beforeAll(async () => {
    await loadLocaleResources("zh-CN");
  });

  it("offers a localized inherited option without changing ordinary booleans", () => {
    const setup = channelSetup(feature({ setup: { fields: [
      {
        key: "channels.plugin-chat.showCompactionNotices",
        field: "showCompactionNotices",
        kind: "bool",
        choices: [],
        required: false,
        inheritable: true,
      },
      {
        key: "channels.plugin-chat.sendProgress",
        field: "sendProgress",
        kind: "bool",
        choices: [],
        required: false,
      },
    ] } }), "zh-CN");
    expect(setup.fields?.[0]?.options).toEqual([
      { value: "", label: "默认" },
      { value: "true", label: "开启" },
      { value: "false", label: "关闭" },
    ]);
    expect(setup.fields?.[0]?.control).toBeUndefined();
    expect(setup.fields?.[1]?.options?.map((option) => option.value)).toEqual(["true", "false"]);
    expect(setup.fields?.[1]?.control).toBe("switch");
  });

  it("builds editable fields for a plugin-owned backend contract", () => {
    const setup = channelSetup(feature({
      setup: {
        fields: [
          {
            key: "channels.plugin-chat.apiToken",
            field: "apiToken",
            kind: "secret",
            choices: [],
            required: true,
          },
          {
            key: "channels.plugin-chat.region",
            field: "region",
            kind: "enum",
            choices: ["us", "eu"],
            required: false,
          },
        ],
        official_url: "https://plugin.example/setup",
      },
    }));

    expect(setup.officialUrl).toBe("https://plugin.example/setup");
    expect(setup.officialLabel).toBe("Open official setup");
    expect(setup.fields).toEqual([
      expect.objectContaining({
        key: "channels.plugin-chat.apiToken",
        label: "Api Token",
        secret: true,
        optional: false,
      }),
      expect.objectContaining({
        key: "channels.plugin-chat.region",
        options: [
          { value: "us", label: "Us" },
          { value: "eu", label: "Eu" },
        ],
      }),
    ]);
  });

  it("filters catalog-only fields that the backend does not accept", () => {
    const setup = channelSetup(feature({
      name: "discord",
      display_name: "Discord",
      webui: "webui/index.ts",
      setup: {
        fields: [{
          key: "channels.discord.token",
          field: "token",
          kind: "secret",
          choices: [],
          required: true,
        }],
      },
    }));

    expect(setup.fields?.map((field) => field.key)).toEqual(["channels.discord.token"]);
    expect(setup.manualFields).toBeUndefined();
  });

  it("uses backend defaults and choices with catalog presentation labels", () => {
    const setup = channelSetup(feature({
      name: "discord",
      display_name: "Discord",
      webui: "webui/index.ts",
      setup: {
        fields: [{
          key: "channels.discord.groupPolicy",
          field: "groupPolicy",
          kind: "enum",
          choices: ["open"],
          required: false,
          default_value: "open",
        }],
      },
    }));

    expect(setup.fields).toEqual([
      expect.objectContaining({
        key: "channels.discord.groupPolicy",
        label: "Group rules",
        defaultValue: "open",
        options: [{ value: "open", label: "All messages" }],
      }),
    ]);
  });

  it("loads setup copy from the channel-owned locale", () => {
    const setup = channelSetup(feature({
      name: "dingtalk",
      display_name: "DingTalk",
      webui: "webui/index.ts",
    }), "zh-CN");

    expect(setup.docsLabel).toBe("打开钉钉配置指南");
    expect(setup.officialLabel).toBe("打开钉钉开发者后台");
    expect(setup.fields).toContainEqual(expect.objectContaining({
      key: "channels.dingtalk.allowFrom",
      label: "允许用户",
    }));
  });

  it("loads custom setup section labels from the channel-owned locale", () => {
    const setup = channelSetup(feature({
      name: "email",
      display_name: "Email",
      webui: "webui/index.ts",
    }));

    expect(setup.sectionLabels).toEqual({
      receiving: "Receiving mail",
      sending: "Sending mail",
    });
  });

  it("avoids false email/url input types on list and mailbox fields and preserves custom boolean radios", () => {
    expect(channelFieldInputType("postActionMoveMailbox", "string")).toBeUndefined();
    expect(channelFieldInputType("trustedServiceUrlHosts", "list")).toBeUndefined();
    expect(channelFieldInputType("fromAddress", "string")).toBe("email");
    expect(channelFieldInputType("baseUrl", "string")).toBe("url");
    expect(channelFieldInputType("streamingInterval", "float")).toBe("number");

    const emailSetup = channelSetup(feature({
      name: "email",
      display_name: "Email",
      webui: "webui/index.ts",
      setup: {
        fields: [
          { key: "channels.email.consentGranted", field: "consentGranted", kind: "bool", choices: [], required: true },
          { key: "channels.email.verifyDkim", field: "verifyDkim", kind: "bool", choices: [], required: false },
        ],
      },
    }));
    expect(emailSetup.fields?.[0]?.control).toBeUndefined();
    expect(emailSetup.fields?.[1]?.control).toBe("switch");

    const zhPlugin = channelSetup(feature({
      setup: { fields: [], official_url: "https://plugin.example/setup" },
    }), "zh-CN");
    expect(zhPlugin.officialLabel).toBe("打开官方配置");
  });
});

describe("channel runtime state", () => {
  const tx = (_key: string, fallback: string) => fallback;

  it("only reports a channel on when the runtime is explicitly running", () => {
    const running = feature({ enabled: true, runtime_status: "running" });
    const unknown = feature({ enabled: true });

    expect(channelIsRunning(running)).toBe(true);
    expect(channelStatusLabel(running, tx)).toBe("On");
    expect(channelIsRunning(unknown)).toBe(false);
    expect(channelStatusLabel(unknown, tx)).toBe("Not running");
  });
});
