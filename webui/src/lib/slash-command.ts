import type { SlashCommand } from "@/lib/types";

type ResolvedSlashCommandLifecycle =
  | "side_channel"
  | "finalize_active_turn"
  | "stop_active_turn"
  | "agent_turn";

function commandParts(content: string) {
  const [head, argument] = content.trim().split(/\s+/, 2);
  return { name: head.replace(/@[A-Za-z0-9_]+$/, "").toLowerCase(), hasArgs: Boolean(argument) };
}

export function isStopCommand(content: string): boolean {
  return commandParts(content).name === "/stop";
}

export function isRegisteredSlashCommand(content: string, slashCommands: SlashCommand[]): boolean {
  // Argument validation belongs to the gateway. Even invalid commands must not
  // wait behind the active response; paths and unknown names are ordinary text.
  const { name } = commandParts(content);
  return slashCommands.some((item) => item.command === name);
}

export function matchingSlashCommand(
  content: string,
  slashCommands: SlashCommand[],
): SlashCommand | null {
  const { name, hasArgs } = commandParts(content);
  const command = slashCommands.find((item) => item.command === name);
  if (!command || (hasArgs && !command.acceptsArgs)) return null;
  return command;
}

export function slashCommandLifecycle(
  content: string,
  slashCommands: SlashCommand[],
): ResolvedSlashCommandLifecycle | null {
  const command = matchingSlashCommand(content, slashCommands);
  if (!command) return null;
  if (command.lifecycle === "agent_turn_with_args") {
    return commandParts(content).hasArgs
      ? "agent_turn"
      : "side_channel";
  }
  return command.lifecycle;
}

export function isSideChannelLifecycle(
  lifecycle: ResolvedSlashCommandLifecycle | null,
): boolean {
  return (
    lifecycle === "side_channel"
    || lifecycle === "finalize_active_turn"
    || lifecycle === "stop_active_turn"
  );
}

export function isNamedLocalTriggerCommand(
  content: string,
  slashCommands: SlashCommand[],
): boolean {
  const { name, hasArgs } = commandParts(content);
  return name === "/trigger" && hasArgs
    && (!slashCommands.length || slashCommands.some((command) => command.command === name));
}
