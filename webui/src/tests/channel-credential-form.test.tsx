import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import {
  CredentialForm,
  channelValuesForSubmit,
  defaultChannelFieldValues,
} from "@/components/settings/channels/CredentialForm";
import { channelSetup } from "@/components/settings/channels/ChannelIdentity";
import type { ChannelConfigField } from "@/channel-plugins/catalog";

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
    const user = userEvent.setup();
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
    const user = userEvent.setup();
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
});
