import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LinearMemberAccess } from "../../../nanobot/channels/linear/webui/LinearMemberAccess";
import { linearMemberAccessStore } from "../../../nanobot/channels/linear/webui/member-access-store";
import type { LinearMembersPayload } from "../../../nanobot/channels/linear/webui/types";

const { requestMutation, context } = vi.hoisted(() => {
  const requestMutation = vi.fn();
  return { requestMutation, context: { client: { requestMutation }, token: "admin-session" } };
});
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => context }));

const roster: LinearMembersPayload = {
  session_id: "", status: "members", organization_id: "org-1", legacy_allow_all: false,
  members: [
    { id: "u1", name: "Xubin", teams: ["nanobot"], allowed: true },
    { id: "u2", name: "Yongru", teams: ["nanobot"], allowed: false },
  ],
};

function resetScenario() {
  cleanup();
  vi.restoreAllMocks();
  requestMutation.mockReset().mockResolvedValue(roster);
  context.client = { requestMutation };
  context.token = "admin-session";
}

beforeEach(() => {
  requestMutation.mockReset().mockResolvedValue(roster);
  context.client = { requestMutation };
  context.token = "admin-session";
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const header = () => screen.getByRole("button", { name: /^Member access/ });
const xubin = () => screen.getByRole("switch", { name: "Allow Xubin to use nanobot" });
const yongru = () => screen.getByRole("switch", { name: "Allow Yongru to use nanobot" });
const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh members" }));

function deferNextRequest() {
  let resolve!: (value: LinearMembersPayload) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<LinearMembersPayload>((done, fail) => {
    resolve = done; reject = fail;
  });
  requestMutation.mockReturnValueOnce(promise);
  return { resolve, reject };
}

async function openMembers() {
  const view = render(<LinearMemberAccess organizationId="org-1" />);
  expect(requestMutation).not.toHaveBeenCalled();
  fireEvent.click(header());
  await screen.findByRole("switch", { name: "Allow Yongru to use nanobot" });
  return view;
}

describe("Linear member access", () => {
  it("forgets removed workspace caches and isolates late responses across scope changes", async () => {
    const store = linearMemberAccessStore(context.client, context.token, "", "org-1");
    await store.load();
    const deferred = deferNextRequest();
    const saving = store.setAllowed("u2", true, "not confirmed");
    store.invalidate();
    deferred.resolve({ ...roster, members: roster.members.map((member) => ({ ...member, allowed: true })) });
    await saving;
    expect(store.getSnapshot()).toMatchObject({ payload: null, saves: {}, loading: false });
    requestMutation.mockResolvedValue({ ...roster, members: roster.members.map((member) => ({ ...member, allowed: false })) });
    await store.load();
    expect(store.getSnapshot().payload?.members.every((member) => !member.allowed)).toBe(true);
    resetScenario();

    for (const scope of ["workspace", "login", "gateway", "app configuration"] as const) {
      const view = await openMembers();
      const oldSave = deferNextRequest();
      fireEvent.click(yongru());
      const nextRead = deferNextRequest();
      if (scope === "login") context.token = "another-admin-session";
      if (scope === "gateway") context.client = { requestMutation };
      const organizationId = scope === "workspace" ? "org-2" : "org-1";
      view.rerender(<LinearMemberAccess organizationId={organizationId} configScope={scope === "app configuration" ? "other-app" : ""} />);
      expect(screen.queryByRole("switch"), scope).not.toBeInTheDocument();
      await act(async () => oldSave.resolve({ ...roster, members: [{ ...roster.members[1], allowed: true }] }));
      expect(screen.queryByRole("switch"), scope).not.toBeInTheDocument();
      await act(async () => nextRead.resolve({ ...roster, organization_id: organizationId, members: [roster.members[0]] }));
      expect(xubin(), scope).toBeVisible();
      expect(screen.queryByRole("switch", { name: "Allow Yongru to use nanobot" }), scope).not.toBeInTheDocument();
      resetScenario();
    }
  });

  it("renders workspace-level switches, search, duplicate-name disambiguation, legacy wildcard, and disabled state", async () => {
    requestMutation.mockResolvedValue({
      ...roster,
      members: [
        { ...roster.members[0], teams: ["Core", "Desktop"] },
        { ...roster.members[1], teams: ["Core"] },
      ],
    });
    await openMembers();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText(/Core|Desktop/)).not.toBeInTheDocument();
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(xubin()).toBeChecked();
    expect(yongru()).not.toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(2);

    const search = screen.getByPlaceholderText("Search members");
    expect(search).toHaveAccessibleName("Search members");
    fireEvent.change(search, { target: { value: " xubin " } });
    await waitFor(() => expect(screen.getAllByRole("switch")).toHaveLength(1));
    expect(xubin()).toBeVisible();
    fireEvent.change(search, { target: { value: "u2" } });
    await waitFor(() => expect(yongru()).toBeVisible());
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "Desktop" } });
    const empty = await screen.findByText("No matching active members");
    expect(empty).toBeVisible();
    expect(empty).toHaveClass("text-center");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    const clearButtons = screen.getAllByRole("button", { name: "Clear search" });
    expect(clearButtons).toHaveLength(1);
    fireEvent.click(clearButtons[0]);
    expect(search).toHaveFocus();
    expect(screen.getAllByRole("switch")).toHaveLength(2);
    expect(requestMutation).toHaveBeenCalledTimes(1);
    resetScenario();

    requestMutation.mockResolvedValue({ ...roster, legacy_allow_all: true });
    await openMembers();
    expect(screen.getByText(/including new members/)).toBeVisible();
    expect(yongru()).not.toBeChecked();
    resetScenario();

    render(<LinearMemberAccess organizationId="org-1" disabled />);
    fireEvent.mouseEnter(header());
    fireEvent.focus(header());
    fireEvent.click(header());
    expect(requestMutation).not.toHaveBeenCalled();
    resetScenario();

    requestMutation.mockResolvedValue({ ...roster, members: roster.members.map((member) => ({ ...member, name: "Alex" })) });
    render(<LinearMemberAccess organizationId="org-1" />);
    fireEvent.click(header());
    expect(await screen.findByText("u1")).toBeVisible();
    expect(screen.getByText("u2")).toBeVisible();
  });

  it("renders trusted Linear avatars with fallback and rejects untrusted avatar URLs", async () => {
    const avatar = "https://public.linear.app/u2/avatar";
    requestMutation.mockResolvedValue({
      ...roster,
      members: roster.members.map((member) => ({ ...member, avatar_url: member.id === "u2" ? avatar : null })),
    });
    const view = await openMembers();
    const image = view.container.querySelector("img");
    expect(image).toHaveAttribute("src", avatar);
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(image).toHaveAttribute("loading", "lazy");
    expect(image).toHaveAttribute("width", "32");
    fireEvent.error(image!);
    expect(view.container.querySelector("img")).toBeNull();
    expect(screen.getByText("YO")).toBeVisible();
    expect(yongru()).toBeEnabled();
    requestMutation.mockResolvedValueOnce({
      ...roster,
      members: roster.members.map((member) => ({
        ...member, avatar_url: member.id === "u2" ? "https://uploads.linear.app/u2/new-avatar" : null,
      })),
    });
    refresh();
    await waitFor(() => expect(view.container.querySelector("img"))
      .toHaveAttribute("src", "https://uploads.linear.app/u2/new-avatar"));
    resetScenario();

    for (const avatar_url of [
      "javascript:alert(1)", "http://public.linear.app/u2/avatar", "https://127.0.0.1/avatar",
      "https://public.linear.app.evil.example/avatar", "https://public.linear.app@evil.example/avatar",
      "https://public.linear.app:8443/avatar", "https://user:secret@public.linear.app/avatar",
      "data:image/svg+xml,<svg/>",
    ]) {
      requestMutation.mockResolvedValue({ ...roster, members: roster.members.map((member) => ({ ...member, avatar_url })) });
      const untrustedView = await openMembers();
      expect(untrustedView.container.querySelector("img"), avatar_url).toBeNull();
      expect(xubin(), avatar_url).toBeEnabled();
      resetScenario();
    }
  });

  it("shows summary guidance, prefetches on hover/focus, and caches fresh or stale lists", async () => {
    await openMembers();
    expect(yongru()).not.toBeChecked();
    expect(xubin()).toBeChecked();
    expect(header()).not.toHaveTextContent("1 enabled");
    fireEvent.click(header());
    expect(header()).toHaveTextContent("1 enabled");
    fireEvent.click(header());
    expect(requestMutation).toHaveBeenCalledWith("settings.channel.connect.start", {
      channel: "linear", operation: "members", organization_id: "org-1",
    }, 150_000);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "About member access" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("does not grant access");
    fireEvent.change(screen.getByRole("textbox", { name: "Search members" }), { target: { value: "yong" } });
    await waitFor(() => expect(screen.queryByRole("switch", { name: "Allow Xubin to use nanobot" })).not.toBeInTheDocument());
    expect(yongru()).toBeVisible();
    resetScenario();

    for (const intent of ["hover", "focus"] as const) {
      const request = deferNextRequest();
      render(<LinearMemberAccess organizationId="org-1" />);
      if (intent === "hover") fireEvent.mouseEnter(header());
      else fireEvent.focus(header());
      expect(requestMutation, intent).toHaveBeenCalledTimes(1);
      fireEvent.click(header());
      expect(requestMutation, intent).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("status", { name: "Finding members…" }), intent).toHaveAttribute("aria-busy", "true");
      expect(document.querySelectorAll("[data-member-skeleton-row]"), intent).toHaveLength(3);
      expect(screen.getByRole("textbox", { name: "Search members" }), intent).toBeEnabled();
      expect(header(), intent).toBeEnabled();
      expect(document.querySelector(".animate-spin"), intent).toBeNull();
      expect(screen.queryByText(/No matching active/), intent).not.toBeInTheDocument();
      await act(async () => request.resolve(roster));
      expect(yongru(), intent).toBeEnabled();
      resetScenario();
    }

    const reopenView = await openMembers();
    fireEvent.change(screen.getByRole("textbox", { name: "Search members" }), { target: { value: "yong" } });
    fireEvent.click(header());
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    fireEvent.click(header());
    expect(yongru()).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Search members" })).toHaveValue("yong");
    expect(requestMutation).toHaveBeenCalledTimes(1);

    reopenView.unmount();
    const cachedView = render(<LinearMemberAccess organizationId="org-1" />);
    fireEvent.click(header());
    expect(yongru()).toBeVisible();
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Finding members…")).not.toBeInTheDocument();
    cachedView.unmount();

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    const staleRequest = deferNextRequest();
    render(<LinearMemberAccess organizationId="org-1" />);
    fireEvent.click(header());
    expect(yongru()).toBeVisible();
    expect(yongru()).toBeEnabled();
    expect(screen.getByText("Checking for updates…")).toBeVisible();
    await act(async () => staleRequest.resolve({ ...roster, members: [roster.members[0]] }));
    expect(screen.queryByRole("switch", { name: "Allow Yongru to use nanobot" })).not.toBeInTheDocument();
  });

  it("confirms single, concurrent, and panel-closing saves without late directory overwrites", async () => {
    await openMembers();
    const singleSave = deferNextRequest();
    fireEvent.click(yongru());
    expect(yongru()).toBeDisabled();
    expect(yongru()).not.toBeChecked();
    expect(xubin()).toBeEnabled();
    expect(header()).toBeEnabled();
    expect(screen.getByText("Saving…")).toBeVisible();
    expect(requestMutation).toHaveBeenLastCalledWith("settings.channel.connect.start", {
      channel: "linear", operation: "member_access", organization_id: "org-1", user_id: "u2", allowed: true,
    }, 150_000);
    await act(async () => singleSave.resolve({ ...roster, status: "member_access_saved", members: [{ ...roster.members[1], allowed: true }] }));
    expect(yongru()).toBeChecked();
    expect(yongru()).toBeEnabled();
    expect(screen.getByText("Saved")).toBeVisible();
    expect(xubin()).toBeChecked();
    resetScenario();

    await openMembers();
    const grant = deferNextRequest();
    fireEvent.click(yongru());
    const revoke = deferNextRequest();
    fireEvent.click(xubin());
    await act(async () => revoke.resolve({ ...roster, members: [{ ...roster.members[0], allowed: false }] }));
    expect(xubin()).not.toBeChecked();
    expect(xubin()).toBeEnabled();
    expect(yongru()).toBeDisabled();
    await act(async () => grant.resolve({ ...roster, members: [{ ...roster.members[1], allowed: true }] }));
    expect(xubin()).not.toBeChecked();
    expect(yongru()).toBeChecked();
    expect(screen.getAllByText("Saved")).toHaveLength(2);
    resetScenario();

    await openMembers();
    const read = deferNextRequest();
    refresh();
    const save = deferNextRequest();
    fireEvent.click(yongru());
    await act(async () => save.resolve({ ...roster, members: [{ ...roster.members[1], allowed: true }] }));
    await act(async () => read.resolve(roster));
    expect(yongru()).toBeChecked();
    expect(screen.getByText("Saved")).toBeVisible();
    resetScenario();

    const closingView = await openMembers();
    const pendingSave = deferNextRequest();
    fireEvent.click(yongru());
    closingView.unmount();
    render(<LinearMemberAccess organizationId="org-1" />);
    fireEvent.click(header());
    expect(yongru()).toBeDisabled();
    expect(screen.getByText("Saving…")).toBeVisible();
    expect(requestMutation).toHaveBeenCalledTimes(2);
    await act(async () => pendingSave.resolve({ ...roster, members: [{ ...roster.members[1], allowed: true }] }));
    expect(yongru()).toBeChecked();
    expect(yongru()).toBeEnabled();
  });

  it("keeps toggles retryable on save errors and preserves known members on load or refresh failures", async () => {
    await openMembers();
    requestMutation.mockRejectedValueOnce(new Error("Could not confirm save"));
    fireEvent.click(yongru());
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not confirm save");
    expect(yongru()).not.toBeChecked();
    expect(yongru()).toBeEnabled();
    expect(yongru()).toHaveAttribute("aria-invalid", "true");
    expect(yongru()).toHaveAccessibleDescription(/Refresh members/);
    expect(xubin()).toBeEnabled();
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
    requestMutation.mockResolvedValueOnce({
      ...roster, status: "member_access_saved", members: [{ ...roster.members[1], allowed: true }],
    });
    fireEvent.click(yongru());
    await waitFor(() => expect(yongru()).toBeChecked());
    expect(yongru()).toBeEnabled();
    expect(screen.getByText("Saved")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    resetScenario();

    await openMembers();
    requestMutation.mockResolvedValueOnce(roster);
    fireEvent.click(yongru());
    expect(await screen.findByRole("alert")).toHaveTextContent("Access was not confirmed");
    expect(yongru()).not.toBeChecked();
    expect(yongru()).toBeEnabled();
    requestMutation.mockResolvedValueOnce({
      ...roster, members: roster.members.map((member) => ({ ...member, allowed: true })),
    });
    refresh();
    await waitFor(() => expect(yongru()).toBeChecked());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    resetScenario();

    requestMutation.mockRejectedValueOnce(new Error("Linear unavailable"));
    render(<LinearMemberAccess organizationId="org-1" />);
    fireEvent.click(header());
    expect(await screen.findByRole("alert")).toHaveTextContent("Linear unavailable");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByText(/No matching active/)).not.toBeInTheDocument();
    resetScenario();

    await openMembers();
    requestMutation.mockRejectedValueOnce(new Error("Linear unavailable"));
    refresh();
    expect(await screen.findByRole("alert")).toHaveTextContent("Linear unavailable");
    expect(xubin()).toBeChecked();
    expect(yongru()).toBeEnabled();
  });
});
