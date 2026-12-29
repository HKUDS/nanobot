import { MailLargeIcon } from "@/icons";
import type { ChannelUiContribution } from "@/channel-plugins/types";
import { type ChannelProviderPresetDefinition, chatAppGuideUrl } from "@/channel-plugins/catalog";
const K = (name: string) => `channels.email.${name}`;
const preset = (id: string, imapHost: string, smtpHost: string): ChannelProviderPresetDefinition => ({
  id, values: { [K("imapHost")]: imapHost, [K("imapPort")]: "993", [K("smtpHost")]: smtpHost, [K("smtpPort")]: "587" },
});
const group = (section: string, ...names: string[]) => names.map(name => ({ key: K(name), section }));
export default {
  presentation: {
    icon: MailLargeIcon, displayName: "Email", initials: "EM", color: "#64748B",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("email"),
      presets: [
        preset("gmail", "imap.gmail.com", "smtp.gmail.com"),
        preset("outlook", "outlook.office365.com", "smtp.office365.com"),
        preset("icloud", "imap.mail.me.com", "smtp.mail.me.com"),
      ],
      fields: [
        ...group("account", "consentGranted"), ...group("receiving", "imapHost", "imapUsername", "imapPassword"),
        ...group("sending", "smtpHost", "smtpUsername", "smtpPassword"),
        ...group("connection", "imapPort", "imapMailbox", "imapUseSsl", "smtpPort", "smtpUseTls", "smtpUseSsl", "fromAddress"),
        ...group("behavior", "pollIntervalSeconds", "autoReplyEnabled", "markSeen", "postAction"),
        { key: K("postActionMoveMailbox"), section: "behavior", visibleWhen: v => v[K("postAction")] === "move" },
        { key: K("postActionExpunge"), section: "behavior", visibleWhen: v => v[K("postAction")] === "delete" },
        { key: K("postActionIgnoreSkipped"), section: "behavior", visibleWhen: v => Boolean(v[K("postAction")]) },
        ...group("behavior", "subjectPrefix"), ...group("access", "allowFrom"),
        ...group("security", "verifyDkim", "verifySpf"),
        { key: K("trustedAuthservIds"), section: "security", primaryWhen: v => v[K("verifyDkim")] !== "false" || v[K("verifySpf")] !== "false" },
        ...group("advanced", "maxBodyChars", "allowedAttachmentTypes", "maxAttachmentSize", "maxAttachmentsPerEmail")
      ],
    },
  },
} satisfies ChannelUiContribution;
