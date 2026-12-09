import {
  AlertCircle,
  AutomationsIcon,
  ConversationIcon,
  DelegationIcon,
  FileListIcon,
  FileReadIcon,
  FileSearch,
  GoalIcon,
  ImageGenerationIcon,
  MemoryIcon,
  StopIcon,
  TaskInspectIcon,
  TaskMessageIcon,
  ToolRunIcon,
  type IconComponent,
} from "@/icons";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import {
  describeGenericToolRun,
  type GenericToolRunItem,
  type GenericToolStatus,
  type ToolFamily,
} from "@/components/thread/activity/generic-tool-model";

interface GenericToolRunModel {
  status: GenericToolStatus;
  label: string;
  detail: string;
  aside: string;
  icon: IconComponent;
  monoTarget: boolean;
}

export function GenericToolRun({ items }: { items: GenericToolRunItem[] }) {
  const { t } = useTranslation();
  const model = useMemo(() => buildModel(items, t), [items, t]);

  return (
    <ActivityStep
      icon={model.status === "error" ? AlertCircle : model.icon}
      active={model.status === "running"}
      tone={model.status === "error" ? "error" : model.status === "done" ? "success" : "active"}
      label={model.label}
      target={model.detail || undefined}
      targetMono={model.monoTarget}
      aside={model.aside || undefined}
    />
  );
}

function buildModel(items: GenericToolRunItem[], t: ReturnType<typeof useTranslation>["t"]): GenericToolRunModel {
  const family = items[0]?.trace.family ?? "generic";
  const name = items[0]?.trace.name;
  const presentation = describeGenericToolRun(items, t);
  const monoTarget = family === "read" || family === "list" || family === "file-search" || name === "rg";
  return {
    ...presentation,
    icon: activityIcon(family, items[0]),
    monoTarget,
  };
}

function activityIcon(family: ToolFamily, item: GenericToolRunItem | undefined): IconComponent {
  const name = item?.trace.name;
  const action = item?.trace.fields.find((field) => field.key === "action")?.value.toLowerCase();
  if (name === "spawn") return DelegationIcon;
  if (name === "subagent") {
    if (action === "check") return TaskInspectIcon;
    if (action === "send") return TaskMessageIcon;
    if (action === "cancel") return StopIcon;
    return DelegationIcon;
  }
  if (name === "generate_image") return ImageGenerationIcon;
  if (name === "message") return ConversationIcon;
  if (name === "cron") return AutomationsIcon;
  if (name === "create_goal") return GoalIcon;
  if (family === "content-search" || family === "file-search") return FileSearch;
  if (family === "list") return FileListIcon;
  if (family === "read") return FileReadIcon;
  if (family === "memory") return MemoryIcon;
  return ToolRunIcon;
}
