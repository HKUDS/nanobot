import { MailLargeIcon } from "@/icons";

import type { ChannelUiContribution } from "@/channel-plugins/types";
import {
  type ChannelProviderPresetDefinition,
  chatAppGuideUrl,
} from "@/channel-plugins/catalog";

const EMAIL_PROVIDER_PRESETS: ChannelProviderPresetDefinition[] = [
  {
    id: "gmail",
    values: {
      "channels.email.imapHost": "imap.gmail.com",
      "channels.email.imapPort": "993",
      "channels.email.smtpHost": "smtp.gmail.com",
      "channels.email.smtpPort": "587",
    },
  },
  {
    id: "outlook",
    values: {
      "channels.email.imapHost": "outlook.office365.com",
      "channels.email.imapPort": "993",
      "channels.email.smtpHost": "smtp.office365.com",
      "channels.email.smtpPort": "587",
    },
  },
  {
    id: "icloud",
    values: {
      "channels.email.imapHost": "imap.mail.me.com",
      "channels.email.imapPort": "993",
      "channels.email.smtpHost": "smtp.mail.me.com",
      "channels.email.smtpPort": "587",
    },
  },
];

export default {
  presentation: {
    icon: MailLargeIcon,
    displayName: "Email",
    initials: "EM",
    color: "#64748B",
    setup: {
      mode: "credentials",
      docsUrl: chatAppGuideUrl("email"),
      presets: EMAIL_PROVIDER_PRESETS,
      fields: [
        { key: "channels.email.consentGranted", section: "account" },
        { key: "channels.email.imapHost", section: "receiving" },
        { key: "channels.email.imapUsername", section: "receiving" },
        { key: "channels.email.imapPassword", section: "receiving" },
        { key: "channels.email.smtpHost", section: "sending" },
        { key: "channels.email.smtpUsername", section: "sending" },
        { key: "channels.email.smtpPassword", section: "sending" },
        { key: "channels.email.imapPort", section: "connection" },
        { key: "channels.email.imapMailbox", section: "connection" },
        { key: "channels.email.imapUseSsl", section: "connection" },
        { key: "channels.email.smtpPort", section: "connection" },
        { key: "channels.email.smtpUseTls", section: "connection" },
        { key: "channels.email.smtpUseSsl", section: "connection" },
        { key: "channels.email.fromAddress", section: "connection" },
        { key: "channels.email.pollIntervalSeconds", section: "behavior" },
        { key: "channels.email.autoReplyEnabled", section: "behavior" },
        { key: "channels.email.markSeen", section: "behavior" },
        { key: "channels.email.postAction", section: "behavior" },
        {
          key: "channels.email.postActionMoveMailbox",
          section: "behavior",
          visibleWhen: (values) => values["channels.email.postAction"] === "move",
        },
        {
          key: "channels.email.postActionExpunge",
          section: "behavior",
          visibleWhen: (values) => values["channels.email.postAction"] === "delete",
        },
        {
          key: "channels.email.postActionIgnoreSkipped",
          section: "behavior",
          visibleWhen: (values) => Boolean(values["channels.email.postAction"]),
        },
        { key: "channels.email.subjectPrefix", section: "behavior" },
        { key: "channels.email.allowFrom", section: "access" },
        { key: "channels.email.verifyDkim", section: "security" },
        { key: "channels.email.verifySpf", section: "security" },
        {
          key: "channels.email.trustedAuthservIds",
          section: "security",
          primaryWhen: (values) =>
            values["channels.email.verifyDkim"] !== "false"
            || values["channels.email.verifySpf"] !== "false",
        },
        { key: "channels.email.maxBodyChars", section: "advanced" },
        { key: "channels.email.allowedAttachmentTypes", section: "advanced" },
        { key: "channels.email.maxAttachmentSize", section: "advanced" },
        { key: "channels.email.maxAttachmentsPerEmail", section: "advanced" },
      ],
    },
  },
} satisfies ChannelUiContribution;
