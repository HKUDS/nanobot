import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import {
  describeGenericToolRun,
  type GenericToolRunItem,
  type GenericToolStatus,
} from "@/components/thread/activity/generic-tool-model";
import { NanoSubagentIcon } from "@/components/thread/activity/NanoSubagentIcon";

interface GenericToolRunModel {
  status: GenericToolStatus;
  label: string;
  detail: string;
  aside: string;
  isSubagent: boolean;
  monoTarget: boolean;
}

export function GenericToolRun({ items }: { items: GenericToolRunItem[] }) {
  const { t } = useTranslation();
  const model = useMemo(() => buildModel(items, t), [items, t]);
  const failed = model.status === "error";
  const compactSubagent = model.isSubagent && !failed && Boolean(model.detail);
  const hasDetail = !compactSubagent && Boolean(model.detail);

  return (
    <ActivityStep
      showMarker={model.isSubagent}
      marker={model.isSubagent ? (
        <NanoSubagentIcon
          active={model.status === "running"}
          className={failed ? "h-3.5 w-3.5 text-[var(--traj-error)]" : "h-3.5 w-3.5 text-[var(--traj-branch-1)]"}
        />
      ) : undefined}
      active={model.status === "running"}
      tone={failed ? "error" : model.status === "done" ? "success" : "active"}
      className="text-[12px]"
      label={compactSubagent ? model.detail : model.label}
      labelClassName={
        failed
          ? "font-normal text-destructive/85"
          : hasDetail
            ? "font-normal text-muted-foreground"
            : "font-normal text-foreground/85"
      }
      target={hasDetail ? model.detail : undefined}
      targetMono={model.monoTarget}
      targetClassName={failed ? "text-destructive/85" : "text-foreground/85"}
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
    isSubagent: name === "spawn" || name === "subagent",
    monoTarget,
  };
}
