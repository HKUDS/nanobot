import type { TFunction } from "i18next";
import type { ToolProgressEvent, UIMessage } from "@/lib/types";
import { redactActivityText, summarizeShellCommand } from "./activity-text";
import type { ActivityStepTone } from "./ActivityStep";
import { stringField, toolEventArguments, toolEventName } from "./tool-event-utils";
export { toolEventArguments, toolEventName };

interface ExecSessionPresentation {
  label: string;
  detail: string;
  fullCommand?: string;
  aside?: string;
  observation?: string;
  terminalOutput?: string;
  statusChip?: string;
  interactionKind?: "send" | "close" | "sendClose" | "stop";
  active: boolean;
  tone: ActivityStepTone;
}

const ERROR_HINT = "\n\n[Consider this result in the context of the user's goal and decide whether and how to proceed.]";
const INITIAL_WAIT = "\nInitial wait ended; session remains active.";
const WAIT_TIMEOUT = /\nWait timed out after [\d.]+s; session remains active\.$/;
const WAIT_NOT_OBSERVED = /\nWait target not observed: [^\n]*$/;
const ELAPSED = /\nElapsed: \d+(?:\.\d+)?s$/;
const RUNNING = /(?:^|\n)Process (running|stopping)\. session_id: ([a-f0-9]{12})\n(?:Output silent for \d+(?:\.\d+)?s; no stdout\/stderr bytes observed\. This does not establish a stall\.\n)?Runtime remaining: (?:unlimited|\d+(?:\.\d+)?s)$/;
const EXIT = /(?:^|\n)Exit code: (-?\d+)$/;
const TIMEOUT = /(?:^|\n)Error: Command timed out; session was terminated\. Reason: max_runtime\.$/;
const IDLE_TIMEOUT = /(?:^|\n)Error: Output silence limit reached; session was terminated\. Reason: idle_timeout\.$/;
const TERMINATED = /(?:^|\n)Session terminated\. Reason: (?:cancelled|owner_closed|shutdown)\.$/;

function stripNotes(text: string) {
  if (text.endsWith(ERROR_HINT)) text = text.slice(0, -ERROR_HINT.length);
  return text.endsWith(INITIAL_WAIT) ? text.slice(0, -INITIAL_WAIT.length) : text;
}

function stripExitNotes(text: string) {
  return text.replace(/(?:^|\n)Stdin closed\.$/, "")
    .replace(/(?:^|\n)Output collection ended before EOF; output may be incomplete\.$/, "");
}

// Interpret only complete, bounded footers. Output cleanup below is deliberately more permissive.
function observe(value: unknown, expectedId?: unknown) {
  if (typeof value !== "string") return;
  const notes = stripNotes(value.slice(-16_384));
  const waitTimedOut = WAIT_TIMEOUT.test(notes);
  const tail = notes.replace(WAIT_TIMEOUT, "").replace(WAIT_NOT_OBSERVED, "");
  if (!ELAPSED.test(tail)) return;
  const body = tail.replace(ELAPSED, "");
  const running = RUNNING.exec(body);
  if (running && (typeof expectedId !== "string" || !expectedId || running[2] === expectedId)) {
    return { running: running[1] === "running", waitTimedOut };
  }
  const exit = EXIT.exec(body);
  if (!exit || waitTimedOut) return;
  const reason = stripExitNotes(body.slice(0, exit.index));
  const timeout = TIMEOUT.test(reason) ? "commandTimedOut" : IDLE_TIMEOUT.test(reason) ? "commandIdleTimedOut" : undefined;
  return { code: Number(exit[1]), timeout, terminated: TERMINATED.test(reason) };
}

function passiveId(args: Record<string, unknown>) {
  if (args.input == null && !args.close_stdin && !args.terminate && typeof args.session_id === "string") return args.session_id;
}

export function passiveSessionFollowupId(event: ToolProgressEvent) {
  return toolEventName(event) === "exec_session" ? passiveId(toolEventArguments(event)) || undefined : undefined;
}

export function execEventCommand(event: ToolProgressEvent) {
  if (toolEventName(event) === "exec") return stringField(toolEventArguments(event), ["command", "cmd"], false) || undefined;
}

export function isExecSessionError(event: ToolProgressEvent): boolean {
  if (event.phase !== "end") return event.phase === "error";
  const result = observe(event.result);
  return !!result?.timeout || (result?.code !== undefined && result.code !== 0 && !result.terminated);
}

export function execResultStatusChip(value: unknown, failed: boolean, t: TFunction): string | undefined {
  const result = observe(value);
  if (!result) return undefined;
  const text = (key: string, options?: Record<string, unknown>) => t(`message.agentActivity.${key}`, options);
  if (failed && result.timeout) return text(result.timeout);
  if (result.code !== undefined) {
    if (result.terminated) return text("commandExited", { code: result.code });
    if (result.code !== 0) return text("commandExitFailed", { code: result.code });
  }
  return undefined;
}

export function passiveRunningCheckSessionId(event: ToolProgressEvent) {
  if (event.phase !== "end") return;
  const args = toolEventArguments(event);
  const id = passiveId(args);
  if (id !== undefined && !args.wait_for && observe(event.result, id)?.running) return id;
}

export function sessionIdFromExecResult(value: unknown) {
  if (typeof value !== "string" || !value.endsWith(INITIAL_WAIT)) return;
  const tail = value.slice(-16_384, -INITIAL_WAIT.length);
  if (ELAPSED.test(tail)) return RUNNING.exec(tail.replace(ELAPSED, ""))?.[2];
}

export function execSessionCommands(...groups: readonly UIMessage[][]): ReadonlyMap<string, string> {
  const commands = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const messages of groups) {
    for (const { toolEvents } of messages) {
      for (const event of toolEvents ?? []) {
        if (event.phase !== "end" || toolEventName(event) !== "exec") continue;
        const id = sessionIdFromExecResult(event.result);
        if (!id || ambiguous.has(id)) continue;
        const command = execEventCommand(event);
        if (!command) continue;
        if (commands.has(id) && commands.get(id) !== command) {
          commands.delete(id);
          ambiguous.add(id);
        } else commands.set(id, command);
      }
    }
  }
  return commands;
}

export function extractTerminalOutput(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  const body = stripNotes(value.replace(/\r\n/g, "\n"))
    .replace(WAIT_TIMEOUT, "").replace(WAIT_NOT_OBSERVED, "").replace(ELAPSED, "")
    .replace(/(?:^|\n)Process (?:running|stopping)\. session_id: [a-f0-9]{12}\n(?:Output silent for \d+(?:\.\d+)?s;[^\n]*\n)?Runtime remaining: (?:unlimited|\d+(?:\.\d+)?s)$/, "");
  const output = stripExitNotes(body.replace(EXIT, "")).replace(TIMEOUT, "").replace(IDLE_TIMEOUT, "").replace(TERMINATED, "").trim();
  return output ? redactActivityText(output).replaceAll("<redacted>", "••••") : undefined;
}

const interactions = {
  stop: { start: "stoppingCommand", error: "stopCommandError" },
  sendClose: { start: "sendingClosingInput", error: "sendCloseInputError", done: "sentClosedInput" },
  send: { start: "sendingCommandInput", error: "sendInputError", done: "sentCommandInput" },
  close: { start: "closingCommandInput", error: "closeInputError", done: "closedCommandInput" },
};

export function describeExecSession(event: ToolProgressEvent, turnActive: boolean, command: string | undefined, t: TFunction): ExecSessionPresentation {
  const { input, close_stdin, terminate, wait_for, session_id } = toolEventArguments(event);
  const send = typeof input === "string" && !!input;
  const close = close_stdin === true;
  const interactionKind = terminate === true ? "stop" : send ? close ? "sendClose" : "send" : close ? "close" : undefined;
  const action: { start: string; error: string; done?: string } = interactionKind ? interactions[interactionKind] : {
    start: wait_for ? "waitingCommandOutput" : "waitingCommandResult", error: "checkCommandError",
  };
  const text = (key: string, options?: Record<string, unknown>) => t(`message.agentActivity.${key}`, options);
  const failed = event.phase === "error";
  const active = (!event.phase || event.phase === "start") && turnActive;
  const row: ExecSessionPresentation = {
    ...(command ? summarizeShellCommand(command, t) : { detail: "" }),
    interactionKind, active, tone: active ? "active" : "neutral",
    label: "",
  };
  const result = failed || event.phase === "end" ? observe(failed ? event.error : event.result, session_id) : undefined;
  if (failed && !result?.timeout) {
    const label = text(action.error);
    return { ...row, label, statusChip: label, tone: "error" };
  }
  row.terminalOutput = extractTerminalOutput(failed ? event.error ?? event.result : event.result);
  if (!failed && event.phase !== "end") return { ...row, label: text(active ? action.start : "commandStatusUnknown") };

  const code = result?.code;
  if (failed && result?.timeout) {
    row.label = text(result.timeout);
    row.tone = "error";
  } else if (result && code !== undefined) {
    row.tone = result.terminated ? "neutral" : code === 0 ? "success" : "error";
    row.label = row.tone === "success" ? text("commandCompleted")
      : text(result.terminated ? "commandExited" : "commandExitFailed", { code });
  } else if (result) {
    row.label = text(!result.running ? "commandWasStopping" : result.waitTimedOut ? "commandWaitTimedOut" : "commandWasRunning");
  }
  if (row.tone === "error" || result?.terminated || (result?.running && result.waitTimedOut)) row.statusChip = row.label;
  if (action.done) {
    row.observation = result ? row.label : text("commandStatusUnknown");
    row.label = text(action.done);
  } else if (!result) row.label = text("commandCheckedUnknown");
  return row;
}
