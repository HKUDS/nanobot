import path from "node:path";

export function browserTests(report, root) {
  const tests = [];
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      const file = path.relative(root, path.resolve(report.config.rootDir, spec.file)).replaceAll("\\", "/");
      for (const test of spec.tests) {
        tests.push({ file, id: `${spec.id}:${test.projectId}` });
      }
    }
    suite.suites?.forEach(visit);
  }
  report.suites.forEach(visit);
  return tests;
}

export function verifyBrowserShard(report, expected, root) {
  const actual = browserTests(report, root).map((test) => test.id).sort();
  const wanted = expected.map((test) => test.id).sort();
  if (actual.join("\n") !== wanted.join("\n")) {
    throw new Error("Browser shard execution differs from full Playwright discovery");
  }
  console.log(`Verified all ${wanted.length} planned browser tests executed exactly once`);
}

function resultErrorMessages(result) {
  const rawErrors = Array.isArray(result?.errors) && result.errors.length > 0
    ? result.errors
    : result?.error
      ? [result.error]
      : [];
  const messages = [];
  for (const entry of rawErrors) {
    const raw = typeof entry === "string" ? entry : entry?.message ?? entry?.value ?? "";
    const trimmed = String(raw).trim();
    if (trimmed) messages.push(trimmed);
  }
  return messages;
}

export function collectFlakyBrowserTests(report, root) {
  const flaky = [];
  function visit(suite, parents) {
    const suiteTitle = typeof suite?.title === "string" ? suite.title.trim() : "";
    const suiteFile = typeof suite?.file === "string" ? suite.file : "";
    const isFileSuite = suiteTitle === suiteFile || (suiteFile !== "" && suiteTitle === path.basename(suiteFile));
    const nextParents = suiteTitle && !isFileSuite ? [...parents, suiteTitle] : parents;
    for (const spec of suite?.specs ?? []) {
      const file = path.relative(root, path.resolve(report.config.rootDir, spec.file)).replaceAll("\\", "/");
      const specTitle = typeof spec.title === "string" ? spec.title.trim() : "";
      const title = [...nextParents, specTitle].filter(Boolean).join(" > ") || spec.id || file;
      for (const test of spec.tests ?? []) {
        const results = Array.isArray(test.results) ? test.results : [];
        const hasEarlierNonPass = results.length > 1
          && results.slice(0, -1).some((result) => result?.status && result.status !== "passed");
        const isFlaky = test.status === "flaky"
          || (test.status !== "unexpected" && hasEarlierNonPass && results.at(-1)?.status === "passed");
        if (!isFlaky) continue;
        flaky.push({
          file,
          title,
          attempts: Math.max(results.length, 1),
          errors: results.flatMap(resultErrorMessages),
        });
      }
    }
    for (const child of suite?.suites ?? []) visit(child, nextParents);
  }
  for (const suite of report?.suites ?? []) visit(suite, []);
  return flaky;
}

function escapeMarkdownCell(value) {
  return String(value).replace(/\r?\n/g, " ").replaceAll("|", "\\|").trim();
}

export function formatFlakyBrowserSummary(flaky, shardLabel) {
  const lines = [
    `### Flaky browser tests (${shardLabel})`,
    "",
    "| File | Test | Attempts | First error |",
    "| --- | --- | ---: | --- |",
  ];
  for (const entry of flaky) {
    const firstLine = (entry.errors[0] ?? "").split(/\r?\n/, 1)[0] ?? "";
    const errorCell = firstLine ? `\`${escapeMarkdownCell(firstLine).replaceAll("`", "'")}\`` : "-";
    lines.push(
      `| \`${escapeMarkdownCell(entry.file)}\` | ${escapeMarkdownCell(entry.title)} | ${entry.attempts} | ${errorCell} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
