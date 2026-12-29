import type { ChannelUiContribution } from "@/channel-plugins/types";
import { chatAppGuideUrl } from "@/channel-plugins/catalog";
const K = (name: string) => `channels.mattermost.${name}`;
const group = (section: string, ...names: string[]) => names.map(name => ({ key: K(name), section }));
const dmEnabled = (v: Record<string, string>) => v[K("dm.enabled")] !== "false";
export default {
  presentation: {
    logoUrl: "/brand/channels/mattermost.svg", displayName: "Mattermost", initials: "MM", color: "#1C58D9",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("mattermost"),
      fields: [
        { key: K("serverUrl"), section: "connection" }, { key: K("teamId"), section: "account" },
        { key: K("token"), section: "credentials" }, ...group("access", "allowFrom", "allowFromMatchMode"),
        { key: K("groupAllowFrom"), section: "access", visibleWhen: v => v[K("groupPolicy")] === "allowlist" || v[K("groupPolicyInThread")] === "allowlist" },
        { key: K("dm.enabled"), section: "access" },
        { key: K("dm.policy"), section: "access", visibleWhen: dmEnabled },
        { key: K("dm.allowFrom"), section: "access", visibleWhen: v => dmEnabled(v) && v[K("dm.policy")] === "allowlist" },
        ...group("behavior", "groupPolicy", "groupPolicyInThread", "replyInThread", "includeThreadContext"),
        { key: K("threadContextLimit"), section: "behavior", visibleWhen: v => v[K("includeThreadContext")] !== "false" },
        ...group("behavior", "streaming", "reactEmoji", "doneEmoji", "sendProgress", "sendToolHints")
      ],
    },
  },
} satisfies ChannelUiContribution;
