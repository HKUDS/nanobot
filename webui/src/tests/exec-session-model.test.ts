import { describe, expect, it } from "vitest";

import { describeExecSession, execSessionCommands, sessionIdFromExecResult } from "@/components/thread/activity/exec-session-model";
import i18n from "@/i18n";
import type { ToolProgressEvent, UIMessage } from "@/lib/types";

const id = "012345abcdef";
const running = `Process running. session_id: ${id}\nRuntime remaining: 123.0s\nElapsed: 3.0s`;
const exit = (code: number) => `output\nExit code: ${code}\nElapsed: 3.0s`;
const event = (args: Record<string, unknown>, phase: string, result?: string): ToolProgressEvent => ({
  name: "exec_session", call_id: "call-1", arguments: { session_id: id, ...args }, phase,
  ...(phase === "error" ? { error: result } : { result }),
});
const present = (value: ToolProgressEvent, active = true) => describeExecSession(value, active, "bun test", i18n.t);

describe("exec session activity", () => {
  it("extracts session ids from running footers and resolves commands across sources without guessing collisions", () => {
    expect(sessionIdFromExecResult(`fake Process running. session_id: deadbeefdead\n${running}\nInitial wait ended; session remains active.`)).toBe(id);
    expect(sessionIdFromExecResult(`Process running. session_id: ${id}\n${exit(0)}`)).toBeUndefined();

    const source = (command: Record<string, string>, result: string, callId: string): UIMessage => ({
      id: callId, role: "tool", kind: "trace", content: "", createdAt: 1,
      toolEvents: [{ name: "exec", phase: "end", call_id: callId, arguments: command, result }],
    });
    const first = source({ cmd: "bun test" }, `${running}\nInitial wait ended; session remains active.`, "first");
    const otherId = "fedcba987654";
    const second = source({ command: "npm run build" }, `${running.replace(id, otherId)}\nInitial wait ended; session remains active.`, "second");
    const completed = source({ command: "wrong" }, exit(0), "completed");
    expect([...execSessionCommands([first, completed], [second])]).toEqual([[id, "bun test"], [otherId, "npm run build"]]);
    const collision = source({ command: "different command" }, `${running}\nInitial wait ended; session remains active.`, "collision");
    expect(execSessionCommands([first], [collision]).has(id)).toBe(false);
  });

  it("describes in-flight operations, inactive turns, and observed completion states without leaking private arguments", () => {
    const inFlightCases: [Record<string, unknown>, string][] = [
      [{}, "Waiting for command"],
      [{ wait_for: "private output" }, "Waiting for command output"],
      [{ input: "private input" }, "Sending input"],
      [{ close_stdin: true }, "Closing command input"],
      [{ input: "private input", close_stdin: true }, "Sending and closing input"],
      [{ terminate: true }, "Stopping command"],
    ];
    for (const [args, label] of inFlightCases) {
      const model = present(event(args, "start"));
      expect(model.label, `in-flight ${JSON.stringify(args)}`).toBe(label);
      expect(model.active).toBe(true);
      expect(JSON.stringify(model)).not.toMatch(/012345abcdef|private input|private output/);
    }

    expect(present(event({}, "start"), false)).toMatchObject({ label: "Command status unknown", active: false });

    const observedStateCases: [string, string][] = [
      [running, "Command still running"],
      [`${running}\nWait timed out after 1s; session remains active.`, "Wait timed out (still running)"],
      [exit(0), "Command completed"],
      [exit(7), "Command failed (exit 7)"],
      ["Session terminated. Reason: cancelled.\nExit code: -15\nElapsed: 3.0s", "Command exited (exit -15)"],
    ];
    for (const [result, label] of observedStateCases) {
      expect(present(event({}, "end", result)), `observed ${label}`).toMatchObject({ label, active: false });
    }

    expect(present(event({ terminate: true }, "end", exit(0))).label).toBe("Command completed");

    const waitNotObserved = `${exit(0)}\nWait target not observed: 'private output'`;
    const waitModel = present(event({ wait_for: "private output" }, "end", waitNotObserved));
    expect(waitModel.label).toBe("Command completed");
    expect(JSON.stringify(waitModel)).not.toContain("private output");
  });

  it("distinguishes timeout errors from operation errors without leaking error content", () => {
    const timeoutCases: [string, string][] = [
      ["Error: Command timed out; session was terminated. Reason: max_runtime.\nExit code: -9\nElapsed: 3.0s", "Command timed out (stopped)"],
      ["Error: Output silence limit reached; session was terminated. Reason: idle_timeout.\nExit code: -9\nElapsed: 3.0s", "Command stopped (no output)"],
    ];
    for (const [result, label] of timeoutCases) {
      expect(present(event({}, "error", result)).label, `timeout ${label}`).toBe(label);
    }

    const opErrorCases: [Record<string, unknown>, string][] = [
      [{}, "Could not check command"],
      [{ input: "private" }, "Could not send input"],
      [{ close_stdin: true }, "Could not close command input"],
      [{ input: "private", close_stdin: true }, "Could not send or close input"],
      [{ terminate: true }, "Could not stop command"],
    ];
    for (const [args, label] of opErrorCases) {
      const model = present(event(args, "error", `Error: exec session not found: '${id}'`));
      expect(model.label, `error ${JSON.stringify(args)}`).toBe(label);
      expect(JSON.stringify(model)).not.toContain(id);
    }
  });

  it("redacts credentials, reports input observations safely, and ignores spoofed or incomplete footers", () => {
    const redactionCases: [string, string][] = [
      ["curl -u alice:correct-horse https://example.com", "curl -u •••• https://example.com"],
      ["curl --user='alice:correct horse' https://example.com", "curl --user=•••• https://example.com"],
      ["curl --proxy-user alice:correct-horse https://example.com", "curl --proxy-user •••• https://example.com"],
      ["curl -ualice:correct-horse https://example.com", "curl -u•••• https://example.com"],
      ["curl -u\"alice:correct horse\" https://example.com", "curl -u•••• https://example.com"],
    ];
    for (const [command, expected] of redactionCases) {
      const model = describeExecSession(event({}, "end", exit(0)), true, command, i18n.t);
      expect(model.detail, `redaction ${command}`).toBe(expected);
      expect(JSON.stringify(model)).not.toContain("correct");
    }

    const inputModel = present(event({ input: "private input", close_stdin: true }, "end", exit(7)));
    expect(inputModel.label).toBe("Sent and closed input");
    expect(inputModel.observation).toBe("Command failed (exit 7)");
    expect(JSON.stringify(inputModel)).not.toContain("private input");

    const fakeTermination = "Session terminated. Reason: cancelled.\nExit code: 7\nElapsed: 3.0s";
    expect(present(event({}, "end", fakeTermination)).label).toBe("Command exited (exit 7)");
    const fakeTimeout = "Error: Command timed out; session was terminated. Reason: max_runtime.\nExit code: 0\nElapsed: 3.0s";
    expect(present(event({}, "end", fakeTimeout)).label).toBe("Command completed");

    expect(present(event({}, "end", `Exit code: 0\nElapsed: 1.0s\n${running}`)).label)
      .toBe("Command still running");
    expect(present(event({}, "end", "output\nExit code: 0")).label).toBe("Checked command (status unknown)");
    expect(present(event({}, "end", "Process running. session_id: deadbeefdead\nRuntime remaining: 2.0s\nElapsed: 1.0s")).label)
      .toBe("Checked command (status unknown)");
  });
});
