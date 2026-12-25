import { useTranslation } from "react-i18next";

import { toolLabel, ToolLine } from "./ActivityStep";
import { describeGenericToolRun, type GenericToolRunItem } from "./generic-tool-model";
import { NanoSubagentIcon } from "./NanoSubagentIcon";

interface GenericToolRunProps {
  items: GenericToolRunItem[];
  anchorIndex?: number;
  turnActive?: boolean;
}

export function GenericToolRun({ items, anchorIndex, turnActive = true }: GenericToolRunProps) {
  const { t } = useTranslation();
  const { name, family } = items[0]?.trace ?? {};
  const model = describeGenericToolRun(items, t);
  const active = turnActive && model.status === "running";
  const error = model.status === "error";
  const subagent = name === "spawn" || name === "subagent";
  const compact = subagent && !error && model.detail;
  const text = compact ? { label: compact, aside: model.aside || undefined } : toolLabel(model);
  const mono = family === "read" || family === "list" || family === "file-search" || name === "rg";
  const marker = subagent && (
    <NanoSubagentIcon active={active} className={error ? "h-3.5 w-3.5 text-[var(--traj-error)]" : "h-3.5 w-3.5 text-[var(--traj-branch-1)]"} />
  );
  return <ToolLine {...text} {...{ anchorIndex, active, error, marker }} targetMono={anchorIndex === undefined && mono} />;
}
