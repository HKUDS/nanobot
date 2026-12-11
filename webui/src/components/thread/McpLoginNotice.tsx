import { useEffect } from "react";
import { useTranslation } from "react-i18next";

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
      const names = new Set(event.event === "user_message" ? event.mcp_presets?.map(p => p.name) : []);
      if (event.event === "message") {
        for (const tool of event.tool_events ?? []) {
          if (tool.phase === "error" && tool.error_code === "mcp_authorization_required" && tool.mcp_server) {
            names.add(tool.mcp_server);
          }
        }
      }
      if (!names.size) return;
      void catalog.loadMcpPresets().then(() => {
        if (!active) return;
        const presets = new Map(catalog.getSnapshot().mcpPresets?.presets.map(p => [p.name, p]));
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
