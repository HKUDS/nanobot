import { cleanup, fireEvent, render, screen, within, act, waitFor } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { describe, expect, it, vi, afterEach, beforeEach } from "vitest";
import { CredentialForm, channelValuesForSubmit, defaultChannelFieldValues } from "@/components/settings/channels/CredentialForm";
import { channelSetup, ChannelLogo } from "@/components/settings/channels/ChannelIdentity";
import type { ChannelConfigField } from "@/channel-plugins/catalog";
import { channelUiPresentation, registeredChannelUiContributions, channelPlatformLabel, channelUiContribution, channelUiOwner } from "@/channel-plugins/registry";
import { __clearLogoFallbackCacheForTests } from "@/hooks/useLogoFallback";
import type { NanobotFeatureInfo, NanobotFeaturesPayload } from "@/lib/types";
import { installSettingsViewTestHooks, jsonResponse, renderSettingsView, requestMutationMock, settingsPayload } from "@/tests/settings-test-utils";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import loadConfig from "tailwindcss/loadConfig";
import { CHANNEL_METADATA, channelMetadataOwner, channelPlatformLabel as metadataPlatformLabel } from "@/channel-plugins/metadata";
import i18n from "@/i18n";

describe("channel-credential-form", () => {
  const fields: ChannelConfigField[] = [
    {
      key: "channels.matrix.password",
      label: "Password",
      secret: true,
    },
    {
      key: "channels.matrix.groupPolicy",
      label: "Group behavior",
      options: [
        { value: "mention", label: "Mention only" },
        { value: "open", label: "All messages" },
      ],
    },
  ];

  describe("CredentialForm", () => {
    it("handles inheritable notices and renders proxy configuration switches for all proxy-capable channels", () => {
      const key = "channels.qq.showCompactionNotices";
      const setup = channelSetup({
        name: "qq", display_name: "QQ", type: "channel", enabled: false,
        installed: true, ready: false, status: "not_enabled",
        install_supported: true, requires_restart: false,
        setup: { fields: [{
          key, field: "showCompactionNotices", kind: "bool", choices: [],
          required: false, inheritable: true,
        }] },
      });
      const noticeFields = setup.fields!;
      expect(defaultChannelFieldValues(noticeFields)).toEqual({ [key]: "" });
      expect(channelValuesForSubmit(noticeFields, {}, new Set())).toEqual({});
      expect(defaultChannelFieldValues(noticeFields, { [key]: "false" })).toEqual({ [key]: "false" });
      expect(channelValuesForSubmit(noticeFields, { [key]: "true" }, new Set([key])))
        .toEqual({ [key]: "true" });
      expect(channelValuesForSubmit(noticeFields, { [key]: "" }, new Set([key])))
        .toEqual({ [key]: "" });

      const onNoticeChange = vi.fn();
      render(<CredentialForm fields={noticeFields} values={{ [key]: "false" }}
        visibleSecrets={{}} onChange={onNoticeChange} onToggleSecret={vi.fn()} />);
      expect(screen.getByRole("radio", { name: "Off" })).toBeChecked();
      fireEvent.click(screen.getByRole("radio", { name: "Default" }));
      expect(onNoticeChange).toHaveBeenCalledWith(key, "");
      cleanup();

      for (const channel of ["telegram", "discord", "matrix", "slack", "whatsapp"]) {
        const proxyKey = `channels.${channel}.useProxy`;
        const channelConfig = channelSetup({
          name: channel, display_name: channel, type: "channel", enabled: true,
          webui: channel === "whatsapp" ? "webui/index.tsx" : "webui/index.ts",
          installed: true, ready: true, status: "enabled",
          install_supported: true, requires_restart: false,
          setup: { fields: [{ key: proxyKey, field: "use_proxy", kind: "bool", choices: [], required: false, default_value: "false" }] },
        });
        const proxyFields = [...channelConfig.fields ?? [], ...channelConfig.manualFields ?? []];
        expect(proxyFields[0].section, channel).toBe("connection");
        const onChange = vi.fn();
        const { rerender } = render(<CredentialForm fields={proxyFields} values={{ [proxyKey]: "true" }}
          visibleSecrets={{}} onChange={onChange} onToggleSecret={vi.fn()} />);
        const useProxy = screen.getByRole("switch", { name: "Use proxy" });
        expect(useProxy, channel).toBeChecked();
        expect(screen.queryByRole("textbox"), channel).not.toBeInTheDocument();
        fireEvent.click(useProxy);
        expect(onChange, channel).toHaveBeenCalledWith(proxyKey, "false");
        expect(channelValuesForSubmit(proxyFields, { [proxyKey]: "false" }, new Set([proxyKey])), channel).toEqual({ [proxyKey]: "false" });
        rerender(<CredentialForm fields={proxyFields} values={{ [proxyKey]: "false" }}
          visibleSecrets={{}} onChange={onChange} onToggleSecret={vi.fn()} />);
        fireEvent.click(screen.getByRole("switch", { name: "Use proxy" }));
        expect(onChange, channel).toHaveBeenLastCalledWith(proxyKey, "true");
        cleanup();
      }
    });

    it("renders a select without adding a default or treating 'auto' as an empty value", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const field: ChannelConfigField = {
        key: "channels.example.mode", label: "Mode", control: "select",
        options: [{ value: "manual", label: "Manual" }, { value: "auto", label: "Automatic" }],
      };
      const onChange = vi.fn();
      render(<CredentialForm fields={[field]} values={{}} visibleSecrets={{}}
        onChange={onChange} onToggleSecret={vi.fn()} />);
      await user.click(screen.getByRole("combobox", { name: "Mode" }));
      expect(screen.getAllByRole("option")).toHaveLength(2);
      await user.click(screen.getByRole("option", { name: "Automatic" }));
      expect(onChange).toHaveBeenCalledWith(field.key, "auto");
    });

    it("offers only the host's command languages and lets Telegram follow the user again", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const key = "channels.telegram.language";
      const setup = channelSetup({
        name: "telegram", display_name: "Telegram", type: "channel", enabled: true,
        webui: "webui/index.ts", installed: true, ready: true, status: "enabled",
        install_supported: true, requires_restart: false,
        setup: { fields: [{ key, field: "language", kind: "enum", choices: ["ja", "zh-TW"],
          required: false, default_value: "", inheritable: true }] },
      });
      const props = { fields: setup.fields!, visibleSecrets: {}, onChange: vi.fn(), onToggleSecret: vi.fn() };
      const { rerender } = render(<CredentialForm {...props} values={{}} />);
      const picker = screen.getByRole("combobox", { name: "Command language" });
      expect(picker).toHaveTextContent("Follow Telegram");
      await user.click(picker);
      expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual([
        "Follow Telegram", "日本語", "繁體中文",
      ]);
      await user.click(screen.getByRole("option", { name: "繁體中文" }));
      expect(props.onChange).toHaveBeenCalledWith(key, "zh-TW");
      rerender(<CredentialForm {...props} values={{ [key]: "zh-TW" }} />);
      expect(picker).toHaveTextContent("繁體中文");
      await user.click(picker);
      await user.click(screen.getByRole("option", { name: "Follow Telegram" }));
      expect(props.onChange).toHaveBeenLastCalledWith(key, "");
    });

    it("uses native radio semantics, associates option errors, and exposes a stable focus target", () => {
      const onChange = vi.fn();
      const { rerender } = render(
        <CredentialForm
          fields={[fields[1]!]}
          values={{ "channels.matrix.groupPolicy": "mention" }}
          visibleSecrets={{}}
          onChange={onChange}
          onToggleSecret={vi.fn()}
        />,
      );

      const group = screen.getByRole("group", { name: "Group behavior" });
      expect(within(group).getByRole("radio", { name: "Mention only" })).toBeChecked();
      fireEvent.click(within(group).getByRole("radio", { name: "All messages" }));
      expect(onChange).toHaveBeenCalledWith("channels.matrix.groupPolicy", "open");

      rerender(
        <CredentialForm
          fields={[fields[1]!]}
          values={{ "channels.matrix.groupPolicy": "mention" }}
          visibleSecrets={{}}
          onChange={vi.fn()}
          onToggleSecret={vi.fn()}
          errors={{ "channels.matrix.groupPolicy": "Required to complete setup." }}
        />,
      );

      const errorGroup = screen.getByRole("group", { name: "Group behavior" });
      const firstRadio = within(errorGroup).getByRole("radio", { name: "Mention only" });
      const secondRadio = within(errorGroup).getByRole("radio", { name: "All messages" });

      expect(errorGroup).toHaveAttribute("id", "channel-field-channels-matrix-groupPolicy-group");
      expect(errorGroup).toHaveAttribute("aria-invalid", "true");
      expect(errorGroup).toHaveAccessibleDescription("Required to complete setup.");
      expect(firstRadio).toHaveAttribute("id", "channel-field-channels-matrix-groupPolicy");
      expect(secondRadio).toHaveAttribute("id", "channel-field-channels-matrix-groupPolicy-1");
      expect(firstRadio).toHaveAttribute("aria-invalid", "true");
      expect(firstRadio).toHaveAccessibleDescription("Required to complete setup.");

      document.getElementById("channel-field-channels-matrix-groupPolicy")?.focus();
      expect(firstRadio).toHaveFocus();
    });

    it("associates secret field errors and submits null only when explicitly cleared", () => {
      render(
        <CredentialForm
          fields={[fields[0]!]}
          values={{}}
          configuredFields={new Set(["channels.matrix.password"])}
          visibleSecrets={{}}
          onChange={vi.fn()}
          onToggleSecret={vi.fn()}
          errors={{ "channels.matrix.password": "Required to complete setup." }}
        />,
      );

      const password = screen.getByLabelText("Password");
      expect(password).toHaveAttribute("aria-invalid", "true");
      expect(password).toHaveAccessibleDescription("Required to complete setup.");

      expect(
        channelValuesForSubmit(
          fields,
          { "channels.matrix.password": "" },
          new Set(),
          new Set(["channels.matrix.password"]),
        ),
      ).toEqual({ "channels.matrix.password": null });
      expect(channelValuesForSubmit(fields, {}, new Set())).toEqual({});
    });

    it("stacks narrow rows, wraps long radio labels, uses Select for 4+ options, and supports float inputs and field descriptions", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const onChange = vi.fn();
      const formFields: ChannelConfigField[] = [
        {
          key: "channels.telegram.streamingInterval",
          label: "Streaming interval",
          kind: "float",
          inputType: "number",
          defaultValue: "0.5",
        },
        {
          key: "channels.whatsapp_agent.token",
          label: "API token",
          secret: true,
          placeholder: "Paste agent API key",
          description: "Open Settings -> Agents to copy the key.",
        },
        {
          key: "channels.email.postAction",
          label: "After processing",
          kind: "enum",
          optional: true,
          options: [
            { value: "delete", label: "Delete" },
            { value: "move", label: "Move" },
          ],
        },
        {
          key: "channels.example.level",
          label: "Level",
          kind: "enum",
          options: [
            { value: "a", label: "Alpha" },
            { value: "b", label: "Beta" },
            { value: "c", label: "Gamma" },
            { value: "d", label: "Delta" },
          ],
        },
      ];

      expect(defaultChannelFieldValues([formFields[2]!])).toEqual({
        "channels.email.postAction": "",
      });

      render(
        <CredentialForm
          fields={formFields}
          values={{ "channels.telegram.streamingInterval": "0.5", "channels.example.level": "a" }}
          visibleSecrets={{}}
          onChange={onChange}
          onToggleSecret={vi.fn()}
        />,
      );

      const floatInput = screen.getByLabelText("Streaming interval");
      expect(floatInput).toHaveAttribute("type", "number");
      expect(floatInput).toHaveAttribute("step", "any");
      expect(floatInput).toHaveAttribute("inputmode", "decimal");
      expect(floatInput.closest(".grid")).toHaveClass("grid-cols-1", "sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]");

      const tokenInput = screen.getByLabelText("API token");
      expect(tokenInput).toHaveAttribute("placeholder", "Paste agent API key");
      expect(tokenInput).toHaveAccessibleDescription("Open Settings -> Agents to copy the key.");

      const levelPicker = screen.getByRole("combobox", { name: "Level" });
      await user.click(levelPicker);
      expect(screen.getAllByRole("option")).toHaveLength(4);
      await user.click(screen.getByRole("option", { name: "Delta" }));
      expect(onChange).toHaveBeenCalledWith("channels.example.level", "d");
    });
  });
});

describe("channel-logo", () => {
  function feature(name: string): NanobotFeatureInfo {
    return {
      name,
      display_name: channelUiPresentation(name)?.displayName ?? name,
      type: "channel",
      enabled: false,
      installed: true,
      ready: true,
      status: "not_enabled",
      install_supported: false,
      requires_restart: false,
    };
  }

  function expectFootprint(icon: Element) {
    expect(icon).toHaveClass("h-8", "w-8", "shrink-0", "overflow-hidden", "rounded-[9px]");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon.className.split(/\s+/).some((value) => value.startsWith("border"))).toBe(false);
  }

  describe("channel logos", () => {
    beforeEach(__clearLogoFallbackCacheForTests);
    afterEach(cleanup);

    function resetScenario() {
      cleanup();
      __clearLogoFallbackCacheForTests();
    }

    it("loads bundled marks in stable tiles", () => {
      const channelsWithBrandMarks = registeredChannelUiContributions()
        .filter(({ contribution }) => contribution.presentation.logoUrl)
        .map(({ channel }) => channel);

      for (const channel of channelsWithBrandMarks) {
        resetScenario();
        const { container } = render(<ChannelLogo feature={feature(channel)} showBrandLogos />);
        const icon = container.firstElementChild!;
        const image = icon.querySelector("img")!;
        const fallback = icon.querySelector("span")!;
        const presentation = channelUiPresentation(channel)!;

        expectFootprint(icon);
        expect(icon).toHaveClass("bg-muted");
        expect(fallback).toHaveClass("opacity-100");
        expect(presentation.logoUrl, `bundled mark ${channel}`).toMatch(/^\/brand\//);
        expect(image).toHaveAttribute("src", presentation.logoUrl);
        expect(image).toHaveAttribute("alt", "");
        expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
        expect(image).toHaveClass("object-contain", "opacity-0");

        fireEvent.load(image);

        expectFootprint(icon);
        expect(fallback).toHaveClass("opacity-0");
        expect(image).toHaveClass("opacity-100");
        for (const className of ["invert", "grayscale", "object-cover"]) {
          expect(image).not.toHaveClass(className);
        }
        expect(icon).toHaveClass("bg-white");
        expect(image).toHaveClass("h-6", "w-6");
      }
    });

    it.each([
      ["dingtalk", "bell-ring"],
      ["feishu", "bot"],
      ["lark", "bot"],
      ["msteams", "delegation"],
      ["napcat", "plug-zap"],
      ["slack", "message-more"],
      ["wecom", "building"],
    ])("renders an inline icon for %s without loading an image", (channel, glyph) => {
      const { container } = render(<ChannelLogo feature={feature(channel)} showBrandLogos />);
      const tile = container.firstElementChild!;
      expectFootprint(tile);
      expect(tile.querySelector("svg")).toHaveAttribute("data-icon", glyph);
      expect(tile.querySelector("img")).toBeNull();
    });

    it("falls back cleanly when a bundled SVG fails and respects the brand logo toggle for cached images", () => {
      const qq = render(<ChannelLogo feature={feature("qq")} showBrandLogos />);
      const qqIcon = qq.container.firstElementChild!;
      const qqImage = qqIcon.querySelector("img")!;
      expect(qqImage).toHaveAttribute("src", "/brand/channels/qq.svg");
      fireEvent.error(qqImage);
      expect(qq.container.firstElementChild).toBe(qqIcon);
      expectFootprint(qqIcon);
      expect(qqIcon).toHaveClass("bg-muted");
      expect(qqIcon.querySelector("span")).toHaveClass("opacity-100");
      expect(qqIcon).toHaveTextContent("QQ");
      expect(qqIcon.querySelector("img")).toBeNull();

      resetScenario();

      const { container, rerender } = render(<ChannelLogo feature={feature("linear")} showBrandLogos />);
      const icon = container.firstElementChild!;
      fireEvent.load(icon.querySelector("img")!);

      rerender(<ChannelLogo feature={feature("linear")} showBrandLogos={false} />);
      expectFootprint(icon);
      expect(icon.querySelector("img")).toBeNull();
      expect(icon).toHaveClass("bg-muted");
      expect(icon.querySelector("span")).toHaveClass("opacity-100");

      rerender(<ChannelLogo feature={feature("linear")} showBrandLogos />);
      expect(icon.querySelector("img")).toHaveClass("opacity-100");
      expect(icon).toHaveClass("bg-white");
    });

    it("renders the generic Email envelope, local nanobot mark, and unknown channel initials", () => {
      const email = render(<ChannelLogo feature={feature("email")} showBrandLogos />);
      expectFootprint(email.container.firstElementChild!);
      expect(email.container.querySelector('svg[data-icon="mail"]')).not.toBeNull();
      expect(email.container.querySelector("img")).toBeNull();
      expect(channelUiPresentation("email")?.logoUrl).toBeUndefined();

      resetScenario();

      const { container, rerender } = render(<ChannelLogo feature={feature("websocket")} showBrandLogos />);
      expectFootprint(container.firstElementChild!);
      expect(container.querySelector("img")).toHaveAttribute("src", "/brand/nanobot_mark.svg");

      rerender(<ChannelLogo feature={feature("custom-channel")} showBrandLogos />);
      expectFootprint(container.firstElementChild!);
      expect(container.firstElementChild).toHaveTextContent("CU");
      expect(container.querySelector("img")).toBeNull();
    });
  });
});

describe("channel-toggles", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  function feature(enabled: boolean, instances = false): NanobotFeatureInfo {
    return {
      name: "test-chat",
      display_name: "Test Chat",
      type: "channel",
      installed: true,
      configured: true,
      enabled,
      running: enabled,
      runtime_status: enabled ? "running" : "stopped",
      ready: true,
      status: enabled ? "enabled" : "not_enabled",
      install_supported: true,
      requires_restart: false,
      setup: { fields: [], requirements: [] },
      ...(instances ? { instances: [{
        id: "first",
        name: "First",
        configured: true,
        enabled,
        runtime_status: enabled ? "running" : "stopped",
        config_values: {},
        configured_fields: [],
      }, {
        id: "second",
        name: "Second",
        configured: true,
        enabled: false,
        runtime_status: "stopped",
        config_values: {},
        configured_fields: [],
      }] } : {}),
    };
  }

  function payload(channel: NanobotFeatureInfo): NanobotFeaturesPayload {
    return { features: [channel], enabled_count: Number(channel.enabled) };
  }

  function renderChannel(channel: NanobotFeatureInfo) {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") return jsonResponse(settingsPayload());
      if (url === "/api/settings/nanobot-features") return jsonResponse(payload(channel));
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    }));
    renderSettingsView({ initialSection: "channels" });
  }

  describe("optimistic channel switches", () => {
    installSettingsViewTestHooks();
    afterEach(() => vi.restoreAllMocks());

    async function verifySurfaceMatrix(surface: "catalog" | "setup" | "instance") {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const cases: Array<readonly [boolean, boolean]> = [
        [false, true],
        [true, true],
        [false, false],
        [true, false],
      ];
      for (const [initial, succeeds] of cases) {
        cleanup();
        localStorage.removeItem("nanobot-webui.settings-preferences");
        requestMutationMock.mockReset().mockResolvedValue(settingsPayload());

        const mutation = deferred<unknown>();
        const validation = deferred<unknown>();
        requestMutationMock.mockImplementation((action: string) =>
          action === "settings.channel.validate" ? validation.promise : mutation.promise);
        renderChannel(feature(initial, surface === "instance"));

        const catalogSwitch = await screen.findByRole("switch", { name: "Test Chat channel" });
        if (surface !== "catalog") {
          fireEvent.click(screen.getByRole("button", { name: "View Test Chat settings" }));
        }
        const toggle = surface === "catalog"
          ? catalogSwitch
          : surface === "instance"
            ? await screen.findByRole("switch", { name: "First instance" })
            : within(await screen.findByRole("dialog")).getByRole("switch");

        if (!initial && succeeds) {
          toggle.focus();
          await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).keyboard("[Space]");
        } else {
          fireEvent.click(toggle);
        }
        const label = `${surface}(initial=${initial}, succeeds=${succeeds})`;
        expect(toggle, label).toHaveAttribute("aria-checked", String(!initial));
        expect(toggle, label).toBeDisabled();
        fireEvent.click(toggle);
        expect(requestMutationMock, label).toHaveBeenCalledTimes(1);
        if (surface === "instance") {
          const other = screen.getByRole("switch", { name: "Second instance" });
          expect(other, label).toHaveAttribute("aria-checked", "false");
          expect(other, label).toBeDisabled();
          fireEvent.click(other);
          expect(requestMutationMock, label).toHaveBeenCalledTimes(1);
        }

        await act(async () => { fireEvent(window, new Event("focus")); });
        expect(toggle, label).toHaveAttribute("aria-checked", String(!initial));
        expect(toggle, label).toBeDisabled();

        if (surface === "setup" && !initial) {
          await act(async () => validation.resolve({
            name: "test-chat", status: "connected", can_enable: true,
            checks: [], missing_fields: [], requires_restart: false,
          }));
          expect(requestMutationMock, label).toHaveBeenCalledTimes(2);
          expect(toggle, label).toHaveAttribute("aria-checked", "true");
          expect(toggle, label).toBeDisabled();
        }
        const result = payload(feature(!initial, surface === "instance"));
        await act(async () => {
          if (succeeds) {
            mutation.resolve(surface === "setup" && !initial ? { nanobot_features: result } : result);
          } else {
            mutation.reject(new Error("Channel update failed"));
          }
        });
        if (surface === "catalog" && initial && succeeds) {
          await waitFor(() => expect(toggle, label).not.toBeInTheDocument());
        } else {
          await waitFor(() => expect(toggle, label).toBeEnabled());
          expect(toggle, label).toHaveAttribute("aria-checked", String(succeeds ? !initial : initial));
        }
        if (!succeeds) expect(screen.getByText("Channel update failed"), label).toBeVisible();
        if (surface === "instance") {
          expect(screen.getByRole("switch", { name: "Second instance" }), label).toBeEnabled();
        }
      }
    }

    it("updates catalog switches immediately and settles across enable/disable success and failure", async () => {
      await verifySurfaceMatrix("catalog");
    });

    it("updates setup switches immediately and settles across enable/disable success and failure", async () => {
      await verifySurfaceMatrix("setup");
    });

    it("updates instance switches immediately and settles across enable/disable success and failure", async () => {
      await verifySurfaceMatrix("instance");
    });

    it("rolls back rejected server validation and avoids optimistic activation for install-only requests", async () => {
      const validation = deferred<unknown>();
      requestMutationMock.mockReturnValue(validation.promise);
      renderChannel(feature(false));
      fireEvent.click(await screen.findByRole("button", { name: "View Test Chat settings" }));
      const toggle = within(await screen.findByRole("dialog")).getByRole("switch");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-checked", "true");

      await act(async () => validation.resolve({
        name: "test-chat", status: "invalid", can_enable: false, message: "Credentials rejected",
        checks: [], missing_fields: [], requires_restart: false,
      }));
      expect(toggle).toHaveAttribute("aria-checked", "false");
      expect(toggle).toBeEnabled();
      expect(screen.getByText("Credentials rejected")).toBeVisible();
      expect(requestMutationMock).toHaveBeenCalledTimes(1);
      expect(requestMutationMock.mock.calls[0][0]).toBe("settings.channel.validate");

      cleanup();
      localStorage.removeItem("nanobot-webui.settings-preferences");
      requestMutationMock.mockReset().mockResolvedValue(settingsPayload());

      const installation = deferred<unknown>();
      requestMutationMock.mockReturnValue(installation.promise);
      const channel = { ...feature(false), installed: false, requires_dependencies: true };
      renderChannel(channel);
      fireEvent.click(await screen.findByRole("button", { name: "Install Test Chat" }));
      const confirmDialog = await screen.findByRole("dialog", { name: "Install support for Test Chat?" });
      expect(requestMutationMock).not.toHaveBeenCalled();
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "Install support" }));
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.feature.enable", { name: "test-chat", install_only: true }, 150_000,
      );

      channel.installed = true;
      await act(async () => { fireEvent(window, new Event("focus")); });
      const installToggle = await screen.findByRole("switch", { name: "Test Chat channel" });
      expect(installToggle).toHaveAttribute("aria-checked", "false");
      expect(installToggle).toBeDisabled();
      await act(async () => installation.resolve(payload(channel)));
      expect(installToggle).toHaveAttribute("aria-checked", "false");
      expect(installToggle).toBeEnabled();
    });
  });
});

describe("channel-ui-registry", () => {
  describe("channel UI contributions", () => {
    it("selects channel-owned UI only through the backend manifest entry", () => {
      expect(channelUiContribution("feishu", "webui/index.tsx")?.Panel).toBeDefined();
      expect(channelUiContribution("linear", "webui/index.tsx")?.Panel).toBeDefined();
      expect(channelUiContribution("weixin", "webui/index.tsx")?.ConnectFlow).toBeDefined();
      expect(channelUiContribution("feishu", undefined)).toBeUndefined();
      expect(channelUiContribution("feishu", "webui/missing.tsx")).toBeUndefined();
      expect(channelUiContribution("missing", "webui/index.tsx")).toBeUndefined();

      const registrations = registeredChannelUiContributions();
      const channels = registrations.map((entry) => entry.channel);
      expect(channels).toEqual(expect.arrayContaining(["feishu", "linear", "weixin"]));
      expect(new Set(channels).size).toBe(channels.length);
      expect(registrations.every((entry) => /^webui\/index\.tsx?$/.test(entry.webui))).toBe(true);
      expect(channelUiContribution("slack", "webui/index.ts")?.presentation.displayName).toBe("Slack");
    });

    it("keeps aliases inside the owning channel contribution", () => {
      expect(channelUiPresentation("lark")?.displayName).toBe("Lark");
      expect(channelUiPresentation("wechat")?.displayName).toBe("WeChat");
      expect(channelUiOwner("lark")).toBe("feishu");
      expect(channelUiOwner("wechat")).toBe("weixin");
    });

    it("keeps lightweight channel metadata in exact sync with eager plugin contributions", () => {
      const expectedEntries: Record<string, { owner: string; displayName: string }> = {};
      for (const { channel, contribution } of registeredChannelUiContributions()) {
        expectedEntries[channel] = {
          owner: channel,
          displayName: contribution.presentation.displayName,
        };
        for (const [alias, aliasPresentation] of Object.entries(contribution.aliases ?? {})) {
          expectedEntries[alias] = {
            owner: channel,
            displayName: aliasPresentation.displayName ?? contribution.presentation.displayName,
          };
        }
      }
      expect(CHANNEL_METADATA).toEqual(expectedEntries);
      for (const platform of Object.keys(expectedEntries)) {
        expect(channelMetadataOwner(platform)).toBe(channelUiOwner(platform));
        expect(metadataPlatformLabel(i18n.t, platform)).toBe(channelPlatformLabel(i18n.t, platform));
      }
    });

    it("includes channel-owned UI in Tailwind's production scan", async () => {
      vi.stubEnv("NODE_ENV", "production");
      try {
        const config = loadConfig(resolve(process.cwd(), "tailwind.config.js"));
        assert(Array.isArray(config.content));
        const content = config.content.filter((entry) => typeof entry === "string"
          && (entry.includes("../nanobot/channels/") || entry.startsWith("!")));
        const result = await postcss([tailwindcss({ ...config, content })]).process("@tailwind utilities;", { from: undefined });

        let backgroundColor: string | undefined;
        result.root.walkRules(".bg-\\[\\#5E6AD2\\]", (rule) => {
          rule.walkDecls("background-color", (declaration) => {
            backgroundColor = declaration.value;
          });
        });
        expect(backgroundColor?.trim()).toBeTruthy();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
