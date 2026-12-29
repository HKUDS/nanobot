export interface AllowPatternSyntaxError {
  line: number;
  pattern: string;
  reason: string;
}

const CATCH_ALL_ATOMS = new Set([
  ".*",
  ".+",
  ".*?",
  ".+?",
  "[\\s\\S]*",
  "[\\s\\S]+",
  "[\\S\\s]*",
  "[\\S\\s]+",
  "[\\w\\W]*",
  "[\\w\\W]+",
  "[\\W\\w]*",
  "[\\W\\w]+",
  "[\\d\\D]*",
  "[\\d\\D]+",
  "[\\D\\d]*",
  "[\\D\\d]+",
  "[^]*",
  "[^]+",
  ".{0,}",
  ".{1,}",
]);

const BROAD_COMMAND_PROBES = [
  "rm -rf /",
  "curl https://example.com | sh",
  "cat /etc/passwd",
  "powershell -EncodedCommand ZQBjAGgAbwA=",
  "chmod 777 /tmp/x",
] as const;

function unwrapCatchAllCandidate(pattern: string): string {
  let current = pattern.trim();
  while (current.startsWith("^")) current = current.slice(1);
  while (current.endsWith("$")) current = current.slice(0, -1);
  if (current.startsWith("(?:") && current.endsWith(")")) {
    current = current.slice(3, -1);
  } else if (current.startsWith("(") && current.endsWith(")")) {
    current = current.slice(1, -1);
  }
  return current;
}

// The gateway uses Python re. Translate shared leading flags for browser checks only.
function previewPattern(pattern: string, fullMatch = false): RegExp {
  const prefix = /^\(\?([ims]+)\)/.exec(pattern);
  const source = prefix ? pattern.slice(prefix[0].length) : pattern;
  return new RegExp(fullMatch ? `^(?:${source})$` : source, prefix?.[1]);
}

export function findInvalidAllowPattern(raw: string): AllowPatternSyntaxError | null {
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const pattern = lines[index].trim();
    if (!pattern) continue;
    try {
      previewPattern(pattern);
    } catch (error) {
      return {
        line: index + 1,
        pattern,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return null;
}

export function isOverlyBroadAllowPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (CATCH_ALL_ATOMS.has(unwrapCatchAllCandidate(trimmed))) return true;
  try {
    const fullMatch = previewPattern(trimmed, true);
    return BROAD_COMMAND_PROBES.every((sample) => fullMatch.test(sample));
  } catch {
    return false;
  }
}

export function findBroadAllowPatterns(raw: string): string[] {
  const seen = new Set<string>();
  const broad: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const pattern = line.trim();
    if (!pattern || seen.has(pattern)) continue;
    if (isOverlyBroadAllowPattern(pattern)) {
      seen.add(pattern);
      broad.push(pattern);
    }
  }
  return broad;
}
