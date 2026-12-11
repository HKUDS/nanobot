import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { McpLoginNotice } from "@/components/thread/McpLoginNotice";
import { ToastProvider } from "@/components/ui/toast";
import { getToolsCatalog } from "@/lib/tools-catalog-cache";
import { createStreamClient } from "./stream-client";

it("offers sign-in only for the affected service in the current chat, on user action", async () => {
  const { client, receive } = createStreamClient();
  const catalog = getToolsCatalog(client, "token");
  const login = vi.fn();
  const presets = [
    { name: "docs", display_name: "Docs", auth: "oauth", runtime_status: "authorization_required" },
    { name: "docs_team", display_name: "Team Docs", auth: "oauth", runtime_status: "authorization_required" },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ presets })));
  render(<ToastProvider><McpLoginNotice client={client} catalog={catalog} chatId="here" onLogin={login} /></ToastProvider>);
  const fail = (chat: string, tool: string) => receive({ event: "message", chat_id: chat, text: "",
    tool_events: [{ name: tool, phase: "error", error: "connection failed" }] });
  await act(async () => { fail("elsewhere", "mcp_docs_team_find"); fail("here", "mcp_docs_find"); });
  expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
  await act(async () => receive({ event: "message", chat_id: "here", text: "", tool_events: [
    { name: "call_tool", arguments: { name: "mcp_docs_team_find" }, phase: "error", error_code: "mcp_authorization_required", mcp_server: "docs" },
  ] }));
  expect(await screen.findByText("Sign in to Docs again")).toBeVisible();
  expect(login).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
  expect(login).toHaveBeenCalledWith("docs");
});
