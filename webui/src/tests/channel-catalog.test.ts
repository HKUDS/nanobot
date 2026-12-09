import { describe, expect, it } from "vitest";

import { channelUiPresentation } from "@/channel-plugins/registry";

const SLACK_SOCKET_MODE_MANIFEST = channelUiPresentation("slack")?.setup?.actions?.find(
  (action) => action.id === "slack-manifest",
)?.copyText;

describe("Slack setup manifest", () => {
  it("subscribes to required Socket Mode events", () => {
    for (const event of ["app_mention", "message.channels", "message.groups", "message.im", "message.mpim"]) {
      expect(SLACK_SOCKET_MODE_MANIFEST, `missing event ${event}`).toContain(`      - ${event}`);
    }
  });

  it("requests required bot OAuth scopes", () => {
    for (const scope of [
      "app_mentions:read",
      "channels:history",
      "channels:read",
      "chat:write",
      "files:read",
      "files:write",
      "groups:history",
      "groups:read",
      "im:history",
      "im:write",
      "mpim:history",
      "reactions:write",
      "users:read",
    ]) {
      expect(SLACK_SOCKET_MODE_MANIFEST, `missing scope ${scope}`).toContain(`      - ${scope}`);
    }
  });
});
