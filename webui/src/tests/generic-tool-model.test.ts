import { describe, expect, it } from "vitest";

import { redactActivityText } from "@/components/thread/activity/activity-text";
import {
  describeGenericToolRun,
  canGroupGenericToolRuns,
  parseGenericToolTrace,
  type GenericToolStatus,
} from "@/components/thread/activity/generic-tool-model";
import i18n, { setAppLanguage } from "@/i18n";

function describeRun(line: string, status: GenericToolStatus = "done") {
  const trace = parseGenericToolTrace(line);
  expect(trace, `Expected parsed trace for ${line}`).not.toBeNull();
  return describeGenericToolRun([{ trace: trace!, status }], i18n.t);
}

describe("generic tool activity semantics", () => {
  it("formats, bounds, and redacts rg argument previews across statuses", () => {
    for (const status of ["running", "done", "error"] as const) {
      const presentation = describeRun('rg({"args":["-n","hello world","src"]})', status);
      expect(presentation.detail, `status=${status}`).toBe('-n "hello world" src');
      expect(presentation.status, `status=${status}`).toBe(status);
    }

    const bounded = describeRun(`rg(${JSON.stringify({ args: ["sk-proj-abcdefghijklmno", "x".repeat(120)] })})`);
    expect(bounded.detail).toContain("<redacted>");
    expect(bounded.detail.length).toBeLessThanOrEqual(88);

    const escaped = describeRun(`rg(${JSON.stringify({ args: [String.raw`resolve\(`, ""] })})`);
    expect(escaped.detail).toBe('resolve\\( ""');
  });

  it("describes generic tool traces without exposing implementation syntax", () => {
    const cases = [
      ['find_files({"glob":"*.tsx"})', "Found", "*.tsx"],
      ['grep({"pattern":"dream_cursor"})', "Searched", "“dream_cursor”"],
      ['list_dir({"path":"memory"})', "Listed", "memory"],
      ['read_file({"path":"docs/guide.md"})', "Read", "docs/guide.md"],
      ['memory_search({"query":"launch date"})', "Searched memory", "“launch date”"],
      ['generate_image({"prompt":"private launch art"})', "Generated image", ""],
      ['spawn({"label":"Research competitors","task":"private task"})', "Subtask", "Research competitors"],
      ['subagent("create")', "Subtask", ""],
      ['subagent({"action":"create","label":"Research competitors","task":"private task"})', "Subtask", "Research competitors"],
      ['subagent("check")', "Subtask done", ""],
      ['subagent("send")', "Synced to subtask", ""],
      ['subagent("cancel")', "Stopped subtask", ""],
      ['message({"channel":"telegram","content":"private message"})', "Sent message", "telegram"],
      ['my({"action":"check","key":"context_window_tokens"})', "Checked settings", "context_window_tokens"],
      ['my({"action":"set","key":"model","value":"private-model"})', "Updated settings", "model"],
      ['cron({"action":"add","name":"Daily digest","message":"private prompt"})', "Created schedule", "Daily digest"],
      ['cron({"action":"remove","name":"Daily digest"})', "Removed schedule", "Daily digest"],
      ['create_goal({"objective":"private objective","ui_summary":"Benchmark memory"})', "Set goal", "Benchmark memory"],
      ['update_goal({"action":"complete","recap":"private recap"})', "Updated goal", "complete"],
      ['write_stdin({"session_id":"legacy-1234567890-secret","chars":"private input"})', "Write stdin", ""],
      ['list_exec_sessions({})', "Listed commands", ""],
      ['search_sessions({"query":"quarterly roadmap"})', "Searched chats", "“quarterly roadmap”"],
      ['read_session({"session_key":"@mira"})', "Read chat", "@mira"],
      ['read_session({"session_key":"websocket:private-room-123","query":"deploy"})', "Read chat", "“deploy”"],
      ['read_session({"session_key":"websocket:private-room-123"})', "Read chat", ""],
      ['send_session_message({"to":"@mira","content":"private message body"})', "Messaged chat", "@mira"],
      ['local_trigger({"action":"create","name":"PR watcher","trigger_id":"private-trig-1"})', "Created trigger", "PR watcher"],
      ['local_trigger({"action":"remove","name":"PR watcher","trigger_id":"private-trig-1"})', "Removed trigger", "PR watcher"],
      ['local_trigger({"action":"enable","name":"PR watcher","trigger_id":"private-trig-1"})', "Enabled trigger", "PR watcher"],
      ['local_trigger({"action":"disable","name":"PR watcher","trigger_id":"private-trig-1"})', "Disabled trigger", "PR watcher"],
      ['local_trigger({"action":"list"})', "Checked triggers", ""],
      ['tool_search({"query":"linear issues"})', "Searched tools", "“linear issues”"],
      ['call_tool({"name":"custom_report","arguments":{"secret":"private payload"}})', "Custom report", ""],
      ['call_tool({})', "Called tool", ""],
      ['screenshot({"path":"artifacts/home.png"})', "Captured screen", ""],
      ['third_party_sync({"token":"secret","payload":"private payload"})', "Third party sync", ""],
    ] as const;

    for (const [line, label, detail] of cases) {
      const presentation = describeRun(line);
      expect(presentation.label, line).toBe(label);
      expect(presentation.detail, line).toBe(detail);
      expect(`${presentation.label} ${presentation.detail}`, line).not.toMatch(/[{}]|private|tool-results/);
    }
  });

  it("uses human status copy across tool lifecycle states", () => {
    const cases = [
      ["running", "Generating image"],
      ["done", "Generated image"],
      ["error", "Image generation failed"],
    ] as const;

    for (const [status, label] of cases) {
      expect(describeRun('generate_image({"prompt":"private"})', status).label, status).toBe(label);
    }
  });

  it("groups collected source searches and repeated subtask checks while separating distinct actions", () => {
    const first = parseGenericToolTrace(
      'grep({"pattern":"July","path":"/Users/test/.nanobot/tool-results/session/call_first.txt"})',
    )!;
    const second = parseGenericToolTrace(
      'grep({"pattern":"OpenAI","path":"/Users/test/.nanobot/tool-results/session/call_second.txt"})',
    )!;
    const presentation = describeGenericToolRun([
      { trace: first, status: "done" },
      { trace: second, status: "done" },
    ], i18n.t);

    expect(presentation).toMatchObject({ label: "Reviewed", detail: "", aside: "2 files" });
    expect(JSON.stringify(presentation)).not.toContain("/Users/test");

    const item = (action: string) => ({ trace: parseGenericToolTrace(`subagent("${action}")`)!, status: "done" as const });
    expect(canGroupGenericToolRuns(item("create"), item("check"))).toBe(false);
    expect(canGroupGenericToolRuns(item("send"), item("cancel"))).toBe(false);
    expect(canGroupGenericToolRuns(item("check"), item("check"))).toBe(true);

    const triggerItem = (action: string) => ({
      trace: parseGenericToolTrace(`local_trigger({"action":"${action}","name":"Watcher"})`)!,
      status: "done" as const,
    });
    expect(canGroupGenericToolRuns(triggerItem("create"), triggerItem("remove"))).toBe(false);
    expect(canGroupGenericToolRuns(triggerItem("enable"), triggerItem("disable"))).toBe(false);
    expect(canGroupGenericToolRuns(triggerItem("list"), triggerItem("list"))).toBe(true);

    const sessionSearchA = parseGenericToolTrace('search_sessions({"query":"alpha"})')!;
    const sessionSearchB = parseGenericToolTrace('search_sessions({"query":"beta"})')!;
    expect(describeGenericToolRun([
      { trace: sessionSearchA, status: "done" },
      { trace: sessionSearchB, status: "done" },
    ], i18n.t)).toMatchObject({ label: "Searched chats", detail: "", aside: "2 searches" });

    const toolSearchA = parseGenericToolTrace('tool_search({"query":"github"})')!;
    const toolSearchB = parseGenericToolTrace('tool_search({"query":"linear"})')!;
    expect(describeGenericToolRun([
      { trace: toolSearchA, status: "done" },
      { trace: toolSearchB, status: "done" },
    ], i18n.t)).toMatchObject({ label: "Searched tools", detail: "", aside: "2 searches" });
  });

  it("leaves specialized tools to their dedicated activity surfaces", () => {
    for (const line of [
      'web_search({"query":"nanobot"})',
      'web_fetch({"url":"https://example.com"})',
      'exec({"command":"date"})',
      'exec_session({"session_id":"012345abcdef"})',
      'write_file({"path":"README.md"})',
      'edit_file({"path":"README.md"})',
      'apply_patch({"patch":"private"})',
      'run_cli_app({"name":"github"})',
      'mcp_browser_click({"text":"private"})',
    ]) {
      expect(parseGenericToolTrace(line), line).toBeNull();
    }
  });

  it("localizes labels and counts without translating raw search text", async () => {
    try {
      await setAppLanguage("zh-CN");
      const first = parseGenericToolTrace('grep({"pattern":"release notes"})')!;
      const second = parseGenericToolTrace('grep({"pattern":"API changes"})')!;

      expect(describeGenericToolRun([
        { trace: first, status: "done" },
        { trace: second, status: "done" },
      ], i18n.t)).toMatchObject({
        label: "搜索",
        aside: "2 次搜索",
      });
    } finally {
      await setAppLanguage("en");
    }
  });

  it("redacts sensitive credentials from activity text before rendering", () => {
    const cases = [
      ["Authorization: Bearer top-secret-token", "Authorization: <redacted>"],
      ["API_KEY=sk-proj-1234567890abcdef", "API_KEY=<redacted>"],
      ["--token xoxb-1234567890-secret", "--token <redacted>"],
      ["https://user:password@example.com/file?access_token=signed-secret", "https://<redacted>@example.com/file?access_token=<redacted>"],
      ["github ghp_1234567890abcdefghijkl", "github <redacted>"],
      ["aws AKIA1234567890ABCDEF", "aws <redacted>"],
      ["telegram 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcd", "telegram <redacted>"],
    ] as const;

    for (const [input, expected] of cases) {
      expect(redactActivityText(input), input).toBe(expected);
    }
  });
});
