import { describe, expect, it } from "vitest";

import {
  formatCompactWebUrl,
  parseSafeActivityHttpUrl,
} from "@/components/thread/activity/web-url";

describe("activity web URLs", () => {
  it("keeps public HTTP URLs, removes query noise, and strips credentials", () => {
    const plain = parseSafeActivityHttpUrl("https://www.example.com/docs/?token=private#section");
    expect(plain).not.toBeNull();
    expect(formatCompactWebUrl(plain!)).toBe("example.com/docs");

    const credentialed = parseSafeActivityHttpUrl(
      "https://user:password@example.com/docs?access_token=private#section",
    );
    expect(credentialed?.href).toBe("https://example.com/docs");
    expect(formatCompactWebUrl(credentialed!)).toBe("example.com/docs");
  });

  it("rejects private and loopback network targets", () => {
    const privateTargets = [
      "http://localhost:3000",
      "http://service.internal",
      "http://printer.lan",
      "http://127.0.0.1",
      "http://10.0.0.1",
      "http://169.254.169.254/latest/meta-data",
      "http://172.16.0.1",
      "http://192.168.1.1",
      "http://[::1]",
      "http://[::ffff:127.0.0.1]",
    ];
    for (const value of privateTargets) {
      expect(parseSafeActivityHttpUrl(value), value).toBeNull();
    }
  });
});
