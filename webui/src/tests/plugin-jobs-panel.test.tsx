import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import "@/i18n";
import { PluginJobsPanel } from "@/components/settings/system/PluginJobsPanel";
import { LocalToastViewport, ToastProvider } from "@/components/ui/toast";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { PluginJobRecord, PluginJobsPayload } from "@/lib/types";
import { ClientProvider } from "@/providers/ClientProvider";

function makeJob(overrides: Partial<PluginJobRecord> = {}): PluginJobRecord {
  return {
    job_id: "job_111111111111111111111111",
    plugin: "sample-board",
    display_name: "Sample Board",
    package_fingerprint: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    title: "Summarize release notes",
    instructions: "Read docs and produce a concise release summary.",
    status: "pending_approval",
    delay_seconds: 0,
    share_result: true,
    approved_share_result: null,
    requires_session: false,
    created_at: 1_700_000_000,
    expires_at: 1_700_003_600,
    decided_at: null,
    run_at: null,
    completed_at: null,
    workspace_label: "workspace-demo",
    effective_workspace_label: "workspace-demo",
    allowed_tools: ["list_dir", "read_file"],
    capability_mode: "workspace_readonly",
    destination_label: "Host workspace (read-only)",
    target_session_key: null,
    target_session_title: null,
    result: null,
    error_code: null,
    error: null,
    policy_valid: true,
    policy_reason: null,
    ...overrides,
  };
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe("PluginJobsPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders approval preview details, enforces requires_session inline, and approves once on rapid clicks", async () => {
    const user = userEvent.setup();
    const job = makeJob({
      requires_session: true,
      delay_seconds: 15,
      share_result: false,
    });
    const payload: PluginJobsPayload = {
      jobs: [job],
      sessions: [{ key: "websocket:ops-1", title: "Daily Ops", workspace_label: "ops-subproj" }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(payload)),
    );

    let resolveApprove!: (value: { job: PluginJobRecord }) => void;
    const requestMutation = vi.fn(
      () =>
        new Promise<{ job: PluginJobRecord }>((resolve) => {
          resolveApprove = resolve;
        }),
    );
    const client = {
      status: "open",
      onStatus: () => () => {},
      requestMutation,
    } as unknown as NanobotClient;

    render(
      <ClientProvider client={client} token="tok-1" allowUpdateFlow={false}>
        <ToastProvider scopeKey="test-jobs">
          <LocalToastViewport surface="catalog" />
          <PluginJobsPanel />
        </ToastProvider>
      </ClientProvider>,
    );

    expect(await screen.findByTestId(`plugin-job-card:${job.job_id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`plugin-job-fingerprint:${job.job_id}`)).toHaveTextContent("abcdef012345");
    expect(screen.getByTestId(`plugin-job-instructions:${job.job_id}`)).toHaveTextContent(job.instructions);
    expect(screen.getByTestId(`plugin-job-workspace:${job.job_id}`)).toHaveTextContent(/Workspace: workspace-demo/);
    expect(screen.getByTestId(`plugin-job-capabilities:${job.job_id}`)).toHaveTextContent(/Workspace read-only and reasoning/);
    expect(screen.getByTestId(`plugin-job-capabilities:${job.job_id}`)).toHaveTextContent(/read_file/);
    expect(screen.getByTestId(`plugin-job-capabilities:${job.job_id}`)).toHaveTextContent(/list_dir/);
    expect(screen.getByTestId(`plugin-job-capabilities:${job.job_id}`)).toHaveTextContent(/No commands, file writes/);
    expect(screen.getByText(/In 15s after approval/)).toBeInTheDocument();
    expect(screen.getByTestId(`plugin-job-sharing:${job.job_id}`)).toHaveTextContent(
      "Host only (not shared with plugin)",
    );

    // Approve button must appear AFTER instructions, workspace, permissions, and sharing preview.
    const approveBtnEl = screen.getByTestId(`plugin-job-approve:${job.job_id}`);
    for (const previewId of [
      `plugin-job-instructions:${job.job_id}`,
      `plugin-job-workspace:${job.job_id}`,
      `plugin-job-capabilities:${job.job_id}`,
      `plugin-job-sharing:${job.job_id}`,
    ]) {
      const previewEl = screen.getByTestId(previewId);
      expect(
        Boolean(previewEl.compareDocumentPosition(approveBtnEl) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
    }

    // Clicking approve without selecting required conversation stays inline and does not mutate.
    await user.click(approveBtnEl);
    expect(requestMutation).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/Select an authorized conversation/);

    // Selecting a conversation scoped to a narrower workspace updates the previewed workspace label!
    await user.selectOptions(screen.getByTestId(`plugin-job-session:${job.job_id}`), "websocket:ops-1");
    expect(screen.getByTestId(`plugin-job-workspace:${job.job_id}`)).toHaveTextContent(/Workspace: ops-subproj/);
    const approveBtn = screen.getByTestId(`plugin-job-approve:${job.job_id}`);
    await user.click(approveBtn);
    await user.click(approveBtn);
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith(
      "plugin_jobs.approve",
      {
        jobId: job.job_id,
        sessionKey: "websocket:ops-1",
      },
      expect.any(Number),
    );

    const approvedJob: PluginJobRecord = {
      ...job,
      status: "scheduled",
      target_session_key: "websocket:ops-1",
      target_session_title: "Daily Ops",
    };
    payload.jobs = [approvedJob];
    resolveApprove({ job: approvedJob });

    await waitFor(() => {
      expect(screen.getByTestId(`plugin-job-status:${job.job_id}`)).toHaveTextContent("Scheduled");
    });
    expect(screen.getByText(/Approved background task Summarize release notes/)).toBeInTheDocument();
  });

  it("supports deny, cancel, policy-invalid guard, and completed result display", async () => {
    const user = userEvent.setup();
    const pendingInvalid = makeJob({
      job_id: "job_222222222222222222222222",
      title: "Tampered request",
      allowed_tools: [],
      capability_mode: "reasoning_only",
      policy_valid: false,
      policy_reason: "Package files changed.",
    });
    const scheduledJob = makeJob({
      job_id: "job_333333333333333333333333",
      title: "Scheduled scan",
      status: "scheduled",
    });
    const completedJob = makeJob({
      job_id: "job_444444444444444444444444",
      title: "Done summary",
      status: "completed",
      approved_share_result: true,
      result: "All 3 tasks look green.",
    });

    const payload: PluginJobsPayload = {
      jobs: [pendingInvalid, scheduledJob, completedJob],
      sessions: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(payload)),
    );
    const requestMutation = vi.fn(async (method: string, params: { jobId: string }) => {
      if (method === "plugin_jobs.deny") {
        return { job: { ...pendingInvalid, status: "denied" as const } };
      }
      if (method === "plugin_jobs.cancel") {
        return { job: { ...scheduledJob, status: "cancelled" as const } };
      }
      throw new Error(`Unexpected mutation ${method} ${params.jobId}`);
    });
    const client = {
      status: "open",
      onStatus: () => () => {},
      requestMutation,
    } as unknown as NanobotClient;

    render(
      <ClientProvider client={client} token="tok-2" allowUpdateFlow={false}>
        <ToastProvider scopeKey="test-jobs-2">
          <LocalToastViewport surface="catalog" />
          <PluginJobsPanel />
        </ToastProvider>
      </ClientProvider>,
    );

    expect(await screen.findByTestId(`plugin-job-card:${pendingInvalid.job_id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`plugin-job-capabilities:${pendingInvalid.job_id}`)).toHaveTextContent(
      /Reasoning only \(no tools\)/,
    );
    expect(screen.getByTestId(`plugin-job-approve:${pendingInvalid.job_id}`)).toBeDisabled();
    expect(screen.getByText("Package files changed.")).toBeInTheDocument();
    expect(screen.getByTestId(`plugin-job-result:${completedJob.job_id}`)).toHaveTextContent(
      "All 3 tasks look green.",
    );

    await user.click(screen.getByTestId(`plugin-job-deny:${pendingInvalid.job_id}`));
    expect(requestMutation).toHaveBeenCalledWith(
      "plugin_jobs.deny",
      { jobId: pendingInvalid.job_id },
      expect.any(Number),
    );

    await user.click(screen.getByTestId(`plugin-job-cancel:${scheduledJob.job_id}`));
    expect(requestMutation).toHaveBeenCalledWith(
      "plugin_jobs.cancel",
      { jobId: scheduledJob.job_id },
      expect.any(Number),
    );
  });
});
