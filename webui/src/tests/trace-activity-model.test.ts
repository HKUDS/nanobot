import { describe, expect, it } from "vitest";

import { describeTraceLine } from "@/components/thread/activity/trace-activity-model";
import type { GenericToolStatus } from "@/components/thread/activity/generic-tool-model";
import i18n, { setAppLanguage } from "@/i18n";

function describeTrace(line: string, status: GenericToolStatus = "done") {
  return describeTraceLine(line, status, i18n.t);
}

describe("trace activity semantics", () => {
  it("describes tool traces and status-aware search variants as safe single activity lines", () => {
    expect(describeTrace("web_search()").label).toBe("Searched the web");

    const cases = [
      ['web_search({"query":"nanobot latest release"})', "done", "Searched the web", "nanobot latest release"],
      ['web_fetch({"url":"https://example.com/docs?token=private"})', "done", "Read", "example.com/docs"],
      ['read_file({"path":"/Users/alice/project/README.md"})', "done", "Read", "~/project/README.md"],
      ['exec({"command":"date +%Y-%m-%d"})', "done", "Checked time", ""],
      ['exec_command({"cmd":"API_KEY=secret npm test"})', "running", "Running command", "API_KEY=•••• npm test"],
      ['write_file({"path":"/home/alice/project/output.txt"})', "done", "Wrote file", "~/project/output.txt"],
      ['apply_patch({"file_path":"src/app.tsx","patch":"private"})', "error", "Could not edit file", "src/app.tsx"],
      ['third_party_sync({"token":"secret","payload":"private"})', "done", "Completed Third party sync", ""],
      ["Finished collecting results", "done", "Completed step", "Finished collecting results"],
    ] as const;
    for (const [line, status, label, detail] of cases) {
      const result = describeTrace(line, status);
      expect(result, line).toMatchObject({ label, detail });
      expect(`${result.label} ${result.detail}`, line).not.toMatch(/[{}]|private|\/Users\/alice|\/home\/alice/);
    }

    for (const [status, label] of [
      ["running", "Searching the web"],
      ["done", "Searched the web"],
      ["error", "Could not search the web"],
    ] as const) {
      expect(describeTrace('web_search({"query":"status test"})', status), `web_search:${status}`)
        .toMatchObject({ label, detail: "status test" });
    }

    for (const [status, label] of [
      ["running", "Searching X"],
      ["done", "Searched X"],
      ["error", "Could not search X"],
    ] as const) {
      expect(describeTrace('x_search({"query":"status test"})', status), `x_search:${status}`)
        .toMatchObject({ label, detail: "status test" });
    }

    const query = "site:linkedin.com/company Evomap startup\nsite:linkedin.com/company Evomap funding";
    expect(describeTrace(`web_search(${JSON.stringify({ query })})`)).toMatchObject({
      label: "Searched LinkedIn",
      detail: "Evomap startup\nEvomap funding",
    });
  });

  it("redacts URL credentials, private links, and multi-line command tails", () => {
    const publicResult = describeTrace(
      'web_fetch({"url":"https://user:password@example.com/docs?api_key=secret#section"})',
    );
    expect(publicResult).toMatchObject({ detail: "example.com/docs", host: "example.com" });
    expect(JSON.stringify(publicResult)).not.toMatch(/password|api_key|secret/);

    const privateResult = describeTrace('web_fetch({"url":"http://127.0.0.1:8765/private"})');
    expect(privateResult.url).toBeUndefined();
    expect(privateResult.detail).not.toContain("127.0.0.1");

    const scriptResult = describeTrace(
      'exec({"command":"npm test\\necho second-secret-line\\necho third-line"})',
    );
    expect(scriptResult).toMatchObject({
      label: "Ran command",
      detail: "npm test",
      aside: "script (3 lines)",
    });
    expect(scriptResult.detail).not.toContain("second-secret-line");
  });

  it("localizes generated copy while preserving paths and commands", async () => {
    const previousLanguage = i18n.language;
    await setAppLanguage("zh-CN");
    try {
      expect(describeTrace('read_file({"path":"src/app.tsx"})')).toMatchObject({
        label: "已读取",
        detail: "src/app.tsx",
      });
      expect(describeTrace('exec({"command":"bun test"})')).toMatchObject({
        label: "已运行命令",
        detail: "bun test",
      });
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });
});
