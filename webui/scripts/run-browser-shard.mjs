import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadDurations, partitionFiles } from "./test-shards.mjs";
import {
  browserTests,
  collectFlakyBrowserTests,
  formatFlakyBrowserSummary,
  verifyBrowserShard,
} from "./browser-report.mjs";

const cli = path.resolve("node_modules/@playwright/test/cli.js");

function collectFiles() {
  const env = { ...process.env };
  delete env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  delete env.PLAYWRIGHT_JSON_OUTPUT_DIR;
  const collected = spawnSync("node", [cli, "test", "--list", "--reporter=json"], {
    env,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  if (collected.error) throw collected.error;
  if (collected.status !== 0) {
    process.stderr.write(collected.stderr);
    process.stderr.write(collected.stdout);
    throw new Error("Playwright test discovery failed");
  }
  const report = JSON.parse(collected.stdout);
  const tests = browserTests(report, process.cwd());
  return { rootDir: report.config.rootDir, files: [...new Set(tests.map((test) => test.file))], tests };
}

function selectTargetFiles(discoveredFiles, impactFile) {
  if (!impactFile) return { mode: "full", targetFiles: discoveredFiles };
  const impact = JSON.parse(readFileSync(impactFile, "utf8"));
  if (impact.browser_mode !== "affected") {
    return { mode: "full", targetFiles: discoveredFiles };
  }
  const discoveredSet = new Set(discoveredFiles);
  const requested = Array.isArray(impact.browser_specs) ? impact.browser_specs : [];
  const missing = requested.filter((file) => !discoveredSet.has(file));
  if (missing.length > 0) {
    throw new Error(`Affected browser specs missing from Playwright discovery: ${missing.join(", ")}`);
  }
  return { mode: "affected", targetFiles: requested };
}

const { values } = parseArgs({
  options: {
    shard: { type: "string" },
    list: { type: "boolean", default: false },
    trace: { type: "string", default: "retain-on-failure" },
    "impact-file": { type: "string" },
  },
});
const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(values.shard ?? "");
if (!match) throw new Error("Use --shard=index/count, for example --shard=1/4");
const [, indexText, countText] = match;
const index = Number(indexText);
const count = Number(countText);
if (index > count) throw new Error("Shard index exceeds shard count");

const impactFile = values["impact-file"];
if (impactFile) {
  const precheck = JSON.parse(readFileSync(impactFile, "utf8"));
  if (precheck.browser_mode === "affected" && Array.isArray(precheck.browser_specs) && precheck.browser_specs.length === 0) {
    if (values.list) {
      console.log(JSON.stringify({ shard: index, count, mode: "affected", files: [] }, null, 2));
    } else {
      const reportFile = path.resolve(`test-results/browser/results-${index}-of-${count}.json`);
      mkdirSync(path.dirname(reportFile), { recursive: true });
      writeFileSync(reportFile, `${JSON.stringify({
        config: { rootDir: path.resolve("browser") },
        suites: [],
        stats: { expected: 0, unexpected: 0, skipped: 0, flaky: 0 },
      }, null, 2)}\n`);
      console.log(`Browser shard ${index}/${count} (affected): 0/0 affected files (skipped cleanly)`);
    }
    process.exit(0);
  }
}

const { rootDir, files, tests } = collectFiles();
const { mode, targetFiles } = selectTargetFiles(files, impactFile);
const shards = partitionFiles(targetFiles, count, loadDurations());
const selected = shards[index - 1];
if (!selected.length) {
  if (mode === "full") throw new Error("Browser shard is empty");
  if (values.list) {
    console.log(JSON.stringify({ shard: index, count, mode, files: [] }, null, 2));
  } else {
    const reportFile = path.resolve(`test-results/browser/results-${index}-of-${count}.json`);
    mkdirSync(path.dirname(reportFile), { recursive: true });
    writeFileSync(reportFile, `${JSON.stringify({
      config: { rootDir },
      suites: [],
      stats: { expected: 0, unexpected: 0, skipped: 0, flaky: 0 },
    }, null, 2)}\n`);
    console.log(`Browser shard ${index}/${count} (affected): 0/${targetFiles.length} affected files (skipped cleanly)`);
  }
} else if (values.list) {
  console.log(JSON.stringify({ shard: index, count, mode, files: selected }, null, 2));
} else {
  const directory = mkdtempSync(path.join(tmpdir(), "nanobot-browser-shard-"));
  try {
    const list = path.join(directory, "tests.txt");
    writeFileSync(list, selected.map((file) => path.relative(rootDir, path.resolve(file)).replaceAll("\\", "/")).join("\n"));
    console.log(`Browser shard ${index}/${count} (${mode}): ${selected.length}/${targetFiles.length} files (of ${files.length} total)`);
    const reportFile = path.resolve(`test-results/browser/results-${index}-of-${count}.json`);
    rmSync(reportFile, { force: true });
    const result = spawnSync("node", [
      cli, "test", `--test-list=${list}`, `--trace=${values.trace}`, "--reporter=list,json",
    ], {
      stdio: "inherit",
      env: {
        ...process.env,
        PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile,
      },
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    if (result.status === 0) {
      const report = JSON.parse(readFileSync(reportFile, "utf8"));
      const selectedFiles = new Set(selected);
      verifyBrowserShard(report, tests.filter((test) => selectedFiles.has(test.file)), process.cwd());
      const flaky = collectFlakyBrowserTests(report, process.cwd());
      console.log(`Browser shard ${index}/${count}: ${flaky.length} flaky test(s)`);
      if (flaky.length > 0) {
        const escapeData = (value) => String(value)
          .replaceAll("%", "%25")
          .replaceAll("\r", "%0D")
          .replaceAll("\n", "%0A");
        const escapeProperty = (value) => escapeData(value)
          .replaceAll(":", "%3A")
          .replaceAll(",", "%2C");
        for (const entry of flaky) {
          const firstError = (entry.errors[0] ?? "").split(/\r?\n/, 1)[0] ?? "";
          const detail = firstError ? `: ${firstError}` : "";
          console.log(
            `::warning file=${escapeProperty(`webui/${entry.file}`)}::Flaky browser test (shard ${index}/${count}, ${entry.attempts} attempts): ${escapeData(`${entry.title}${detail}`)}`,
          );
        }
        if (process.env.GITHUB_STEP_SUMMARY) {
          appendFileSync(
            process.env.GITHUB_STEP_SUMMARY,
            `${formatFlakyBrowserSummary(flaky, `shard ${index}/${count}`)}\n`,
            "utf8",
          );
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
}
