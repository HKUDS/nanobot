import type { CommandResult, TriggerCommandResult } from "@/lib/types";

export function parseTriggerCommandResult(value: unknown): TriggerCommandResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.command !== "/trigger") return null;
  const trigger = record.trigger;
  if (!trigger || typeof trigger !== "object") return null;
  const data = trigger as Record<string, unknown>;
  if (
    typeof data.id !== "string"
    || typeof data.name !== "string"
    || typeof data.command !== "string"
    || !data.command.trim()
  ) {
    return null;
  }
  return {
    command: "/trigger",
    trigger: {
      id: data.id,
      name: data.name,
      command: data.command,
    },
  };
}

export function normalizeCommandResult(value: unknown): CommandResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.command === "/model"
    && typeof record.switched_preset === "string"
    && record.switched_preset
  ) {
    return { command: "/model", switched_preset: record.switched_preset };
  }
  return parseTriggerCommandResult(value) ?? undefined;
}
