import i18n from "i18next";
import type { useToast } from "@/components/ui/toast";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { WorkspaceScopePayload } from "@/lib/types";

/** Creation is a client request, not an assistant turn. Its receipt survives navigation. */
export async function createLocalTrigger(client: NanobotClient, chatId: string, content: string,
  options: { workspaceScope?: WorkspaceScopePayload | null; intent?: "create_automation" },
  notify: ReturnType<typeof useToast>,
) {
  const { t } = i18n;
  try {
    if (client.status !== "open") throw new Error(t("connection.closed"));
    const reply = await client.sendSystemCommand(chatId, content, options);
    const trigger = reply?.command_result?.command === "/trigger" ? reply.command_result.trigger : null;
    if (!trigger?.name || !trigger.command) throw new Error(reply?.text || t("message.agentActivity.commandFailed"));
    const copy = async () => {
      if (await copyTextToClipboard(trigger.command)) notify?.({ message: t("fileActions.copied"), tone: "success" });
      else notify?.({ message: t("fileActions.failed"), tone: "error", action: { label: t("common.retry"), run: () => void copy() } });
    };
    notify?.({ message: t("toast.triggerCreated", { name: trigger.name }), tone: "success",
      action: { label: t("common.copyCommand"), run: () => void copy() } });
  } catch (error) {
    notify?.({ message: error instanceof Error ? error.message : t("message.agentActivity.commandFailed"), tone: "error" });
  }
}
