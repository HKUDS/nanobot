import assert from "node:assert/strict";
import { resolve } from "node:path";

import postcss from "postcss";
import tailwindcss from "tailwindcss";
import loadConfig from "tailwindcss/loadConfig";
import { describe, expect, it, vi } from "vitest";

import {
  CHANNEL_METADATA,
  channelMetadataOwner,
  channelPlatformLabel as metadataPlatformLabel,
} from "@/channel-plugins/metadata";
import {
  channelPlatformLabel,
  channelUiContribution,
  channelUiOwner,
  channelUiPresentation,
  registeredChannelUiContributions,
} from "@/channel-plugins/registry";
import i18n from "@/i18n";

describe("channel UI contributions", () => {
  it("selects channel-owned UI only through the backend manifest entry", () => {
    expect(channelUiContribution("feishu", "webui/index.tsx")?.Panel).toBeDefined();
    expect(channelUiContribution("linear", "webui/index.tsx")?.Panel).toBeDefined();
    expect(channelUiContribution("weixin", "webui/index.tsx")?.ConnectFlow).toBeDefined();
    expect(channelUiContribution("feishu", undefined)).toBeUndefined();
    expect(channelUiContribution("feishu", "webui/missing.tsx")).toBeUndefined();
    expect(channelUiContribution("missing", "webui/index.tsx")).toBeUndefined();

    const registrations = registeredChannelUiContributions();
    const channels = registrations.map((entry) => entry.channel);
    expect(channels).toEqual(expect.arrayContaining(["feishu", "linear", "weixin"]));
    expect(new Set(channels).size).toBe(channels.length);
    expect(registrations.every((entry) => /^webui\/index\.tsx?$/.test(entry.webui))).toBe(true);
    expect(channelUiContribution("slack", "webui/index.ts")?.presentation.displayName).toBe("Slack");
  });

  it("keeps aliases inside the owning channel contribution", () => {
    expect(channelUiPresentation("lark")?.displayName).toBe("Lark");
    expect(channelUiPresentation("wechat")?.displayName).toBe("WeChat");
    expect(channelUiOwner("lark")).toBe("feishu");
    expect(channelUiOwner("wechat")).toBe("weixin");
  });

  it("keeps lightweight channel metadata in exact sync with eager plugin contributions", () => {
    const expectedEntries: Record<string, { owner: string; displayName: string }> = {};
    for (const { channel, contribution } of registeredChannelUiContributions()) {
      expectedEntries[channel] = {
        owner: channel,
        displayName: contribution.presentation.displayName,
      };
      for (const [alias, aliasPresentation] of Object.entries(contribution.aliases ?? {})) {
        expectedEntries[alias] = {
          owner: channel,
          displayName: aliasPresentation.displayName ?? contribution.presentation.displayName,
        };
      }
    }
    expect(CHANNEL_METADATA).toEqual(expectedEntries);
    for (const platform of Object.keys(expectedEntries)) {
      expect(channelMetadataOwner(platform)).toBe(channelUiOwner(platform));
      expect(metadataPlatformLabel(i18n.t, platform)).toBe(channelPlatformLabel(i18n.t, platform));
    }
  });

  it("includes channel-owned UI in Tailwind's production scan", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const config = loadConfig(resolve(process.cwd(), "tailwind.config.js"));
      assert(Array.isArray(config.content));
      // Keep production channel globs and exclusions without rebuilding unrelated app/test CSS.
      const content = config.content.filter((entry) => typeof entry === "string"
        && (entry.includes("../nanobot/channels/") || entry.startsWith("!")));
      const result = await postcss([tailwindcss({ ...config, content })]).process("@tailwind utilities;", { from: undefined });

      // Linear's connecting indicator uses a channel-only arbitrary color.
      let backgroundColor: string | undefined;
      result.root.walkRules(".bg-\\[\\#5E6AD2\\]", (rule) => {
        rule.walkDecls("background-color", (declaration) => {
          backgroundColor = declaration.value;
        });
      });
      expect(backgroundColor?.trim()).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
