import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ClientRunLedger } from "../../../packages/client-core/client-run-ledger.ts";

const GOALS = {
  0: undefined,
  1: { active: true, objective: "g1" },
  2: { active: true, objective: "g2" },
  3: { active: false },
};

const nodes = new Map(), edges = [];
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  const edge = line.match(/^(-?\d+) -> (-?\d+) \[label="(\w+)"/);
  if (edge) edges.push(edge.slice(1));
  const node = line.match(/^(-?\d+) \[label="(.*)"/);
  if (!node) continue;
  const fields = Object.fromEntries(
    [...node[2].matchAll(/(\w+) = (?:\\"(\w+)\\"|(\{[^}]*\})|(TRUE|FALSE)|(\d+))/g)]
      .map(([, key, word, set, bool, num]) => [
        key,
        word ?? (set ? [...set.matchAll(/\d+/g)].map(m => Number(m[0])) : bool ? bool === "TRUE" : Number(num)),
      ]),
  );
  nodes.set(node[1], fields);
}
assert.ok(nodes.size > 0, "empty state graph");
assert.ok(edges.length > 0, "empty edge list");
const paths = new Map([[nodes.keys().next().value, []]]);
for (const [from, to, action] of edges) {
  if (!paths.has(to)) paths.set(to, [...paths.get(from), [from, to, action]]);
}
assert.equal(paths.size, nodes.size);

function hasEffect(effects, kind, turnId) {
  return effects.some(effect => effect.kind === kind && (turnId === undefined || effect.turnId === turnId || effect.turnIds?.includes(turnId)));
}

function replay(path) {
  const ledger = new ClientRunLedger();
  const chatSnapshots = [];
  const activeEvents = [];
  ledger.subscribe("a", () => chatSnapshots.push(ledger.getSnapshot("a")));
  ledger.subscribeActive((chatId, active) => activeEvents.push([chatId, active, ledger.getActiveSnapshot()]));

  for (const [from, to, action] of path) {
    const a = nodes.get(from);
    const b = nodes.get(to);
    const beforeSnapshot = ledger.getSnapshot("a");
    let effects = [];
    let forward;
    let accepted;

    switch (action) {
      case "SubmitCandidate1":
        effects = ledger.transition({ kind: "submit", chatId: "a", turnId: "1", role: "candidate-owner" });
        break;
      case "Write1":
        effects = ledger.transition({ kind: "written", chatId: "a", turnId: "1" });
        break;
      case "Running1": {
        const res = ledger.observe({ chatId: "a", turnId: "1", kind: "status", activity: "running", startedAt: 100, goalState: GOALS[1] });
        forward = res.forward;
        effects = res.effects;
        const dropped = a.closed.includes(1) || a.fenced.includes(1);
        assert.equal(forward, dropped ? "drop" : "normal", action);
        if (!dropped && a.phase1 === "queued") assert.ok(hasEffect(effects, "discard-send", "1"));
        break;
      }
      case "Completed1": {
        const res = ledger.observe({ chatId: "a", turnId: "1", kind: "completed", goalState: GOALS[3] });
        forward = res.forward;
        effects = res.effects;
        const fenced = a.fenced.includes(1);
        const superseded = !fenced && a.latest !== 0 && a.latest !== 1;
        assert.equal(forward, fenced || superseded ? "drop" : "normal", action);
        if (!fenced) {
          assert.ok(hasEffect(effects, "discard-send", "1"));
          assert.ok(hasEffect(effects, "completion"));
        }
        break;
      }
      case "SubmitCandidate2":
        effects = ledger.transition({ kind: "submit", chatId: "a", turnId: "2", role: "candidate-owner" });
        break;
      case "SubmitSupplement2":
        effects = ledger.transition({ kind: "submit", chatId: "a", turnId: "2", role: "supplement" });
        break;
      case "Write2":
        effects = ledger.transition({ kind: "written", chatId: "a", turnId: "2" });
        break;
      case "Running2": {
        const res = ledger.observe({ chatId: "a", turnId: "2", kind: "status", activity: "running", startedAt: 200, goalState: GOALS[2] });
        forward = res.forward;
        effects = res.effects;
        const dropped = a.closed.includes(2) || a.fenced.includes(2);
        assert.equal(forward, dropped ? "drop" : "normal", action);
        if (!dropped && a.phase2 === "queued") assert.ok(hasEffect(effects, "discard-send", "2"));
        break;
      }
      case "Completed2": {
        const res = ledger.observe({ chatId: "a", turnId: "2", kind: "completed", goalState: GOALS[3] });
        forward = res.forward;
        effects = res.effects;
        const fenced = a.fenced.includes(2);
        const superseded = !fenced && a.latest !== 0 && a.latest !== 2;
        assert.equal(forward, fenced || superseded ? "drop" : "normal", action);
        if (!fenced) {
          assert.ok(hasEffect(effects, "discard-send", "2"));
          assert.ok(hasEffect(effects, "completion"));
        }
        break;
      }
      case "Absorb2Into1": {
        const res = ledger.observe({ chatId: "a", turnId: "2", kind: "admission", owner: { turnId: "1", startedAt: 100 } });
        forward = res.forward;
        effects = res.effects;
        const fenced2 = a.fenced.includes(2);
        const ownerDone = a.closed.includes(1) || a.fenced.includes(1);
        assert.equal(forward, fenced2 ? "drop" : ownerDone ? "without-owner" : "normal", action);
        if (!fenced2 && a.role2 === "candidate") {
          assert.ok(hasEffect(effects, "discard-send", "2"));
          if (ownerDone) assert.ok(hasEffect(effects, "prune-inbound", "2"));
        }
        if (!fenced2 && a.role2 === "supplement" && a.phase2 === "queued") {
          assert.ok(hasEffect(effects, "discard-send", "2"));
        }
        break;
      }
      case "Reject2": {
        const res = ledger.observe({ chatId: "a", turnId: "2", kind: "rejection" });
        forward = res.forward;
        effects = res.effects;
        const dropped = a.closed.includes(2) || a.fenced.includes(2);
        assert.equal(forward, dropped ? "drop" : "normal", action);
        if (!dropped) {
          assert.ok(hasEffect(effects, "discard-send", "2"));
          assert.ok(hasEffect(effects, "prune-inbound", "2"));
        }
        break;
      }
      case "UnnamedRunning": {
        const res = ledger.observe({ chatId: "a", turnId: null, kind: "status", activity: "running", startedAt: 50 });
        forward = res.forward;
        effects = res.effects;
        assert.equal(forward, "normal", action);
        break;
      }
      case "UnnamedIdle": {
        const res = ledger.observe({ chatId: "a", turnId: null, kind: "status", activity: "idle" });
        forward = res.forward;
        effects = res.effects;
        assert.equal(forward, a.latest !== 0 ? "drop" : "normal", action);
        assert.ok(hasEffect(effects, "completion"));
        break;
      }
      case "TransportLost":
        effects = ledger.transition({ kind: "transport-lost" });
        assert.deepEqual(effects, []);
        break;
      case "ReattachNone":
      case "Reattach1": {
        const liveTurnIds = action === "Reattach1" ? ["1"] : [];
        effects = ledger.transition({ kind: "reattach", chatId: "a", liveTurnIds });
        const r1 = a.check1 && !liveTurnIds.includes("1");
        const r2 = a.check2 && !liveTurnIds.includes("2");
        if (r1) assert.ok(hasEffect(effects, "prune-lifecycle-inbound", "1"));
        if (r2) assert.ok(hasEffect(effects, "prune-lifecycle-inbound", "2"));
        if (!r1 && !r2) assert.equal(hasEffect(effects, "prune-lifecycle-inbound"), false);
        break;
      }
      case "Lifecycle1":
        effects = ledger.transition({ kind: "settle-completed-lifecycle", chatId: "a", completedTurnIds: ["1"] });
        assert.ok(hasEffect(effects, "prune-lifecycle-inbound", "1"));
        break;
      case "Fence1":
        effects = ledger.transition({ kind: "fence", chatId: "a", completedTurnIds: ["1"] });
        assert.ok(hasEffect(effects, "prune-inbound", "1"));
        break;
      case "CanonicalPending1":
      case "CanonicalIdle1Unobserved":
      case "CanonicalIdle1Observed2": {
        const hasPendingToolCalls = action === "CanonicalPending1";
        const observedTurnIds = action === "CanonicalIdle1Observed2" ? ["2"] : [];
        const res = ledger.applyCanonical({
          chatId: "a",
          generation: beforeSnapshot.generation,
          completedTurnIds: ["1"],
          snapshot: { observedTurnIds, hasPendingToolCalls, activeTurnId: null },
        });
        accepted = res.accepted;
        effects = res.effects;
        const clock1 = a.latest === 1 ? 0 : a.clock;
        const expectAccepted = (a.ord2 === 0 || a.fenced.includes(2)) && !(clock1 !== 0 && a.latest === 0 && hasPendingToolCalls);
        assert.equal(accepted, expectAccepted, action);
        assert.ok(hasEffect(effects, "prune-inbound", "1"));
        if (expectAccepted && a.role2 === "supplement" && !hasPendingToolCalls && (observedTurnIds.includes("2") || a.phase2 === "unknown")) {
          assert.ok(hasEffect(effects, "discard-send", "2"));
        }
        break;
      }
      case "LateActivity1": {
        const res = ledger.observe({ chatId: "a", turnId: "1", kind: "activity" });
        forward = res.forward;
        effects = res.effects;
        assert.equal(forward, a.fenced.includes(1) ? "drop" : "normal", action);
        break;
      }
      case "LocalStop":
        effects = ledger.transition({ kind: "local-stop", chatId: "a" });
        break;
      default:
        assert.fail(action);
    }

    const snap = ledger.getSnapshot("a");
    const unsettled = b.ord1 > 0 || b.ord2 > 0;
    const active = b.anonymous || b.clock > 0 || unsettled;
    assert.equal(snap.active, active, `${action}: active`);
    assert.equal(snap.unsettled, unsettled, `${action}: unsettled`);
    assert.equal(snap.generation, b.generation, `${action}: generation`);
    assert.equal(snap.latestTurnId, b.latest === 0 ? null : String(b.latest), `${action}: latestTurnId`);
    assert.equal(snap.startedAt, b.clock === 0 ? null : b.clock, `${action}: startedAt`);
    assert.deepEqual(snap.goalState, GOALS[b.goal], `${action}: goalState`);
    assert.deepEqual(ledger.getActiveSnapshot(), active ? ["a"] : [], `${action}: activeSnapshot`);
    assert.deepEqual(ledger.unresolvedChatIds(), active ? ["a"] : [], `${action}: unresolvedChatIds`);
    assert.equal(ledger.isCompleted({ chatId: "a", turnId: "1" }), b.closed.includes(1) || b.fenced.includes(1), `${action}: isCompleted(1)`);
    assert.equal(ledger.isCompleted({ chatId: "a", turnId: "2" }), b.closed.includes(2) || b.fenced.includes(2), `${action}: isCompleted(2)`);
    assert.equal(ledger.hasPendingSend({ chatId: "a", turnId: "1" }), b.role1 !== "none", `${action}: hasPendingSend(1)`);
    assert.equal(ledger.hasPendingSend({ chatId: "a", turnId: "2" }), b.role2 !== "none", `${action}: hasPendingSend(2)`);
    const runChanged = snap.active !== beforeSnapshot.active || snap.startedAt !== beforeSnapshot.startedAt
      || snap.unsettled !== beforeSnapshot.unsettled || snap.latestTurnId !== beforeSnapshot.latestTurnId
      || snap.generation !== beforeSnapshot.generation;
    assert.equal(hasEffect(effects, "run-status"), runChanged, `${action}: run-status`);
    if (active !== beforeSnapshot.active) {
      const lastActive = activeEvents.at(-1);
      assert.deepEqual(lastActive, ["a", active, active ? ["a"] : []], `${action}: activeListener`);
    }
    if (runChanged || snap.goalState !== beforeSnapshot.goalState) {
      assert.equal(chatSnapshots.at(-1), snap, `${action}: chatListener`);
    }
  }
}

for (const edge of edges) replay([...paths.get(edge[0]), edge]);
console.log(`Replayed ${edges.length} labeled edges from ${nodes.size} states against ClientRunLedger`);
