import { afterEach, vi } from "vitest";

import { channelUiContribution } from "@/channel-plugins/registry";
import { NanobotClient } from "@/lib/nanobot-client";
import type { ConnectionStatus } from "@/lib/types";
import type { ChannelSetupContract, ChannelSetupContractField, NanobotFeatureInfo } from "@/lib/types";
import {
  act,
  fireEvent,
  installSettingsViewTestHooks,
  jsonResponse,
  render,
  renderSettingsView,
  requestMutationMock,
  screen,
  settingsPayload,
  waitFor,
  within,
} from "@/tests/settings-test-utils";

import { linearManifestUrl } from "../../webui/manifest";
import { getLinearWorkspaceProfile } from "../../webui/api";
import { LinearConnectFlowView, linearConnectLabels } from "../../webui/LinearConnectFlowView";
import { channelTranslator } from "@/channel-plugins/i18n";
import i18n, { loadAllLocaleResources, setAppLanguage } from "@/i18n";

vi.mock("../../webui/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../webui/api")>(),
  getLinearWorkspaceProfile: vi.fn(async (_client: unknown, organizationId: string) => ({
    organization_id: organizationId, logo_url: null,
  })),
}));

const linearSetup: ChannelSetupContract = {
  fields: [
    field("clientId", "string", true),
    field("clientSecret", "secret", true),
    field("webhookSigningSecret", "secret", true),
    field("publicBaseUrl", "string", true),
    field("host", "string", false, "0.0.0.0"),
    field("port", "int", false, "3979"),
    field("webhookPath", "string", false, "/linear/webhook"),
    field("oauthCallbackPath", "string", false, "/linear/oauth/callback"),
    field("allowFrom", "list"),
    field("showReasoning", "bool", false, "true"),
  ],
};

const linearFeature: NanobotFeatureInfo = {
  name: "linear",
  display_name: "Linear",
  webui: "webui/index.tsx",
  type: "channel",
  enabled: false,
  configured: false,
  installed: true,
  ready: false,
  status: "not_enabled",
  install_supported: true,
  requires_restart: false,
  setup: linearSetup,
};

describe("Linear channel UI", () => {
  installSettingsViewTestHooks();
  afterEach(() => { mountedViews.length = 0; });

  it("owns its setup panel, builds the private Agent app manifest, and prompts for missing public URL", async () => {
    const contribution = channelUiContribution("linear", "webui/index.tsx");
    expect(contribution?.Panel).toBeDefined();
    expect(contribution?.ConnectFlow).toBeUndefined();

    const url = new URL(
      linearManifestUrl(
        "https://nanobot.example.com",
        "/linear/webhook",
        "/linear/oauth/callback",
      ),
    );
    const manifest = JSON.parse(url.searchParams.get("manifest") ?? "{}") as {
      distribution?: string;
      display?: { iconUrl?: string; description?: string };
      oauth?: { client_uri?: string; redirect_uris?: string[] };
      webhook?: { url?: string; resourceTypes?: string[] };
    };
    expect(url.origin + url.pathname).toBe(
      "https://linear.app/settings/api/applications/new",
    );
    expect(manifest.distribution).toBe("private");
    expect(manifest.display?.description).toContain("delegate issues");
    expect(manifest.display?.iconUrl).toContain("nanobot_logo.png");
    expect(manifest.oauth?.client_uri).toBe("https://github.com/HKUDS/nanobot");
    expect(manifest.oauth?.redirect_uris).toEqual([
      "https://nanobot.example.com/linear/oauth/callback",
    ]);
    expect(manifest.webhook?.url).toBe(
      "https://nanobot.example.com/linear/webhook",
    );
    expect(manifest.webhook?.resourceTypes).toEqual([
      "AgentSessionEvent",
      "PermissionChange",
      "OAuthAuthorization",
    ]);
    expect(manifest.webhook?.resourceTypes).not.toContain("Comment");

    mockFeature(linearFeature);
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const createApp = await screen.findByRole("button", { name: "Create Linear app" }, { timeout: 5000 });
    expect(screen.getByRole("heading", { name: "Linear", level: 3 })).not.toHaveClass("sr-only");
    const authorize = screen.getByRole("group", { name: "Authorize in Linear" });
    const connect = within(authorize).getByRole("button", { name: "Connect Linear" });
    expect(connect).toBeDisabled();
    expect(authorize).toHaveAccessibleDescription(
      "Complete required fields to connect: Public HTTPS URL, OAuth client ID, OAuth client secret, Webhook signing secret",
    );
    expect(authorize).toHaveClass("grid", "[&>button]:rounded-full");
    expect(connect).toHaveClass("h-9");
    expect(createApp).toHaveClass("rounded-full", "min-h-9");
    expect(createApp).toBeEnabled();
    fireEvent.click(createApp);
    const prompt = await screen.findByRole("alertdialog", { name: "Public HTTPS URL" });
    expect(prompt).toHaveTextContent("Enter a public HTTPS URL to create a Linear app.");
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("textbox", { name: "Public HTTPS URL" })).toHaveFocus();
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("opens help and Linear MCP settings without starting authorization, and keeps draft open if saving fails", async () => {
    mockFeature(savedFeature());
    mockSavedInspection();
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await screen.findByRole("textbox", { name: "OAuth client ID" });
    expect(screen.queryByText(/Use Member access to approve teammates/)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "Help" }), { key: "ArrowDown" });
    expect(await screen.findByText(/Use Member access to approve teammates/)).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(await screen.findByRole("button", { name: "Configure Linear MCP" }));
    const dialog = await screen.findByRole("dialog", { name: "Linear" });
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Configure Linear MCP" })).not.toBeInTheDocument();
    expect(actionCalls()).toHaveLength(0);

    resetScenario();

    mockFeature(savedFeature());
    mockSavedInspection();
    requestMutationMock.mockRejectedValueOnce(new Error("Unable to save settings"));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "OAuth client ID" }), {
      target: { value: "replacement-client" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Configure Linear MCP" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to save settings");
    expect(screen.getByRole("textbox", { name: "OAuth client ID" })).toHaveValue("replacement-client");
    expect(screen.queryByRole("dialog", { name: "Linear" })).not.toBeInTheDocument();
  });

  it("unifies saving, requires explicit secret saves and lets Connect flush ordinary changes", async () => {
    const configuredLinear = savedFeature();
    mockFeature(linearFeature);
    requestMutationMock
      .mockResolvedValueOnce({
        name: "linear",
        saved: true,
        saved_keys: [
          "channels.linear.publicBaseUrl",
          "channels.linear.clientId",
          "channels.linear.clientSecret",
          "channels.linear.webhookSigningSecret",
        ],
        nanobot_features: {
          features: [configuredLinear],
          enabled_count: 0,
          requires_restart: false,
        },
      })
      .mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [] });

    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const saveButton = await screen.findByRole("button", { name: "Save configuration" });
    expect(saveButton).toBeDisabled();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    expect(screen.getByText(
      "Complete required fields to connect: Public HTTPS URL, OAuth client ID, OAuth client secret, Webhook signing secret",
    )).toBeVisible();

    const urlInput = screen.getByPlaceholderText("https://nanobot.example.com");
    fireEvent.change(urlInput, { target: { value: "https://nanobot.example.com" } });
    fireEvent.blur(urlInput);
    expect(requestMutationMock).not.toHaveBeenCalled();
    expect(saveButton).toBeEnabled();
    expect(screen.getByRole("link", { name: "Create Linear app" })).toBeInTheDocument();
    expect(screen.getByText(
      "Complete required fields to connect: OAuth client ID, OAuth client secret, Webhook signing secret",
    )).toBeVisible();

    fireEvent.change(screen.getByRole("textbox", { name: "OAuth client ID" }), {
      target: { value: "client-id" },
    });
    expect(screen.getByText(
      "Complete required fields to connect: OAuth client secret, Webhook signing secret",
    )).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();

    const secret = screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
    expect(secret).toHaveValue("");
    expect(secret).toHaveAttribute("placeholder", "Enter secret");
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
    fireEvent.change(secret, { target: { value: "   " } });
    fireEvent.click(saveButton);
    expect(secret).toHaveAccessibleDescription("Enter secret");
    expect(secret).toHaveFocus();
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.change(secret, { target: { value: "client-secret" } });
    expect(secret).not.toHaveAccessibleDescription();
    fireEvent.keyDown(secret, { key: "Enter" });
    fireEvent.blur(secret);
    fireEvent.change(screen.getByLabelText("Webhook signing secret", { exact: true, selector: "input" }), {
      target: { value: "webhook-secret" },
    });
    expect(screen.queryByText(/Complete required fields to connect/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    expect(screen.getByRole("group", { name: "Authorize in Linear" })).toHaveAccessibleDescription(
      "Save your secrets before connecting",
    );
    expect(requestMutationMock).not.toHaveBeenCalled();

    fireEvent.click(saveButton);
    await waitFor(() =>
      expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.configure",
        {
          name: "linear",
          values: {
            "channels.linear.publicBaseUrl": "https://nanobot.example.com",
            "channels.linear.clientId": "client-id",
            "channels.linear.clientSecret": "client-secret",
            "channels.linear.webhookSigningSecret": "webhook-secret",
          },
        },
        150_000,
      ),
    );
    expect(await screen.findByText("Settings saved.")).toBeInTheDocument();
    expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2);
    expect(screen.queryByDisplayValue("client-secret")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("webhook-secret")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());

    resetScenario();

    // Connecting after an explicit save starts OAuth without submitting the secrets again.
    mockFeature(linearFeature);
    requestMutationMock
      .mockResolvedValueOnce({
        saved: true,
        nanobot_features: { features: [configuredLinear], enabled_count: 0 },
      })
      .mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [] })
      .mockResolvedValueOnce({
        session_id: "linear-direct-oauth",
        status: "pending",
        qr_url: "https://linear.app/oauth/authorize?client_id=client-id",
        interval_ms: 5000,
      });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.change(await screen.findByPlaceholderText("https://nanobot.example.com"), {
      target: { value: "https://nanobot.example.com" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "OAuth client ID" }), {
      target: { value: "client-id" },
    });
    fireEvent.change(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" }), {
      target: { value: "client-secret" },
    });
    fireEvent.change(screen.getByLabelText("Webhook signing secret", { exact: true, selector: "input" }), {
      target: { value: "webhook-secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await screen.findByRole("link", { name: "Continue in Linear" })).toHaveAttribute(
      "href",
      "https://linear.app/oauth/authorize?client_id=client-id",
    );
    expect(actionCalls()).toHaveLength(2);
    expect(actionCalls()[0][0]).toBe("settings.channel.configure");
    expect(actionCalls()[0][1]).toEqual({
      name: "linear",
      values: {
        "channels.linear.publicBaseUrl": "https://nanobot.example.com",
        "channels.linear.clientId": "client-id",
        "channels.linear.clientSecret": "client-secret",
        "channels.linear.webhookSigningSecret": "webhook-secret",
      },
    });
    expect(actionCalls()[1]).toEqual([
      "settings.channel.connect.start",
      { channel: "linear" },
      150_000,
    ]);

    resetScenario();

    // Editing a field without blurring keeps Connect Linear enabled, explains workspace lock, and preserves secrets.
    const feature = savedFeature();
    mockFeature(feature);
    mockSavedInspection();
    requestMutationMock
      .mockResolvedValueOnce({
        saved: true,
        nanobot_features: {
          features: [{
            ...feature,
            config_values: { ...feature.config_values, "channels.linear.port": "3980" },
          }],
          enabled_count: 0,
        },
      })
      .mockResolvedValueOnce({
        session_id: "linear-port-oauth",
        status: "pending",
        qr_url: "https://linear.app/oauth/authorize?client_id=client-id",
        interval_ms: 5000,
      });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    expect(screen.queryByRole("spinbutton", { name: "Listen port" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const portInput = screen.getByRole("spinbutton", { name: "Listen port" });
    portInput.focus();
    fireEvent.change(portInput, { target: { value: "3980" } });
    expect(screen.getByRole("button", { name: "Refresh workspaces" })).toBeDisabled();
    expect(screen.getByText("Save or discard changes to manage workspaces.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await screen.findByRole("link", { name: "Continue in Linear" })).toBeVisible();
    const params = actionCalls()[0][1] as { values: Record<string, unknown> };
    expect(params.values).toEqual({ "channels.linear.port": "3980" });
    expect(params.values).not.toHaveProperty("channels.linear.clientSecret");
    expect(params.values).not.toHaveProperty("channels.linear.webhookSigningSecret");

    resetScenario();

    // Failed save before Connect retains draft, does not start OAuth, and supports Discard changes and empty-field guidance.
    mockFeature(savedFeature());
    mockSavedInspection();
    requestMutationMock.mockRejectedValueOnce(new Error("Unable to save settings"));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    const clientIdInput = screen.getByRole("textbox", { name: "OAuth client ID" });
    fireEvent.change(clientIdInput, { target: { value: "replacement-client" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to save settings");
    expect(clientIdInput).toHaveValue("replacement-client");
    expect(actionCalls()).toHaveLength(1);
    expect(actionCalls()[0][1]).not.toHaveProperty("enable");
    fireEvent.change(clientIdInput, { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    expect(screen.getByText("Complete required fields to connect: OAuth client ID")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(clientIdInput).toHaveValue("client-id");
    expect(screen.queryByText(/Complete required fields to connect/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Refresh workspaces" })).toBeEnabled();
  });

  it("handles secret replacement, per-row cancellation, initial secret setup, and selective secret saves", async () => {
    const feature = savedFeature();
    mockFeature(feature);
    mockSavedInspection();
    let finish!: (value: unknown) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await screen.findByText(/No workspaces are authorized/);
    const clientGroup = screen.getByRole("group", { name: "OAuth client secret" });
    expect(within(clientGroup).getByRole("status")).toHaveTextContent("Saved");
    expect(clientGroup.querySelector("input")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show secret" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Saved secret")).not.toBeInTheDocument();
    expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    const replaceInput = screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
    expect(replaceInput).toHaveFocus();
    fireEvent.change(replaceInput, { target: { value: "replacement-secret" } });
    fireEvent.keyDown(replaceInput, { key: "Enter" });
    fireEvent.blur(replaceInput);
    fireEvent.submit(replaceInput.closest("form")!);
    expect(within(clientGroup).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(actionCalls()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    const save = screen.getByRole("button", { name: "Save configuration" });
    fireEvent.click(save);
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(clientGroup).toHaveAttribute("aria-busy", "true");
    expect(within(clientGroup).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(clientGroup).queryByText("Saved")).not.toBeInTheDocument();
    fireEvent.keyDown(replaceInput, { key: "Escape" });
    expect(replaceInput).toBeDisabled();
    expect(replaceInput).toHaveValue("replacement-secret");
    await waitFor(() => expect(actionCalls()).toHaveLength(1));
    const replaceParams = actionCalls()[0][1] as { values: Record<string, unknown> };
    expect(replaceParams.values).toEqual({ "channels.linear.clientSecret": "replacement-secret" });
    await act(async () => finish({ saved: true, nanobot_features: { features: [feature], enabled_count: 0 } }));
    await waitFor(() => expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2));
    expect(screen.queryByDisplayValue("replacement-secret")).not.toBeInTheDocument();

    resetScenario();

    mockFeature(savedFeature());
    mockSavedInspection();
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    fireEvent.change(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" }), {
      target: { value: "discarded-draft" },
    });
    const connect = screen.getByRole("button", { name: "Connect Linear" });
    fireEvent.click(connect);
    expect(actionCalls()).toHaveLength(0);
    expect(connect).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(connect).toBeEnabled();
    expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Replace OAuth client secret" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Save configuration" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Refresh workspaces" })).toBeEnabled();
    expect(actionCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    const draft = screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
    expect(draft).toHaveValue("");
    fireEvent.change(draft, { target: { value: "draft" } });
    fireEvent.blur(draft);
    fireEvent.click(screen.getByRole("button", { name: "Show secret" }));
    expect(draft).toHaveAttribute("type", "text");
    draft.focus();
    fireEvent.keyDown(draft, { key: "Escape" });
    const prompt = await screen.findByRole("alertdialog", { name: "Unsaved secret draft" });
    fireEvent.click(within(prompt).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(prompt).not.toBeInTheDocument());
    expect(screen.getByLabelText("OAuth client secret", { selector: "input" })).toHaveValue("draft");
    expect(actionCalls()).toHaveLength(0);

    resetScenario();

    const firstFeature = savedFeature();
    mockFeature({ ...firstFeature, configured_fields: firstFeature.configured_fields?.filter(
      key => key !== "channels.linear.clientSecret",
    ) });
    requestMutationMock
      .mockResolvedValueOnce({
        saved: true, nanobot_features: { features: [firstFeature], enabled_count: 0 },
      })
      .mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const firstInput = screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    expect(screen.getByText("Complete required fields to connect: OAuth client secret")).toBeVisible();
    fireEvent.change(firstInput, { target: { value: "first-secret" } });
    expect(screen.queryByText(/Complete required fields to connect/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeDisabled();
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2));
    expect(screen.queryByDisplayValue("first-secret")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    expect(actionCalls()[0][1].values).toEqual({ "channels.linear.clientSecret": "first-secret" });

    resetScenario();

    const dualFeature = savedFeature();
    mockFeature(dualFeature);
    mockSavedInspection();
    requestMutationMock.mockResolvedValueOnce({
      saved: true, nanobot_features: { features: [dualFeature], enabled_count: 0 },
    });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await screen.findByText(/No workspaces are authorized/);
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    fireEvent.click(screen.getByRole("button", { name: "Replace Webhook signing secret" }));
    const webhookGroup = screen.getByRole("group", { name: "Webhook signing secret" });
    const webhook = screen.getByLabelText("Webhook signing secret", { exact: true, selector: "input" });
    fireEvent.change(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" }), {
      target: { value: "client-draft" },
    });
    fireEvent.change(webhook, { target: { value: "unfinished-webhook" } });
    fireEvent.click(within(webhookGroup).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Replace Webhook signing secret" })).toBeEnabled();
    expect(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" })).toHaveValue("client-draft");
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2));
    expect(actionCalls()).toHaveLength(1);
    expect(actionCalls()[0][1].values).toEqual({ "channels.linear.clientSecret": "client-draft" });
  });

  it("handles secret save failures, close guards during in-flight saves, and retry after failed close", async () => {
    mockFeature(savedFeature());
    mockSavedInspection();
    requestMutationMock.mockResolvedValueOnce({ saved: false });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await screen.findByText(/No workspaces are authorized/);
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    fireEvent.change(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" }), {
      target: { value: "retry-draft" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm the save");
    expect(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" })).toHaveValue("retry-draft");
    expect(screen.queryByText("Settings saved.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2);

    resetScenario();

    mockFeature(savedFeature());
    mockSavedInspection();
    let failSave!: (reason: Error) => void;
    requestMutationMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { failSave = reject; }));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await screen.findByText(/No workspaces are authorized/);
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    fireEvent.change(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" }), {
      target: { value: " keep-draft " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    const secretDialog = screen.getByRole("dialog");
    fireEvent.click(within(secretDialog).getByRole("button", { name: "Close" }));
    expect(secretDialog).toBeVisible();
    expect(actionCalls()).toHaveLength(1);
    await act(async () => failSave(new Error("transport: keep-draft")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm the save");
    expect(screen.getByRole("alert")).not.toHaveTextContent("keep-draft");
    expect(secretDialog).toBeVisible();
    expect(screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" })).toHaveValue(" keep-draft ");
    requestMutationMock.mockResolvedValueOnce({ saved: true, nanobot_features: { features: [savedFeature()], enabled_count: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(screen.getAllByText("Saved", { exact: true })).toHaveLength(2));
    expect(actionCalls()).toHaveLength(2);
    expect(actionCalls()[1][1].values).toEqual({ "channels.linear.clientSecret": " keep-draft " });

    resetScenario();

    const flushFeature = savedFeature();
    mockFeature(flushFeature);
    mockSavedInspection();
    let finishSave: ((value: unknown) => void) | undefined;
    requestMutationMock.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.change(screen.getByRole("textbox", { name: "OAuth client ID" }), {
      target: { value: "replacement-client" },
    });
    const flushDialog = screen.getByRole("dialog");
    fireEvent.click(within(flushDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(actionCalls()).toHaveLength(1));
    expect(flushDialog).toBeVisible();
    fireEvent.click(within(flushDialog).getByRole("button", { name: "Close" }));
    expect(actionCalls()).toHaveLength(1);
    finishSave?.({ saved: true, nanobot_features: { features: [{
      ...flushFeature, config_values: { ...flushFeature.config_values, "channels.linear.clientId": "replacement-client" },
    }], enabled_count: 0 } });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    resetScenario();

    const retryFeature = savedFeature();
    mockFeature(retryFeature);
    mockSavedInspection();
    requestMutationMock.mockRejectedValueOnce(new Error("Connection lost"));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.change(screen.getByRole("textbox", { name: "OAuth client ID" }), {
      target: { value: "replacement-client" },
    });
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Connection lost");
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "OAuth client ID" })).toHaveValue("replacement-client");
    requestMutationMock.mockResolvedValueOnce({ saved: true, nanobot_features: { features: [{
      ...retryFeature, config_values: { ...retryFeature.config_values, "channels.linear.clientId": "replacement-client" },
    }], enabled_count: 0 } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    expect(actionCalls()).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps global reset in Advanced and supports OAuth handoff and cancellation", async () => {
    mockFeature(savedFeature());
    mockSavedInspection();
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(screen.queryByRole("button", { name: "Reset Linear connection" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reset Linear connection" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Reset Linear connection" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Reset Linear?" });
    expect(confirm).toHaveTextContent("all workspaces linked through this app");
    expect(actionCalls()).toHaveLength(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(actionCalls()).toHaveLength(0);

    resetScenario();

    mockFeature(savedFeature());
    mockSavedInspection();
    requestMutationMock
      .mockResolvedValueOnce({ session_id: "linear-oauth", status: "pending",
        qr_url: "https://linear.app/oauth/authorize?client_id=test", interval_ms: 5000 })
      .mockResolvedValueOnce({ session_id: "linear-oauth", status: "cancelled" });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await screen.findByRole("link", { name: "Continue in Linear" })).toHaveAttribute(
      "href", "https://linear.app/oauth/authorize?client_id=test",
    );
    expect(screen.getByText("Authorize in Linear, then return here. Continue in Linear to choose a workspace and authorize nanobot. Return here when you're done.")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "OAuth client ID" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("Authorization stopped.")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("textbox", { name: "OAuth client ID" })).toBeEnabled());
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.channel.connect.cancel", { channel: "linear", session_id: "linear-oauth" }, 20_000,
    );
  });

  it("reflects running connections, non-OAuth connects, and runtime startup failures accurately", async () => {
    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockResolvedValue({
      session_id: "", status: "inspected", installations: [],
    });
    mountSettingsView({ initialSection: "channels" });
    const open = await screen.findByRole("button", { name: "View Linear settings" });
    fireEvent.click(open);
    expect(within(screen.getByRole("dialog")).getByText("Channel running", { exact: true })).toBeVisible();
    expect(await screen.findByText(/No workspaces are authorized/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(open);
    expect(within(screen.getByRole("dialog")).getByText("Channel running", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled();
    expect(await screen.findByText(/No workspaces are authorized/)).toBeVisible();
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.channel.connect.start", { channel: "linear", operation: "inspect" }, 150_000,
    );

    resetScenario();

    const connectFeature = savedFeature();
    mockFeature(connectFeature);
    mockSavedInspection();
    requestMutationMock.mockResolvedValueOnce({
      session_id: "", status: "succeeded",
      nanobot_features: {
        features: [{ ...connectFeature, enabled: true, running: true, runtime_status: "running" }],
        enabled_count: 1,
      },
    }).mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await within(screen.getByRole("dialog")).findByText("Channel running", { exact: true })).toBeVisible();

    resetScenario();

    const failConnectFeature = savedFeature();
    mockFeature(failConnectFeature);
    mockSavedInspection();
    requestMutationMock.mockResolvedValueOnce({
      session_id: "", status: "succeeded",
      nanobot_features: {
        features: [{ ...failConnectFeature, enabled: true, runtime_status: "failed",
          runtime_error: "Linear channel failed to start" }], enabled_count: 1,
      },
    }).mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    expect(await screen.findByText("Linear channel failed to start")).toBeVisible();
    expect(screen.queryByText("Linear is connected.")).not.toBeInTheDocument();

    resetScenario();

    mockFeature({ ...savedFeature(), enabled: true, configured: true, runtime_status: "failed",
      runtime_error: "Linear channel failed to start" });
    mockSavedInspection();
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(within(screen.getByRole("dialog")).queryByText("Channel running", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText("Linear channel failed to start")).toBeVisible();
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
  });

  it("inspects workspaces across stopped/failed runtimes, surfaces lookup failures, and recovers on WebUI reconnect", async () => {
    for (const runtime_status of ["stopped", "failed"] as const) {
      mockFeature({ ...savedFeature(), runtime_status });
      requestMutationMock.mockResolvedValue({
        session_id: "", status: "inspected", installations: [
          { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
        ],
      });
      mountSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
      expect(await screen.findByRole("article", { name: "nanobot" }), runtime_status).toBeVisible();
      expect(within(screen.getByRole("dialog")).queryByText("Channel running", { exact: true }), runtime_status).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Manage nanobot" }), runtime_status).toBeEnabled();
      expect(screen.getByRole("button", { name: "Connect Linear" }), runtime_status).toBeEnabled();
      expect(requestMutationMock, runtime_status).toHaveBeenCalledTimes(1);
      expect(requestMutationMock, runtime_status).toHaveBeenCalledWith(
        "settings.channel.connect.start", { channel: "linear", operation: "inspect" }, 150_000,
      );
      resetScenario();
    }

    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockRejectedValueOnce(new Error("Workspace lookup failed"));
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Workspace lookup failed");
    expect(screen.queryByText(/No workspaces are authorized/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh workspaces" })).toBeEnabled();

    resetScenario();

    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    const client = new NanobotClient({ url: "ws://test.invalid", reconnect: false });
    let onStatus: ((status: ConnectionStatus) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.spyOn(client, "onStatus").mockImplementation((handler) => {
      onStatus = handler;
      handler("reconnecting");
      return unsubscribe;
    });
    vi.spyOn(client, "requestMutation").mockImplementation(requestMutationMock);
    requestMutationMock
      .mockRejectedValueOnce(new Error("WebUI connection is not open"))
      .mockResolvedValue({ installations: [
        { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
      ] });
    mountSettingsView({ initialSection: "channels", client });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(await screen.findByText("WebUI connection is not open")).toBeVisible();
    act(() => onStatus?.("open"));
    expect(await screen.findByRole("article", { name: "nanobot" })).toBeVisible();
    expect(screen.queryByText("WebUI connection is not open")).not.toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledTimes(2);
    act(() => { onStatus?.("reconnecting"); onStatus?.("open"); });
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("connects additional workspaces with forced consent and reauthorizes from the workspace menu", async () => {
    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock
      .mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [
        { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
      ] })
      .mockResolvedValueOnce({ session_id: "add", status: "pending",
        qr_url: "https://linear.app/oauth/authorize?client_id=test" });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const add = await screen.findByRole("button", { name: "Connect workspace" });
    expect(screen.getByRole("button", { name: "About connecting workspaces" })).toBeVisible();
    fireEvent.click(add);
    expect(await screen.findByRole("link", { name: "Continue in Linear" })).toBeVisible();
    expect(screen.getByRole("article", { name: "nanobot" })).toBeVisible();
    expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.channel.connect.start", { channel: "linear", force: true }, 150_000,
    );

    resetScenario();

    const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
      requestMutationMock
        .mockResolvedValueOnce({ session_id: "", status: "inspected", installations: [
          { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
        ] })
        .mockResolvedValueOnce({ session_id: "another-workspace", status: "pending",
          qr_url: "https://linear.app/oauth/authorize?client_id=test" })
        .mockResolvedValueOnce({ session_id: "another-workspace", status: "cancelled" });
      mountSettingsView({ initialSection: "channels" });
      fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
      const manage = await screen.findByRole("button", { name: "Manage nanobot" });
      expect(screen.queryByRole("button", { name: "Reauthorize" })).not.toBeInTheDocument();
      fireEvent.keyDown(manage, { key: "ArrowDown" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Reauthorize" }));
      await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
        "settings.channel.connect.start", { channel: "linear", force: true }, 150_000,
      ));
      expect(await screen.findByRole("link", { name: "Continue in Linear" })).toBeVisible();
      await waitFor(() => expect(screen.getByRole("link", { name: "Continue in Linear" })).toHaveFocus());
      expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Manage nanobot" })).toBeEnabled());
      expect(within(screen.getByRole("dialog")).getByText("Channel running", { exact: true })).toBeVisible();
      expect(screen.queryByText("Authorization stopped.")).not.toBeInTheDocument();
      expect(requestMutationMock.mock.calls.some(([, params]) => params.operation === "disconnect")).toBe(false);
    } finally {
      reveal.mockRestore();
    }
  });

  it("handles workspace disconnection confirmation, cancellation focus, stale auth cleanup, and failure retry", async () => {
    const running = {
      ...savedFeature(), enabled: true, running: true, runtime_status: "running" as const,
    };
    const disabled = {
      ...savedFeature(), enabled: false, running: false, runtime_status: "stopped" as const,
    };
    mockFeature(running);
    requestMutationMock
      .mockResolvedValueOnce({
        session_id: "",
        status: "inspected",
        installations: [{
          organization_id: "org-1",
          organization_name: "Example workspace",
          scopes: ["read", "write", "app:mentionable", "app:assignable"],
          authorization_status: "authorized",
        }],
      })
      .mockResolvedValueOnce({
        session_id: "",
        status: "disconnected",
        message: "Disconnected Example workspace.",
        installations: [],
      })
      .mockResolvedValueOnce({ features: [disabled], enabled_count: 0 });

    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(await screen.findByText("Example workspace")).toBeVisible();
    const workspace = screen.getByRole("article", { name: "Example workspace" });
    expect(within(workspace).getByRole("heading", { name: "Example workspace", level: 5 })).toBeVisible();
    expect(within(workspace).getByRole("button", { name: "Member access" })).toBeVisible();
    expect(within(workspace).queryByText("Authorized")).not.toBeInTheDocument();
    expect(screen.getByText(/Example workspace: read, write/)).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByText(/Example workspace: read, write, app:mentionable, app:assignable/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(within(workspace).queryByRole("button", { name: "Remove workspace" })).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "Manage Example workspace" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove workspace" }));
    const lastConfirm = await screen.findByRole("alertdialog", { name: "Remove Example workspace?" });
    expect(lastConfirm).toHaveTextContent("Linear issues, comments, and nanobot conversation history will be kept.");
    expect(lastConfirm).toHaveTextContent("the Linear channel will also be turned off");
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    fireEvent.click(within(lastConfirm).getByRole("button", { name: "Remove workspace" }));

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.channel.connect.start",
      { channel: "linear", operation: "disconnect", organization_id: "org-1" },
      150_000,
    ));
    expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.feature.disable", { name: "linear" }, 20_000,
    );

    resetScenario();

    const installation = { organization_id: "org-1", organization_name: "nanobot",
      authorization_status: "authorized" };
    let removed = false;
    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockImplementation(async (method, params) => {
      if (method === "settings.feature.disable") return {
        features: [{ ...savedFeature(), enabled: false, running: false, runtime_status: "stopped" }],
        enabled_count: 0,
      };
      if (method === "settings.channel.connect.cancel") return {
        session_id: "attempt", status: "cancelled", message: "Linear authorization cancelled.",
      };
      if (params.operation === "disconnect") {
        removed = true;
        return { session_id: "", status: "disconnected", installations: [] };
      }
      if (params.operation === "inspect") return {
        session_id: "", status: "inspected", installations: removed ? [] : [installation],
      };
      return { session_id: "attempt", status: "pending", qr_url: "https://linear.app/oauth/authorize" };
    });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Connect workspace" }));
    await screen.findByRole("link", { name: "Continue in Linear" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Manage nanobot" })).toBeEnabled());
    fireEvent.keyDown(screen.getByRole("button", { name: "Manage nanobot" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove workspace" }));
    const staleConfirm = await screen.findByRole("alertdialog", { name: "Remove nanobot?" });
    fireEvent.click(within(staleConfirm).getByRole("button", { name: "Remove workspace" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Connect Linear" })).toBeEnabled());
    expect(screen.queryByText("Linear authorization cancelled.")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Continue in Linear" })).not.toBeInTheDocument();

    resetScenario();

    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockResolvedValue({ session_id: "", status: "inspected", installations: [
      { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
    ] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const manage = await screen.findByRole("button", { name: "Manage nanobot" });
    manage.focus();
    fireEvent.keyDown(manage, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove workspace" }));
    const cancelConfirm = await screen.findByRole("alertdialog", { name: "Remove nanobot?" });
    await waitFor(() => expect(within(cancelConfirm).getByRole("button", { name: "Cancel" })).toHaveFocus());
    fireEvent.click(within(cancelConfirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(manage).toHaveFocus());
    expect(requestMutationMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("article", { name: "nanobot" })).toBeVisible();

    resetScenario();

    const installations = [
      { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
      { organization_id: "org-2", organization_name: "Other workspace", authorization_status: "authorized" },
    ];
    let failDisconnect!: (error: Error) => void;
    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock
      .mockResolvedValueOnce({ session_id: "", status: "inspected", installations })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failDisconnect = reject; }))
      .mockResolvedValueOnce({ session_id: "", status: "disconnected", installations: [installations[1]] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    fireEvent.keyDown(await screen.findByRole("button", { name: "Manage nanobot" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Remove workspace" }));
    const retryConfirm = await screen.findByRole("alertdialog", { name: "Remove nanobot?" });
    expect(retryConfirm).not.toHaveTextContent("last connected workspace");
    fireEvent.click(within(retryConfirm).getByRole("button", { name: "Remove workspace" }));
    expect(within(retryConfirm).getByRole("button", { name: "Removing…" })).toBeDisabled();
    expect(within(retryConfirm).getByRole("button", { name: "Cancel" })).toBeDisabled();
    failDisconnect(new Error("Could not revoke authorization"));
    expect(await within(retryConfirm).findByRole("alert")).toHaveTextContent("Could not revoke authorization");
    expect(screen.getByRole("article", { name: "nanobot", hidden: true })).toBeInTheDocument();
    fireEvent.click(within(retryConfirm).getByRole("button", { name: "Remove workspace" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("article", { name: "nanobot" })).not.toBeInTheDocument();
    expect(screen.getByRole("article", { name: "Other workspace" })).toBeVisible();
    expect(requestMutationMock).toHaveBeenLastCalledWith("settings.channel.connect.start", {
      channel: "linear", operation: "disconnect", organization_id: "org-1",
    }, 150_000);
    expect(requestMutationMock.mock.calls.some(([method]) => method === "settings.feature.disable")).toBe(false);
  });

  it("renders workspace logos, card-scoped member access, inline missing scopes, and refresh locks", async () => {
    vi.mocked(getLinearWorkspaceProfile).mockResolvedValueOnce({
      organization_id: "org-1", logo_url: "https://uploads.linear.app/org-1/logo",
    });
    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockImplementation(async (_method, params) => params.operation === "members"
      ? { session_id: "", status: "members", organization_id: "org-1", legacy_allow_all: false,
        members: [{ id: "u1", name: "Xubin", teams: ["nanobot"], allowed: true }] }
      : { session_id: "", status: "inspected", installations: [
        { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
      ] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const logoWorkspace = await screen.findByRole("article", { name: "nanobot" });
    await waitFor(() => expect(logoWorkspace.querySelector("img")).toHaveAttribute("src", "https://uploads.linear.app/org-1/logo"));
    fireEvent.click(within(logoWorkspace).getByRole("button", { name: "Member access" }));
    expect(await within(logoWorkspace).findByRole("switch", { name: "Allow Xubin to use nanobot" })).toBeVisible();
    expect(within(logoWorkspace).getAllByRole("switch")).toHaveLength(1);
    expect(requestMutationMock.mock.calls.some(([, params]) => params.operation === "member_access")).toBe(false);

    resetScenario();

    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockImplementation(async (_method, params) => {
      if (params.operation === "members") return {
        session_id: "", status: "members", organization_id: params.organization_id,
        legacy_allow_all: false,
        members: [{ id: "u1", name: "Xubin", teams: ["nanobot"], allowed: true }],
      };
      return { session_id: "", status: "inspected", installations: [
        { organization_id: "org-1", organization_name: "nanobot", authorization_status: "authorized" },
        { organization_id: "org-2", organization_name: "Design workspace", authorization_status: "authorized" },
      ] };
    });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const firstCard = await screen.findByRole("article", { name: "nanobot" });
    const otherCard = screen.getByRole("article", { name: "Design workspace" });
    fireEvent.click(within(firstCard).getByRole("button", { name: "Member access" }));
    expect(await within(firstCard).findByRole("switch", { name: "Allow Xubin to use nanobot" })).toBeVisible();
    expect(within(otherCard).getByRole("button", { name: "Member access" })).toHaveAttribute("aria-expanded", "false");
    expect(within(otherCard).queryByRole("switch")).not.toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledWith("settings.channel.connect.start", {
      channel: "linear", operation: "members", organization_id: "org-1",
    }, 150_000);
    expect(requestMutationMock.mock.calls.some(([, params]) => params.operation === "member_access")).toBe(false);

    resetScenario();

    mockFeature({ ...savedFeature(), enabled: true, running: true, runtime_status: "running" });
    requestMutationMock.mockResolvedValue({ session_id: "", status: "inspected", installations: [{
      organization_id: "org-1", organization_name: "nanobot", authorization_status: "missing_scopes",
      scopes: ["read"], missing_scopes: ["write", "app:mentionable"],
    }] });
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    const scopeWorkspace = await screen.findByRole("article", { name: "nanobot" });
    expect(within(scopeWorkspace).getByText("Reconnect to grant: write, app:mentionable")).toBeVisible();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();

    resetScenario();

    const running = {
      ...savedFeature(), enabled: true, running: true, runtime_status: "running" as const,
    };
    let finishRefresh: ((value: unknown) => void) | undefined;
    const installation = {
      organization_id: "org-1",
      organization_name: "Example workspace",
      authorization_status: "authorized",
    };
    mockFeature(running);
    requestMutationMock
      .mockResolvedValueOnce({
        session_id: "", status: "inspected", installations: [installation],
      })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));

    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));
    expect(await screen.findByText("Example workspace")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Refresh workspaces" }));

    expect(screen.getByRole("button", { name: "Manage Example workspace" })).toBeDisabled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    finishRefresh?.({ session_id: "", status: "inspected", installations: [installation] });
    await waitFor(() => expect(
      screen.getByRole("button", { name: "Manage Example workspace" }),
    ).toBeEnabled());
  });

  it("keeps secrets focusable while dirty, shows live callback URLs, and confirms discarding unsaved secret drafts", async () => {
    mockFeature(linearFeature);
    mountSettingsView({ initialSection: "channels" });
    fireEvent.click(await screen.findByRole("button", { name: "View Linear settings" }));

    const urlInput = await screen.findByPlaceholderText("https://nanobot.example.com");
    const secretInput = screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
    fireEvent.change(urlInput, { target: { value: "https://nanobot.example.com" } });

    expect(secretInput).toBeEnabled();
    const createLink = screen.getByRole("link", { name: "Create Linear app" });
    expect(createLink).toHaveAttribute("href", expect.stringContaining("https://linear.app/settings/api/applications/new"));
    expect(screen.getByText("https://nanobot.example.com/linear/webhook")).toBeVisible();
    expect(screen.getByText("https://nanobot.example.com/linear/oauth/callback")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy webhook URL" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy OAuth callback URL" })).toBeEnabled();

    fireEvent.change(secretInput, { target: { value: "unsaved-secret-draft" } });
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const closePrompt = await screen.findByRole("alertdialog", { name: "Unsaved secret draft" });
    fireEvent.click(within(closePrompt).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(dialog).toBeVisible();
    expect(secretInput).toHaveValue("unsaved-secret-draft");

    fireEvent.click(screen.getByRole("button", { name: "Configure Linear MCP" }));
    const mcpPrompt = await screen.findByRole("alertdialog", { name: "Unsaved secret draft" });
    requestMutationMock.mockResolvedValueOnce({
      saved: true,
      nanobot_features: { features: [linearFeature], enabled_count: 0 },
    });
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.click(within(mcpPrompt).getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(actionCalls()).toHaveLength(1);
    expect(actionCalls()[0][1].values).toEqual({ "channels.linear.publicBaseUrl": "https://nanobot.example.com" });
  });

  it("distinguishes expired and failed authorization states from user cancellation", async () => {
    await loadAllLocaleResources();
    const baseProps = {
      busy: false,
      error: null,
      onStart: vi.fn(),
      onCancel: vi.fn(),
      onPoll: vi.fn(async () => null),
    };
    const renderState = (status: "expired" | "failed" | "cancelled", message?: string) => {
      const tx = channelTranslator(i18n.t.bind(i18n), "linear");
      const view = render(
        <LinearConnectFlowView
          {...baseProps}
          labels={linearConnectLabels(tx)}
          connect={{ session_id: "linear-state", status, ...(message ? { message } : {}) }}
        />,
      );
      mountedViews.push(view);
      return view;
    };

    try {
      await act(async () => {
        await setAppLanguage("en");
      });
      renderState("expired");
      expect(screen.getByRole("status")).toHaveTextContent("This Linear authorization has expired. Start again.");
      expect(screen.queryByText("Authorization stopped.")).not.toBeInTheDocument();

      resetScenario();
      renderState("failed");
      expect(screen.getByRole("status")).toHaveTextContent("Unable to authorize Linear. Try again.");
      expect(screen.queryByText("Authorization stopped.")).not.toBeInTheDocument();

      resetScenario();
      renderState("failed", "Linear authorization could not be completed: invalid_grant");
      expect(screen.getByRole("status")).toHaveTextContent("Linear authorization could not be completed: invalid_grant");

      resetScenario();
      renderState("cancelled");
      expect(screen.getByRole("status")).toHaveTextContent("Authorization stopped.");

      resetScenario();
      await act(async () => {
        await setAppLanguage("zh-CN");
      });
      renderState("expired", "This Linear authorization has expired.");
      expect(screen.getByRole("status")).toHaveTextContent("此次 Linear 授权已过期，请重新开始。");

      resetScenario();
      renderState("failed");
      expect(screen.getByRole("status")).toHaveTextContent("Linear 授权失败，请重试。");
    } finally {
      await act(async () => {
        await setAppLanguage("en");
      });
    }
  });
});

const mountedViews: Array<{ unmount: () => void }> = [];

function mountSettingsView(options?: Parameters<typeof renderSettingsView>[0]) {
  const view = renderSettingsView(options);
  mountedViews.push(view);
  return view;
}

function resetScenario() {
  while (mountedViews.length > 0) mountedViews.pop()?.unmount();
  document.body.innerHTML = "";
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.mocked(getLinearWorkspaceProfile).mockReset().mockImplementation(async (_client: unknown, organizationId: string) => ({
    organization_id: organizationId, logo_url: null,
  }));
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

function mockSavedInspection() {
  requestMutationMock.mockResolvedValueOnce({
    session_id: "", status: "inspected", installations: [],
  });
}

function actionCalls() {
  return requestMutationMock.mock.calls.filter(([, params]) => params?.operation !== "inspect");
}

function savedFeature(): NanobotFeatureInfo {
  return {
    ...linearFeature,
    configured_fields: linearSetup.fields.filter((field) => field.required).map((field) => field.key),
    config_values: {
      "channels.linear.publicBaseUrl": "https://nanobot.example.com",
      "channels.linear.clientId": "client-id",
      "channels.linear.host": "0.0.0.0",
      "channels.linear.port": "3979",
      "channels.linear.webhookPath": "/linear/webhook",
      "channels.linear.oauthCallbackPath": "/linear/oauth/callback",
    },
  };
}

function mockFeature(feature: NanobotFeatureInfo) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/settings") return jsonResponse(settingsPayload());
    if (url === "/api/settings/cli-apps") return jsonResponse({ apps: [], installed_count: 0 });
    if (url === "/api/settings/mcp-presets") return jsonResponse({
      presets: [{
        name: "linear", display_name: "Linear", category: "productivity",
        description: "Search and update Linear issues.", transport: "streamableHttp",
        auth: "oauth", install_supported: true, installed: false, configured: false,
        available: false, status: "not_installed", required_fields: [],
        enabled_tools: ["*"], source: "preset", connection_summary: "",
      }], installed_count: 0,
    });
    if (url === "/api/settings/nanobot-features") return jsonResponse({ features: [feature], enabled_count: 0 });
    return { ok: false, status: 404, json: async () => ({}) } as Response;
  }));
}

function field(
  name: string,
  kind: ChannelSetupContractField["kind"],
  required = false,
  defaultValue?: string,
): ChannelSetupContractField {
  return {
    key: `channels.linear.${name}`,
    field: name,
    kind,
    choices: [],
    required,
    ...(defaultValue === undefined ? {} : { default_value: defaultValue }),
  };
}
