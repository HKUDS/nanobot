import {
  connectSpy, requestMutationSpy, getTopBar, clickTopBarMenuItem, mockFetchRoutes,
  baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App from "@/App";

describe("App layout", () => {
  it("manages Skills list, details, toggle, custom deletion, and marketplace install", async () => {
    {
      const longSkillDescription = [
        "Work with GitHub repositories, issues, pull requests, releases, workflows,",
        "and code search through the GitHub CLI.",
        "Use this skill for repository maintenance, review automation, release preparation,",
        "and other GitHub workflows that need authenticated command-line access.",
      ].join(" ");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "cron",
              description: "Schedule reminders.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: true,
            },
            {
              name: "github",
              description: "Work with GitHub.",
              source: "builtin",
              enabled: true,
              deletable: false,
              available: false,
              unavailable_reason: "CLI: gh",
            },
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/github": {
          name: "github",
          description: longSkillDescription,
          source: "builtin",
          enabled: true,
          deletable: false,
          available: false,
          unavailable_reason: "CLI: gh",
          requirements: {
            bins: ["gh"],
            env: [],
            missing_bins: ["gh"],
            missing_env: [],
          },
          install_options: [{
            id: "brew",
            kind: "brew",
            label: "Install GitHub CLI (brew)",
            command: "brew install gh",
          }],
          raw_markdown: "---\nname: github\n---\nUse GitHub CLI.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [
          {
            name: "cron",
            description: "Schedule reminders.",
            source: "builtin",
            enabled: true,
            deletable: false,
            available: true,
          },
          {
            name: "github",
            description: "Work with GitHub.",
            source: "builtin",
            enabled: false,
            deletable: false,
            available: false,
            unavailable_reason: "CLI: gh",
          },
          {
            name: "custom-skill",
            description: "A workspace skill.",
            source: "workspace",
            enabled: true,
            deletable: true,
            available: true,
          },
        ],
        last_action: { name: "github", enabled: false, deleted: false },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Apps/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: "Skills" }));

      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByRole("textbox", { name: "Search installed skills" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Custom" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Built-in" })).toBeInTheDocument();
      expect(screen.getByText("cron")).toBeInTheDocument();
      expect(screen.getByText("github")).toBeInTheDocument();
      expect(screen.getByText("Needs setup")).toBeInTheDocument();
      expect(topBar).toBeInTheDocument();
      expect(screen.queryByRole("navigation", { name: "Settings sections" })).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Skills");
      expect(document.title).toBe("Apps");

      fireEvent.click(within(topBar).getByTestId("topbar-back-to-chat"));
      expect(await screen.findByRole("heading", { level: 1, name: "New topic" })).toBeInTheDocument();

      await clickTopBarMenuItem(/^Skills/, topBar);
      expect(await screen.findByRole("button", { name: "Skills" })).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByRole("button", { name: "Open details for github" }));

      expect(await screen.findByRole("heading", { name: "github" })).toBeInTheDocument();
      const showMore = await screen.findByRole("button", { name: "Show more" });
      expect(showMore).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(showMore);
      expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByText("Setup required")).toBeInTheDocument();
      expect(screen.getByText("brew install gh")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Check again" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Skill instructions"));
      expect(screen.getByText(/Use GitHub CLI/)).toBeInTheDocument();
      const enabledSwitch = screen.getByRole("switch", { name: "Disable github" });
      expect(enabledSwitch).toHaveAttribute("aria-checked", "true");
      expect(enabledSwitch).toHaveClass("h-5", "w-9", "bg-foreground");
      fireEvent.click(enabledSwitch);
      await waitFor(() => {
        expect(screen.getByRole("switch", { name: "Enable github" })).toHaveAttribute(
          "aria-checked",
          "false",
        );
      });
      expect(screen.getByRole("switch", { name: "Enable github" })).toHaveClass("h-5", "w-9", "bg-muted-foreground/25");
    }

    await resetAppScenario();
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            {
              name: "custom-skill",
              description: "A workspace skill.",
              source: "workspace",
              enabled: true,
              deletable: true,
              available: true,
            },
          ],
        },
        "/api/webui/skills/custom-skill": {
          name: "custom-skill",
          description: "A workspace skill.",
          source: "workspace",
          enabled: true,
          deletable: true,
          available: true,
          requirements: {
            bins: [],
            env: [],
            missing_bins: [],
            missing_env: [],
          },
          raw_markdown: "---\nname: custom-skill\n---\nWorkspace instructions.",
        },
      });
      requestMutationSpy.mockResolvedValueOnce({
        skills: [],
        last_action: { name: "custom-skill", enabled: false, deleted: true },
      });

      window.history.replaceState(null, "", "#/apps?section=skills");
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: "Open details for custom-skill" }, { timeout: 10_000 }));
      expect(await screen.findByRole("heading", { name: "custom-skill" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      expect(screen.getByRole("heading", { name: "Delete custom-skill?" })).toBeInTheDocument();
      const confirmation = () => screen.getByRole("textbox", { name: "Type custom-skill to confirm deletion." });
      const submit = () => screen.getByRole("button", { name: "Delete skill" });
      expect(confirmation()).toHaveFocus();
      for (const value of ["", "Custom-skill", "custom-skill "]) {
        fireEvent.change(confirmation(), { target: { value } });
        expect(submit()).toBeDisabled();
        fireEvent.click(submit());
      }
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      expect(submit()).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const deleteButton = await screen.findByRole("button", { name: "Delete" });
      await waitFor(() => expect(deleteButton).toHaveFocus());
      fireEvent.click(deleteButton);
      expect(confirmation()).toHaveValue("");
      expect(submit()).toBeDisabled();
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toHaveLength(0);
      fireEvent.change(confirmation(), { target: { value: "custom-skill" } });
      fireEvent.click(submit());
      expect(requestMutationSpy.mock.calls.filter(([action]) => action === "skill.delete")).toEqual([
        ["skill.delete", { name: "custom-skill" }, 20_000],
      ]);

      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: "Open details for custom-skill" }),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByText("No skills are available")).toBeInTheDocument();
    }

    await resetAppScenario();
    {
      let finishInstall!: (value: unknown) => void;
      const pendingInstall = new Promise<unknown>((resolve) => {
        finishInstall = resolve;
      });
      const installedPayload = {
        skills: [
          {
            name: "react-testing",
            description: "Test React apps.",
            source: "workspace",
            available: true,
          },
          { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
        ],
        last_action: {
          installed: true,
          already_installed: false,
          name: "react-testing",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/settings/cli-apps": { apps: [], installed_count: 0, catalog_updated_at: "2026-04-18" },
        "/api/settings/mcp-presets": { presets: [], installed_count: 0 },
        "/api/webui/skills": {
          skills: [
            { name: "cron", description: "Schedule reminders.", source: "builtin", available: true },
          ],
        },
        "/api/webui/skills/trending?provider=all": {
          period: "mixed",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "vercel-labs/skills/find-skills",
              skill_id: "find-skills",
              name: "find-skills",
              source: "vercel-labs/skills",
              provider: "skills_sh",
              installs: 14_481,
              url: "https://skills.sh/vercel-labs/skills/find-skills",
              installed: false,
              install_supported: true,
              metric: "installs_24h",
              rank: 18,
            },
            {
              id: "skillhub:ima-skills",
              skill_id: "ima-skills",
              name: "ima-skills",
              source: "@tencent-adm/ima-skills",
              provider: "skillhub",
              installs: 11_831,
              downloads: 142_525,
              url: "https://skillhub.cn/skills/tencent-adm/ima-skills",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.1.8",
              verified: true,
              rank: 1,
            },
          ],
        },
        "/api/webui/skills/trends?id=vercel-labs%2Fskills%2Ffind-skills": {
          trends: {
            "vercel-labs/skills/find-skills": [20, 32, 28, 45, 41, 50, 62, 58],
          },
        },
        "/api/webui/skills/search?q=React&provider=all": {
          query: "React",
          provider: "all",
          install_supported: true,
          skills: [
            {
              id: "acme/agent-skills/react-testing",
              skill_id: "react-testing",
              name: "React Testing",
              source: "acme/agent-skills",
              provider: "skills_sh",
              installs: 42,
              url: "https://skills.sh/acme/agent-skills/react-testing",
              installed: false,
              install_supported: true,
              metric: "installs_total",
            },
            {
              id: "skillhub:react",
              skill_id: "react",
              name: "React",
              source: "@ivangdavila/react",
              provider: "skillhub",
              installs: 693,
              downloads: 7_718,
              url: "https://skillhub.cn/skills/ivangdavila/react",
              installed: false,
              install_supported: true,
              metric: "installs_total",
              version: "1.0.4",
            },
          ],
        },
        "/api/webui/skills/trends?id=acme%2Fagent-skills%2Freact-testing": {
          trends: { "acme/agent-skills/react-testing": [] },
        },
      });
      requestMutationSpy.mockImplementationOnce(() => pendingInstall);

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Skills/);
      const selectView = async (view: string) => {
        const views = await screen.findByRole("radiogroup", { name: "Skills views" });
        await userEvent.click(within(views).getByRole("radio", { name: view }));
      };
      await selectView("Marketplace");
      expect(
        await screen.findByRole("heading", { name: "Popular skills" }),
      ).toBeInTheDocument();
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open ima-skills on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/tencent-adm/ima-skills",
      );
      expect(screen.getByRole("link", { name: "Open SkillHub" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open skills.sh" })).toBeInTheDocument();
      expect(screen.getByText(/14,481 installs \/ 24h/)).toBeInTheDocument();
      expect(screen.queryByText(/11,831 installs/)).not.toBeInTheDocument();
      const sources = within(screen.getByRole("radiogroup", { name: "Skill source" }));
      fireEvent.click(sources.getByRole("radio", { name: "SkillHub" }));
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(screen.queryByText("find-skills")).not.toBeInTheDocument();
      expect(
        vi.mocked(fetch).mock.calls.some(
          ([input]) =>
            String(input) === "/api/webui/skills/trending?provider=skillhub",
        ),
      ).toBe(false);
      fireEvent.click(sources.getByRole("radio", { name: "All" }));
      expect(screen.getByText("find-skills")).toBeInTheDocument();
      expect(screen.getByText("ima-skills")).toBeInTheDocument();
      expect(
        await screen.findByRole("img", { name: "8-week install trend" }),
      ).toBeInTheDocument();
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), {
        target: { value: "React" },
      });

      expect(await screen.findByText("React Testing")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Open React on SkillHub" })).toHaveAttribute(
        "href", "https://skillhub.cn/skills/ivangdavila/react",
      );
      fireEvent.click(screen.getByRole("button", { name: "Install React Testing" }));
      expect(
        await screen.findByRole("heading", { name: "Install React Testing?" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Install skill" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "skill.install",
          {
            provider: "skills_sh",
            source: "acme/agent-skills",
            skill: "react-testing",
          },
          150_000,
        );
      });
      await selectView("Installed");
      await selectView("Marketplace");
      expect(screen.getByRole("textbox", { name: "Search skills" })).toHaveValue("React");
      fireEvent.change(screen.getByRole("textbox", { name: "Search skills" }), { target: { value: "" } });
      expect(
        await screen.findByRole("button", { name: "Install find-skills" }),
      ).toBeDisabled();

      await act(async () => {
        finishInstall(installedPayload);
        await pendingInstall;
      });

      await waitFor(() => {
        expect(screen.getByRole("button", { name: "Install find-skills" })).toBeEnabled();
      });
      await selectView("Installed");
      expect(screen.getByText("react-testing")).toBeInTheDocument();
    }
  }, 25_000);
});
