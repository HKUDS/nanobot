import { describe, expect, it } from "vitest";

import { isLoopbackHost } from "@/lib/network";

describe("isLoopbackHost", () => {
  it("accepts explicit loopback hosts", () => {
    for (const host of ["localhost", "LOCALHOST.", "127.0.0.1", "127.0.0.2", "::1", "[::1]"]) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
  });

  it("rejects non-loopback network hosts", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "api.internal", "example.com"]) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});
