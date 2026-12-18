import { devices, expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

const settings = "/#/settings?section=appearance";
const sections = { name: "Settings sections" };
const signOut = { name: "Sign out", exact: true };

for (const token of ["", "nanobot-window/overlay-left", "nanobot-window/standard"]) {
  test.describe(token || "ordinary browser", () => {
    test.use({ userAgent: [devices["Desktop Chrome"].userAgent, token].filter(Boolean).join(" ") });

    test("offers sign-out only for a user-managed session", async ({ page }) => {
      await installArchiveCatalog(page);
      // A browser can connect to the same password-protected gateway as the desktop window.
      await page.route("**/webui/bootstrap*", route => {
        if (route.request().headers()["x-nanobot-auth"] !== "fixture") return route.fulfill({ status: 401 });
        return route.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/archive-events", runtime_surface: "native" } });
      });
      await page.goto(settings + "&bootstrapSecret=fixture");
      await page.locator("[data-settings-scrollport]").waitFor();
      await expect(page.getByRole("navigation", sections)).toBeVisible();
      if (token) {
        await expect(page.getByRole("button", signOut)).toHaveCount(0);
        await page.reload();
        await expect(page.getByRole("navigation", sections)).toBeVisible();
        await expect(page.getByRole("button", signOut)).toHaveCount(0);
      } else {
        await page.getByRole("button", signOut).click();
        const password = page.locator("#webui-access-password");
        await expect(password).toBeVisible();
        await page.reload();
        await expect(password).toBeVisible();
        await password.fill("fixture");
        await password.press("Enter");
        await expect(page.getByRole("button", signOut)).toBeVisible();
      }
    });
  });
}

test.describe("remote view inside the desktop window", () => {
  test.use({ userAgent: devices["Desktop Chrome"].userAgent + " nanobot-window/standard" });

  test("keeps its own sign-out action", async ({ page }) => {
    await installArchiveCatalog(page);
    await page.route("**/host-fixture", route => route.fulfill({
      contentType: "text/html", body: `<iframe width="1200" height="768" src="${settings}"></iframe>`,
    }));
    await page.goto("/host-fixture");
    const frame = page.frameLocator("iframe");
    await frame.getByRole("button", signOut).click();
    await expect(frame.locator("#webui-access-password")).toBeVisible();
  });
});
