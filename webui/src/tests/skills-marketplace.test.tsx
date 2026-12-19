import { useState, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SkillsMarketplace } from "@/components/settings/SkillsMarketplace";
import { SkillsCatalogSettings } from "@/components/settings/SkillsCatalogSettings";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import {
  ApiError,
  fetchMarketplaceSkillTrends,
  fetchSkills,
  fetchTrendingMarketplaceSkills,
  installMarketplaceSkill,
  searchMarketplaceSkills,
} from "@/lib/api";
import type { NanobotClient } from "@/lib/nanobot-client";
import type { MarketplaceSkillSummary } from "@/lib/types";
import { requestSkillsRefresh, SKILLS_CHANGED_EVENT } from "@/lib/skill-events";
import { ClientProvider } from "@/providers/ClientProvider";
import { useSkills } from "@/hooks/useSkills";

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    fetchSkills: vi.fn(),
    fetchMarketplaceSkillTrends: vi.fn(),
    fetchTrendingMarketplaceSkills: vi.fn(),
    installMarketplaceSkill: vi.fn(),
    searchMarketplaceSkills: vi.fn(),
  };
});

let client = {} as NanobotClient;

function MarketplaceTestView(props: Omit<ComponentProps<typeof SkillsMarketplace>, "query" | "provider">) {
  const [query, setQuery] = useState("");
  return <>
    <input aria-label="Search skills" value={query} onChange={(event) => setQuery(event.target.value)} />
    <SkillsMarketplace {...props} query={query} provider="all" />
  </>;
}

function marketplace(token: string) {
  return (
    <ClientProvider client={client} token={token}>
      <MarketplaceTestView
        installedSkills={[]}
        installing=""
        onInstallingChange={() => {}}
      />
    </ClientProvider>
  );
}

describe("useSkills", () => {
  it("handles catalog loading/retry/filtering and composer $ discovery on open", async () => {
    // 1. Shows loading, retries failed first read, preserves empty catalog during refresh
    {
      let rejectInitial!: (error: Error) => void;
      let resolveRetry!: (value: Awaited<ReturnType<typeof fetchSkills>>) => void;
      let resolveRefresh!: (value: Awaited<ReturnType<typeof fetchSkills>>) => void;
      vi.mocked(fetchSkills).mockReset()
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectInitial = reject; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
      const getToken = () => "tok";
      function Catalog() {
        const state = useSkills(getToken);
        return <SkillsCatalogSettings {...state} />;
      }
      render(<ClientProvider client={client} token="tok"><Catalog /></ClientProvider>);

      expect(screen.getByRole("status", { name: "Loading skills" })).toHaveAttribute("aria-busy", "true");
      fireEvent.change(screen.getByRole("textbox", { name: "Search installed skills" }), {
        target: { value: "cron" },
      });
      await act(async () => { rejectInitial(new Error("Offline")); });
      expect(screen.getByRole("alert")).toHaveTextContent("Could not load skills.");
      expect(screen.queryByText("No skills are available")).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(screen.getByRole("status", { name: "Loading skills" })).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await act(async () => { resolveRetry({ skills: [] }); });
      expect(screen.getByText("No skills are available")).toBeInTheDocument();
      expect(screen.getByRole("radio", { name: "All 0" })).toBeChecked();

      act(() => { requestSkillsRefresh(); });
      expect(screen.getByText("No skills are available")).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading skills" })).not.toBeInTheDocument();
      await act(async () => {
        resolveRefresh({ skills: [{
          name: "weather", description: "Get the weather.", source: "builtin", available: true,
        }] });
      });
      expect(screen.getByText("No matching skills")).toBeInTheDocument();
      fireEvent.change(screen.getByRole("textbox", { name: "Search installed skills" }), {
        target: { value: "" },
      });
      expect(screen.getByRole("button", { name: "Open details for weather" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("radio", { name: "Disabled 0" }));
      expect(screen.getByText("No matching skills")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("radio", { name: "Enabled 1" }));
      expect(screen.getByRole("button", { name: "Open details for weather" })).toBeInTheDocument();
      expect(fetchSkills).toHaveBeenCalledTimes(3);
      cleanup();
    }

    // 2. Discovers skills added after page load when opening the $ menu, not on each keystroke
    {
      const installed = {
        name: "simple-pr-review",
        description: "Review pull requests.",
        source: "workspace",
        enabled: true,
        available: true,
      };
      vi.mocked(fetchSkills).mockReset().mockResolvedValueOnce({ skills: [] })
        .mockResolvedValue({ skills: [installed] });
      const getToken = () => "tok";
      function Composer() {
        const { skills } = useSkills(getToken);
        return <ThreadComposer onSend={vi.fn()} skills={skills} />;
      }
      render(<Composer />);
      await act(async () => {});
      expect(fetchSkills).toHaveBeenCalledTimes(1);

      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: "/", selectionStart: 1 } });
      fireEvent.change(input, { target: { value: "@", selectionStart: 1 } });
      expect(fetchSkills).toHaveBeenCalledTimes(1);
      fireEvent.change(input, { target: { value: "$", selectionStart: 1 } });
      expect(await screen.findByRole("option", { name: /simple-pr-review/ })).toBeInTheDocument();
      expect(fetchSkills).toHaveBeenCalledTimes(2);

      fireEvent.change(input, { target: { value: "$simple", selectionStart: 7 } });
      await act(async () => {});
      expect(fetchSkills).toHaveBeenCalledTimes(2);
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input).toHaveValue("$simple-pr-review ");

      vi.mocked(fetchSkills).mockResolvedValue({ skills: [] });
      fireEvent.change(input, { target: { value: "$", selectionStart: 1 } });
      await act(async () => {});
      expect(fetchSkills).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    }
  });

  it("coalesces refreshes, preserves state on failure, respects unmount, and ignores stale responses", async () => {
    const getToken = () => "tok";

    // 1. Coalesces opens during an older fetch into one trailing refresh
    {
      let resolveSkills!: (value: Awaited<ReturnType<typeof fetchSkills>>) => void;
      const installed = {
        name: "simple-pr-review",
        description: "Review pull requests.",
        source: "workspace",
        available: true,
      };
      vi.mocked(fetchSkills).mockReset().mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveSkills = resolve;
        }),
      ).mockResolvedValue({ skills: [installed] });
      const { result, unmount } = renderHook(() => useSkills(getToken));

      act(() => {
        requestSkillsRefresh();
        requestSkillsRefresh();
      });
      expect(fetchSkills).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveSkills({ skills: [] });
      });
      // The old response was captured before installation; it cannot satisfy the new opens.
      expect(fetchSkills).toHaveBeenCalledTimes(2);
      expect(result.current.skills).toEqual([installed]);

      unmount();
      requestSkillsRefresh();
      expect(fetchSkills).toHaveBeenCalledTimes(2);
      cleanup();
    }

    // 2. Keeps existing skills on refresh failure and retries on the next open
    {
      const installed = {
        name: "simple-pr-review",
        description: "Review pull requests.",
        source: "workspace",
        available: true,
      };
      vi.mocked(fetchSkills).mockReset()
        .mockResolvedValueOnce({ skills: [installed] })
        .mockRejectedValueOnce(new Error("Temporarily offline"))
        .mockResolvedValueOnce({ skills: [] });
      const { result, unmount } = renderHook(() => useSkills(getToken));
      await act(async () => {});
      expect(result.current.skills).toEqual([installed]);

      await act(async () => {
        requestSkillsRefresh();
      });
      expect(fetchSkills).toHaveBeenCalledTimes(2);
      expect(result.current).toEqual({ skills: [installed], loading: false, error: false });

      await act(async () => {
        requestSkillsRefresh();
      });
      expect(fetchSkills).toHaveBeenCalledTimes(3);
      expect(result.current).toEqual({ skills: [], loading: false, error: false });
      unmount();
      cleanup();
    }

    // 3. Does not start a queued refresh after unmount (success and failure)
    for (const fails of [false, true]) {
      let settle!: () => void;
      vi.mocked(fetchSkills).mockReset().mockImplementationOnce(
        () => new Promise((resolve, reject) => {
          settle = () => (fails ? reject(new Error("Offline")) : resolve({ skills: [] }));
        }),
      );
      const { unmount } = renderHook(() => useSkills(getToken));
      act(() => {
        requestSkillsRefresh();
      });
      unmount();

      await act(async () => {
        settle();
      });
      requestSkillsRefresh();
      expect(fetchSkills, `unmount fails=${fails}`).toHaveBeenCalledTimes(1);
      cleanup();
    }

    // 4. Does not let an older request overwrite a newer skill event (success and failure)
    for (const fails of [false, true]) {
      let settle!: () => void;
      vi.mocked(fetchSkills).mockReset().mockImplementationOnce(
        () => new Promise((resolve, reject) => {
          settle = () => (fails ? reject(new Error("Offline")) : resolve({ skills: [] }));
        }),
      );
      const installed = {
        name: "react-testing",
        description: "Test React apps.",
        source: "workspace",
        available: true,
      };
      const { result, unmount } = renderHook(() => useSkills(getToken));

      expect(fetchSkills).toHaveBeenCalledTimes(1);
      act(() => {
        window.dispatchEvent(new CustomEvent(SKILLS_CHANGED_EVENT, {
          detail: { skills: [installed] },
        }));
      });
      expect(result.current, `before settle fails=${fails}`).toEqual({ skills: [installed], loading: false, error: false });

      await act(async () => {
        settle();
      });

      expect(result.current, `after settle fails=${fails}`).toEqual({ skills: [installed], loading: false, error: false });
      unmount();
      cleanup();
    }
  });
});

describe("SkillsMarketplace", () => {
  function resetMarketplaceMocks() {
    client = {} as NanobotClient;
    vi.mocked(fetchMarketplaceSkillTrends).mockReset().mockResolvedValue({ trends: {} });
    vi.mocked(installMarketplaceSkill).mockReset();
    vi.mocked(fetchTrendingMarketplaceSkills).mockReset().mockResolvedValue({
      period: "mixed",
      provider: "all",
      install_supported: true,
      skills: [],
    });
    vi.mocked(searchMarketplaceSkills).mockReset().mockImplementation(
      async (_token, query) => ({
        query,
        provider: "all",
        install_supported: true,
        skills: [],
      }),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetMarketplaceMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const originSkill = (source: string, status?: MarketplaceSkillSummary["installation_status"]): MarketplaceSkillSummary => ({
    id: `${source}/agent-browser`, skill_id: "agent-browser", name: "agent-browser",
    source, provider: "skills_sh", installs: 42, url: `https://skills.sh/${source}/agent-browser`,
    installed: status === "installed", installation_status: status,
    install_supported: true, metric: "installs_total",
  });

  it("reuses the marketplace ranking and trends only for the same client", async () => {
    const skill = originSkill("example/skills", "available");
    vi.mocked(fetchTrendingMarketplaceSkills).mockResolvedValueOnce({
      period: "mixed", provider: "all", install_supported: true, skills: [skill],
    });
    const first = render(marketplace("tok"));
    await act(async () => {});
    first.unmount();
    const second = render(marketplace("tok"));
    expect(screen.getByRole("button", { name: "Install agent-browser" })).toBeVisible();
    await act(async () => {});
    expect(fetchTrendingMarketplaceSkills).toHaveBeenCalledOnce();
    expect(fetchMarketplaceSkillTrends).toHaveBeenCalledOnce();
    second.unmount();
    client = {} as NanobotClient;
    render(marketplace("tok"));
    expect(screen.getByRole("status", { name: "Loading skills" })).toBeVisible();
    await act(async () => {});
    expect(fetchTrendingMarketplaceSkills).toHaveBeenCalledTimes(2);
  });

  it("distinguishes source identities, refreshes after installation, and keeps conflict errors visible", async () => {
    // 1. Source matches, conflicts, and unconfirmed legacy hosts
    {
      vi.mocked(fetchTrendingMarketplaceSkills).mockResolvedValue({
        period: "mixed", provider: "all", install_supported: true,
        skills: [
          originSkill("vercel-labs/agent-browser", "installed"),
          originSkill("101-skills/superpowers", "conflict"),
          originSkill("local/unknown", "unknown"),
          { ...originSkill("legacy/host"), installed: true },
          originSkill("new/source", "available"),
        ],
      });
      render(<ClientProvider client={client} token="tok"><MarketplaceTestView
        installedSkills={[{ name: "agent-browser", source: "workspace", description: "Local", available: true }]}
        installing="" onInstallingChange={vi.fn()}
      /></ClientProvider>);
      await act(async () => {});
      expect(screen.getAllByRole("button", { name: "Installed agent-browser" })).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Name already in use agent-browser" })).toHaveLength(3);
      expect(screen.getAllByText("Installed source unknown")).toHaveLength(2);
      const available = screen.getByRole("button", { name: "Install agent-browser" });
      expect(available).toBeEnabled();
      fireEvent.click(available);
      expect(screen.getByRole("alertdialog")).toHaveTextContent("new/source");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(installMarketplaceSkill).not.toHaveBeenCalled();
      cleanup();
      resetMarketplaceMocks();
    }

    // 2. Refreshes server identity after installation instead of marking every same-name result
    {
      const response = (installed: boolean) => ({
        period: "mixed" as const, provider: "all" as const, install_supported: true,
        skills: [originSkill("vercel-labs/agent-browser", installed ? "installed" : "available"),
          originSkill("101-skills/superpowers", installed ? "conflict" : "available")],
      });
      vi.mocked(fetchTrendingMarketplaceSkills).mockResolvedValueOnce(response(false)).mockResolvedValue(response(true));
      vi.mocked(installMarketplaceSkill).mockResolvedValue({
        skills: [], last_action: { name: "agent-browser", installed: true, already_installed: false },
      });
      render(marketplace("tok"));
      await act(async () => {});
      fireEvent.click(screen.getAllByRole("button", { name: "Install agent-browser" })[0]);
      fireEvent.click(screen.getByRole("button", { name: "Install skill" }));
      await act(async () => {});
      expect(installMarketplaceSkill).toHaveBeenCalledWith(client, "skills_sh", "vercel-labs/agent-browser", "agent-browser", undefined);
      expect(screen.getAllByRole("button", { name: "Installed agent-browser" })).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Name already in use agent-browser" })).toBeDisabled();
      cleanup();
      resetMarketplaceMocks();
    }

    // 3. Keeps a localized conflict error visible after refreshing a stale search result
    {
      vi.mocked(searchMarketplaceSkills).mockResolvedValue({
        query: "browser", provider: "all", install_supported: true,
        skills: [originSkill("vercel-labs/agent-browser", "available")],
      });
      vi.mocked(installMarketplaceSkill).mockRejectedValue(new ApiError(409, "a skill with this name already exists"));
      render(marketplace("tok"));
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "browser" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      fireEvent.click(screen.getByRole("button", { name: "Install agent-browser" }));
      fireEvent.click(screen.getByRole("button", { name: "Install skill" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(screen.getByRole("alert")).toHaveTextContent("Installation conflict.");
      expect(screen.queryByRole("button", { name: "Installed agent-browser" })).not.toBeInTheDocument();
    }
  });

  it("shows discovery skeletons, keeps loaded search results, and stays stable across auth token rotation", async () => {
    // 1. Discovery skeletons while trending or first search is pending, keeping loaded search results
    {
      const skill = {
        id: "skillhub:react-testing", skill_id: "react-testing", name: "React Testing",
        source: "react-testing", provider: "skillhub" as const, installs: 42,
        url: "https://skillhub.cn/skills/react-testing", installed: false, install_supported: true,
        metric: "installs_total" as const, rank: 1,
      };
      let resolveTrending!: (value: Awaited<ReturnType<typeof fetchTrendingMarketplaceSkills>>) => void;
      let resolveSearch!: (value: Awaited<ReturnType<typeof searchMarketplaceSkills>>) => void;
      let resolveNextSearch!: (value: Awaited<ReturnType<typeof searchMarketplaceSkills>>) => void;
      vi.mocked(fetchTrendingMarketplaceSkills).mockImplementationOnce(
        () => new Promise((resolve) => { resolveTrending = resolve; }),
      );
      vi.mocked(searchMarketplaceSkills)
        .mockImplementationOnce(() => new Promise((resolve) => { resolveSearch = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { resolveNextSearch = resolve; }));
      render(marketplace("tok"));

      expect(screen.getByRole("status", { name: "Loading skills" })).toHaveAttribute("aria-busy", "true");
      await act(async () => {
        resolveTrending({ period: "mixed", provider: "all", install_supported: true, skills: [skill] });
      });
      expect(screen.getByRole("button", { name: "Install React Testing" })).toBeInTheDocument();

      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "React" },
      });
      expect(screen.getByRole("status", { name: "Loading skills" })).toHaveAttribute("aria-busy", "true");
      expect(searchMarketplaceSkills).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(searchMarketplaceSkills).toHaveBeenCalledWith("tok", "React");
      expect(screen.getByRole("status", { name: "Loading skills" })).toBeInTheDocument();
      await act(async () => {
        resolveSearch({ query: "React", provider: "all", install_supported: true, skills: [skill] });
      });

      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "Vue" },
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(screen.getByRole("button", { name: "Install React Testing" })).toBeInTheDocument();
      expect(screen.queryByRole("status", { name: "Loading skills" })).not.toBeInTheDocument();
      await act(async () => {
        resolveNextSearch({ query: "Vue", provider: "all", install_supported: true, skills: [] });
      });
      expect(screen.getByText("No skills found for “Vue”.")).toBeInTheDocument();
      cleanup();
      resetMarketplaceMocks();
    }

    // 2. Keeps loaded marketplace data stable when the auth token rotates
    {
      const { rerender } = render(marketplace("tok-old"));

      await act(async () => {});
      expect(fetchTrendingMarketplaceSkills).toHaveBeenCalledTimes(1);
      expect(fetchTrendingMarketplaceSkills).toHaveBeenCalledWith("tok-old");

      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "React" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(searchMarketplaceSkills).toHaveBeenCalledTimes(1);
      expect(searchMarketplaceSkills).toHaveBeenLastCalledWith("tok-old", "React");

      rerender(marketplace("tok-new"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

      expect(fetchTrendingMarketplaceSkills).toHaveBeenCalledTimes(1);
      expect(searchMarketplaceSkills).toHaveBeenCalledTimes(1);

      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "Vue" },
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(searchMarketplaceSkills).toHaveBeenCalledTimes(2);
      expect(searchMarketplaceSkills).toHaveBeenLastCalledWith("tok-new", "Vue");
    }
  });

  it("supports 1-char CJK marketplace queries and keeps trending results mounted while refreshing after install", async () => {
    const skill = originSkill("vercel-labs/agent-browser", "available");
    let resolveRefresh!: (value: Awaited<ReturnType<typeof fetchTrendingMarketplaceSkills>>) => void;
    vi.mocked(fetchTrendingMarketplaceSkills)
      .mockResolvedValueOnce({ period: "mixed", provider: "all", install_supported: true, skills: [skill] })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRefresh = resolve; }));
    vi.mocked(installMarketplaceSkill).mockResolvedValue({
      skills: [],
      last_action: { name: "agent-browser", installed: true, already_installed: false },
    });

    render(marketplace("tok"));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Install agent-browser" })).toBeInTheDocument();

    // 1-char ASCII query does not search; 1-char CJK query does.
    const input = screen.getByRole("textbox", { name: "Search skills" });
    fireEvent.change(input, { target: { value: "a" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(searchMarketplaceSkills).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "猫" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(searchMarketplaceSkills).toHaveBeenCalledWith("tok", "猫");

    // Returning to trending and installing refreshes in place without flashing full-page skeleton.
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Install agent-browser" }));
    fireEvent.click(screen.getByRole("button", { name: "Install skill" }));
    await act(async () => {});
    expect(screen.queryByRole("status", { name: "Loading skills" })).not.toBeInTheDocument();
    expect(screen.getByText("agent-browser")).toBeInTheDocument();

    await act(async () => {
      resolveRefresh({
        period: "mixed",
        provider: "all",
        install_supported: true,
        skills: [originSkill("vercel-labs/agent-browser", "installed")],
      });
    });
    expect(screen.getByRole("button", { name: "Installed agent-browser" })).toBeInTheDocument();
  });

  it("keeps Needs setup visible on mobile, retries failed detail loads, reports clipboard errors, and preserves errors when closing detail drawer", async () => {
    const skill = {
      name: "gh-helper",
      description: "GitHub helper",
      source: "workspace",
      available: false,
      enabled: true,
    };
    const detailPayload = {
      ...skill,
      raw_markdown: "Use gh CLI.",
      requirements: { bins: ["gh"], env: [], missing_bins: ["gh"], missing_env: [] },
      install_options: [{ id: "brew", label: "Homebrew", command: "brew install gh" }],
    };
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => detailPayload } as Response);
    vi.stubGlobal("fetch", fetchMock);

    let rejectToggle!: (reason: Error) => void;
    const toggleClient = {
      requestMutation: vi.fn(() => new Promise((_resolve, reject) => { rejectToggle = reject; })),
    } as unknown as NanobotClient;

    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Clipboard denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    try {
      render(
        <ClientProvider client={toggleClient} token="tok">
          <SkillsCatalogSettings skills={[skill]} />
        </ClientProvider>,
      );

      // Needs setup badge stays visible on mobile (not hidden below sm:).
      const badge = screen.getByText("Needs setup");
      expect(badge.className).not.toContain("hidden");

      // Initial detail load failure offers Retry toast and recovers cleanly.
      fireEvent.click(screen.getByRole("button", { name: "Open details for gh-helper" }));
      await act(async () => {});
      expect(screen.getByRole("alert")).toHaveTextContent("Could not load skill details.");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await act(async () => {});
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByText("Skill instructions")).toBeInTheDocument();

      // Copy setup command resets after 2s and surfaces an error toast when clipboard rejects.
      const copyButton = screen.getByRole("button", { name: "Copy command" });
      fireEvent.click(copyButton);
      await act(async () => {});
      expect(writeText).toHaveBeenCalledWith("brew install gh");
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      fireEvent.click(copyButton);
      await act(async () => {});
      expect(screen.getByRole("alert")).toHaveTextContent("Could not copy command.");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));

      // Closing the drawer while a toggle mutation is in flight does not swallow its failure.
      fireEvent.click(screen.getByRole("switch", { name: "Disable gh-helper" }));
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await act(async () => { rejectToggle(new Error("Toggle failed")); });
      expect(screen.getByRole("alert")).toHaveTextContent("Toggle failed");
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
      vi.unstubAllGlobals();
    }
  });
});
