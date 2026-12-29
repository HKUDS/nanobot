import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";
const K = (name: string) => `channels.matrix.${name}`;
const group = (section: string, ...names: string[]) => names.map(name => ({ key: K(name), section }));
export default {
  presentation: {
    logoUrl: "/brand/channels/matrix.svg", displayName: "Matrix", initials: "MX", color: "#0DBD8B",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("matrix"),
      fields: [
        { key: K("homeserver"), section: "connection" },
        { key: K("useProxy"), section: "connection", control: "switch" as const },
        { key: K("userId"), section: "account" }, ...group("credentials", "password", "accessToken", "deviceId"),
        { key: K("allowFrom"), section: "access" },
        { key: K("groupAllowFrom"), section: "access", visibleWhen: v => v[K("groupPolicy")] === "allowlist" },
        ...group("behavior", "groupPolicy", "groupPolicyOverrides", "allowRoomMentions", "replyToMessage", "streaming"),
        { key: K("e2eeEnabled"), section: "security" },
        { key: K("sasVerification"), section: "security", visibleWhen: v => v[K("e2eeEnabled")] === "true" },
        ...group("advanced", "syncStopGraceSeconds", "maxMediaBytes", "maxConcurrentMediaDownloads")
      ],
    },
  },
} satisfies ChannelUiContribution;
