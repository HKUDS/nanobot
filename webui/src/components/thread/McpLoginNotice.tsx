import { useEffect } from "react";
import { useTranslation } from "react-i18next";

import { resolveMcpCall, splitMcpToolName } from "@/components/thread/activity/tool-event-utils";
import { useToast } from "@/components/ui/toast";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { ToolsCatalog } from "@/lib/tools-catalog-cache";

/** Only a live mention or failed tool call can prompt; loading history never does. */
export function McpLoginNotice({ client, chatId, catalog, onLogin }: {
  client: NanobotClient; chatId: string; catalog: ToolsCatalog; onLogin: (name: string) => void;
}) {
  const notify = useToast();
  const { t } = useTranslation();
  useEffect(() => {
    if (!notify) return;
    let active = true;
    const off = client.onChat(chatId, event => {
      const mentions = event.event === "user_message" ? event.mcp_presets ?? [] : [];
      const failed = event.event === "message" ? event.tool_events?.flatMap(tool => {
        const call = tool.phase === "error" && tool.error_code === "mcp_authorization_required"
          && resolveMcpCall(tool.name ?? "", tool.arguments);
        return call ? [call.toolName] : [];
      }) ?? [] : [];
      if (!mentions.length && !failed.length) return;
      void catalog.loadMcpPresets().then(() => {
        if (!active) return;
        const presets = new Map(catalog.getSnapshot().mcpPresets?.presets.map(p => [p.name, p]));
        const names = new Set(mentions.map(mention => mention.name));
        for (const name of failed) names.add(splitMcpToolName(name, presets).serverName);
        for (const name of names) {
          const preset = presets.get(name);
          if (preset?.auth !== "oauth" || preset.runtime_status !== "authorization_required") continue;
          notify({ tone: "error", dedupeKey: `mcp:reauth:${name}`,
            message: t("settings.mcp.signInAgainFor", { name: preset.display_name }),
            action: { label: t("settings.mcp.signInAgain"), run: () => onLogin(name) } });
        }
      }).catch(() => { /* A failed catalog read cannot confirm that credentials were rejected. */ });
    });
    return () => { active = false; off(); };
  }, [catalog, chatId, client, notify, onLogin, t]);
  return null;
}
