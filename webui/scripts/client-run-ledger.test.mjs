import { expect, mock, test } from "bun:test";
import { ClientRunLedger } from "../../packages/client-core/client-run-ledger.ts";

const turn = { chatId: "a", turnId: "first" };
const running = { ...turn, kind: "status", activity: "running", startedAt: 100 };

test("publishes both snapshots before waking either view and skips unchanged reads", () => {
  const store = new ClientRunLedger();
  const idle = store.getSnapshot("a");
  const sidebar = mock(() => store.getSnapshot("a"));
  const chat = mock(() => store.getActiveSnapshot());
  const other = mock(() => {});
  store.subscribeActive(sidebar);
  const unsubscribe = store.subscribe("a", chat);
  store.subscribe("b", other);
  const mirror = mock(() => {});
  store.subscribe("a", mirror);

  store.observe(running);
  const activeIds = store.getActiveSnapshot();
  expect(activeIds).toEqual(["a"]);
  expect(chat).toHaveReturnedWith(activeIds);
  expect(sidebar).toHaveReturnedWith(store.getSnapshot("a"));
  const goal = { active: true, objective: "Finish" };
  store.observe({ ...turn, kind: "progress", goalState: goal });
  const active = store.getSnapshot("a");
  store.observe({ ...turn, kind: "activity" });
  store.observe({ ...turn, kind: "progress", goalState: { ...goal } });
  expect(store.getSnapshot("a")).toBe(active);
  expect(store.getActiveSnapshot()).toBe(activeIds);
  expect(chat).toHaveBeenCalledTimes(2);
  expect(sidebar).toHaveBeenCalledTimes(1);

  unsubscribe();
  store.observe({ ...turn, kind: "completed", goalState: { active: false } });
  expect(sidebar.mock.results.at(-1).value).toMatchObject({ active: false, goalState: { active: false } });
  expect(store.getActiveSnapshot()).toEqual([]);
  expect(chat).toHaveBeenCalledTimes(2);
  expect(mirror).toHaveBeenCalledTimes(3);
  expect(other).not.toHaveBeenCalled();
  expect(idle.active).toBe(false);
  expect(active.goalState).toEqual(goal);
  expect(Object.isFrozen(active.goalState)).toBe(true);
});

test("a late completion cannot replace the next goal, and forgetting a chat resets both views", () => {
  const store = new ClientRunLedger();
  const idle = store.getSnapshot("a");
  store.observe(running);
  store.observe({ ...running, turnId: "second", startedAt: 200 });
  store.observe({ ...turn, turnId: "second", kind: "progress", goalState: { active: true } });
  const current = store.getSnapshot("a");
  store.observe({ ...turn, kind: "completed", goalState: { active: false } });
  expect(store.getSnapshot("a")).toBe(current);
  expect(new ClientRunLedger().getSnapshot("a").active).toBe(false);
  store.transition({ kind: "forget", chatId: "a" });
  expect(store.getSnapshot("a")).toBe(idle);
  expect(store.getActiveSnapshot()).toEqual([]);
});
