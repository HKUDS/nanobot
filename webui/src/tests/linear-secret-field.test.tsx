import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LinearSecretField } from "../../../nanobot/channels/linear/webui/LinearSecretField";
import { LinearAvatar } from "../../../nanobot/channels/linear/webui/LinearAvatar";
import { NanobotClient } from "@/lib/nanobot-client";
import { linearWorkspaceStore } from "../../../nanobot/channels/linear/webui/workspace-store";

describe("linear-secret-field", () => {
  const field = { key: "channels.linear.clientSecret", label: "OAuth client secret", secret: true };
  afterEach(cleanup);

  function setup(onSave = vi.fn(async () => {}), configured = true) {
    const rendered = render(<LinearSecretField field={field} configured={configured} disabled={false} onSave={onSave} />);
    return { ...rendered, onSave };
  }
  function edit() {
    fireEvent.click(screen.getByRole("button", { name: "Replace OAuth client secret" }));
    return screen.getByLabelText("OAuth client secret", { exact: true, selector: "input" });
  }

  describe("Linear saved secret", () => {
    it("shows a saved status rather than an empty editable field", () => {
      setup();
      expect(screen.getByRole("status")).toHaveTextContent("Saved");
      expect(screen.getByRole("group", { name: field.label }).querySelector("input")).toBeNull();
      expect(screen.queryByRole("button", { name: "Show secret" })).not.toBeInTheDocument();
    });

    it("starts with an ordinary blank input when not configured", () => {
      const { onSave } = setup(undefined, false);
      const input = screen.getByLabelText(field.label, { exact: true, selector: "input" });
      expect(input).toHaveValue("");
      expect(input).toHaveAttribute("placeholder", "Enter secret");
      expect(screen.queryByText("Saved")).not.toBeInTheDocument();
      fireEvent.change(input, { target: { value: "   " } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(input).toHaveAccessibleDescription("Enter secret");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSave).not.toHaveBeenCalled();
    });

    it("does not save on blur or revealing the new draft; Escape restores saved state", () => {
      const { onSave } = setup();
      const input = edit();
      expect(input).toHaveFocus();
      fireEvent.change(input, { target: { value: "new-draft" } });
      fireEvent.blur(input);
      fireEvent.click(screen.getByRole("button", { name: "Show secret" }));
      expect(input).toHaveAttribute("type", "text");
      expect(onSave).not.toHaveBeenCalled();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.getByRole("status")).toHaveTextContent("Saved");
      expect(screen.getByRole("button", { name: "Replace OAuth client secret" })).toHaveFocus();
      expect(edit()).toHaveValue("");
      expect(screen.getByLabelText(field.label, { exact: true, selector: "input" })).toHaveAttribute("type", "password");
    });

    it("keeps the editor stable during a slow save and prevents duplicate commits", async () => {
      let finish!: () => void;
      const onSave = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
      setup(onSave);
      const input = edit();
      fireEvent.change(input, { target: { value: "new-draft" } });
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith(field.key, "new-draft");
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue("new-draft");
      expect(screen.getByRole("group", { name: field.label })).toHaveAttribute("aria-busy", "true");
      expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(screen.queryByText("Saved")).not.toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input).toHaveValue("new-draft");
      await act(async () => finish());
      expect(screen.getByRole("status")).toHaveTextContent("Saved");
      expect(screen.queryByDisplayValue("new-draft")).not.toBeInTheDocument();
    });

    it("retains a failed draft for retry without exposing raw server errors", async () => {
      const onSave = vi.fn().mockRejectedValueOnce(new Error("transport: new-draft"))
        .mockResolvedValueOnce(undefined);
      setup(onSave);
      const input = edit();
      fireEvent.change(input, { target: { value: "new-draft" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm the save");
      expect(screen.getByRole("alert")).not.toHaveTextContent("new-draft");
      expect(input).toHaveAccessibleDescription(/Could not confirm/);
      expect(input).toHaveValue("new-draft");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
      expect(onSave).toHaveBeenCalledTimes(2);
    });
  });
});

describe("linear-avatar", () => {
  afterEach(cleanup);
  describe("Linear workspace logo", () => {
    it("keeps workspace artwork uncropped without a background plate and recovers to an icon", () => {
      const view = render(<LinearAvatar workspace name="nanobot" url="https://public.linear.app/org/logo" />);
      const image = view.container.querySelector("img")!;
      expect(image).toHaveAttribute("width", "28");
      expect(image).toHaveAttribute("height", "28");
      expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
      expect(image.parentElement).toHaveClass("h-7", "w-7");
      for (const className of ["overflow-hidden", "bg-muted"]) {
        expect(image.parentElement).not.toHaveClass(className);
      }
      expect(image).toHaveClass("object-contain");
      expect(view.container.querySelector("svg")).toBeNull();
      fireEvent.error(image);
      expect(view.container.querySelector("img")).toBeNull();
      expect(view.container.querySelector("svg")).not.toBeNull();
      view.rerender(<LinearAvatar workspace name="nanobot" url="https://uploads.linear.app/org/new-logo" />);
      expect(view.container.querySelector("img")).toHaveAttribute("src", "https://uploads.linear.app/org/new-logo");
    });

    it.each([null, "https://untrusted.example/logo", "http://public.linear.app/logo"])(
      "uses an icon for missing or untrusted logo %s", url => {
        const view = render(<LinearAvatar workspace name="nanobot" url={url} />);
        expect(view.container.querySelector("img")).toBeNull();
        expect(view.container.querySelector("svg")).not.toBeNull();
      },
    );
  });
});

describe("linear-workspace-store", () => {
  const installation = { organization_id: "org-1", organization_name: "nanobot" };
  const logo = "https://public.linear.app/org-1/logo";
  function fixture() {
    const client = new NanobotClient({ url: "ws://preview.invalid", reconnect: false });
    const requestMutation = vi.spyOn(client, "requestMutation").mockImplementation(async (_action, params) =>
      params?.operation === "inspect"
        ? { installations: [installation] }
        : { organization_id: "org-1", logo_url: logo });
    const store = linearWorkspaceStore(client, "session", "app");
    return { requestMutation, client, store };
  }
  afterEach(() => vi.restoreAllMocks());

  describe("Linear workspace display cache", () => {
    it("publishes the workspace before the logo arrives and caches both on reopen", async () => {
      const { requestMutation, client, store } = fixture();
      let finish!: (value: unknown) => void;
      requestMutation.mockImplementation(async (_action, params) => params?.operation === "inspect"
        ? { installations: [installation] } : new Promise(resolve => { finish = resolve; }));
      await store.load();
      expect(store.getSnapshot().installations).toEqual([installation]);
      expect(store.getSnapshot().loading).toBe(false);
      expect(store.getSnapshot().logos).toEqual({});
      finish({ organization_id: "org-1", logo_url: logo });
      await vi.waitFor(() => expect(store.getSnapshot().logos["org-1"]).toBe(logo));
      const reopened = linearWorkspaceStore(client, "session", "app");
      expect(reopened).toBe(store);
      await reopened.load();
      expect(requestMutation).toHaveBeenCalledTimes(2);
    });

    it("keeps stale workspaces visible while refreshing and after a failed refresh", async () => {
      const { requestMutation, store } = fixture();
      await store.load();
      await vi.waitFor(() => expect(store.getSnapshot().logos["org-1"]).toBe(logo));
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      let fail!: (error: Error) => void;
      requestMutation.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const refresh = store.load();
      expect(store.getSnapshot().installations).toEqual([installation]);
      expect(store.getSnapshot().logos["org-1"]).toBe(logo);
      expect(store.getSnapshot().loading).toBe(true);
      fail(new Error("Offline"));
      await refresh;
      expect(store.getSnapshot().installations).toEqual([installation]);
      expect(store.getSnapshot().error).toBe("Offline");
    });

    it("does not let an old read resurrect a disconnected workspace", async () => {
      const { requestMutation, store } = fixture();
      let finish!: (value: unknown) => void;
      requestMutation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const load = store.load();
      store.replace([]);
      finish({ installations: [installation] });
      await load;
      expect(store.getSnapshot().installations).toEqual([]);
      expect(requestMutation).toHaveBeenCalledTimes(1);
    });

    it("ignores a late logo after disconnect and treats a removed logo as empty", async () => {
      const { requestMutation, store } = fixture();
      let finish!: (value: unknown) => void;
      requestMutation.mockImplementation(async (_action, params) => params?.operation === "inspect"
        ? { installations: [installation] } : new Promise(resolve => { finish = resolve; }));
      await store.load();
      store.replace([]);
      finish({ organization_id: "org-1", logo_url: logo });
      await Promise.resolve();
      expect(store.getSnapshot().logos).toEqual({});
      requestMutation.mockImplementation(async (_action, params) => params?.operation === "inspect"
        ? { installations: [installation] } : { organization_id: "org-1", logo_url: null });
      await store.load(true);
      await vi.waitFor(() => expect(store.getSnapshot().logos).toEqual({ "org-1": null }));
    });

    it("keeps usable workspaces when their optional profile fails", async () => {
      const { requestMutation, store } = fixture();
      requestMutation.mockImplementation(async (_action, params) => {
        if (params?.operation === "inspect") return { installations: [installation] };
        throw new Error("Profile unavailable");
      });
      await store.load();
      await Promise.resolve();
      expect(store.getSnapshot().installations).toEqual([installation]);
      expect(store.getSnapshot().error).toBeNull();
      expect(store.getSnapshot().logos).toEqual({});
    });

    it("isolates gateways, admin sessions, and app configurations", async () => {
      const { client, store } = fixture();
      await store.load();
      expect(linearWorkspaceStore({ requestMutation: client.requestMutation }, "session", "app").getSnapshot().installations).toBeNull();
      expect(linearWorkspaceStore(client, "session", "other-app").getSnapshot().installations).toBeNull();
      expect(linearWorkspaceStore(client, "other-session", "app").getSnapshot().installations).toBeNull();
    });

    it("deduplicates pending inspections and notifies subscribers", async () => {
      const { requestMutation, store } = fixture();
      let finish!: (value: unknown) => void;
      requestMutation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);
      const pending = store.load();
      await store.load();
      expect(requestMutation).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledOnce();
      finish({ installations: [] });
      await pending;
      expect(listener).toHaveBeenCalledTimes(2);
      unsubscribe();
      store.replace([]);
      expect(listener).toHaveBeenCalledTimes(2);
    });
  });
});
