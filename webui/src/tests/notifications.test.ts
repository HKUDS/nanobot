import { describe, expect, it } from "vitest";
import fixtures from "../../../packages/client-events/fixtures.json";
import { acceptsCompactionPhase, decodeNotification } from "../../../packages/client-events/notifications";

describe("shared notification contract", () => {
  it("validates Python wire fixtures, rejects malformed payloads, and ignores other event families", () => {
    const retry = { event: "retry_status", chat_id: "chat", state: "waiting",
      attempt: 1, max_attempts: 4, error_kind: "connection", retry_after_s: 2 };
    for (const invalid of [
      { attempt: 0 }, { attempt: 1.5 }, { max_attempts: 0 }, { max_attempts: NaN },
      { retry_after_s: -1 }, { retry_after_s: Infinity }, { state: "unknown" },
    ]) expect(decodeNotification({ ...retry, ...invalid }), JSON.stringify(invalid)).toBeNull();

    for (const [index, event] of fixtures.entries()) {
      expect(decodeNotification(event), `fixture ${index}`).toEqual(event);
      expect(decodeNotification({ ...event, turn_id: "turn" }), `fixture ${index} turn_id`).toMatchObject(event);
      expect(decodeNotification({ ...event, chat_id: 42 }), `fixture ${index} chat_id`).toBeNull();
      expect(decodeNotification({ ...event, turn_id: 42 }), `fixture ${index} bad turn_id`).toBeNull();
    }

    expect(decodeNotification({ event: "delta", text: "hello" })).toBeUndefined();
    expect(decodeNotification({ ...fixtures[0], phase: "unknown" })).toBeNull();
    expect(decodeNotification({ ...fixtures[0], compaction_id: "" })).toBeNull();
    for (const reason of [null, 42, "unknown"]) {
      expect(decodeNotification({ ...fixtures[0], reason }), String(reason)).toBeNull();
    }
  });

  it("allows one terminal transition, including terminal-first hydration", () => {
    for (const phase of ["started", "succeeded", "failed", "cancelled"] as const) {
      expect(acceptsCompactionPhase(undefined, phase)).toBe(true);
      expect(acceptsCompactionPhase("started", phase)).toBe(phase !== "started");
      for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
        expect(acceptsCompactionPhase(terminal, phase)).toBe(false);
      }
    }
  });
});
