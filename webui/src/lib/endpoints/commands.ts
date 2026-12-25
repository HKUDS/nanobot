import type { SlashCommand, SlashCommandLifecycle } from "../types";
import { request } from "./transport";

const lifecycles = new Set<SlashCommandLifecycle>([
  "side_channel",
  "finalize_active_turn",
  "stop_active_turn",
  "agent_turn",
  "agent_turn_with_args",
]);

function isLifecycle(value: unknown): value is SlashCommandLifecycle {
  return typeof value === "string" && lifecycles.has(value as SlashCommandLifecycle);
}

type CommandRow = Pick<SlashCommand, "command" | "title" | "description" | "icon"> & {
  arg_hint?: string;
  lifecycle?: unknown;
  accepts_args?: unknown;
};

export async function listSlashCommands(token: string, base = ""): Promise<SlashCommand[]> {
  const { commands } = await request<{ commands: CommandRow[] }>(`${base}/api/commands`, token);
  return commands.flatMap(({ command, title, description, icon, arg_hint, lifecycle, accepts_args }) => {
    if (!isLifecycle(lifecycle)) return [];
    return [{
      command, title, description, icon,
      argHint: arg_hint ?? "",
      lifecycle,
      acceptsArgs: accepts_args === true,
    }];
  });
}
