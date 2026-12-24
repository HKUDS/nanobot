import { expect, mock, test } from "bun:test";
import { ClientSessionCatalog } from "../../packages/client-core/client-session-catalog.ts";

const channel = {
  key: "telegram:123:topic:5", kind: "channel", channel: "telegram", chatId: "channel.opaque_1",
  preview: "Hello", createdAt: null, updatedAt: null, handle: { id: "id", name: "topic" },
};
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(seed = []) {
  const release = mock();
  const host = {
    read: mock(async () => []), save: mock(), watch: mock(() => release),
    now: () => "2026-01-01", fork: mock(async () => "fork"),
    create: mock(), switchPreset: mock(), connected: () => true,
    delete: mock(async () => ({ deleted: true })), evict: mock(),
  };
  const catalog = new ClientSessionCatalog(host, seed);
  return { catalog, host, release };
}

test("publishes complete archive and alias changes together and rejects a late active-only read", async () => {
  const { catalog, host, release } = setup();
  const pending = Promise.withResolvers();
  const archived = { ...channel, archived: true };
  host.read.mockReturnValueOnce(pending.promise).mockResolvedValue([archived]);
  const observed = [];
  const active = catalog.subscribe("token", false, () => {
    const { sessions, archivedKeys } = catalog.getSnapshot();
    observed.push([sessions[0]?.key, archivedKeys[0], catalog.sessionKeyForChat(channel.chatId)]);
  });
  expect(catalog.sessionKeyForChat(channel.chatId)).toBeNull();
  expect(catalog.sessionKeyForChat("one:two")).toBe("websocket:one:two");
  const full = catalog.subscribe("token", true, () => {});
  const second = catalog.subscribe("token", true, () => {});
  await flush();
  expect(host.watch).toHaveBeenCalledTimes(1);
  expect(host.read.mock.calls).toEqual([["token", false], ["token", true]]);
  expect(observed).toEqual([[channel.key, channel.key, channel.key]]);
  const snapshot = catalog.getSnapshot();
  expect(snapshot.archivesLoaded).toBe(true);
  expect(Object.isFrozen(snapshot.sessions[0].handle)).toBe(true);
  pending.resolve([channel]);
  await flush();
  expect(catalog.getSnapshot()).toBe(snapshot);
  full();
  await catalog.refresh();
  expect(catalog.getSnapshot().sessions).toBe(snapshot.sessions);
  expect(host.save).toHaveBeenCalledTimes(1);
  host.read.mockResolvedValue([]);
  second();
  await flush();
  expect(host.read).toHaveBeenLastCalledWith("token", false);
  expect(catalog.getSnapshot().archivesLoaded).toBe(false);
  expect(observed.at(-1)).toEqual([undefined, undefined, null]);
  expect(release).not.toHaveBeenCalled();
  active();
  expect(release).toHaveBeenCalledTimes(1);
});

test("detaching invalidates unfinished reads, without clearing the last good snapshot or another client", async () => {
  const { catalog, host } = setup([channel]);
  const pending = Promise.withResolvers();
  host.read.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("offline"));
  const close = catalog.subscribe("old", false, () => {});
  close();
  const reopen = catalog.subscribe("new", false, () => {});
  await flush();
  pending.resolve([]);
  await flush();
  expect(host.read).toHaveBeenLastCalledWith("new", false);
  expect(catalog.getSnapshot().error).toBe("offline");
  expect(catalog.sessionKeyForChat(channel.chatId)).toBe(channel.key);
  expect(setup().catalog.sessionKeyForChat(channel.chatId)).toBeNull();
  expect(host.save).not.toHaveBeenCalled();
  reopen();
});

test("deletion fences only the removed key and only for the outstanding read", async () => {
  const { catalog, host } = setup([channel]);
  const pending = Promise.withResolvers();
  host.read.mockReturnValueOnce(pending.promise).mockResolvedValue([channel]);
  const close = catalog.subscribe("token", false, () => {});
  await catalog.deleteChat(channel.key);
  expect(catalog.sessionKeyForChat(channel.chatId)).toBeNull();
  expect(host.evict).toHaveBeenCalledWith(channel.key);
  const other = { ...channel, chatId: "channel.other", key: "telegram:456" };
  pending.resolve([channel, other]);
  await flush();
  expect(catalog.getSnapshot().sessions).toEqual([other]);
  await catalog.refresh();
  expect(catalog.sessionKeyForChat(channel.chatId)).toBe(channel.key);
  close();
});

test("retains forks between observers and claims a failed preset draft only once", async () => {
  const { catalog, host } = setup();
  const close = catalog.subscribe("token", false, () => {});
  await catalog.forkChat("source", 2, "Branch");
  expect(host.fork).toHaveBeenCalledWith("source", 2, "Branch");
  host.create.mockResolvedValueOnce("draft").mockResolvedValueOnce("other");
  host.switchPreset.mockRejectedValueOnce(new Error("failed")).mockResolvedValue("fast");
  await expect(catalog.createChat(null, "fast")).rejects.toThrow("failed");
  close();
  const reopen = catalog.subscribe("token", false, () => {});
  const ids = await Promise.all([catalog.createChat(null, "fast"), catalog.createChat(null, "fast")]);
  expect(ids).toEqual(["draft", "other"]);
  expect(catalog.getSnapshot().sessions.at(-1).title).toBe("Branch");
  expect(catalog.forgetOptimisticChats(["websocket:fork", "unknown"])).toEqual(new Set(["websocket:fork"]));
  expect(catalog.getSnapshot().sessions).toHaveLength(2);
  reopen();
});

test("reuses unchanged frozen rows via structural comparison and replaces rows when nested fields change", async () => {
  const baseRow = {
    key: "websocket:s1",
    chatId: "s1",
    channel: "websocket",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:01:00Z",
    title: "Session 1",
    preview: "Hello",
    modelPreset: "default",
    modelOptions: { reasoning_effort: "high", codex_fast_mode: false },
    recoveryState: { status: "awaiting_user", recovery_id: "rec-1", attempts: 1 },
    workspaceScope: {
      project_path: "/repo",
      project_name: "repo",
      access_mode: "restricted",
      sandbox_status: {
        restrict_to_workspace: true,
        workspace_root: "/repo",
        level: "strict",
        enforced: true,
        provider: "bwrap",
        provider_label: "bwrap",
        summary: "ok",
      },
    },
    handle: { id: "h1", name: "alpha" },
  };
  const { catalog, host } = setup();
  host.read.mockResolvedValueOnce([structuredClone(baseRow)]);
  const close = catalog.subscribe("token", false, () => {});
  await flush();
  const firstRow = catalog.getSnapshot().sessions[0];

  // Identical payload with different key insertion order / undefined optional fields reuses object identity.
  host.read.mockResolvedValueOnce([{
    ...structuredClone(baseRow),
    parentHandle: undefined,
    modelOptions: { codex_fast_mode: false, reasoning_effort: "high" },
  }]);
  await catalog.refresh();
  expect(catalog.getSnapshot().sessions[0]).toBe(firstRow);

  // Changing a nested sandbox_status field emits a new frozen row.
  const updated = structuredClone(baseRow);
  updated.workspaceScope.sandbox_status.level = "off";
  host.read.mockResolvedValueOnce([updated]);
  await catalog.refresh();
  const nextRow = catalog.getSnapshot().sessions[0];
  expect(nextRow).not.toBe(firstRow);
  expect(nextRow.workspaceScope.sandbox_status.level).toBe("off");
  expect(Object.isFrozen(nextRow.workspaceScope.sandbox_status)).toBe(true);
  close();
});
