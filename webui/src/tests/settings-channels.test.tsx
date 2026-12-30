import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { focusWithTab } from "./focus-with-tab";
import type {
  ChannelSetupContract,
  ChannelSetupContractField,
  NanobotFeatureInfo,
  NanobotFeaturesPayload,
} from "@/lib/types";
import { requestMutationMock, jsonResponse, settingsPayload, renderSettingsView, installSettingsViewTestHooks } from "@/tests/settings-test-utils";


function channelSetupField(
  channel: string,
  field: string,
  kind: ChannelSetupContractField["kind"] = "string",
  options: {
    required?: boolean;
    choices?: string[];
    defaultValue?: string;
  } = {},
): ChannelSetupContractField {
  return {
    key: `channels.${channel}.${field}`,
    field,
    kind,
    choices: options.choices ?? [],
    required: options.required ?? false,
    ...(options.defaultValue === undefined ? {} : { default_value: options.defaultValue }),
  };
}

function channelSetupContract(
  channel: "discord" | "email" | "feishu" | "matrix" | "qq",
): ChannelSetupContract {
  const field = (
    name: string,
    kind: ChannelSetupContractField["kind"] = "string",
    options: Parameters<typeof channelSetupField>[3] = {},
  ) => channelSetupField(channel, name, kind, options);

  switch (channel) {
    case "discord":
      return {
        official_url: "https://discord.com/developers/applications",
        fields: [
          field("token", "secret", { required: true }),
          field("allowFrom", "list"),
          field("allowChannels", "list"),
          field("groupPolicy", "enum", {
            choices: ["mention", "open"],
            defaultValue: "mention",
          }),
        ],
        requirements: [
          { alternatives: [["channels.discord.token"]] },
        ],
      };
    case "email":
      return {
        official_url: "https://support.google.com/accounts/answer/185833",
        fields: [
          field("consentGranted", "bool", { required: true, defaultValue: "false" }),
          field("imapHost", "string", { required: true }),
          field("imapPort", "int"),
          field("imapUsername", "string", { required: true }),
          field("imapPassword", "secret", { required: true }),
          field("smtpHost", "string", { required: true }),
          field("smtpPort", "int"),
          field("smtpUsername", "string", { required: true }),
          field("smtpPassword", "secret", { required: true }),
          field("fromAddress"),
          field("pollIntervalSeconds", "int"),
          field("allowFrom", "list"),
          field("verifyDkim", "bool", { defaultValue: "true" }),
          field("verifySpf", "bool", { defaultValue: "true" }),
          field("trustedAuthservIds", "list"),
        ],
        requirements: [
          { alternatives: [["channels.email.consentGranted"]] },
          { alternatives: [["channels.email.imapHost"]] },
          { alternatives: [["channels.email.imapUsername"]] },
          { alternatives: [["channels.email.imapPassword"]] },
          { alternatives: [["channels.email.smtpHost"]] },
          { alternatives: [["channels.email.smtpUsername"]] },
          { alternatives: [["channels.email.smtpPassword"]] },
        ],
      };
    case "feishu":
      return {
        official_url: "https://open.feishu.cn/app",
        fields: [
          field("appId", "string", { required: true }),
          field("appSecret", "secret", { required: true }),
          field("domain", "enum", {
            choices: ["feishu", "lark"],
            defaultValue: "feishu",
          }),
          field("groupPolicy", "enum", {
            choices: ["mention", "open"],
            defaultValue: "mention",
          }),
          field("allowFrom", "list"),
          field("topicIsolation", "bool"),
        ],
        requirements: [
          { alternatives: [["channels.feishu.appId"]] },
          { alternatives: [["channels.feishu.appSecret"]] },
        ],
      };
    case "matrix":
      return {
        official_url: "https://matrix.org/ecosystem/clients/",
        fields: [
          field("homeserver", "string", { required: true }),
          field("userId", "string", { required: true }),
          field("password", "secret"),
          field("accessToken", "secret"),
          field("deviceId"),
          field("groupPolicy", "enum", {
            choices: ["allowlist", "mention", "open"],
            defaultValue: "open",
          }),
        ],
        requirements: [
          { alternatives: [["channels.matrix.homeserver"]] },
          { alternatives: [["channels.matrix.userId"]] },
          {
            alternatives: [
              ["channels.matrix.password"],
              ["channels.matrix.accessToken", "channels.matrix.deviceId"],
            ],
          },
        ],
      };
    case "qq":
      return {
        official_url: "https://q.qq.com/",
        fields: [
          field("appId", "string", { required: true }),
          field("secret", "secret", { required: true }),
          field("allowFrom", "list"),
          field("msgFormat", "enum", {
            choices: ["markdown", "plain"],
            defaultValue: "plain",
          }),
          field("streaming", "bool", { choices: ["true", "false"], defaultValue: "true" }),
          field("ackMessage", "string", { defaultValue: "⏳ Processing..." }),
          field("showCompactionNotices", "bool", { choices: ["true", "false"] }),
          field("mediaDir", "string"),
          field("downloadChunkSize", "int", { defaultValue: "262144" }),
          field("downloadMaxBytes", "int", { defaultValue: "209715200" }),
        ],
        requirements: [
          { alternatives: [["channels.qq.appId"]] },
          { alternatives: [["channels.qq.secret"]] },
        ],
      };
  }
}

function uninstalledConnectFeature(
  name: "feishu" | "weixin" | "whatsapp",
): NanobotFeatureInfo {
  const displayNames = {
    feishu: "Feishu",
    weixin: "WeChat",
    whatsapp: "WhatsApp",
  };
  return {
    name,
    display_name: displayNames[name],
    webui: "webui/index.tsx",
    type: "channel",
    enabled: false,
    configured: false,
    installed: false,
    requires_dependencies: true,
    ready: false,
    runtime_status: "stopped",
    status: "not_enabled",
    install_supported: true,
    requires_restart: true,
    ...(name === "feishu"
      ? {
          instances: [{
            id: "default",
            name: "nanobot",
            enabled: false,
            runtime_status: "stopped",
            configured: false,
            config_values: {},
            configured_fields: [],
          }],
        }
      : {}),
  };
}

function catalogFeature(
  name: string,
  enabled: boolean,
  requiresDependencies = false,
): NanobotFeatureInfo {
  return {
    name,
    display_name: name,
    type: "channel",
    enabled,
    configured: enabled,
    installed: true,
    requires_dependencies: requiresDependencies,
    ready: enabled,
    status: enabled ? "enabled" : "not_enabled",
    install_supported: true,
    requires_restart: false,
  };
}

function configuredEmailFeature(overrides: Partial<NanobotFeatureInfo> = {}): NanobotFeatureInfo {
  return {
    ...catalogFeature("email", true),
    display_name: "Email",
    webui: "webui/index.ts",
    config_values: {
      "channels.email.consentGranted": "true",
      "channels.email.imapHost": "imap.example.com",
      "channels.email.imapUsername": "bot@example.com",
      "channels.email.smtpHost": "smtp.example.com",
      "channels.email.smtpUsername": "bot@example.com",
    },
    configured_fields: [
      "channels.email.consentGranted",
      "channels.email.imapHost",
      "channels.email.imapUsername",
      "channels.email.imapPassword",
      "channels.email.smtpHost",
      "channels.email.smtpUsername",
      "channels.email.smtpPassword",
    ],
    setup: channelSetupContract("email"),
    ...overrides,
  };
}

describe("Settings channels", () => {
  installSettingsViewTestHooks();

  function resetSubScenario() {
    cleanup();
    localStorage.removeItem("nanobot-webui.settings-preferences");
    requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(min-width: 1280px)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
  }

  it("applies default enabled filters, dependency grouping, always-enabled WebUI, and agent privacy notice", async () => {
    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") return jsonResponse({
          features: [{
            ...catalogFeature("whatsapp_agent", false),
            display_name: "WhatsApp Agent Platform",
            webui: "webui/index.ts",
            setup: {
              verifies_connection: true,
              fields: [channelSetupField("whatsapp_agent", "token", "secret", { required: true })],
              requirements: [{ alternatives: [["channels.whatsapp_agent.token"]] }],
            },
          }],
          enabled_count: 0,
        });
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View WhatsApp Agent Platform settings" }));

      const privacy = screen.getByText(/Agent chats are not end-to-end encrypted/);
      expect(privacy).toBeVisible();
      expect(privacy).toHaveTextContent("nanobot and your configured model provider");
      const token = screen.getByLabelText("API token");
      expect(token).toHaveValue("");
      expect(privacy.compareDocumentPosition(token) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole("switch", { name: "Enable channel" })).not.toBeChecked();
      expect(requestMutationMock).not.toHaveBeenCalled();
      resetSubScenario();
    }

    {
      const enabled = catalogFeature("Enabled channel", true);
      const enabledWithDependencies = catalogFeature("Enabled dependency channel", true, true);
      const disabled = catalogFeature("Disabled channel", false);
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [enabled, enabledWithDependencies, disabled], enabled_count: 2 });
        }
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });

      expect(await screen.findByRole("button", { name: "View Enabled channel settings" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "View Enabled dependency channel settings" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "View Disabled channel settings" })).not.toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Enabled only" })).toBeChecked();
      expect(screen.queryByText("No installation needed")).not.toBeInTheDocument();
      expect(screen.queryByText("Requires dependencies")).not.toBeInTheDocument();

      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("switch", { name: "Enabled only" }));
      expect(screen.getByRole("switch", { name: "Enabled only" })).not.toBeChecked();
      expect(screen.getByRole("button", { name: "View Disabled channel settings" })).toBeInTheDocument();
      resetSubScenario();
    }

    {
      const first = catalogFeature("First channel", false);
      const second = catalogFeature("Second channel", false);
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [first, second], enabled_count: 0 });
        }
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });

      expect(await screen.findByRole("button", { name: "View First channel settings" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "View Second channel settings" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Enabled only" })).not.toBeChecked();
      resetSubScenario();
    }

    {
      const websocket = {
        ...catalogFeature("websocket", true),
        display_name: "nanobot WebUI",
        capabilities: ["always_enabled"],
      };
      const disabled = catalogFeature("Disabled channel", false);
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [websocket, disabled], enabled_count: 1 });
        }
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });

      expect(await screen.findByText("nanobot WebUI")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "View Disabled channel settings" })).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Enabled only" })).not.toBeChecked();
      resetSubScenario();
    }

    {
      const installedWeixin: NanobotFeatureInfo = {
        ...uninstalledConnectFeature("weixin"),
        installed: true,
        requires_dependencies: true,
      };
      const dependencies = [
        "python-telegram-bot[socks,webhooks]>=22.6,<23.0",
        "socksio>=1.0,<2.0",
        "python-socks[asyncio]>=2.8.0,<3.0.0; sys_platform != 'win32'",
      ];
      const uninstalledTelegram: NanobotFeatureInfo = {
        name: "telegram",
        display_name: "Telegram",
        type: "channel",
        enabled: false,
        configured: false,
        installed: false,
        requires_dependencies: true,
        dependencies,
        webui: "webui/index.ts",
        setup: { fields: [channelSetupField("telegram", "token", "secret", { required: true })], requirements: [] },
        ready: false,
        status: "missing_dependency",
        install_supported: true,
        requires_restart: true,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [installedWeixin, uninstalledTelegram], enabled_count: 0 });
        }
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });

      const readyGroup = await screen.findByRole("region", { name: "No installation needed" });
      const depsGroup = await screen.findByRole("region", { name: "Requires dependencies" });
      expect(within(readyGroup).getByRole("button", { name: "View WeChat settings" })).toBeVisible();
      expect(within(depsGroup).queryByRole("button", { name: "View WeChat settings" })).not.toBeInTheDocument();
      const telegram = within(depsGroup).getByRole("button", { name: "View Telegram settings" });
      expect(telegram).toBeVisible();
      fireEvent.click(telegram);
      const preview = within(await screen.findByRole("dialog"));
      expect(preview.getByText("Bot token")).toBeVisible();
      expect(preview.getByRole("button", { name: "Install dependencies" })).toBeEnabled();
      for (const pkg of dependencies) expect(preview.getByText(pkg)).not.toBeVisible();
      fireEvent.click(preview.getByText("Packages to install (3)"));
      for (const pkg of dependencies) expect(preview.getByText(pkg)).toBeVisible();
      expect(requestMutationMock).not.toHaveBeenCalled();
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "websocket",
              display_name: "Websocket",
              capabilities: ["always_enabled"],
              webui: "webui/index.ts",
              type: "channel",
              enabled: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      const websocketName = await screen.findByText("nanobot WebUI");
      fireEvent.click(websocketName);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      const websocketSwitch = screen.getByRole("switch", { name: "nanobot WebUI channel" });
      expect(websocketSwitch).toBeDisabled();
      expect(websocketSwitch).toHaveAttribute("aria-checked", "true");
      expect(requestMutationMock).not.toHaveBeenCalled();
    }
  });

  it("reveals Telegram and Discord connection checks progressively before confirming identity", async () => {
    const cases = [
      {
        name: "telegram",
        displayName: "Telegram",
        identity: "nano_test0001bot",
        checks: [
          { id: "token_format", label: "Token format", status: "pass" },
          { id: "get_me", label: "Bot identity", status: "pass" },
        ],
      },
      {
        name: "discord",
        displayName: "Discord",
        identity: "nanobot-test",
        checks: [
          { id: "bot_token", label: "Bot token", status: "pass" },
          {
            id: "invite",
            label: "Server invite",
            status: "pass",
            action_url: "https://discord.com/oauth2/authorize?client_id=123",
          },
        ],
      },
    ];

    for (const { name, displayName, identity, checks } of cases) {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name,
              display_name: displayName,
              webui: "webui/index.ts",
              type: "channel",
              enabled: true,
              running: true,
              runtime_status: "running",
              configured: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: false,
              setup: {
                verifies_connection: true,
                fields: [channelSetupField(name, "token", "secret", { required: true })],
                requirements: [{ alternatives: [[`channels.${name}.token`]] }],
              },
              configured_fields: [`channels.${name}.token`],
            }],
            enabled_count: 1,
          });
        }
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValueOnce({
        name,
        status: "connected",
        checks,
        identity: { name: identity },
        missing_fields: [],
        can_enable: true,
        requires_restart: false,
      });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: `View ${displayName} settings` }));

      const checkButton = screen.getByRole("button", { name: "Check connection" });
      expect(checkButton.parentElement).toContainElement(screen.getByRole("switch", { name: "Enable channel" }));
      expect(within(checkButton.parentElement!).getByText("Enabled")).toBeVisible();
      vi.useFakeTimers();
      try {
        fireEvent.click(checkButton);
        await act(async () => {});

        const progress = screen.getAllByRole("status").find(
          (element) => element.textContent?.includes(checks[0].label),
        );
        expect(progress, name).toBeDefined();
        expect(within(progress!).getByText(checks[0].label)).toBeVisible();
        expect(within(progress!).queryByText(checks[1].label)).not.toBeInTheDocument();
        expect(within(progress!).queryByText(identity)).not.toBeInTheDocument();

        act(() => vi.advanceTimersByTime(260));
        expect(within(progress!).getByText(checks[1].label)).toBeVisible();
        expect(within(progress!).queryByText(identity)).not.toBeInTheDocument();

        act(() => vi.advanceTimersByTime(260));
        expect(within(progress!).getByText(identity)).toBeVisible();
        expect(within(progress!).getByText("Connected")).toBeVisible();
        if (name === "discord") {
          const checkLabel = within(progress!).getByText("Server invite");
          expect(checkLabel.parentElement).toContainElement(
            within(progress!).getByRole("link", { name: "Open" }),
          );
        }
        expect(screen.queryByText("Connection verified.")).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
      resetSubScenario();
    }
  });

  it("handles dependency install restarts, install failures, and missing-support or runtime failures", async () => {
    {
      const restart = vi.fn();
      const whatsappFeature = {
        name: "whatsapp",
        display_name: "WhatsApp",
        webui: "webui/index.tsx",
        type: "channel",
        enabled: false,
        configured: false,
        installed: false,
        requires_dependencies: true,
        ready: false,
        status: "not_enabled",
        install_supported: true,
        requires_restart: false,
      } as const;
      const weixinFeature = uninstalledConnectFeature("weixin");
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [whatsappFeature, weixinFeature], enabled_count: 0 });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      let finishInstall: (payload: NanobotFeaturesPayload) => void = () => {};
      requestMutationMock.mockImplementationOnce(() => new Promise((resolve) => {
        finishInstall = resolve;
      }));
      const installedPayload = {
        restart_required_reasons: ["feature:whatsapp"], restart_required_sections: ["runtime"],
        features: [{ ...whatsappFeature, installed: true }, weixinFeature],
        enabled_count: 0,
        requires_restart: true,
        last_action: {
          ok: true,
          message: "Installed support for channel 'whatsapp'",
          enabled: false,
        },
      };

      renderSettingsView({ initialSection: "channels", onRestart: restart });

      requestMutationMock.mockResolvedValueOnce({ status: "pending", session_id: "test-link" });
      expect(screen.queryByRole("switch", { name: "WhatsApp channel" })).not.toBeInTheDocument();
      const installationGroup = await screen.findByRole("region", { name: "Requires dependencies" });
      fireEvent.click(within(installationGroup).getByRole("button", { name: "Install WhatsApp" }));
      const confirmDialog = await screen.findByRole("dialog", { name: "Install support for WhatsApp?" });
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "Install support" }));
      const secondInstall = within(installationGroup).getByRole("button", { name: "Install WeChat" });
      expect(secondInstall).toBeDisabled();
      fireEvent.click(secondInstall);
      expect(requestMutationMock).toHaveBeenCalledTimes(1);

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.feature.enable",
          { name: "whatsapp", install_only: true },
          150_000,
        ),
      );
      finishInstall(installedPayload);
      expect(requestMutationMock).not.toHaveBeenCalledWith("settings.channel.connect.start", expect.anything(), expect.anything());
      const restartButton = await within(installationGroup).findByRole("button", { name: "Restart nanobot" });
      expect(restartButton).toHaveTextContent("Restart");
      const restartToast = await screen.findByText("Channel dependencies installed. Restart nanobot to continue setup.");
      expect(restartToast).toBeVisible();
      expect(restartToast.closest("[data-toast-viewport='catalog']")).not.toBeNull();
      expect(secondInstall).toBeEnabled();
      expect(restartButton).toBeEnabled();
      focusWithTab(restartButton);
      expect(await screen.findByRole("tooltip")).toHaveTextContent("Restart nanobot to apply updated channel support.");
      expect(screen.queryByRole("switch", { name: "WhatsApp channel" })).not.toBeInTheDocument();
      expect(restart).not.toHaveBeenCalled();
      fireEvent.click(restartButton);
      expect(restart).toHaveBeenCalledTimes(1);
      expect(requestMutationMock.mock.calls.map(([action]) => action)).toEqual(["settings.feature.enable"]);
      resetSubScenario();
    }

    {
      let restartPending = true;
      const installed = { ...uninstalledConnectFeature("whatsapp"), installed: true };
      const other = { ...catalogFeature("Existing", false), requires_restart: true };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") {
          return jsonResponse({ ...settingsPayload(), requires_restart: restartPending,
            restart_required_reasons: restartPending ? ["feature:whatsapp"] : [],
            restart_required_sections: restartPending ? ["runtime"] : [],
          });
        }
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [installed, other, uninstalledConnectFeature("weixin")],
            enabled_count: 0,
            requires_restart: restartPending,
            restart_required_sections: restartPending ? ["runtime"] : [],
            restart_required_reasons: restartPending ? ["feature:whatsapp"] : [],
          });
        }
        return jsonResponse({});
      }));
      renderSettingsView({ initialSection: "channels" });

      const installationGroup = await screen.findByRole("region", { name: "Requires dependencies" });
      expect(await within(installationGroup).findByRole("button", { name: "Restart nanobot" })).toBeEnabled();
      expect(screen.getByRole("switch", { name: "Existing channel" })).toBeEnabled();

      restartPending = false;
      await act(async () => { fireEvent(window, new Event("focus")); });
      expect(await screen.findByRole("switch", { name: "WhatsApp channel" })).toBeEnabled();
      expect(screen.getByRole("switch", { name: "WhatsApp channel" })).toHaveAttribute("aria-checked", "false");
      expect(screen.getByRole("switch", { name: "Existing channel" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Install WeChat" })).toBeEnabled();
      resetSubScenario();
    }

    {
      const feature = uninstalledConnectFeature("whatsapp");
      const installError = new Error("Package install failed");
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/settings") return jsonResponse(settingsPayload());
          if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
          if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
          if (url === "/api/settings/nanobot-features") return jsonResponse({ features: [feature], enabled_count: 0 });
          return { ok: false, status: 404, json: async () => ({}) } as Response;
        }));
        requestMutationMock.mockRejectedValueOnce(installError);

        renderSettingsView({ initialSection: "channels" });

        fireEvent.click(await screen.findByRole("button", { name: "Install WhatsApp" }));
        const confirmDialog = await screen.findByRole("dialog", { name: "Install support for WhatsApp?" });
        fireEvent.click(within(confirmDialog).getByRole("button", { name: "Install support" }));

        expect(await screen.findByRole("alert")).toHaveTextContent("Package install failed");
        expect(screen.getByRole("button", { name: "Install WhatsApp" })).toBeEnabled();
        expect(consoleError).toHaveBeenCalledWith(
          "nanobot feature action failed",
          expect.objectContaining({
            action: "enable",
            name: "whatsapp",
            installOnly: true,
            error: installError,
          }),
        );
      } finally {
        consoleError.mockRestore();
      }
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "matrix",
              display_name: "Matrix",
              type: "channel",
              enabled: true,
              running: false,
              runtime_status: "failed",
              runtime_error: "Channel dependencies could not be installed. Check gateway logs.",
              installed: false,
              requires_dependencies: true,
              ready: false,
              status: "missing_dependency",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        features: [{
          name: "matrix",
          display_name: "Matrix",
          type: "channel",
          enabled: true,
          installed: true,
          requires_dependencies: true,
          ready: true,
          status: "enabled",
          install_supported: true,
          requires_restart: true,
        }],
        enabled_count: 1,
        last_action: { ok: true, message: "Enabled channel 'matrix'", enabled: true },
      });

      renderSettingsView({ initialSection: "channels" });

      expect((await screen.findAllByText("Failed")).length).toBeGreaterThan(0);
      expect(screen.getByRole("switch", { name: "Matrix channel" })).toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: "Install Matrix" }));
      const confirmDialog = await screen.findByRole("dialog", { name: "Install support for Matrix?" });
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "Install support" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.feature.enable",
          { name: "matrix", install_only: true },
          150_000,
        ),
      );
      resetSubScenario();
    }

    {
      const runtimeError = "Channel failed to start. Check gateway logs.";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "matrix",
              display_name: "Matrix",
              type: "channel",
              enabled: true,
              configured: true,
              installed: true,
              ready: false,
              running: false,
              runtime_status: "failed",
              runtime_error: runtimeError,
              status: "failed",
              install_supported: true,
              requires_restart: false,
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Matrix settings" }));
      expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
      expect(screen.getByText(runtimeError)).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeChecked();
    }
  });

  it("previews dependencies before connect panels and manages WeChat disable, recovery, and autosave", async () => {
    for (const [name, displayName, dependencies] of [
      ["feishu", "Feishu", ["lark-oapi>=1.4.0"]],
      ["weixin", "WeChat", ["qrcode[pil]>=8.0", "pycryptodome>=3.20.0"]],
    ] as const) {
      const feature: NanobotFeatureInfo = {
        ...uninstalledConnectFeature(name),
        dependencies: [...dependencies],
        ...(name === "feishu" ? {
          setup: {
            fields: [
              channelSetupField("feishu", "appId", "string", { required: true }),
              channelSetupField("feishu", "appSecret", "secret", { required: true }),
            ],
            requirements: [
              { alternatives: [["channels.feishu.appId"]] },
              { alternatives: [["channels.feishu.appSecret"]] },
            ],
            official_url: "https://open.feishu.cn/app",
          },
        } : {}),
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") return jsonResponse({ features: [feature], enabled_count: 0 });
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        features: [{ ...feature, installed: true }],
        enabled_count: 0,
        requires_restart: false,
        last_action: {
          ok: true,
          message: `Installed support for channel '${name}'`,
          enabled: false,
        },
      });
      if (name === "weixin") {
        requestMutationMock.mockResolvedValueOnce({ status: "pending", session_id: "weixin-auto", qr_url: "https://example.com/weixin-login" });
      }
      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: `View ${displayName} settings` }));
      const previewDialog = await screen.findByRole("dialog");
      expect(within(previewDialog).getByRole("heading", { name: displayName })).toBeVisible();
      expect(within(previewDialog).getByRole("button", { name: "Help" })).toBeVisible();
      fireEvent.click(within(previewDialog).getByText(/Packages to install/));
      for (const pkg of dependencies) {
        expect(within(previewDialog).getByText(pkg)).toBeVisible();
      }
      if (name === "feishu") {
        expect(within(previewDialog).getByText("App ID")).toBeVisible();
        expect(within(previewDialog).getByText("App Secret")).toBeVisible();
      }

      const installButton = within(previewDialog).getByRole("button", { name: "Install dependencies" });
      expect(installButton).toBeEnabled();
      fireEvent.click(installButton);

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.feature.enable",
          { name, install_only: true },
          150_000,
        ),
      );
      if (name === "weixin") {
        await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.channel.connect.start", { channel: "weixin" }, 150_000,
        ));
        expect(await screen.findByRole("img", { name: "WeChat login QR code" })).toBeInTheDocument();
        expect(screen.getByText("Scan with WeChat")).toBeVisible();
        expect(screen.getByText("Scan with WeChat to connect.")).toBeVisible();
        expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
        expect(requestMutationMock.mock.calls.filter(([action]) => action === "settings.channel.connect.start")).toHaveLength(1);
      } else {
        expect(await screen.findByRole("button", { name: "Connect" })).toBeInTheDocument();
        expect(requestMutationMock.mock.calls.some(([action]) => action.startsWith("settings.channel.connect"))).toBe(false);
      }
      resetSubScenario();
    }

    for (const installed of [true, false]) {
      const feature: NanobotFeatureInfo = {
        ...uninstalledConnectFeature("weixin"), installed, configured: true, enabled: true,
        runtime_status: "failed", status: "failed",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [feature], enabled_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValueOnce({
        features: [{ ...feature, enabled: false, runtime_status: "stopped", status: "stopped" }], enabled_count: 0,
      });

      renderSettingsView({ initialSection: "channels" });
      expect(await screen.findByText("Failed"), `installed=${installed}`).toBeVisible();
      const toggle = screen.getByRole("switch", { name: "WeChat channel" });
      expect(toggle).toBeChecked();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(toggle);
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.feature.disable", { name: "weixin" }, expect.any(Number),
      );
      await waitFor(() => expect(screen.queryByRole("button", { name: "View WeChat settings" })).not.toBeInTheDocument());
      resetSubScenario();
    }

    {
      const expiredFeature: NanobotFeatureInfo = {
        name: "weixin",
        display_name: "WeChat",
        webui: "webui/index.tsx",
        type: "channel",
        enabled: true,
        configured: true,
        installed: true,
        requires_dependencies: true,
        ready: false,
        running: false,
        runtime_status: "failed",
        runtime_error: "WeChat login expired. Scan again to reconnect.",
        status: "failed",
        install_supported: true,
        requires_restart: false,
      };
      let currentFeature = expiredFeature;
      let featureFetches = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          featureFetches += 1;
          return jsonResponse({ features: [currentFeature], enabled_count: 0 });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.channel.connect.start") {
          return {
            status: "pending",
            session_id: "weixin-recovery",
            qr_url: "https://example.com/weixin-recovery",
          };
        }
        return settingsPayload();
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View WeChat settings" }));
      expect(await screen.findByRole("img", { name: "WeChat login QR code" })).toBeInTheDocument();
      const fetchesBeforeRefresh = featureFetches;
      currentFeature = {
        ...expiredFeature,
        runtime_status: "stopped",
        runtime_error: undefined,
        status: "enabled",
      };
      window.dispatchEvent(new Event("focus"));

      await waitFor(() => expect(featureFetches).toBeGreaterThan(fetchesBeforeRefresh));
      expect(screen.getByRole("img", { name: "WeChat login QR code" })).toBeInTheDocument();
      expect(screen.getByText("WeChat login expired. Scan again to reconnect.")).toBeInTheDocument();
      expect(requestMutationMock.mock.calls.filter(([action]) => (
        action === "settings.channel.connect.start"
      ))).toHaveLength(1);
      resetSubScenario();
    }

    {
      const feature: NanobotFeatureInfo = {
        name: "weixin",
        display_name: "WeChat",
        webui: "webui/index.tsx",
        type: "channel",
        installed: true,
        enabled: false,
        configured: true,
        ready: true,
        status: "not_enabled",
        install_supported: true,
        requires_restart: false,
        setup: { fields: [
          channelSetupField("weixin", "sendProgress", "bool"),
          channelSetupField("weixin", "baseUrl"),
          channelSetupField("weixin", "token", "secret"),
        ] },
        config_values: {
          "channels.weixin.sendProgress": "true",
          "channels.weixin.baseUrl": "https://api.example.com",
        },
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [feature], enabled_count: 0 });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View WeChat settings" }));

      const advanced = await screen.findByRole("button", { name: "Advanced" });
      expect(screen.getByRole("heading", { name: "WeChat" })).toBeVisible();
      expect(screen.queryByRole("switch", { name: "Send progress" })).not.toBeInTheDocument();
      advanced.focus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Enter]");
      expect(screen.getByRole("switch", { name: "Send progress" })).toBeVisible();
      const apiUrl = screen.getByRole("textbox", { name: "API URL" });
      expect(apiUrl).toBeVisible();
      expect(screen.queryByLabelText("Token")).not.toBeInTheDocument();
      fireEvent.change(apiUrl, { target: { value: "https://updated.example.com" } });
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({
          name: "weixin",
          enable: false,
          values: expect.objectContaining({ "channels.weixin.baseUrl": "https://updated.example.com" }),
        }),
        150_000,
      ));

      fireEvent.click(advanced);
      fireEvent.click(advanced);
      expect(screen.getByRole("textbox", { name: "API URL" })).toHaveValue("https://updated.example.com");
    }
  });

  it("manages Feishu connect flows, configured assistants, multi-assistant Advanced settings, and failures", async () => {
    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "feishu",
              display_name: "Feishu",
              webui: "webui/index.tsx",
              type: "channel",
              enabled: false,
              configured: false,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        session_id: "feishu-session",
        status: "pending",
        qr_url: "https://accounts.feishu.cn/login?device_code=device",
        domain: "feishu",
        interval_ms: 5000,
        expires_at_ms: Date.now() + 600_000,
        message: "Scan with Feishu or Lark to connect.",
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Feishu settings" }));
      fireEvent.click(await screen.findByRole("button", { name: "Connect" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.channel.connect.start",
          { channel: "feishu", domain: "feishu", instance_id: "default", mode: "replace" },
          150_000,
        ),
      );
      expect(await screen.findByText("Scan with Feishu")).toBeInTheDocument();
      expect(await screen.findByText("Waiting for authorization...")).toBeInTheDocument();
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "feishu",
              display_name: "Feishu",
              webui: "webui/index.tsx",
              type: "channel",
              enabled: false,
              configured: true,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.feature.enable") {
          return {
            features: [{
              name: "feishu",
              display_name: "Feishu",
              webui: "webui/index.tsx",
              type: "channel",
              enabled: true,
              running: true,
              runtime_status: "running",
              configured: true,
              instances: [{
                id: "default",
                name: "nanobot",
                enabled: true,
                running: true,
                runtime_status: "running",
                configured: true,
                config_values: { "channels.feishu.appId": "cli_test" },
                configured_fields: [
                  "channels.feishu.appId",
                  "channels.feishu.appSecret",
                ],
              }],
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 1,
            requires_restart: false,
            last_action: { ok: true, message: "Enabled channel 'feishu'", enabled: true },
          };
        }
        if (action === "settings.channel.connect.start") {
          throw new Error("Feishu connect should not start when credentials are already configured");
        }
        return settingsPayload();
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click((await screen.findAllByRole("button", { name: /^View .+ settings$/ }))[0]);
      fireEvent.click(await screen.findByRole("switch", { name: "nanobot assistant" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.feature.enable",
          { name: "feishu", instance_id: "default" },
          150_000,
        ),
      );
      expect(requestMutationMock.mock.calls.some(([action]) => action === "settings.channel.connect.start")).toBe(false);
      expect(screen.getByRole("switch", { name: "nanobot assistant" })).toHaveAttribute("aria-checked", "true");
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "feishu",
              display_name: "Feishu",
              webui: "webui/index.tsx",
              type: "channel",
              enabled: true,
              configured: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: true,
              setup: channelSetupContract("feishu"),
              instances: [
                {
                  id: "default",
                  name: "nanobot",
                  display_name: "Support Bot",
                  avatar_url: "https://example.com/support.png",
                  enabled: true,
                  configured: true,
                  config_values: {
                    "channels.feishu.appId": "cli_default",
                    "channels.feishu.domain": "feishu",
                    "channels.feishu.groupPolicy": "mention",
                    "channels.feishu.allowFrom": "",
                    "channels.feishu.topicIsolation": "true",
                  },
                  configured_fields: [
                    "channels.feishu.appId",
                    "channels.feishu.appSecret",
                    "channels.feishu.domain",
                    "channels.feishu.groupPolicy",
                    "channels.feishu.topicIsolation",
                  ],
                },
                {
                  id: "product",
                  name: "Product bot",
                  display_name: "Product Helper",
                  avatar_url: "https://example.com/product.png",
                  enabled: false,
                  configured: true,
                  config_values: { "channels.feishu.appId": "cli_product" },
                  configured_fields: [
                    "channels.feishu.appId",
                    "channels.feishu.appSecret",
                  ],
                },
              ],
            }],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click((await screen.findAllByRole("button", { name: /^View .+ settings$/ }))[0]);
      expect(await screen.findByText("Product Helper")).toBeInTheDocument();
      expect(screen.getAllByText("Support Bot")).toHaveLength(1);
      expect(document.querySelector('img[src="https://example.com/support.png"]')).toBeTruthy();

      const support = within(screen.getByText("Support Bot").closest("article")!);
      const product = within(screen.getByText("Product Helper").closest("article")!);
      const supportAdvanced = support.getByRole("button", { name: "Advanced" });
      const productAdvanced = product.getByRole("button", { name: "Advanced" });
      expect(supportAdvanced).toBeVisible();
      expect(productAdvanced).toBeVisible();

      supportAdvanced.focus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Enter]");
      expect(supportAdvanced).toHaveAttribute("aria-expanded", "true");
      expect(support.getByLabelText("App ID")).toBeVisible();
      expect(support.getByLabelText("App ID")).toHaveValue("cli_default");
      expect(support.getByRole("group", { name: "Topic sessions" })).toBeVisible();

      fireEvent.click(productAdvanced);
      expect(supportAdvanced).toHaveAttribute("aria-expanded", "false");
      expect(productAdvanced).toHaveAttribute("aria-expanded", "true");
      expect(product.getByLabelText("App ID")).toHaveValue("cli_product");
      fireEvent.change(product.getByLabelText("App ID"), { target: { value: "cli_updated" } });
      const featureRequests = () => vi.mocked(fetch).mock.calls
        .filter(([input]) => String(input) === "/api/settings/nanobot-features").length;
      const beforeRefresh = featureRequests();
      await act(async () => { fireEvent(window, new Event("focus")); });
      await waitFor(() => expect(featureRequests()).toBeGreaterThan(beforeRefresh));
      expect(product.getByLabelText("App ID")).toHaveValue("cli_updated");
      fireEvent.click(productAdvanced);
      expect(productAdvanced).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(productAdvanced);
      expect(product.getByLabelText("App ID")).toHaveValue("cli_updated");
      fireEvent.click(product.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({
          name: "feishu",
          instance_id: "product",
          enable: false,
          values: expect.objectContaining({ "channels.feishu.appId": "cli_updated" }),
        }),
        150_000,
      ));
      expect(await screen.findByText("Settings saved.")).toBeVisible();

      productAdvanced.focus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Space]");
      expect(productAdvanced).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(supportAdvanced);
      expect(support.getByLabelText("App ID")).toHaveValue("cli_default");
      resetSubScenario();
    }

    {
      const feishuPayload = {
        features: [{
          name: "feishu",
          display_name: "Feishu",
          webui: "webui/index.tsx",
          type: "channel",
          enabled: true,
          configured: true,
          installed: true,
          ready: true,
          status: "enabled",
          running: true,
          runtime_status: "running",
          install_supported: true,
          requires_restart: true,
          instances: [{
            id: "default",
            name: "nanobot",
            display_name: "Support Bot",
            avatar_url: "https://example.com/support.png",
            enabled: true,
            running: true,
            runtime_status: "running",
            configured: true,
            config_values: { "channels.feishu.appId": "cli_support" },
            configured_fields: [
              "channels.feishu.appId",
              "channels.feishu.appSecret",
            ],
          }],
        }],
        enabled_count: 1,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") return jsonResponse(feishuPayload);
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce(feishuPayload);

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click((await screen.findAllByRole("button", { name: /^View .+ settings$/ }))[0]);
      await screen.findByText("Support Bot");
      expect(screen.getAllByText("Support Bot")).toHaveLength(1);
      expect(screen.getByRole("switch", { name: "Support Bot assistant" })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      expect(screen.getByLabelText("App ID")).toBeInTheDocument();
      expect(document.querySelector('img[src="https://example.com/support.png"]')).toBeTruthy();
      resetSubScenario();
    }

    {
      const runtimeError = "Channel failed to start. Check gateway logs.";
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "feishu",
              display_name: "Feishu",
              webui: "webui/index.tsx",
              type: "channel",
              enabled: true,
              configured: true,
              installed: true,
              ready: false,
              running: false,
              runtime_status: "failed",
              runtime_error: runtimeError,
              status: "failed",
              install_supported: true,
              requires_restart: false,
              instances: [{
                id: "default",
                name: "test",
                enabled: true,
                configured: true,
                running: false,
                runtime_status: "failed",
                runtime_error: runtimeError,
                config_values: { "channels.feishu.appId": "cli_test" },
                configured_fields: [
                  "channels.feishu.appId",
                  "channels.feishu.appSecret",
                ],
              }],
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click((await screen.findAllByRole("button", { name: /^View .+ settings$/ }))[0]);
      expect(screen.getAllByText("Failed").length).toBeGreaterThan(0);
      expect(screen.getByText(runtimeError)).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "test assistant" })).toBeChecked();
    }
  });

  it("renders multi-instance channels, compact dialogs, and Discord configuration/prefill/collapse flows", async () => {
    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "multiplugin",
              display_name: "Multi Plugin",
              type: "channel",
              enabled: true,
              running: true,
              runtime_status: "running",
              configured: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: false,
              setup: {
                fields: [
                  channelSetupField("multiplugin", "token", "secret", { required: true }),
                  channelSetupField("multiplugin", "region", "enum", {
                    choices: ["eu", "us"],
                    defaultValue: "us",
                  }),
                ],
              },
              instances: [
                {
                  id: "default",
                  name: "Default worker",
                  enabled: true,
                  running: true,
                  runtime_status: "running",
                  configured: true,
                  config_values: { "channels.multiplugin.region": "us" },
                  configured_fields: ["channels.multiplugin.token"],
                },
                {
                  id: "product",
                  name: "Product worker",
                  enabled: true,
                  running: true,
                  runtime_status: "running",
                  configured: true,
                  config_values: { "channels.multiplugin.region": "eu" },
                  configured_fields: ["channels.multiplugin.token"],
                },
              ],
            }],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click((await screen.findAllByRole("button", { name: /^View .+ settings$/ }))[0]);
      expect(await screen.findByText("Default worker")).toBeInTheDocument();
      expect(screen.getByRole("switch", { name: "Default worker instance" })).toHaveAttribute("aria-checked", "true");
      expect(screen.getByRole("switch", { name: "Product worker instance" })).toHaveAttribute("aria-checked", "true");
      fireEvent.click(within(screen.getByText("Product worker").closest("article")!)
        .getByRole("button", { name: "Advanced" }));
      expect(screen.getByRole("radio", { name: "Eu" })).toBeChecked();
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "discord",
              display_name: "Discord",
              webui: "webui/index.ts",
              type: "channel",
              enabled: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: true,
              setup: channelSetupContract("discord"),
            }],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Discord settings" }));

      const advanced = screen.getByRole("button", { name: "Advanced" });
      advanced.focus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Enter]");
      expect(advanced).toHaveAttribute("aria-expanded", "true");
      const behavior = screen.getByRole("group", { name: "Group rules" });
      expect(behavior).toBeVisible();
      expect(within(behavior).getByRole("radio", { name: "Mentions only" })).toBeChecked();
      expect(within(behavior).getByRole("radio", { name: "All messages" })).toBeInTheDocument();

      fireEvent.click(within(behavior).getByRole("radio", { name: "All messages" }));
      expect(within(behavior).getByRole("radio", { name: "All messages" })).toBeChecked();

      fireEvent.click(advanced);
      await waitFor(() => expect(advanced).toHaveAttribute("aria-expanded", "false"));
      expect(behavior).not.toBeVisible();
      advanced.focus();
      await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Space]");
      expect(advanced).toHaveAttribute("aria-expanded", "true");
      expect(behavior).toBeVisible();
      expect(within(behavior).getByRole("radio", { name: "All messages" })).toBeChecked();
      resetSubScenario();
    }

    {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })));
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "email",
              display_name: "Email",
              type: "channel",
              enabled: false,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      const emailRow = await screen.findByRole("button", { name: "View Email settings" });
      expect(emailRow).toBeVisible();
      expect(screen.getByRole("switch", { name: "Email channel" })).toBeInTheDocument();

      fireEvent.click(emailRow);
      expect(screen.getByRole("dialog")).toHaveFocus();
      expect(within(screen.getByRole("dialog")).getByRole("heading", { name: "Email" })).toBeVisible();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByRole("button", { name: "View Email settings" })).toBeInTheDocument();
      resetSubScenario();
    }

    for (const applied of [true, false]) {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "discord",
              display_name: "Discord",
              webui: "webui/index.ts",
              type: "channel",
              enabled: false,
              configured: false,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
              setup: channelSetupContract("discord"),
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      const validation = {
        name: "discord",
        status: "ready",
        checks: [],
        missing_fields: [],
        can_enable: true,
        requires_restart: false,
      };
      const saved = {
        name: "discord",
        saved: true,
        saved_keys: [
          "channels.discord.token",
          "channels.discord.allowChannels",
          "channels.discord.groupPolicy",
        ],
        nanobot_features: {
          features: [{
            name: "discord",
            display_name: "Discord",
            webui: "webui/index.ts",
            type: "channel",
            enabled: true,
            running: applied,
            runtime_status: applied ? "running" : "failed",
            configured: true,
            installed: true,
            ready: true,
            status: "enabled",
            install_supported: true,
            requires_restart: true,
            setup: channelSetupContract("discord"),
          }],
          enabled_count: 1,
          requires_restart: !applied,
          restart_required_reasons: applied ? [] : ["channel:discord"],
          restart_required_sections: applied ? [] : ["runtime"],
          last_action: { ok: applied, hot_reload: applied, message: applied ? "Started" : "Could not connect to Discord." },
        },
      };
      requestMutationMock.mockImplementation(async (method, args) => {
        if (method === "settings.channel.validate") return validation;
        if (method === "settings.channel.configure" && args.enable) return saved;
        if (args.values?.["channels.discord.token"]) return {
          ...saved, nanobot_features: { enabled_count: 0, features: [{
            ...saved.nanobot_features.features[0], enabled: false, running: false, runtime_status: "stopped",
            configured_fields: ["channels.discord.token"],
          }] },
        };
        return { name: "discord", saved: true };
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Discord settings" }));
      fireEvent.pointerDown(screen.getByRole("button", { name: "Help" }), { button: 0, ctrlKey: false });
      expect(await screen.findByRole("menuitem", { name: "Open Discord setup" })).toHaveAttribute(
        "href",
        "https://nanobot.wiki/docs/0.2.2/getting-started/chat-apps#discord",
      );
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      expect(screen.getByLabelText("Discord channel")).toBeEnabled();
      fireEvent.change(screen.getByPlaceholderText("Discord bot token"), {
        target: { value: "discord-token" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.getByRole("switch", { name: "Enable channel" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      fireEvent.change(screen.getByLabelText("Allowed channels"), {
        target: { value: "123, 456" },
      });
      fireEvent.click(within(screen.getByRole("group", { name: "Group rules" })).getByRole(
        "radio",
        { name: "All messages" },
      ));
      fireEvent.click(screen.getByRole("switch", { name: "Enable channel" }));

      await waitFor(() =>
        expect(
          requestMutationMock.mock.calls.some(([action, args]) => action === "settings.channel.configure" && args.enable),
        ).toBe(true),
      );
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        {
          name: "discord",
          enable: true,
          values: {
            "channels.discord.allowChannels": "123, 456",
            "channels.discord.groupPolicy": "open",
          },
        },
        150_000,
      );
      if (applied) {
        expect(await screen.findByText("Checked and enabled.")).toBeVisible();
      } else {
        expect(await screen.findByText("Could not connect to Discord.")).toBeVisible();
        expect(screen.getByText("Settings saved.")).toBeVisible();
        expect(screen.queryByText("Checked and enabled.")).not.toBeInTheDocument();
      }
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeChecked();
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "discord",
              display_name: "Discord",
              webui: "webui/index.ts",
              type: "channel",
              enabled: false,
              configured: true,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
              config_values: {
                "channels.discord.allowChannels": "123, 456",
                "channels.discord.groupPolicy": "open",
              },
              configured_fields: [
                "channels.discord.token",
                "channels.discord.allowChannels",
                "channels.discord.groupPolicy",
              ],
              setup: channelSetupContract("discord"),
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockResolvedValueOnce({
        features: [{
          name: "discord",
          display_name: "Discord",
          webui: "webui/index.ts",
          type: "channel",
          enabled: true,
          configured: true,
          installed: true,
          ready: true,
          status: "enabled",
          install_supported: true,
          requires_restart: true,
          setup: channelSetupContract("discord"),
        }],
        enabled_count: 1,
        requires_restart: false,
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Discord settings" }));
      expect(screen.getByLabelText("Discord channel")).toHaveAttribute("aria-checked", "false");
      expect(screen.getByLabelText("Discord channel")).toBeEnabled();
      const savedSecret = screen.getByPlaceholderText("Saved secret");
      expect(savedSecret).toHaveValue("");
      expect(savedSecret).toHaveAttribute("autocomplete", "new-password");
      expect(savedSecret.closest("form")).not.toBeNull();
      expect(screen.queryByDisplayValue("discord-secret-token")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      expect(screen.getByLabelText("Allowed channels")).toHaveValue("123, 456");
      expect(within(screen.getByRole("group", { name: "Group rules" })).getByRole(
        "radio",
        { name: "All messages" },
      )).toBeChecked();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByLabelText("Discord channel"));
      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.feature.enable",
          { name: "discord" },
          150_000,
        ),
      );
    }
  });

  it("validates Email consent, commits edits on blur before closing, and preserves focused advanced edits", async () => {
    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [{
              name: "email",
              display_name: "Email",
              webui: "webui/index.ts",
              type: "channel",
              enabled: false,
              configured: false,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: false,
              setup: channelSetupContract("email"),
            }],
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string, args) => {
        if (action === "settings.channel.validate") {
          return {
            name: "email",
            status: "ready",
            checks: [],
            missing_fields: [],
            can_enable: true,
            requires_restart: false,
          };
        }
        if (action === "settings.channel.configure") {
          return {
            name: "email",
            saved: true,
            saved_keys: Object.keys(args.values),
            ...(args.values["channels.email.smtpPassword"] && { nanobot_features: { enabled_count: 0, features: [
              configuredEmailFeature({ enabled: false, config_values: undefined }),
            ] } }),
          };
        }
        return settingsPayload();
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const receiving = screen.getByRole("group", { name: "Receiving mail" });
      const sending = screen.getByRole("group", { name: "Sending mail" });
      expect(within(receiving).getByLabelText("IMAP password")).toBeVisible();
      expect(within(sending).getByLabelText("SMTP password")).toBeVisible();
      const trustedServices = screen.getByLabelText("Trusted authentication services");
      expect(sending.compareDocumentPosition(trustedServices) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(trustedServices).toHaveAccessibleDescription(/DKIM or SPF.*Authentication-Results/);
      const authHelp = screen.getByText(/Authentication-Results/);
      expect(authHelp).not.toBeVisible();
      fireEvent.click(screen.getByText(/Required while DKIM or SPF/));
      expect(authHelp).toBeVisible();
      expect(screen.getByText("Quick fill")).toBeVisible();
      expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Outlook" })).toBeVisible();
      expect(screen.getByRole("button", { name: "iCloud" })).toBeVisible();
      expect(screen.getByText("Enable channel", { selector: "label > span" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      expect(trustedServices).toBeVisible();
      fireEvent.change(trustedServices, { target: { value: "mx.receiver.example" } });
      fireEvent.change(screen.getByLabelText("IMAP host"), { target: { value: "imap.custom.test" } });
      fireEvent.click(screen.getByRole("button", { name: "Gmail" }));
      expect(screen.getByLabelText("IMAP host")).toHaveValue("imap.custom.test");
      expect(screen.getByLabelText("SMTP host")).toHaveValue("smtp.gmail.com");
      fireEvent.click(screen.getByRole("button", { name: "Outlook" }));
      expect(screen.getByLabelText("IMAP host")).toHaveValue("imap.custom.test");
      expect(screen.getByLabelText("SMTP host")).toHaveValue("smtp.office365.com");
      fireEvent.change(screen.getByLabelText("IMAP host"), { target: { value: "imap.example.com" } });
      fireEvent.change(screen.getByLabelText("IMAP username"), { target: { value: "bot@example.com" } });
      fireEvent.change(screen.getByLabelText("IMAP password"), { target: { value: "imap-secret" } });
      fireEvent.change(screen.getByLabelText("SMTP host"), { target: { value: "smtp.example.com" } });
      fireEvent.change(screen.getByLabelText("SMTP username"), { target: { value: "bot@example.com" } });
      fireEvent.change(screen.getByLabelText("SMTP password"), { target: { value: "smtp-secret" } });

      const enable = screen.getByRole("switch", { name: "Enable channel" });
      expect(enable).toBeDisabled();
      fireEvent.click(within(receiving).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.getByLabelText("IMAP password")).toHaveValue(""));
      expect(enable).toBeDisabled();
      expect(screen.getByLabelText("SMTP password")).toHaveValue("smtp-secret");
      fireEvent.click(within(sending).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(enable).toBeEnabled());
      const consentGroup = screen.getByRole("group", { name: "Email access" });
      const notGranted = within(consentGroup).getByRole("radio", { name: "Not granted" });
      const granted = within(consentGroup).getByRole("radio", { name: "Granted" });
      expect(notGranted).toBeChecked();
      expect(requestMutationMock.mock.calls.filter(([action, args]) =>
        action === "settings.channel.configure" && Object.keys(args.values).some(key => key.endsWith("Password")),
      ).map(([, args]) => args.values)).toEqual([
        { "channels.email.imapPassword": "imap-secret" }, { "channels.email.smtpPassword": "smtp-secret" },
      ]);

      fireEvent.click(screen.getByRole("switch", { name: "Enable channel" }));

      await waitFor(() => expect(granted).toHaveFocus());
      expect(consentGroup).toHaveAttribute("aria-invalid", "true");
      expect(notGranted).toHaveAttribute("aria-invalid", "true");
      expect(granted).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByText("Required to complete setup.")).toBeInTheDocument();
      expect(requestMutationMock.mock.calls.some(([action, args]) => (
        action === "settings.channel.validate" || (action === "settings.channel.configure" && args.enable === true)
      ))).toBe(false);

      fireEvent.click(granted);

      expect(consentGroup).toHaveAttribute("aria-invalid", "false");
      expect(notGranted).toHaveAttribute("aria-invalid", "false");
      expect(granted).toHaveAttribute("aria-invalid", "false");
      expect(screen.queryByText("Required to complete setup.")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("switch", { name: "Enable channel" }));

      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.channel.validate",
          expect.objectContaining({
            name: "email",
            values: expect.objectContaining({
              "channels.email.consentGranted": "true",
              "channels.email.trustedAuthservIds": "mx.receiver.example",
            }),
          }),
          20_000,
        ),
      );
      await waitFor(() =>
        expect(requestMutationMock).toHaveBeenCalledWith(
          "settings.channel.configure",
          expect.objectContaining({ name: "email", enable: true }),
          150_000,
        ),
      );
      resetSubScenario();
    }

    {
      let resolveConfigure: ((value: Record<string, unknown>) => void) | undefined;
      const configureResult = new Promise<Record<string, unknown>>((resolve) => {
        resolveConfigure = resolve;
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: [configuredEmailFeature({ running: true, runtime_status: "running" })],
            enabled_count: 1,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockImplementation((action: string) => {
        if (action === "settings.channel.configure") return configureResult;
        return Promise.resolve(settingsPayload());
      });

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Advanced" }));
      expect(within(dialog).queryByRole("button", { name: "Gmail" })).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("IMAP host"), {
        target: { value: "imap.changed.example.com" },
      });
      fireEvent.blur(screen.getByLabelText("IMAP host"));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({
          name: "email",
          values: expect.objectContaining({
            "channels.email.imapHost": "imap.changed.example.com",
          }),
        }),
        150_000,
      ));
      const savedValues = requestMutationMock.mock.calls.find(
        ([action]) => action === "settings.channel.configure",
      )?.[1].values;
      expect(savedValues).not.toHaveProperty(["channels.email.imapPassword"]);
      expect(savedValues).not.toHaveProperty(["channels.email.smtpPassword"]);
      expect(within(dialog).getByText("Saving")).toBeVisible();

      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      await act(async () => {
        resolveConfigure?.({ name: "email", saved: true, saved_keys: ["channels.email.imapHost"] });
        await configureResult;
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      resetSubScenario();
    }

    {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      let resolveConfigure: ((value: Record<string, unknown>) => void) | undefined;
      const configureResult = new Promise<Record<string, unknown>>((resolve) => {
        resolveConfigure = resolve;
      });
      const emailFeature = configuredEmailFeature();
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [emailFeature], enabled_count: 1 });
        }
        return jsonResponse({});
      }));
      requestMutationMock
        .mockResolvedValue({ name: "email", saved: true, saved_keys: ["channels.email.trustedAuthservIds"] })
        .mockReturnValueOnce(configureResult);

      renderSettingsView({ initialSection: "channels" });
      await user.click(await screen.findByRole("button", { name: "View Email settings" }));
      await user.click(screen.getByRole("button", { name: "Advanced" }));
      const fromAddress = screen.getByRole("textbox", { name: "From address" });
      const trustedServices = screen.getByRole("textbox", { name: "Trusted authentication services" });

      fromAddress.focus();
      fireEvent.change(fromAddress, { target: { value: "changed@example.com" } });
      expect(requestMutationMock).not.toHaveBeenCalled();
      await user.click(trustedServices);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
      expect(requestMutationMock).toHaveBeenNthCalledWith(
        1,
        "settings.channel.configure",
        {
          name: "email",
          values: expect.objectContaining({ "channels.email.fromAddress": "changed@example.com" }),
        },
        150_000,
      );
      expect(requestMutationMock.mock.calls[0][1].values).not.toHaveProperty("channels.email.trustedAuthservIds");
      expect(screen.getByText("Saving")).toBeVisible();

      fireEvent.change(trustedServices, { target: { value: "mx.receiver.example" } });
      expect(trustedServices).toHaveFocus();
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveConfigure?.({ name: "email", saved: true, saved_keys: ["channels.email.fromAddress"] });
        await configureResult;
      });

      expect(trustedServices).toHaveFocus();
      expect(trustedServices).toHaveValue("mx.receiver.example");
      expect(requestMutationMock).toHaveBeenCalledTimes(1);

      await user.tab();
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
      expect(requestMutationMock).toHaveBeenNthCalledWith(
        2,
        "settings.channel.configure",
        {
          name: "email",
          values: expect.objectContaining({
            "channels.email.fromAddress": "changed@example.com",
            "channels.email.trustedAuthservIds": "mx.receiver.example",
          }),
        },
        150_000,
      );
    }
  });

  it("opens channel setup guides from Help menus and uses radio choices for enum and boolean fields", async () => {
    {
      const channels = [
        ["telegram", "Telegram", "Open Telegram setup"],
        ["feishu", "Feishu", "Open Feishu setup"],
        ["slack", "Slack", "Open Slack setup"],
        ["discord", "Discord", "Open Discord setup"],
        ["email", "Email", "Open Email setup"],
        ["matrix", "Matrix", "Open Matrix setup"],
        ["whatsapp", "WhatsApp", "Open WhatsApp setup"],
        ["dingtalk", "DingTalk", "Open DingTalk setup"],
        ["wecom", "WeCom", "Open WeCom setup"],
        ["weixin", "WeChat", "Open WeChat setup"],
        ["qq", "QQ", "Open QQ setup"],
        ["signal", "Signal", "Open Signal setup"],
        ["msteams", "Microsoft Teams", "Open Teams setup"],
        ["napcat", "NapCat", "Open NapCat setup"],
      ] as const;

      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: channels.map(([name, displayName]) => ({
              name,
              display_name: displayName,
              webui: ["feishu", "qq", "weixin", "whatsapp"].includes(name) ? "webui/index.tsx" : "webui/index.ts",
              type: "channel",
              enabled: false,
              installed: true,
              ready: false,
              status: "not_enabled",
              install_supported: true,
              requires_restart: true,
            })),
            enabled_count: 0,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      for (const [name, displayName, guideLabel] of channels) {
        fireEvent.click(await screen.findByRole("button", { name: `View ${displayName} settings` }));
        fireEvent.pointerDown(screen.getByRole("button", { name: "Help" }), { button: 0, ctrlKey: false });
        const guide = await screen.findByRole("menuitem", { name: guideLabel });
        if (name === "telegram") {
          expect(guide).toHaveAttribute("href", "https://nanobot.wiki/docs/0.2.2/getting-started/chat-apps#telegram");
        } else {
          expect(guide, name).toHaveAttribute("href", expect.stringMatching(/^https:\/\//));
        }
        fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
        fireEvent.click(screen.getByRole("button", { name: "Close" }));
      }
      resetSubScenario();
    }

    {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({
            features: ["email", "feishu", "matrix", "qq"].map((name) => ({
              name,
              display_name: name === "qq" ? "QQ" : name[0].toUpperCase() + name.slice(1),
              webui: name === "feishu" || name === "qq" ? "webui/index.tsx" : "webui/index.ts",
              type: "channel",
              enabled: true,
              installed: true,
              ready: true,
              status: "enabled",
              install_supported: true,
              requires_restart: true,
              setup: channelSetupContract(name as "email" | "feishu" | "matrix" | "qq"),
            })),
            enabled_count: 4,
          });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });

      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const consent = screen.getByRole("group", { name: "Email access" });
      expect(within(consent).getByRole("radio", { name: "Not granted" })).toBeChecked();
      expect(within(consent).getByRole("radio", { name: "Granted" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "View Feishu settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      const region = screen.getByRole("group", { name: "Region" });
      expect(within(region).getByRole("radio", { name: "Feishu" })).toBeChecked();
      expect(within(region).getByRole("radio", { name: "Lark" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "View Matrix settings" }));
      expect(screen.getByText("Credential method")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      const matrixBehavior = screen.getByRole("group", { name: "Group rules" });
      expect(within(matrixBehavior).getByRole("radio", { name: "All messages" })).toBeChecked();
      expect(within(matrixBehavior).getByRole("radio", { name: "Allowlist" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "View QQ settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      expect(screen.getByRole("switch", { name: "Stream direct text replies as Markdown" })).toBeChecked();
      const format = screen.getByRole("group", { name: "Message format" });
      expect(within(format).getByRole("radio", { name: "Plain text" })).toBeChecked();
      expect(within(format).getByRole("radio", { name: "Markdown" })).toBeInTheDocument();
    }
  });

  it("connects QQ by QR scan and handles saved setup, manual credentials, and rebind confirmation", async () => {
    {
      const qqFeature: NanobotFeatureInfo = {
        name: "qq",
        display_name: "QQ",
        webui: "webui/index.tsx",
        type: "channel",
        enabled: false,
        configured: false,
        installed: true,
        ready: false,
        status: "not_enabled",
        install_supported: true,
        requires_restart: false,
        setup: channelSetupContract("qq"),
      };
      let currentFeature = qqFeature;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
        if (url === "/api/settings/mcp-presets") return jsonResponse({ presets: [], installed_count: 0 });
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [currentFeature], enabled_count: 0 });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
      requestMutationMock.mockImplementation(async (action: string) => {
        if (action === "settings.channel.connect.start") {
          return { status: "pending", session_id: "qq-1", qr_url: "https://example.com/qq-login" };
        }
        if (action === "settings.channel.connect.poll") {
          currentFeature = {
            ...qqFeature,
            enabled: true,
            configured: true,
            config_values: { "channels.qq.appId": "1024" },
            configured_fields: ["channels.qq.appId", "channels.qq.secret"],
          };
          return {
            status: "succeeded",
            session_id: "qq-1",
            message: "QQ is connected.",
            nanobot_features: { features: [currentFeature], enabled_count: 1 },
          };
        }
        return settingsPayload();
      });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View QQ settings" }));

      expect(await screen.findByRole("img", { name: "QQ binding QR code" })).toBeInTheDocument();
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.start", { channel: "qq" }, 150_000,
      );
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.poll", { channel: "qq", session_id: "qq-1" }, 150_000,
      ));
      expect(await screen.findByText("Configured")).toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByText(/Rebinding may interrupt other apps/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      expect(screen.getByLabelText("App ID")).toHaveValue("1024");
      expect(screen.getByLabelText("Acknowledgement message")).toHaveValue("⏳ Processing...");
      resetSubScenario();
    }

    {
      const qqFeature: NanobotFeatureInfo = {
        ...catalogFeature("qq", false),
        display_name: "QQ",
        webui: "webui/index.tsx",
        configured: true,
        runtime_status: "stopped",
        config_values: { "channels.qq.appId": "1024" },
        configured_fields: ["channels.qq.appId", "channels.qq.secret"],
        setup: channelSetupContract("qq"),
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/settings") return jsonResponse(settingsPayload());
        if (url === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [qqFeature], enabled_count: 0 });
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View QQ settings" }));
      expect(await screen.findByText("Configured")).toBeInTheDocument();
      expect(within(screen.getByRole("dialog")).getByText("Not running")).toBeInTheDocument();
      expect(within(screen.getByRole("dialog")).queryByText("Running")).not.toBeInTheDocument();
      expect(screen.getByText("1024")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Rebind bot" })).toBeInTheDocument();
      expect(screen.queryByRole("img", { name: "QQ binding QR code" })).not.toBeInTheDocument();
      expect(requestMutationMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Enter credentials manually" }));
      expect(screen.getByRole("group", { name: "Manual credentials" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Access" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Behavior" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Advanced" })).toBeInTheDocument();
      expect(screen.getByLabelText("App ID")).toHaveValue("1024");
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "View QQ settings" }));
      const rebind = await screen.findByRole("button", { name: "Rebind bot" });
      expect(screen.queryByText(/Rebinding may interrupt other apps/)).not.toBeInTheDocument();
      expect(requestMutationMock).not.toHaveBeenCalled();
      rebind.focus();
      fireEvent.click(rebind);
      const confirmation = await screen.findByRole("alertdialog", { name: "Rebind bot" });
      expect(confirmation).toHaveTextContent("Rebinding may interrupt other apps using this QQ bot. If the App Secret is reset, the old secret becomes invalid and those apps need the new secret.");
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(screen.queryByText(/Rebinding may interrupt other apps/)).not.toBeInTheDocument();
      expect(rebind).toHaveFocus();
      expect(requestMutationMock).not.toHaveBeenCalled();

      requestMutationMock.mockResolvedValue({ status: "pending", session_id: "qq-rebind", qr_url: "https://example.com/qq-rebind" });
      fireEvent.click(rebind);
      fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Rebind bot" }))
        .getByRole("button", { name: "Rebind bot" }));
      expect(await screen.findByRole("img", { name: "QQ binding QR code" })).toBeInTheDocument();
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      expect(requestMutationMock).toHaveBeenCalledWith("settings.channel.connect.start", { channel: "qq" }, 150_000);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    }
  });

  it("shows all Email validation checks, confirms secret removal safely, serializes blur saves with Enable, and exposes Email primary fields", async () => {
    {
      const email = configuredEmailFeature({
        setup: { ...channelSetupContract("email"), verifies_connection: true },
      });
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [email], enabled_count: 1 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValueOnce({
        name: "email",
        status: "invalid",
        checks: [
          { id: "consent", label: "Mailbox consent", status: "pass" },
          { id: "authserv", label: "Trusted mail authentication service", status: "pass" },
          { id: "imap_settings", label: "IMAP settings", status: "pass" },
          { id: "imap_reachability", label: "IMAP reachability", status: "pass" },
          { id: "imap_account", label: "IMAP account", status: "pass" },
          { id: "smtp_settings", label: "SMTP settings", status: "pass" },
          { id: "smtp_reachability", label: "SMTP reachability", status: "pass" },
          { id: "smtp_account", label: "SMTP account", status: "fail", message: "SMTP rejected the username or password." },
        ],
        missing_fields: [],
        can_enable: false,
        requires_restart: false,
      });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      const imap = screen.getByLabelText("IMAP password");
      fireEvent.change(imap, { target: { value: "replacement" } });
      fireEvent.blur(imap);
      vi.useFakeTimers();
      try {
        fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
        await act(async () => {});
        expect(requestMutationMock).toHaveBeenCalledTimes(1);
        expect(requestMutationMock).toHaveBeenCalledWith("settings.channel.validate", expect.objectContaining({
          values: expect.objectContaining({ "channels.email.imapPassword": "replacement" }),
        }), 20_000);
        act(() => vi.advanceTimersByTime(2600));
        expect(screen.getByText("SMTP reachability")).toBeVisible();
        expect(screen.getByText("SMTP account")).toBeVisible();
        expect(screen.getAllByText("SMTP rejected the username or password.").length).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
      const host = screen.getByLabelText("IMAP host");
      fireEvent.change(host, { target: { value: "imap.example.test" } });
      fireEvent.blur(host);
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
      const patch = requestMutationMock.mock.calls[1][1].values;
      expect(patch["channels.email.imapHost"]).toBe("imap.example.test");
      expect(patch).not.toHaveProperty(["channels.email.imapPassword"]);
      expect(imap).toHaveValue("replacement");
      requestMutationMock.mockRejectedValueOnce(new Error("Could not save password"));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Could not save password")).toBeVisible();
      expect(imap).toHaveValue("replacement");
      let finish!: () => void;
      requestMutationMock.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ name: "email", saved: true });
      }));
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(4));
      fireEvent.change(imap, { target: { value: "newer" } });
      await act(async () => finish());
      expect(imap).toHaveValue("newer");
      expect(screen.queryByText("Could not save password")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(imap).toHaveAttribute("placeholder", "Saved secret");
      fireEvent.change(imap, { target: { value: "unfinished" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      const leave = await screen.findByRole("alertdialog");
      fireEvent.click(within(leave).getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenCalledTimes(4);
      resetSubScenario();
    }

    {
      const discord: NanobotFeatureInfo = {
        ...catalogFeature("discord", false),
        display_name: "Discord",
        webui: "webui/index.ts",
        configured: true,
        configured_fields: ["channels.discord.token"],
        setup: channelSetupContract("discord"),
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [discord], enabled_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValue({ name: "discord", saved: true });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Discord settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove credentials" }));

      expect(requestMutationMock).not.toHaveBeenCalled();
      expect(screen.getByText("Will be removed")).toBeVisible();
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Keep credentials" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Keep credentials" }));
      expect(screen.queryByText("Will be removed")).not.toBeInTheDocument();
      expect(requestMutationMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Remove credentials" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm credential removal" }));
      const confirm = await screen.findByRole("alertdialog", { name: "Remove saved credentials?" });
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove credentials" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        { name: "discord", values: { "channels.discord.token": null } },
        150_000,
      ));
      resetSubScenario();
    }

    {
      let resolveDraft!: (value: Record<string, unknown>) => void;
      const baseDiscord: NanobotFeatureInfo = {
        ...catalogFeature("discord", false),
        display_name: "Discord",
        webui: "webui/index.ts",
        configured: false,
        setup: channelSetupContract("discord"),
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [baseDiscord], enabled_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock.mockImplementation((action: string, params: Record<string, unknown>) => {
        if (action === "settings.channel.configure" && !params.enable) {
          return new Promise((resolve) => { resolveDraft = resolve; });
        }
        if (action === "settings.channel.validate") {
          return Promise.resolve({ name: "discord", status: "ready", checks: [], missing_fields: [], can_enable: true, requires_restart: false });
        }
        return Promise.resolve({
          name: "discord",
          saved: true,
          nanobot_features: {
            features: [{ ...baseDiscord, enabled: true, configured: true, running: true, runtime_status: "running" }],
            enabled_count: 1,
          },
        });
      });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Discord settings" }));
      const tokenInput = screen.getByPlaceholderText("Discord bot token");
      fireEvent.change(tokenInput, { target: { value: "discord-token" } });
      fireEvent.blur(tokenInput);
      await act(async () => {});
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Show secret" }));
      fireEvent.submit(tokenInput.closest("form")!);
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeDisabled();
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        { name: "discord", values: { "channels.discord.token": "discord-token" } },
        150_000,
      ));
      const configured = { ...baseDiscord, configured: true, configured_fields: ["channels.discord.token"] };
      await act(async () => resolveDraft({
        name: "discord", saved: true, nanobot_features: { features: [configured], enabled_count: 0 },
      }));
      expect(tokenInput).toHaveValue("");
      expect(tokenInput).toHaveAttribute("type", "password");

      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      const allowed = screen.getByLabelText("Allowed channels");
      fireEvent.change(allowed, { target: { value: "123" } });
      fireEvent.blur(allowed);
      await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
        "settings.channel.configure", { name: "discord", values: { "channels.discord.allowChannels": "123" } }, 150_000,
      ));
      fireEvent.click(screen.getByRole("switch", { name: "Enable channel" }));
      expect(requestMutationMock.mock.calls.some(([action]) => action === "settings.channel.validate")).toBe(false);

      await act(async () => {
        resolveDraft({
          name: "discord",
          saved: true,
          nanobot_features: { features: [{ ...configured, enabled: false }], enabled_count: 0 },
        });
      });

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({ name: "discord", enable: true }),
        150_000,
      ));
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeChecked();
      resetSubScenario();
    }

    {
      const emailContract = channelSetupContract("email");
      const email: NanobotFeatureInfo = {
        ...catalogFeature("email", false),
        display_name: "Email",
        webui: "webui/index.ts",
        setup: {
          ...emailContract,
          fields: [
            ...emailContract.fields,
            { ...channelSetupField("email", "postAction", "enum", { choices: ["delete", "move"], defaultValue: "" }), inheritable: true },
          ],
        },
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [email], enabled_count: 0 });
        return jsonResponse({});
      }));

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Email settings" }));
      expect(screen.getByLabelText("Trusted authentication services")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      const postActionGroup = screen.getByRole("group", { name: "After processing" });
      expect(within(postActionGroup).getByRole("radio", { name: "Keep in inbox" })).toBeChecked();
    }
  });

  it("handles multi-instance toasts, connect-mode enable controls, configured WeChat controls, WhatsApp steps, Feishu remove, and hidden search matches", async () => {
    {
      const multi: NanobotFeatureInfo = {
        ...catalogFeature("multiplugin", true),
        display_name: "Multi Plugin",
        setup: {
          fields: [
            channelSetupField("multiplugin", "label", "string"),
            channelSetupField("multiplugin", "token", "secret"),
          ],
        },
        instances: [
          {
            id: "first",
            name: "First worker",
            enabled: true,
            configured: true,
            runtime_status: "failed",
            runtime_error: "Worker one token rejected.",
            config_values: { "channels.multiplugin.label": "one" },
            configured_fields: [],
          },
          {
            id: "second",
            name: "Second worker",
            enabled: true,
            configured: true,
            runtime_status: "running",
            config_values: { "channels.multiplugin.label": "two" },
            configured_fields: [],
          },
        ],
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [multi], enabled_count: 1 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValue({ name: "multiplugin", saved: true });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Multi Plugin settings" }));
      expect(screen.getByText("Worker one token rejected.")).toBeVisible();

      const firstCard = within(screen.getByText("First worker").closest("article")!);
      const secondCard = within(screen.getByText("Second worker").closest("article")!);
      const firstAdvanced = firstCard.getByRole("button", { name: "Advanced" });
      expect(firstAdvanced).toHaveAttribute("aria-controls");
      fireEvent.click(firstAdvanced);
      const labelInput = firstCard.getByLabelText("Label");
      const tokenInput = firstCard.getByLabelText("Token");
      fireEvent.change(tokenInput, { target: { value: "discard-me" } });
      fireEvent.click(firstCard.getByRole("button", { name: "Show secret" }));
      fireEvent.focus(labelInput);
      fireEvent.change(labelInput, { target: { value: "one-discarded" } });
      const discardButton = firstCard.getByRole("button", { name: "Discard" });
      expect(discardButton).toHaveAttribute("data-discard-edit");
      fireEvent.blur(labelInput, { relatedTarget: discardButton });
      fireEvent.click(discardButton);
      expect(labelInput).toHaveValue("one");
      expect(tokenInput).toHaveValue("");
      expect.soft(tokenInput).toHaveAttribute("type", "password");
      expect(requestMutationMock).not.toHaveBeenCalled();

      fireEvent.change(labelInput, { target: { value: "one-edited" } });
      fireEvent.blur(labelInput);
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(secondCard.getByRole("button", { name: "Advanced" }));
      const switchGuard = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
      fireEvent.click(within(switchGuard).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(labelInput).toHaveValue("one-edited");
      fireEvent.change(tokenInput, { target: { value: "new-draft" } });
      fireEvent.submit(tokenInput.closest("form")!);
      fireEvent.blur(tokenInput);
      fireEvent.click(firstCard.getByRole("button", { name: "Show secret" }));
      expect(requestMutationMock).not.toHaveBeenCalled();
      let finishSave!: () => void;
      requestMutationMock.mockImplementationOnce(() => new Promise(resolve => {
        finishSave = () => resolve({ name: "multiplugin", saved: true });
      }));
      const saveButton = firstCard.getByRole("button", { name: "Save" });
      fireEvent.click(saveButton);
      expect(saveButton).toBeDisabled();
      expect(firstCard.getByRole("button", { name: "Discard" })).toBeDisabled();
      expect(tokenInput).toBeDisabled();
      fireEvent.click(saveButton);
      expect(requestMutationMock).toHaveBeenCalledTimes(1);

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({
          name: "multiplugin",
          instance_id: "first",
          values: { "channels.multiplugin.label": "one-edited", "channels.multiplugin.token": "new-draft" },
        }),
        150_000,
      ));
      await act(async () => finishSave());
      const savedToast = await screen.findByText("Settings saved.");
      expect(savedToast.closest("[data-toast-tone]")).toHaveAttribute("data-toast-tone", "success");
      expect(savedToast.closest(".text-destructive")).toBeNull();
      expect(tokenInput).toHaveValue("");
      expect(tokenInput).toHaveAttribute("type", "password");
      fireEvent.change(labelInput, { target: { value: "another-label" } });
      fireEvent.click(firstCard.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(2));
      expect(requestMutationMock.mock.calls[1][1].values).toEqual({ "channels.multiplugin.label": "another-label" });
      await waitFor(() => expect(saveButton).toBeEnabled());
      fireEvent.change(tokenInput, { target: { value: "unsaved" } });
      const dialog = screen.getByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      const exitGuard = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
      fireEvent.click(within(exitGuard).getByRole("button", { name: "Discard changes" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(requestMutationMock).toHaveBeenCalledTimes(2);
      resetSubScenario();
    }

    {
      const qq: NanobotFeatureInfo = {
        ...catalogFeature("qq", false),
        display_name: "QQ",
        webui: "webui/index.tsx",
        configured: false,
        setup: channelSetupContract("qq"),
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [qq], enabled_count: 0 });
        return jsonResponse({});
      }));
      requestMutationMock
        .mockResolvedValueOnce({ status: "pending", session_id: "qq-manual-cancel", qr_url: "https://example.com/qq" })
        .mockResolvedValueOnce({ status: "cancelled", session_id: "qq-manual-cancel" });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View QQ settings" }));
      await screen.findByRole("img", { name: "QQ binding QR code" });
      fireEvent.click(screen.getByRole("button", { name: "Enter credentials manually" }));

      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.cancel",
        { channel: "qq", session_id: "qq-manual-cancel" },
        20_000,
      ));
      expect(screen.getByRole("button", { name: "Save & Enable" })).toBeVisible();
      expect(screen.getByRole("switch", { name: "Enable channel" })).toBeVisible();
      resetSubScenario();
    }

    {
      const weixin: NanobotFeatureInfo = {
        ...catalogFeature("weixin", true),
        display_name: "WeChat",
        webui: "webui/index.tsx",
        configured: true,
        running: true,
        runtime_status: "running",
        setup: { fields: [channelSetupField("weixin", "baseUrl")] },
        config_values: { "channels.weixin.baseUrl": "https://api.example.com" },
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") return jsonResponse({ features: [weixin], enabled_count: 1 });
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValue({ name: "weixin", saved: true });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View WeChat settings" }));
      const dialog = screen.getByRole("dialog");
      expect(within(dialog).getByText("WeChat is connected.")).toBeVisible();
      expect(within(dialog).getByRole("switch", { name: "Enable channel" })).toBeChecked();
      expect(within(dialog).getByRole("button", { name: "Switch / Reconnect" })).toBeEnabled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Advanced" }));
      fireEvent.change(within(dialog).getByRole("textbox", { name: "API URL" }), {
        target: { value: "https://close-flush.example.com" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        expect.objectContaining({
          name: "weixin",
          values: expect.objectContaining({ "channels.weixin.baseUrl": "https://close-flush.example.com" }),
        }),
        150_000,
      ));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      requestMutationMock.mockReset().mockResolvedValueOnce({
        status: "pending", session_id: "wx-force", qr_url: "https://example.com/wx-force",
      });
      fireEvent.click(screen.getByRole("button", { name: "View WeChat settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Switch / Reconnect" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.start",
        { channel: "weixin", force: true },
        150_000,
      ));
      resetSubScenario();
    }

    {
      const whatsapp: NanobotFeatureInfo = {
        ...catalogFeature("whatsapp", false),
        display_name: "WhatsApp",
        webui: "webui/index.tsx",
        configured: false,
      };
      const whatsappAgent: NanobotFeatureInfo = {
        ...catalogFeature("whatsapp_agent", false),
        display_name: "WhatsApp Agent Platform",
        webui: "webui/index.ts",
        setup: {
          fields: [channelSetupField("whatsapp_agent", "token", "secret", { required: true })],
          requirements: [{ alternatives: [["channels.whatsapp_agent.token"]] }],
        },
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [whatsapp, whatsappAgent], enabled_count: 0 });
        }
        return jsonResponse({});
      }));
      requestMutationMock.mockResolvedValueOnce({
        status: "pending", session_id: "wa-1", qr_url: "https://example.com/wa",
      });

      renderSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View WhatsApp settings" }));
      expect(await screen.findByRole("img", { name: "WhatsApp linking QR code" })).toBeInTheDocument();
      expect(screen.getByText("Link WhatsApp")).toBeVisible();
      expect(screen.getByText(/Linked devices/)).toBeVisible();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));

      fireEvent.click(screen.getByRole("button", { name: "View WhatsApp Agent Platform settings" }));
      const agentToken = screen.getByLabelText("API token");
      expect(agentToken).toHaveAttribute("placeholder", "Paste agent API key");
      expect(agentToken).toHaveAccessibleDescription(/Settings → Agents/);
      resetSubScenario();
    }

    {
      const feishu: NanobotFeatureInfo = {
        ...catalogFeature("feishu", true),
        display_name: "Feishu",
        webui: "webui/index.tsx",
        running: true,
        runtime_status: "running",
        instances: [{
          id: "default",
          name: "Lark Bot",
          enabled: false,
          configured: true,
          runtime_status: "stopped",
          config_values: { "channels.feishu.domain": "lark", "channels.feishu.appId": "cli_lark" },
          configured_fields: ["channels.feishu.appId", "channels.feishu.appSecret"],
        }],
      };
      const disabledTelegram: NanobotFeatureInfo = {
        ...catalogFeature("telegram", false),
        display_name: "Telegram",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/settings") return jsonResponse(settingsPayload());
        if (String(input) === "/api/settings/nanobot-features") {
          return jsonResponse({ features: [feishu, disabledTelegram], enabled_count: 1 });
        }
        return jsonResponse({});
      }));
      requestMutationMock.mockImplementation(async (action: string, params: Record<string, unknown>) => {
        if (action === "settings.channel.connect.cancel") {
          return { status: "cancelled", session_id: params.session_id };
        }
        if (action === "settings.channel.connect.start" && params.operation === "remove") {
          return { status: "removed", instance_id: params.instance_id };
        }
        return { status: "pending", session_id: "lark-reauth", qr_url: "https://example.com/lark" };
      });

      renderSettingsView({ initialSection: "channels" });
      await screen.findByRole("button", { name: "View Feishu settings" });
      fireEvent.change(screen.getByRole("searchbox", { name: "Search channels" }), { target: { value: "telegram" } });
      expect(await screen.findByText("1 matching channel(s) are currently disabled.")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Show all matching (1)" }));
      expect(await screen.findByRole("button", { name: "View Telegram settings" })).toBeVisible();

      fireEvent.change(screen.getByRole("searchbox", { name: "Search channels" }), { target: { value: "" } });
      fireEvent.click(await screen.findByRole("button", { name: "View Feishu settings" }));
      fireEvent.click(await screen.findByRole("button", { name: "Reauthorize" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.start",
        { channel: "feishu", domain: "lark", instance_id: "default", mode: "replace" },
        150_000,
      ));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(await screen.findByRole("button", { name: "Remove Lark Bot" }));
      const confirmRemove = await screen.findByRole("alertdialog", { name: "Remove Lark Bot?" });
      fireEvent.click(within(confirmRemove).getByRole("button", { name: "Remove assistant" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.start",
        { channel: "feishu", operation: "remove", instance_id: "default" },
        150_000,
      ));
    }
  });
});
