import { act, cleanup, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { beforeAll, describe, expect, it } from "vitest";

import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { describeGenericToolRun, parseGenericToolTrace } from "@/components/thread/activity/generic-tool-model";
import { describeMcpActivity } from "@/components/thread/activity/mcp-activity-model";
import { describeTraceLine } from "@/components/thread/activity/trace-activity-model";
import { presentWebSearchAction } from "@/components/thread/activity/web-search-model";
import i18n, { loadAllLocaleResources, resources, setAppLanguage } from "@/i18n";
import { supportedLocales } from "@/i18n/config";
import type { UIMessage } from "@/lib/types";

function placeholders(value: string): string[] {
  return [...value.matchAll(/{{\s*(\w+)\s*}}/g)].map((match) => match[1]).sort();
}

describe("localized agent activity contracts", () => {
  beforeAll(async () => {
    await loadAllLocaleResources();
  });

  it("keeps complete activity resources, interpolation, and English fallback across all supported locales", async () => {
    const english = resources.en.common.message.agentActivity;
    for (const { code: locale } of supportedLocales) {
      const translated = resources[locale].common.message.agentActivity;
      for (const key of Object.keys(english) as (keyof typeof english)[]) {
        expect(translated[key].trim(), `${locale}:${key}`).not.toBe("");
        expect(placeholders(translated[key]), `${locale}:${key}`).toEqual(placeholders(english[key]));
      }
      expect(translated.actionTargetRich, locale).toContain("<action>{{action}}</action>");
      expect(translated.actionTargetRich, locale).toContain("<target></target>");

      await setAppLanguage(locale);
      for (const [action, keys] of [
        ["create", ["delegatingTask", "delegatedTask", "delegateTaskFailed"]],
        ["check", ["checkingSubtask", "checkedSubtask", "checkSubtaskFailed"]],
        ["send", ["messagingSubtask", "queuedSubtaskMessage", "messageSubtaskFailed"]],
        ["cancel", ["stoppingSubtask", "requestedSubtaskStop", "stopSubtaskFailed"]],
      ] as const) {
        for (const line of [`subagent("${action}")`, `subagent({"action":"${action}","task_id":"private-id","message":"private instructions"})`]) {
          const subtask = parseGenericToolTrace(line)!;
          for (const [index, status] of (["running", "done", "error"] as const).entries()) {
            expect(describeGenericToolRun([{ trace: subtask, status }], i18n.t), `${locale}:${action}:${status}`).toMatchObject({
              label: translated[keys[index]], detail: "", status,
            });
          }
        }
      }
      const trace = parseGenericToolTrace('read_file({"path":"src/app.tsx"})')!;
      const rg = parseGenericToolTrace('rg({"args":["-n","hello world","src"]})')!;
      for (const status of ["running", "done", "error"] as const) {
        const rgPresentation = describeGenericToolRun([{ trace: rg, status }], i18n.t);
        const searchKey = status === "running" ? "searchingFiles" : status === "done" ? "searchedFiles" : "searchFilesFailed";
        expect(rgPresentation, `${locale}:rg:${status}`).toMatchObject({
          label: translated[searchKey],
          detail: '-n "hello world" src',
          status,
        });
        const generic = describeGenericToolRun([{ trace, status }], i18n.t);
        const command = describeTraceLine('exec({"command":"bun run test"})', status, i18n.t);
        const browser = describeMcpActivity("browser_press_key", { key: "Enter" }, status, i18n.t);
        const search = presentWebSearchAction("release notes", status, "web", i18n.t);
        expect(generic.detail, `${locale}:generic`).toBe("src/app.tsx");
        expect(command.detail, `${locale}:command`).toBe("bun run test");
        expect(browser.target, `${locale}:browser`).toBe("Enter");
        expect(search.detail, `${locale}:search`).toBe("release notes");
        expect([generic.label, command.label, browser.action, search.label].join(" "), `${locale}:${status}`)
          .not.toMatch(/message\.agentActivity|{{/ );
      }
      for (const count of [0, 1, 2]) {
        for (const key of ["files", "searches", "actions", "scriptLines"]) {
          const { res, usedLng } = i18n.t(`message.agentActivity.${key}`, { count, returnDetails: true });
          expect(usedLng, `${locale}:${key}:${count}`).toBe(locale);
          expect(res, `${locale}:${key}:${count}`).toContain(String(count));
          expect(res, `${locale}:${key}:${count}`).not.toMatch(/message\.agentActivity|{{/ );
        }
      }
    }

    const instance = createInstance();
    await instance.init({
      lng: "zh-CN",
      fallbackLng: "en",
      defaultNS: "common",
      resources: { en: { common: resources.en.common }, "zh-CN": { common: {} } },
    });
    const trace = parseGenericToolTrace('read_file({"path":"src/app.tsx"})')!;
    expect(describeGenericToolRun([{ trace, status: "done" }], instance.t))
      .toMatchObject({ label: "Read file", detail: "src/app.tsx" });
    await setAppLanguage("en");
  });

  it("relocalizes completed replay, failed searches, and recorded subtask actions without mutating recorded data", async () => {
    const messages: UIMessage[] = [{
      id: "activity-replay",
      role: "tool",
      kind: "trace",
      content: 'exec({"command":"bun run test"})',
      traces: ['exec({"command":"bun run test"})', 'web_search({"query":"release notes"})'],
      toolEvents: [{
        phase: "error",
        call_id: "failed-search",
        name: "web_search",
        arguments: { query: "release notes" },
        error: "upstream search unavailable",
      }],
      createdAt: 1,
    }];
    const original = JSON.stringify(messages);
    render(<AgentActivityCluster messages={messages} isTurnStreaming={false} hasBodyBelow expanded />);
    expect(screen.getByText("Ran command bun run test")).toBeInTheDocument();
    expect(screen.getByLabelText("Could not search the web, release notes")).toBeInTheDocument();

    await act(async () => setAppLanguage("zh-CN"));
    expect(screen.getByText("已运行命令 bun run test")).toBeInTheDocument();
    expect(screen.getByLabelText("搜索 网页 失败, release notes")).toBeInTheDocument();
    await act(async () => setAppLanguage("en"));
    expect(screen.getByLabelText("Could not search the web, release notes")).toBeInTheDocument();
    expect(JSON.stringify(messages)).toBe(original);
    cleanup();

    const subtaskMessages: UIMessage[] = [{
      id: "subtask-replay", role: "tool", kind: "trace", createdAt: 1,
      content: 'subagent("create")',
      traces: ['subagent("create")', 'subagent("check")', 'subagent("send")', 'subagent("cancel")'],
    }];
    const originalSubtasks = JSON.stringify(subtaskMessages);
    await setAppLanguage("zh-CN");
    render(<AgentActivityCluster messages={subtaskMessages} isTurnStreaming={false} hasBodyBelow expanded />);
    for (const label of ["已创建子任务", "已检查子任务", "子任务消息已入队", "已请求停止子任务"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.queryByText("已完成 Subagent")).not.toBeInTheDocument();
    await act(async () => setAppLanguage("en"));
    for (const label of ["Created subtask", "Checked subtask", "Queued subtask message", "Subtask stop requested"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(JSON.stringify(subtaskMessages)).toBe(originalSubtasks);
  });
});
