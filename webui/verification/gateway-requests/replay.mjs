// TLC 2.19 -dump dot,actionlabels. Replay one BFS prefix per state and every outgoing edge.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { GatewayRequests } from "../../../packages/client-core/gateway-requests.ts";

const nodes = new Map(), edges = [];
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  const edge = line.match(/^(-?\d+) -> (-?\d+) \[label="(\w+)"/);
  if (edge) edges.push(edge.slice(1));
  const node = line.match(/^(-?\d+) \[label="(.*)"/);
  if (!node) continue;
  const fields = Object.fromEntries([...node[2].matchAll(/(\w+) = (?:\\"(\w+)\\"|<<([\d, ]*)>>)/g)]
    .map(([, key, word, seq]) => [key, word ?? JSON.parse(`[${seq}]`)]));
  nodes.set(node[1], fields);
}
assert.equal(nodes.size, 1038, "expected the complete three-connection graph");
assert.equal(edges.length, 3155, "missing labeled edges");
const paths = new Map([[nodes.keys().next().value, []]]);
for (const [from, to, action] of edges) {
  if (!paths.has(to)) paths.set(to, [...paths.get(from), [from, to, action]]);
}
assert.equal(paths.size, nodes.size);

async function replay(path) {
  let epoch = 0, id, original;
  const timers = {}, results = {}, cancellations = { write: 0, audio: 0 };
  const writes = [], uploads = [];
  const connection = {
    send(raw) {
      assert.ok(this.writableSession);
      const frame = JSON.parse(raw);
      if (frame.type === "webui_request") {
        assert.equal(frame.request_id, "write");
        original ??= raw;
        assert.equal(raw, original);
        writes.push(epoch);
      } else {
        assert.equal(frame.type, "transcribe_audio");
        assert.equal(frame.request_id, "audio");
        uploads.push(epoch);
      }
      return true;
    },
  };
  const requests = new GatewayRequests(connection, {
    requestId: () => id, fits: () => true,
    schedule(_, run) {
      const key = id;
      assert.ok(!timers[key], "replay must not renew the deadline");
      timers[key] = run;
      return () => { cancellations[key]++; };
    },
  });
  function observe(key, promise) {
    promise.then(value => { results[key] = value; }, error => {
      if (/timed out/.test(error.message)) results[key] = "expired";
      else if (/socket closed/i.test(error.message)) results[key] = "lost";
      else assert.fail(error);
    });
  }
  for (const [, to, action] of path) {
    switch (action) {
      case "Open": connection.writableSession = Symbol(); epoch++; break;
      case "SubmitWrite": id = "write"; observe(id, requests.requestMutation("sidebar.update")); break;
      case "SubmitAudio": id = "audio"; observe(id, requests.transcribeAudio("audio")); break;
      case "Flush": requests.opened(); break;
      case "Drop": case "Close":
        connection.writableSession = undefined;
        requests.disconnected(action === "Drop");
        break;
      case "WriteReply": requests.reply({ event: "webui_response", request_id: "write", ok: true, result: "ok" }); break;
      case "AudioReply": requests.reply({ event: "transcription_result", request_id: "audio", text: "ok" }); break;
      case "ExpireWrite": timers.write(); break;
      case "ExpireAudio": timers.audio(); break;
      case "Stopped": break;
      default: assert.fail(action);
    }
    await Promise.resolve();
    const expected = nodes.get(to);
    assert.deepEqual(writes, expected.writes);
    assert.deepEqual(uploads, expected.uploads);
    for (const key of ["write", "audio"]) {
      const done = ["expired", "lost", "ok"].includes(expected[key]);
      assert.equal(results[key], done ? expected[key] : undefined, `${action} ${key}`);
      assert.equal(cancellations[key], Number(done));
    }
  }
}

for (const edge of edges) await replay([...paths.get(edge[0]), edge]);
console.log(`Replayed ${edges.length} labeled edges from ${nodes.size} states against GatewayRequests`);
