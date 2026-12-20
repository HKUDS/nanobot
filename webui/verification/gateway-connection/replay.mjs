// Replay a shortest prefix to each reachable state, then each outgoing action.
// TLC 2.19 -dump dot,actionlabels; this is a standalone Bun process, not a test worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NanobotClient } from "../../src/lib/nanobot-client.ts";

const nodes = new Map(), edges = [];
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  const edge = line.match(/^(-?\d+) -> (-?\d+) \[label="(\w+)"/);
  if (edge) edges.push(edge.slice(1));
  const node = line.match(/^(-?\d+) \[label="(.*)"/);
  if (!node) continue;
  const fields = Object.fromEntries([...node[2].matchAll(/(\w+) = ([^\\]+)/g)].map(([, key, value]) => [key, value]));
  const ids = key => [...fields[key].matchAll(/\d+/g)].map(match => Number(match[0]));
  nodes.set(node[1], {
    phase: node[2].match(/phase = \\"(\w+)/)[1], epoch: Number(fields.epoch), request: Number(fields.request),
    auth: ids("auth"), timers: ids("timers"), sockets: ids("sockets"),
  });
}
assert.equal(nodes.size, 268, "expected the complete four-attempt graph");
assert.equal(edges.length, 1130, "missing labeled edges");
const paths = new Map([[nodes.keys().next().value, []]]);
for (const [from, to, action] of edges) {
  if (!paths.has(to)) paths.set(to, [...paths.get(from), [from, to, action]]);
}
assert.equal(paths.size, nodes.size);

async function replay(path) {
  const sockets = {}, auth = {}, timers = {};
  let epoch = 1, request = 0, failWrite = false, deliveredStop = false;
  const savedTimer = globalThis.setTimeout;
  // Retain callbacks even after cancellation, so an already queued callback can run.
  globalThis.setTimeout = (run, ms) => {
    if (ms < 60_000) timers[epoch] = run;
    return 0;
  };
  const client = new NanobotClient({
    url: "ws://host/1",
    onReauth: () => {
      const task = Promise.withResolvers();
      auth[epoch] = task.resolve;
      return task.promise;
    },
    socketFactory(url) {
      assert.equal(url, `ws://host/${epoch}`);
      assert.ok(!sockets[epoch]);
      return sockets[epoch] = {
        readyState: 0, close() { this.readyState = 3; },
        send(text) {
          if (failWrite) throw new Error("write failed");
          if (JSON.parse(text).content === "/stop") deliveredStop = true;
        },
      };
    },
  });
  try {
    client.connect();
    for (const [from, to, action] of path) {
      const a = nodes.get(from), b = nodes.get(to);
      const socket = sockets[a.epoch];
      epoch = b.epoch;
      const consumed = field => a[field].find(id => !b[field].includes(id));
      switch (action) {
        case "Opened":
          if (from === to) {
            for (const id of a.sockets) if (id !== epoch || a.phase === "closed") sockets[id].onopen();
          } else {
            socket.readyState = 1;
            socket.onopen();
          }
          break;
        case "Submit":
          request = epoch;
          void client.newChat(60_000).catch(() => { request = 0; });
          break;
        case "Closing": socket.readyState = 2; break;
        case "Drop": socket.readyState = 3; socket.onclose(); break;
        case "Close": client.close(); break;
        case "RetryNow": client.reconnectNow(); break;
        case "Timer": timers[consumed("timers")](); break;
        case "Authenticated": {
          const id = consumed("auth");
          auth[id](`ws://host/${id}`);
          break;
        }
        case "FailedStop":
          failWrite = a.phase === "open";
          assert.equal(client.sendMessage("same", "/stop"), false);
          failWrite = false;
          break;
        case "Next": assert.equal(from, to); break; // terminal stutter
        default: assert.fail(action);
      }
      await new Promise(resolve => setImmediate(resolve));
      const statuses = { dial: ["connecting"], refresh: ["connecting", "reconnecting"], delay: ["reconnecting"],
        open: ["open"], closing: ["open"], closed: ["closed"] };
      assert.ok(statuses[b.phase].includes(client.status), `${action}: ${client.status} vs ${b.phase}`);
      assert.equal(request, b.request);
      assert.equal(deliveredStop, false);
      assert.equal(Boolean(sockets[epoch]), b.sockets.includes(epoch));
      if (b.phase === "refresh") assert.ok(auth[epoch]);
      if (b.phase === "delay") assert.ok(timers[epoch]);
    }
  } finally {
    client.close();
    globalThis.setTimeout = savedTimer;
  }
}

for (const edge of edges) await replay([...paths.get(edge[0]), edge]);
console.log(`Replayed ${edges.length} labeled edges from ${nodes.size} states against NanobotClient`);
