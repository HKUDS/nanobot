import { useEffect, useState } from "react";
import { fetchAutomationRunResult } from "@/lib/api";
import { AutomationRunDialogView, type AutomationRunProps, type AutomationRunResult } from "./AutomationRunDialogView";

const loading: AutomationRunResult = { status: "loading", response: null };

export function AutomationRunDialog({ token = "", ...props }: AutomationRunProps & { token?: string }) {
  const { job, run, open } = props;
  const [attempt, setAttempt] = useState(0);
  const kind = job.kind === "local_trigger" ? "local_trigger" : "cron";
  const key = JSON.stringify([token, kind, job.id, run.run_at_ms, attempt]);
  const [result, setResult] = useState<AutomationRunResult & { key: string }>();
  useEffect(() => {
    if (!open) return;
    if (!token) {
      setResult({ key, status: "loaded", response: null });
      return;
    }
    const controller = new AbortController();
    const finish = (status: "loaded" | "error", response: string | null) => {
      if (!controller.signal.aborted) setResult({ key, status, response });
    };
    setResult({ key, ...loading });
    void fetchAutomationRunResult(token, job.id, run.run_at_ms, kind, controller.signal)
      .then(payload => finish("loaded", payload.response))
      .catch(() => finish("error", null));
    return () => controller.abort();
  }, [job.id, kind, open, key, run.run_at_ms, token]);
  return <AutomationRunDialogView {...props} result={result?.key === key ? result : loading}
    onRetry={() => setAttempt(value => value + 1)} />;
}
