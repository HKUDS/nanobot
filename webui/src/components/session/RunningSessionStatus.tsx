import { useTranslation } from "react-i18next";

import {
  AppsIcon, AutomationsIcon, Clock, CommandPromptIcon, Cpu, DelegationIcon, EditIcon, FileText, FolderOpen, FolderSearch,
  Globe2, GoalIcon, ImageGenerationIcon, ImageIcon, McpIcon, MemoryIcon, MessageSquare, PythonIcon,
  Search, ToolRunIcon, TriggerIcon, WebSearchIcon, type IconComponent,
} from "@/icons";
import type { ToolProgressEvent } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useRunningTool } from "@/providers/ClientProvider";
import { humanToolName } from "@/components/thread/activity/generic-tool-model";
import {
  CLI_RUN_TOOL_NAMES, SHELL_TOOL_NAMES, parseArgs, recordOf, splitMcpToolName, toolEventArguments, toolEventName,
  type McpServer,
} from "@/components/thread/activity/tool-event-utils";
import { HoverHint } from "@/components/ui/hover-hint";
import { LoadingRing } from "@/components/ui/loading-ring";

const PYTHON_COMMAND_RE = /^(?:uv\s+run\s+)?(?:(?:"[^"]*[/\\]|'[^']*[/\\]|\S*[/\\])|["'])?(?:python(?:\d+(?:\.\d+)?)?|py)(?:\.exe)?["']?(?:\s|$)/i;
const EMPTY_MCP_PRESETS = new Map<string, McpServer>();

const icons = new Map<string, IconComponent>([
  ["python", PythonIcon], ["code_interpreter", PythonIcon], ["list_exec_sessions", CommandPromptIcon],
  ["read_file", FileText], ["list_dir", FolderOpen],
  ["write_file", EditIcon], ["edit_file", EditIcon], ["apply_patch", EditIcon],
  ["glob", FolderSearch], ["find_files", FolderSearch], ["rg", Search], ["grep", Search],
  ["web_search", WebSearchIcon], ["x_search", WebSearchIcon], ["web_fetch", Globe2],
  ["generate_image", ImageGenerationIcon], ["screenshot", ImageIcon], ["capture_screenshot", ImageIcon],
  ["memory_search", MemoryIcon], ["search_memory", MemoryIcon], ["tool_search", Search],
  ["spawn", DelegationIcon], ["subagent", DelegationIcon], ["message", MessageSquare],
  ["search_sessions", Search], ["read_session", MessageSquare], ["send_session_message", MessageSquare],
  ["clock", Clock], ["cron", AutomationsIcon], ["local_trigger", TriggerIcon],
  ["create_goal", GoalIcon], ["update_goal", GoalIcon], ["learn_about_runtime", Cpu],
]);

function describeTool(tool: ToolProgressEvent) {
  let name = toolEventName(tool).trim();
  let args = toolEventArguments(tool);
  if (name === "call_tool" && typeof args.name === "string" && args.name.trim()) {
    name = args.name.trim();
    args = recordOf(typeof args.arguments === "string" ? parseArgs(args.arguments, () => ({})) : args.arguments);
  }
  if (SHELL_TOOL_NAMES.has(name) || name === "exec_session") {
    const command = args.command ?? args.cmd;
    const executable = Array.isArray(command) ? command[0] : command;
    if (typeof executable === "string" && PYTHON_COMMAND_RE.test(executable.trim())) {
      return { name: "Python", Icon: PythonIcon };
    }
    return { name: humanToolName(name) || name, Icon: CommandPromptIcon };
  }
  if (CLI_RUN_TOOL_NAMES.has(name)) {
    return { name: humanToolName(name) || name, Icon: AppsIcon };
  }
  if (name.startsWith("mcp_")) {
    if (name.indexOf("_", 4) > 4) {
      const { displayName, toolShortName } = splitMcpToolName(name, EMPTY_MCP_PRESETS);
      const shortLabel = humanToolName(toolShortName);
      return { name: shortLabel ? `${displayName}: ${shortLabel}` : displayName, Icon: McpIcon };
    }
    return { name: humanToolName(name) || name, Icon: McpIcon };
  }
  const Icon = icons.get(name) ?? ToolRunIcon;
  return { name: humanToolName(name) || name, Icon };
}

export function RunningSessionStatus({ chatIds, label, size = "md", className, side = "top" }: {
  chatIds: readonly string[];
  label: string;
  size?: "sm" | "md";
  className?: string;
  side?: "top" | "left";
}) {
  const { t } = useTranslation();
  const tool = useRunningTool(chatIds);
  const { name, Icon } = tool ? describeTool(tool) : {};
  const hint = name ? t("message.agentActivity.runningTool", { name }) : label;
  const small = size === "sm";
  return (
    <HoverHint content={hint} side={side}>
      <span role="img" aria-label={hint} className={cn("relative inline-flex size-4 shrink-0 items-center justify-center text-foreground/70", className)}>
        <LoadingRing className={small ? "size-[18px] shrink-0" : "size-5 shrink-0"} />
        {Icon && <Icon aria-hidden className="absolute text-foreground/90" size={small ? 10 : 11} />}
      </span>
    </HoverHint>
  );
}
