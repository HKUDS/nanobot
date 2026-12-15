import { expect, mock, test } from "bun:test";
import { ClientSubagentTasks } from "../../packages/client-core/client-subagent-tasks.ts";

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
  const store = new ClientSubagentTasks({ now: () => 123, read, cancel, watch });
  const open = (session = key) => {
    const view = store.view(session, "token", true);
    const notify = mock(() => view.getSnapshot());
    const close = view.subscribe(notify);
    view.setReady(true);
    return { ...view, notify, close };
  };
  return { store, open, read, cancel, watch, release };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("shares task snapshots, title updates, and promotion across views", async () => {
  const { store, open, read, watch, release } = setup();
  const a = open();
  const b = open();
  await flush();
  expect(watch).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  const initial = a.getSnapshot();
  expect(initial).toBe(b.getSnapshot());
  expect(initial.tasks[0].observedAtMs).toBe(123);
  store.observe(key, running);
  expect(a.getSnapshot()).toBe(initial);
  // Native title rename at same revision still updates both panes.
  store.observe(key, { ...running, title: "Renamed inspect" });
  expect(a.getSnapshot().tasks[0].title).toBe("Renamed inspect");
  expect(b.getSnapshot().tasks[0].title).toBe("Renamed inspect");
  a.close();
  store.observe(key, { ...running, revision: 2 });
  expect(a.notify).toHaveBeenCalledTimes(2);
  expect(b.notify).toHaveBeenCalledTimes(3);
  b.close();
  expect(release).toHaveBeenCalledTimes(1);
  store.observe(key, done);
  const resumed = open();
  const completed = resumed.getSnapshot();
  await flush();
  expect(read).toHaveBeenCalledTimes(2);
  expect(resumed.getSnapshot()).toBe(completed);
  expect(completed.tasks[0].result).toBe("Verified");
  expect(initial.tasks[0].state).toBe("running");
  // Promoting a completed task updates the snapshot and rejects stale unpromoted overwrites.
  resumed.observe({ ...done, revision: 4, promoted: true });
  expect(resumed.getSnapshot().tasks[0].promoted).toBe(true);
  store.observe(key, { ...done, revision: 5, promoted: false });
  expect(resumed.getSnapshot().tasks[0].promoted).toBe(true);
  resumed.close();
});

test("serializes refreshes and shares a pending cancellation without overwriting a newer result", async () => {
  const { store, open, read, cancel, watch } = setup();
  const pending = Promise.withResolvers();
  read.mockImplementationOnce(() => pending.promise);
  const a = open();
  const b = open();
  await flush();
  const refresh = watch.mock.calls[0][2];
  refresh();
  refresh();
  store.observe(key, running);
  const reply = Promise.withResolvers();
  cancel.mockImplementation(() => reply.promise);
  const stopping = a.stop("one");
  expect(b.getSnapshot().stoppingId).toBe("one");
  const duplicate = b.stop("one");
  a.close();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  store.observe(key, done);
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
  store.observe(key, { ...running, title: "New history" });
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
