import { beforeEach, describe, expect, it } from "vitest";

import { readStartupLayout } from "@/components/StartupSkeleton";
import { readShellRoute, shellRouteHash } from "@/shell-route";

beforeEach(() => {
  window.history.replaceState(null, "", "/#/new");
});

describe("extension shell routes", () => {
  it("round-trips the extension catalog route", () => {
    window.location.hash = "#/extensions";

    const route = readShellRoute();

    expect(route).toMatchObject({
      view: "extensions",
      settingsSection: "extensions",
      extensionId: null,
    });
    expect(shellRouteHash(route)).toBe("#/extensions");
    expect(readStartupLayout(["extensions"]).surface).toBe("extensions");
  });

  it("round-trips an extension detail route", () => {
    window.location.hash = "#/extensions/query%20quota";

    const route = readShellRoute();

    expect(route).toMatchObject({
      view: "extensions",
      settingsSection: "extensions",
      extensionId: "query quota",
    });
    expect(shellRouteHash(route)).toBe("#/extensions/query%20quota");
    expect(readStartupLayout(["extensions"]).surface).toBe("extensions");
  });

  it("maps the extensions settings section to its standalone route", () => {
    window.location.hash = "#/settings?section=extensions";

    expect(readShellRoute()).toMatchObject({
      view: "extensions",
      settingsSection: "extensions",
    });
  });
});
