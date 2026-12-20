import { useTranslation } from "react-i18next";

import { ActivityStep } from "@/components/thread/activity/ActivityStep";
import {
  presentWebSearchAction,
  type WebSearchRunModel,
} from "@/components/thread/activity/web-search-model";

export function WebSearchActionRow({ run, turnActive }: { run: WebSearchRunModel; turnActive: boolean }) {
  const { t } = useTranslation();
  const active = run.status === "running" && turnActive;
  const status = run.status === "running" && !turnActive ? "done" : run.status;
  const presentation = presentWebSearchAction(run.query, status, run.target, t);
  const failed = status === "error";
  const hasDetail = Boolean(presentation.detail);

  return (
    <ActivityStep
      showMarker={false}
      active={active}
      tone={failed ? "error" : status === "done" ? "success" : "active"}
      className="text-[12px]"
      label={presentation.label}
      labelClassName={
        failed
          ? "font-normal text-destructive/85"
          : hasDetail
            ? "max-w-[50%] font-normal text-muted-foreground"
            : "font-normal text-foreground/85"
      }
      target={presentation.detail || undefined}
      targetClassName={failed ? "text-destructive/85" : "text-foreground/85"}
    />
  );
}
