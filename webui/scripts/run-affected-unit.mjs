import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.dirname(path.dirname(SCRIPT_DIR));

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

function toPosix(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isProductionWebuiCodeFile(relPath) {
  const normalized = toPosix(relPath);
  if (!CODE_EXT_RE.test(normalized) || TEST_FILE_RE.test(normalized) || normalized.endsWith(".d.ts")) {
    return false;
  }
  if (
    normalized.startsWith("webui/src/tests/")
    || normalized.startsWith("webui/src/dev/")
    || normalized.startsWith("webui/browser/")
  ) {
    return false;
  }
  return (
    normalized.startsWith("webui/src/")
    || normalized.startsWith("packages/client-core/")
    || /^nanobot\/channels\/[^/]+\/webui\//.test(normalized)
  );
}

export function selectUnitTestedProductionFiles(impact) {
  const traces = impact?.traces;
  if (!traces || typeof traces !== "object") return [];
  const selected = [];
  for (const [file, trace] of Object.entries(traces)) {
    const normalized = toPosix(file);
    if (!isProductionWebuiCodeFile(normalized)) continue;
    const mappedUnits = Array.isArray(trace?.unit_tests) ? trace.unit_tests : [];
    if (mappedUnits.length > 0) {
      selected.push(normalized);
    }
  }
  return [...new Set(selected)].sort();
}

export function parseDiffAddedLines(diffText) {
  const added = new Map();
  let currentFile = null;
  let curLine = 0;
  let oldRem = 0;
  let newRem = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith("+")) {
        if (currentFile !== null) {
          if (!added.has(currentFile)) added.set(currentFile, new Set());
          added.get(currentFile).add(curLine);
        }
        curLine += 1;
        newRem = Math.max(0, newRem - 1);
        continue;
      }
      if (line.startsWith("-")) {
        oldRem = Math.max(0, oldRem - 1);
        continue;
      }
      if (line.startsWith(" ")) {
        curLine += 1;
        oldRem = Math.max(0, oldRem - 1);
        newRem = Math.max(0, newRem - 1);
        continue;
      }
      if (line.startsWith("\\")) {
        continue;
      }
      oldRem = 0;
      newRem = 0;
    }

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else if (target.startsWith("b/")) {
        currentFile = toPosix(target.slice(2));
      } else {
        currentFile = toPosix(target);
      }
    } else {
      const match = HUNK_RE.exec(line);
      if (match) {
        oldRem = match[2] === undefined ? 1 : Number(match[2]);
        curLine = Number(match[3]);
        newRem = match[4] === undefined ? 1 : Number(match[4]);
      } else if (line.startsWith("diff --git ")) {
        currentFile = null;
      }
    }
  }
  return added;
}

export function formatLineRanges(lines) {
  if (!lines.length) return "-";
  const ordered = [...new Set(lines)].sort((a, b) => a - b);
  const ranges = [];
  let start = ordered[0];
  let end = ordered[0];
  for (let i = 1; i < ordered.length; i += 1) {
    const line = ordered[i];
    if (line === end + 1) {
      end = line;
    } else {
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = line;
      end = line;
    }
  }
  ranges.push(start === end ? `${start}` : `${start}-${end}`);
  return ranges.join(", ");
}

export function buildVitestArgs(unitTests, unitTestedProdFiles) {
  const baseArgs = [
    "run",
    "test",
    "--",
    "--reporter=default",
    "--reporter=json",
    "--outputFile.json=test-results/unit/results.json",
  ];
  if (!unitTestedProdFiles.length) {
    return [...baseArgs, ...unitTests];
  }
  return [
    ...baseArgs,
    "--coverage.enabled=true",
    "--coverage.reporter=json-summary",
    "--coverage.reporter=json",
    "--coverage.thresholds.lines=0",
    "--coverage.thresholds.statements=0",
    "--coverage.thresholds.functions=0",
    "--coverage.thresholds.branches=0",
    ...unitTestedProdFiles.map((file) => `--coverage.include=**/${file}`),
    ...unitTests,
  ];
}

function resolveCoverageEntry(coverageFinal, relFile, repoRoot) {
  if (!coverageFinal || typeof coverageFinal !== "object") return null;
  const normalizedTarget = toPosix(relFile);
  for (const [rawKey, entry] of Object.entries(coverageFinal)) {
    const posixKey = toPosix(rawKey);
    if (posixKey === normalizedTarget || posixKey.endsWith(`/${normalizedTarget}`)) {
      return entry;
    }
    if (repoRoot) {
      const rel = toPosix(path.relative(repoRoot, rawKey));
      if (rel === normalizedTarget) {
        return entry;
      }
    }
  }
  return null;
}

function extractLineHitsFromCoverageEntry(entry) {
  const lineHits = new Map();
  const statementMap = entry?.statementMap;
  const counts = entry?.s;
  if (!statementMap || !counts) return lineHits;

  for (const [id, loc] of Object.entries(statementMap)) {
    const line = loc?.start?.line;
    if (typeof line !== "number") continue;
    const count = Number(counts[id] ?? 0);
    const prev = lineHits.get(line);
    if (prev === undefined || prev < count) {
      lineHits.set(line, count);
    }
  }
  return lineHits;
}

export function evaluateWebuiDiffCoverage({
  coverageFinal,
  addedLines,
  targetFiles,
  repoRoot = DEFAULT_REPO_ROOT,
  minCoverage = 80,
  minLines = 4,
}) {
  const targets = [...new Set(targetFiles.map(toPosix))].sort();
  if (!targets.length) {
    return {
      status: "na",
      passed: true,
      reason: "no changed unit-tested production WebUI files; skipped",
      files: [],
      total_executable: 0,
      total_covered: 0,
      coverage_pct: null,
      min_coverage: minCoverage,
      min_lines: minLines,
    };
  }

  const fileReports = [];
  let totalExecutable = 0;
  let totalCovered = 0;

  for (const relFile of targets) {
    const changed = addedLines.get(relFile);
    if (!changed || changed.size === 0) continue;

    const entry = resolveCoverageEntry(coverageFinal, relFile, repoRoot);
    if (!entry) continue;

    const lineHits = extractLineHitsFromCoverageEntry(entry);
    const changedExec = [...changed].filter((ln) => lineHits.has(ln)).sort((a, b) => a - b);
    if (!changedExec.length) continue;

    const missingLines = changedExec.filter((ln) => (lineHits.get(ln) ?? 0) === 0);
    const coveredCount = changedExec.length - missingLines.length;
    totalExecutable += changedExec.length;
    totalCovered += coveredCount;

    fileReports.push({
      file: relFile,
      executable: changedExec.length,
      covered: coveredCount,
      missing_lines: missingLines,
      coverage_pct: Number(((coveredCount / changedExec.length) * 100).toFixed(2)),
    });
  }

  if (totalExecutable < minLines) {
    return {
      status: "na",
      passed: true,
      reason: `only ${totalExecutable} executable changed line(s) (< ${minLines} minimum); skipped`,
      files: fileReports,
      total_executable: totalExecutable,
      total_covered: totalCovered,
      coverage_pct: totalExecutable > 0 ? Number(((totalCovered / totalExecutable) * 100).toFixed(2)) : null,
      min_coverage: minCoverage,
      min_lines: minLines,
    };
  }

  const totalPct = (totalCovered / totalExecutable) * 100;
  const passed = totalPct + 1e-9 >= minCoverage;
  return {
    status: passed ? "pass" : "fail",
    passed,
    reason: `${totalCovered}/${totalExecutable} (${totalPct.toFixed(1)}%) changed executable lines covered (threshold >= ${minCoverage}%)`,
    files: fileReports,
    total_executable: totalExecutable,
    total_covered: totalCovered,
    coverage_pct: Number(totalPct.toFixed(2)),
    min_coverage: minCoverage,
    min_lines: minLines,
  };
}

export function formatDiffCoverageMarkdown(result) {
  const status = String(result.status).toUpperCase();
  const lines = [
    `### WebUI Changed-Line Diff Coverage (\`${status}\`)`,
    "",
    `- Result: ${result.reason}`,
    "",
  ];
  if (Array.isArray(result.files) && result.files.length > 0) {
    lines.push("| File | Executable Changed | Covered | Coverage | Missing Lines |");
    lines.push("| --- | ---: | ---: | ---: | --- |");
    for (const entry of result.files) {
      const missingStr = formatLineRanges(entry.missing_lines ?? []);
      lines.push(
        `| \`${entry.file}\` | ${entry.executable} | ${entry.covered} | ${entry.coverage_pct.toFixed(1)}% | \`${missingStr}\` |`,
      );
    }
    const totalPct = typeof result.coverage_pct === "number" ? `${result.coverage_pct.toFixed(1)}%` : "N/A";
    lines.push(`| **Total** | **${result.total_executable}** | **${result.total_covered}** | **${totalPct}** | |`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function resolveDiffRange(repoRoot, base, head) {
  try {
    const parents = execFileSync("git", ["rev-list", "--parents", "-n", "1", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).trim().split(/\s+/);
    if (parents.length === 3) {
      const baseSha = execFileSync("git", ["rev-parse", `${base}^{commit}`], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      const headSha = execFileSync("git", ["rev-parse", `${head}^{commit}`], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      if (parents[1] === baseSha && parents[2] === headSha) {
        return `${baseSha}..HEAD`;
      }
    }
  } catch {
    // Fall back to three-dot merge-base diff.
  }
  return `${base}...${head}`;
}

export function readGitDiffU0(repoRoot, base, head) {
  if (!base || !head || base.startsWith("-") || head.startsWith("-")) {
    throw new Error(`Invalid git diff refs: base=${JSON.stringify(base)}, head=${JSON.stringify(head)}`);
  }
  const diffRange = resolveDiffRange(repoRoot, base, head);
  return execFileSync(
    "git",
    ["-c", "core.quotepath=false", "diff", "-U0", "--no-color", "--no-renames", diffRange, "--"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
}

function writeStepSummary(markdown) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  mkdirSync(path.dirname(summaryPath), { recursive: true });
  appendFileSync(summaryPath, markdown, "utf8");
}

function main() {
  const { values } = parseArgs({
    options: {
      "impact-file": { type: "string" },
      base: { type: "string" },
      head: { type: "string" },
      "min-coverage": { type: "string", default: "80" },
      "min-lines": { type: "string", default: "4" },
      root: { type: "string", default: DEFAULT_REPO_ROOT },
    },
  });

  if (!values["impact-file"]) {
    throw new Error("Missing required --impact-file argument");
  }

  const repoRoot = path.resolve(values.root);
  const baseRef = values.base || process.env.BASE_SHA || "";
  const headRef = values.head || process.env.HEAD_SHA || "HEAD";
  const minCoverage = Number(values["min-coverage"]);
  const minLines = Number(values["min-lines"]);

  const impact = JSON.parse(readFileSync(values["impact-file"], "utf8"));
  const resultsPath = path.resolve("test-results/unit/results.json");
  const coverageSummaryPath = path.resolve("coverage/coverage-summary.json");
  const coverageFinalPath = path.resolve("coverage/coverage-final.json");
  mkdirSync(path.dirname(resultsPath), { recursive: true });
  mkdirSync(path.dirname(coverageSummaryPath), { recursive: true });

  if (impact.unit_mode !== "affected") {
    console.log("WebUI TIA mode is full; running full unit test suite with coverage thresholds");
    const full = spawnSync(
      "bun",
      ["run", "test:coverage", "--reporter=default", "--reporter=json", "--outputFile.json=test-results/unit/results.json"],
      { stdio: "inherit" },
    );
    if (full.error) throw full.error;
    process.exit(full.status ?? 1);
  }

  const unitTests = Array.isArray(impact.unit_tests) ? impact.unit_tests : [];
  const unitTestedProdFiles = selectUnitTestedProductionFiles(impact);
  const summary = {
    mode: "affected",
    reason: impact.reason ?? "affected WebUI unit tests",
    selected_unit_count: unitTests.length,
    total_unit_tests: impact.total_unit_tests ?? unitTests.length,
    unit_tests: unitTests,
    unit_tested_prod_files: unitTestedProdFiles,
  };

  if (unitTests.length === 0) {
    console.log("WebUI TIA (affected): 0 affected unit test files (skipped cleanly)");
    writeFileSync(
      resultsPath,
      `${JSON.stringify({
        numTotalTestSuites: 0,
        numPassedTestSuites: 0,
        numFailedTestSuites: 0,
        numTotalTests: 0,
        numPassedTests: 0,
        numFailedTests: 0,
        success: true,
        testResults: [],
      }, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(coverageSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    const naMarkdown = formatDiffCoverageMarkdown({
      status: "na",
      passed: true,
      reason: "0 affected WebUI unit test files (browser-only or non-unit change); skipped",
      files: [],
      total_executable: 0,
      total_covered: 0,
      coverage_pct: null,
      min_coverage: minCoverage,
      min_lines: minLines,
    });
    writeStepSummary(naMarkdown);
    process.exit(0);
  }

  console.log(
    `WebUI TIA (affected): running ${unitTests.length}/${impact.total_unit_tests} unit test file(s)`
    + (unitTestedProdFiles.length > 0 ? ` with V8 diff coverage for ${unitTestedProdFiles.length} production file(s)` : ""),
  );

  const vitestArgs = buildVitestArgs(unitTests, unitTestedProdFiles);
  const result = spawnSync("bun", vitestArgs, { stdio: "inherit" });
  if (result.error) throw result.error;

  if (!existsSync(coverageSummaryPath)) {
    writeFileSync(coverageSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }

  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }

  if (unitTestedProdFiles.length === 0 || !baseRef) {
    const skipReason = unitTestedProdFiles.length === 0
      ? "no changed unit-tested production WebUI files; skipped"
      : "base git SHA not provided; skipped diff coverage check";
    const naMarkdown = formatDiffCoverageMarkdown({
      status: "na",
      passed: true,
      reason: skipReason,
      files: [],
      total_executable: 0,
      total_covered: 0,
      coverage_pct: null,
      min_coverage: minCoverage,
      min_lines: minLines,
    });
    process.stdout.write(naMarkdown);
    writeStepSummary(naMarkdown);
    process.exit(0);
  }

  if (!existsSync(coverageFinalPath)) {
    console.error(`Expected V8 coverage output at ${coverageFinalPath} after affected unit test run`);
    process.exit(1);
  }

  const coverageFinal = JSON.parse(readFileSync(coverageFinalPath, "utf8"));
  const diffText = readGitDiffU0(repoRoot, baseRef, headRef);
  const addedLines = parseDiffAddedLines(diffText);
  const evaluation = evaluateWebuiDiffCoverage({
    coverageFinal,
    addedLines,
    targetFiles: unitTestedProdFiles,
    repoRoot,
    minCoverage,
    minLines,
  });

  const markdown = formatDiffCoverageMarkdown(evaluation);
  process.stdout.write(markdown);
  writeStepSummary(markdown);

  if (!evaluation.passed) {
    console.error(`ERROR: WebUI changed-line diff coverage failed: ${evaluation.reason}`);
    process.exit(1);
  }

  process.exit(0);
}

if (import.meta.main) {
  main();
}
