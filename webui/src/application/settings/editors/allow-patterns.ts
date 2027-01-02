// Recognize common catch-alls without running user-supplied Python regexes on the UI thread.
// Syntax validation belongs to the gateway, including for patterns we don't recognize here.
const anyCharacter = /\[(?:\\s\\S|\\S\\s|\\w\\W|\\W\\w|\\d\\D|\\D\\d)\]/g;
const catchAll = /^(?:\\S[+*])?\.(?:[+*]|\{[01],\})[?+]?$/;

function unanchor(source: string) {
  return source.replace(/^(?:\^|\\A)/, "").replace(/(?:\$|\\Z)$/, "");
}

function looksBroad(pattern: string): boolean {
  const source = unanchor(pattern.replace(/^\(\?[aimsux]+\)/, "").replace(anyCharacter, "."));
  const group = /^\((?:\?[aimsux]*:|\?P<\w+>)?([^()]+)\)$/.exec(source);
  const body = group?.[1] ?? source;
  // Don't mistake alternatives inside a scoped group or character class for whole commands.
  if (body.includes("(") || body.includes("[")) return false;
  return body.split(/(?<!\\)\|/).some(branch => catchAll.test(unanchor(branch)));
}

export function findBroadAllowPatterns(raw: string): string[] {
  const patterns = raw.split("\n").map(line => line.trim()).filter(Boolean);
  return [...new Set(patterns)].filter(looksBroad);
}
