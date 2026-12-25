import { useTranslation } from "react-i18next";

import { toolLabel, ToolLine } from "./ActivityStep";
import { presentWebSearchAction, type WebSearchRunModel } from "./web-search-model";

interface WebSearchActionProps {
  run: WebSearchRunModel;
  turnActive: boolean;
  anchorIndex?: number;
}

export function WebSearchActionRow({ run, turnActive, anchorIndex }: WebSearchActionProps) {
  const { t } = useTranslation();
  const status = run.status === "running" && !turnActive ? "done" : run.status;
  const text = toolLabel(presentWebSearchAction(run.query, status, run.target, t));
  const labelClassName = text.target && status !== "error" ? "max-w-[50%]" : undefined;
  return <ToolLine {...text} {...{ anchorIndex, labelClassName }} active={status === "running"} error={status === "error"} />;
}
