import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildVitestArgs,
  evaluateWebuiDiffCoverage,
  formatDiffCoverageMarkdown,
  formatLineRanges,
  isProductionWebuiCodeFile,
  parseDiffAddedLines,
  readGitDiffU0,
  selectUnitTestedProductionFiles,
} from "./run-affected-unit.mjs";

function makeCoverageEntry(filePath, lineCountPairs) {
  const statementMap = {};
  const s = {};
  lineCountPairs.forEach(([line, count], idx) => {
    const id = String(idx);
    statementMap[id] = {
      start: { line, column: 0 },
      end: { line, column: 20 },
    };
    s[id] = count;
  });
  return { path: filePath, statementMap, s };
}

test("parseDiffAddedLines handles multi-line hunks, single-line hunks, and deletions", () => {
  const diffText = [
    "diff --git a/webui/src/lib/math.ts b/webui/src/lib/math.ts",
    "--- a/webui/src/lib/math.ts",
    "+++ b/webui/src/lib/math.ts",
    "@@ -4,0 +5,3 @@ export function add(a: number, b: number) {",
    "+  const x = a + 1;",
    "+  const y = b + 1;",
    "+  return x + y;",
    "@@ -12,2 +15,0 @@ export function dead() {",
    "-  const oldA = 1;",
    "-  const oldB = 2;",
    "@@ -20 +21 @@ export function one() {",
    "-  return 0;",
    "+  return 1;",
    "diff --git a/webui/src/lib/removed.ts b/webui/src/lib/removed.ts",
    "--- a/webui/src/lib/removed.ts",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-export const gone = true;",
    "-export const alsoGone = true;",
  ].join("\n");

  const parsed = parseDiffAddedLines(diffText);
  expect([...parsed.keys()]).toEqual(["webui/src/lib/math.ts"]);
  expect([...parsed.get("webui/src/lib/math.ts")]).toEqual([5, 6, 7, 21]);
  expect(formatLineRanges([5, 6, 7, 21, 22])).toBe("5-7, 21-22");
});

test("selectUnitTestedProductionFiles excludes browser-only, CSS, and test files", () => {
  const impact = {
    traces: {
      "webui/src/lib/format.ts": {
        unit_tests: ["src/tests/format.test.ts"],
        browser_specs: [],
      },
      "webui/src/components/LayoutOnly.tsx": {
        unit_tests: [],
        browser_specs: ["browser/layout.spec.ts"],
      },
      "webui/src/components/theme.css": {
        unit_tests: ["src/tests/theme.test.tsx"],
        browser_specs: [],
      },
      "webui/src/tests/format.test.ts": {
        unit_tests: ["src/tests/format.test.ts"],
        browser_specs: [],
      },
      "nanobot/channels/discord/webui/index.ts": {
        unit_tests: ["src/tests/channel-registry.test.ts"],
        browser_specs: [],
      },
    },
  };

  expect(isProductionWebuiCodeFile("webui/src/lib/format.ts")).toBe(true);
  expect(isProductionWebuiCodeFile("webui/src/tests/format.test.ts")).toBe(false);
  expect(isProductionWebuiCodeFile("webui/src/components/theme.css")).toBe(false);
  expect(selectUnitTestedProductionFiles(impact)).toEqual([
    "nanobot/channels/discord/webui/index.ts",
    "webui/src/lib/format.ts",
  ]);

  const args = buildVitestArgs(
    ["src/tests/format.test.ts"],
    ["webui/src/lib/format.ts"],
  );
  expect(args).toContain("--coverage.enabled=true");
  expect(args).toContain("--coverage.reporter=json-summary");
  expect(args).toContain("--coverage.reporter=json");
  expect(args).toContain("--coverage.thresholds.lines=0");
  expect(args).toContain("--coverage.thresholds.statements=0");
  expect(args).toContain("--coverage.thresholds.functions=0");
  expect(args).toContain("--coverage.thresholds.branches=0");
  expect(args).toContain("--coverage.include=**/webui/src/lib/format.ts");
  expect(args.at(-1)).toBe("src/tests/format.test.ts");
});

test("evaluateWebuiDiffCoverage rejects <80% and passes >=80% on >=4 changed lines", () => {
  const repoRoot = "/repo";
  const filePath = "/repo/webui/src/lib/format.ts";
  const addedLines = new Map([["webui/src/lib/format.ts", new Set([10, 11, 12, 13, 14])]]);

  // 3/5 = 60% -> fail
  const low = evaluateWebuiDiffCoverage({
    coverageFinal: {
      [filePath]: makeCoverageEntry(filePath, [
        [10, 2],
        [11, 1],
        [12, 1],
        [13, 0],
        [14, 0],
      ]),
    },
    addedLines,
    targetFiles: ["webui/src/lib/format.ts"],
    repoRoot,
  });
  expect(low.status).toBe("fail");
  expect(low.passed).toBe(false);
  expect(low.total_executable).toBe(5);
  expect(low.total_covered).toBe(3);
  expect(low.coverage_pct).toBe(60);
  expect(low.files[0].missing_lines).toEqual([13, 14]);
  expect(formatDiffCoverageMarkdown(low)).toContain("FAIL");

  // 4/5 = 80% -> pass
  const high = evaluateWebuiDiffCoverage({
    coverageFinal: {
      [filePath]: makeCoverageEntry(filePath, [
        [10, 2],
        [11, 1],
        [12, 1],
        [13, 1],
        [14, 0],
      ]),
    },
    addedLines,
    targetFiles: ["webui/src/lib/format.ts"],
    repoRoot,
  });
  expect(high.status).toBe("pass");
  expect(high.passed).toBe(true);
  expect(high.total_executable).toBe(5);
  expect(high.total_covered).toBe(4);
  expect(high.coverage_pct).toBe(80);
  expect(formatDiffCoverageMarkdown(high)).toContain("PASS");
});

test("browser-only files and <4 executable changed lines pass cleanly as N/A", () => {
  const repoRoot = "/repo";
  const browserOnlyPath = "/repo/webui/src/components/LayoutOnly.tsx";
  const addedLines = new Map([
    ["webui/src/components/LayoutOnly.tsx", new Set([1, 2, 3, 4, 5, 6])],
  ]);

  // Browser-only file has unit_tests: [] so selectUnitTestedProductionFiles returns []
  const targets = selectUnitTestedProductionFiles({
    traces: {
      "webui/src/components/LayoutOnly.tsx": {
        unit_tests: [],
        browser_specs: ["browser/layout.spec.ts"],
      },
    },
  });
  expect(targets).toEqual([]);

  const browserSkipped = evaluateWebuiDiffCoverage({
    coverageFinal: {
      [browserOnlyPath]: makeCoverageEntry(browserOnlyPath, [
        [1, 0],
        [2, 0],
        [3, 0],
        [4, 0],
        [5, 0],
        [6, 0],
      ]),
    },
    addedLines,
    targetFiles: targets,
    repoRoot,
  });
  expect(browserSkipped.status).toBe("na");
  expect(browserSkipped.passed).toBe(true);

  // Small diff (< 4 executable lines) -> N/A pass even at 0%
  const smallPath = "/repo/webui/src/lib/small.ts";
  const smallResult = evaluateWebuiDiffCoverage({
    coverageFinal: {
      [smallPath]: makeCoverageEntry(smallPath, [
        [1, 0],
        [2, 0],
        [3, 0],
      ]),
    },
    addedLines: new Map([["webui/src/lib/small.ts", new Set([1, 2, 3])]]),
    targetFiles: ["webui/src/lib/small.ts"],
    repoRoot,
  });
  expect(smallResult.status).toBe("na");
  expect(smallResult.passed).toBe(true);
  expect(smallResult.total_executable).toBe(3);
});

test("readGitDiffU0 extracts added lines from a real git repository", () => {
  const root = mkdtempSync(path.join(tmpdir(), "nanobot-webui-diff-cov-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-b", "main");
    git("config", "user.name", "WebUI Diff Cov Test");
    git("config", "user.email", "webui-diff-cov@example.invalid");

    const target = path.join(root, "webui/src/lib/helper.ts");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "export const base = 1;\n", "utf8");
    git("add", "--all");
    git("commit", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    writeFileSync(
      target,
      [
        "export const base = 1;",
        "export function helper(n: number) {",
        "  const a = n + 1;",
        "  const b = a * 2;",
        "  return b;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    git("add", "--all");
    git("commit", "-m", "add helper");
    const headSha = git("rev-parse", "HEAD");

    const diffText = readGitDiffU0(root, baseSha, headSha);
    const added = parseDiffAddedLines(diffText);
    expect([...added.get("webui/src/lib/helper.ts")]).toEqual([2, 3, 4, 5, 6]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
