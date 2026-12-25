import { expect, mock, test } from "bun:test";
import { ClientSubagentTasks } from "../../packages/client-core/client-subagent-tasks.ts";
import {
  isSubagentDecisionOption,
  isSubagentPendingQuestion,
  isSubagentTask,
  isWaitingSubagentTask,
} from "../../packages/client-core/subagent-tasks.ts";

const key = "websocket:a";
const running = {
  task_id: "one",
  session_key: "websocket:one",
  parent_session_key: key,
  revision: 1,
  title: "Inspect",
  task_description: "Inspect settings",
  model_preset: null,
  state: "running",
  promoted: false,
  elapsed_seconds: 1,
  result: null,
  stop_reason: null,
  error: null,
  origin_turn_id: "first",
  origin_message_id: null,
  created_at: 100,
  completed_at: null,
};
const done = { ...running, revision: 3, state: "done", result: "Verified", completed_at: 102 };

function setup() {
  const release = mock(() => {});
  const watch = mock(() => release);
  const read = mock(async () => ({ tasks: [running] }));
  const cancel = mock();
  const answer = mock();
  const store = new ClientSubagentTasks({ now: () => 123, read, cancel, answer, watch });
  const open = (session = key) => {
    const view = store.view(session, "token", true);
    const notify = mock(() => view.getSnapshot());
    const close = view.subscribe(notify);
    view.setReady(true);
    return { ...view, notify, close };
  };
  return { store, open, read, cancel, answer, watch, release };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("shares task snapshots, title updates, and promotion across views", async () => {
  const { open, read, watch, release } = setup();
  const a = open();
  const b = open();
  await flush();
  expect(watch).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  const initial = a.getSnapshot();
  expect(initial).toBe(b.getSnapshot());
  expect(initial.tasks[0].observedAtMs).toBe(123);
  a.observe(running);
  expect(a.getSnapshot()).toBe(initial);
  a.observe({ ...running, title: "Renamed inspect" });
  expect(a.getSnapshot().tasks[0].title).toBe("Renamed inspect");
  expect(b.getSnapshot().tasks[0].title).toBe("Renamed inspect");
  a.close();
  b.observe({ ...running, revision: 2 });
  expect(a.notify).toHaveBeenCalledTimes(2);
  expect(b.notify).toHaveBeenCalledTimes(3);
  b.observe(done);
  b.close();
  expect(release).toHaveBeenCalledTimes(1);
  const resumed = open();
  const completed = resumed.getSnapshot();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(resumed.getSnapshot()).toBe(completed);
  expect(completed.tasks[0].result).toBe("Verified");
  expect(initial.tasks[0].state).toBe("running");
  resumed.observe({ ...done, revision: 4, promoted: true });
  expect(resumed.getSnapshot().tasks[0].promoted).toBe(true);
  resumed.observe({ ...done, revision: 5, promoted: false });
  expect(resumed.getSnapshot().tasks[0].promoted).toBe(true);
  resumed.close();
});

test("serializes refreshes and shares a pending cancellation without overwriting a newer result", async () => {
  const { open, read, cancel, watch } = setup();
  const pending = Promise.withResolvers();
  read.mockImplementationOnce(() => pending.promise);
  const a = open();
  const b = open();
  await flush();
  const refresh = watch.mock.calls[0][2];
  refresh();
  refresh();
  a.observe(running);
  const reply = Promise.withResolvers();
  cancel.mockImplementation(() => reply.promise);
  const stopping = a.stop("one");
  expect(b.getSnapshot().stoppingId).toBe("one");
  const duplicate = b.stop("one");
  a.close();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  b.observe(done);
  pending.resolve({ tasks: [running] });
  reply.resolve({ ...running, state: "stopping", revision: 2 });
  await Promise.all([stopping, duplicate]);
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(b.getSnapshot()).toMatchObject({ stoppingId: null, tasks: [{ state: "done" }] });
  b.close();
});

test("reopening does not wait for a stale read, and replaced history fences both reads and stops", async () => {
  const { store, open, read, cancel } = setup();
  const old = Promise.withResolvers();
  read.mockImplementationOnce(() => old.promise);
  const a = open();
  await flush();
  a.close();
  const b = open();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  const reply = Promise.withResolvers();
  cancel.mockImplementation(() => reply.promise);
  const stop = b.stop("one");
  read.mockResolvedValue({ tasks: [] });
  store.invalidate(key);
  await flush();
  b.observe({ ...running, title: "New history" });
  old.resolve({ tasks: [done] });
  reply.resolve(done);
  await stop;
  expect(b.getSnapshot().tasks[0].title).toBe("New history");
  const other = setup().open();
  await flush();
  expect(other.getSnapshot().tasks[0].title).toBe("Inspect");
  other.close();
  b.close();
});

test("validates waiting_input snapshots, allows waiting_input -> queued/running supersedes, and answers/stops waiting tasks", async () => {
  const pendingQuestion = {
    id: "q-1",
    context: "Checked 4 vendors; lowest quote is 329 vs 300 cap.",
    question: "Raise budget cap to 350 or stop here?",
    options: ["Raise to 350", "Stop here"],
    asked_at: 101.5,
  };
  const waiting = {
    ...running,
    revision: 2,
    state: "waiting_input",
    stop_reason: "ask_user",
    pending_question: pendingQuestion,
  };
  const resumedQueued = {
    ...running,
    revision: 3,
    state: "queued",
    stop_reason: null,
    pending_question: null,
  };
  const resumedRunning = {
    ...running,
    revision: 4,
    state: "running",
    stop_reason: null,
    pending_question: null,
  };

  expect(isSubagentTask(running)).toBe(true);
  expect(isSubagentTask({ ...running, pending_question: null })).toBe(true);
  expect(isSubagentTask(waiting)).toBe(true);
  expect(isWaitingSubagentTask(waiting)).toBe(true);
  expect(isWaitingSubagentTask({ ...waiting, pending_question: null })).toBe(false);
  expect(isSubagentTask({ ...waiting, pending_question: { ...pendingQuestion, id: "" } })).toBe(false);
  expect(isSubagentTask({ ...waiting, pending_question: { ...pendingQuestion, options: [123] } })).toBe(false);

  const { open, read, answer, cancel } = setup();
  read.mockResolvedValueOnce({ tasks: [waiting] });
  const a = open();
  const b = open();
  await flush();
  expect(a.getSnapshot().tasks[0]).toMatchObject({
    state: "waiting_input",
    revision: 2,
    pending_question: pendingQuestion,
  });

  // Stale lower-revision running snapshot must not overwrite waiting_input.
  a.observe(running);
  expect(a.getSnapshot().tasks[0].state).toBe("waiting_input");

  // Wrong questionId is ignored cleanly.
  expect(await a.answer("one", "stale-q", "Raise to 350")).toBeNull();
  expect(answer).toHaveBeenCalledTimes(0);

  // Optimistically tracks answeringId across views, deduplicates concurrent calls, and accepts waiting_input -> queued/running!
  const deferred = Promise.withResolvers();
  answer.mockImplementationOnce(() => deferred.promise);
  const firstCall = a.answer("one", "q-1", "Raise to 350");
  expect(b.getSnapshot().answeringId).toBe("one");
  const duplicateCall = b.answer("one", "q-1", "Raise to 350");
  expect(answer).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledWith(key, "one", "q-1", "Raise to 350");
  deferred.resolve(resumedQueued);
  const [firstRes, dupRes] = await Promise.all([firstCall, duplicateCall]);
  expect(firstRes).toEqual(resumedQueued);
  expect(dupRes).toBeNull();
  expect(b.getSnapshot()).toMatchObject({
    answeringId: null,
    tasks: [{ state: "queued", revision: 3, pending_question: null }],
  });

  // Subsequent transition to running and done succeeds, while done -> waiting_input is rejected.
  b.observe(resumedRunning);
  expect(b.getSnapshot().tasks[0].state).toBe("running");
  b.observe({ ...done, revision: 5 });
  expect(b.getSnapshot().tasks[0].state).toBe("done");
  b.observe({ ...waiting, revision: 6 });
  expect(b.getSnapshot().tasks[0].state).toBe("done");

  // Failed answer resets answeringId cleanly, and waiting_input tasks can also be stopped.
  const waiting2 = {
    ...waiting,
    task_id: "two",
    session_key: "websocket:two",
    revision: 2,
  };
  b.observe(waiting2);
  answer.mockRejectedValueOnce(new Error("Question already answered"));
  await expect(b.answer("two", "q-1", "Stop here")).rejects.toThrow("Question already answered");
  expect(b.getSnapshot().answeringId).toBeNull();

  cancel.mockResolvedValueOnce({ ...waiting2, revision: 3, state: "cancelled", pending_question: null });
  await b.stop("two");
  expect(cancel).toHaveBeenCalledWith(key, "two");
  expect(b.getSnapshot().tasks.find((t) => t.task_id === "two")?.state).toBe("cancelled");

  a.close();
  b.close();
});

test("validates 4-part pending_question option_details and delivery_mode while keeping legacy snapshots compatible", () => {
  const structuredQuestion = {
    id: "q-structured",
    context: "Target file missing — Migrating billing module",
    question: "Create src/billing.ts or update existing src/payments.ts?",
    options: ["Update src/payments.ts", "Create src/billing.ts"],
    asked_at: 105,
    situation: "Target file src/billing.ts does not exist; src/payments.ts handles billing.",
    background: "Migrating legacy invoice hooks requested in the original prompt.",
    assessment: "Should I update src/payments.ts instead of creating a new file?",
    option_details: [
      { label: "Update src/payments.ts", tradeoff: "Keeps billing logic consolidated", recommended: true },
      { label: "Create src/billing.ts", tradeoff: "Splits module into a separate file", recommended: false },
    ],
  };

  expect(isSubagentDecisionOption(structuredQuestion.option_details[0])).toBe(true);
  expect(isSubagentDecisionOption({ label: "Plain option" })).toBe(true);
  expect(isSubagentDecisionOption({ label: "   " })).toBe(false);
  expect(isSubagentDecisionOption({ label: "Bad", recommended: "yes" })).toBe(false);
  expect(isSubagentDecisionOption({ label: "Bad", tradeoff: 42 })).toBe(false);

  expect(isSubagentPendingQuestion(structuredQuestion)).toBe(true);
  expect(isSubagentPendingQuestion({
    id: "q-legacy",
    context: "Legacy context",
    question: "Continue?",
    options: ["Yes", "No"],
    asked_at: 100,
  })).toBe(true);
  expect(isSubagentPendingQuestion({ ...structuredQuestion, situation: 123 })).toBe(false);
  expect(isSubagentPendingQuestion({ ...structuredQuestion, background: null })).toBe(false);
  expect(isSubagentPendingQuestion({ ...structuredQuestion, assessment: [] })).toBe(false);
  expect(isSubagentPendingQuestion({
    ...structuredQuestion,
    option_details: [{ label: "" }],
  })).toBe(false);

  expect(isSubagentTask({ ...running, delivery_mode: "inline_turn" })).toBe(true);
  expect(isSubagentTask({ ...running, delivery_mode: "announce" })).toBe(true);
  expect(isSubagentTask({ ...running, delivery_mode: null })).toBe(true);
  expect(isSubagentTask({ ...running, delivery_mode: undefined })).toBe(true);
  expect(isSubagentTask({ ...running, delivery_mode: "invalid_mode" })).toBe(false);
  expect(isSubagentTask({
    ...running,
    state: "waiting_input",
    delivery_mode: "inline_turn",
    pending_question: structuredQuestion,
  })).toBe(true);
});
