import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { parseMarkdownIntoBlocks } from "streamdown";
import { unified } from "unified";

import { remarkTexMath } from "@/lib/remark-tex-math";

const boundaryParser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkTexMath, { allowUnclosedFlow: true })
  .freeze();

function containsMath(node: Nodes): boolean {
  return node.type === "math" || node.type === "inlineMath"
    || ("children" in node && node.children.some(containsMath));
}

interface StreamingBlockCacheEntry {
  source: string;
  blocks: string[];
  safeSplits: Array<{ blockIndex: number; offset: number }>;
}

const STREAMING_CACHE_LIMIT = 8;
const streamingCache: StreamingBlockCacheEntry[] = [];
const FOOTNOTE_RE = /\[\^[\w-]{1,200}\]/;
const ATX_HEADING_RE = /^[ \t]{0,3}#{1,6}(?:[ \t]+[^\n]*)?$/;
const THEMATIC_BREAK_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_OPEN_HEAD_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)\n/;
const INDENTED_START_RE = /^(?: {4,}|\t)/;
const NON_PLAIN_BLOCK_START_RE = /^[ \t]{0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>|<|`|~|\||\[[^\]]+\]:)/;
const NESTED_STRUCTURAL_LINE_RE = /\n[ \t]{0,3}(?:<|`{3,}|~{3,}|\||>|[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:=|-){2,}[ \t]*$)/m;
const TRAILING_BLANK_LINE_RE = /\n(?:[ \t]*\n)+$/;
const BLANK_SPACE_TOKEN_RE = /^\n(?:[ \t]*\n)+[ \t]*$/;
const SAFE_CLOSED_NODE_TYPES = new Set([
  "paragraph",
  "heading",
  "code",
  "math",
  "thematicBreak",
  "table",
]);

function isClosingFenceSlice(
  text: string,
  start: number,
  end: number,
  char: string,
  minLen: number,
): boolean {
  let pos = start;
  let indent = 0;
  while (pos < end && indent < 3 && (text.charCodeAt(pos) === 32 || text.charCodeAt(pos) === 9)) {
    pos += 1;
    indent += 1;
  }
  const fenceChar = char.charCodeAt(0);
  let count = 0;
  while (pos < end && text.charCodeAt(pos) === fenceChar) {
    pos += 1;
    count += 1;
  }
  if (count < minLen) return false;
  while (pos < end) {
    const code = text.charCodeAt(pos);
    if (code !== 32 && code !== 9) return false;
    pos += 1;
  }
  return true;
}

function isClosedNonMathContent(raw: string): boolean {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 10) end -= 1;
  if (end === 0) return false;
  const content = end === raw.length ? raw : raw.slice(0, end);
  if (ATX_HEADING_RE.test(content) || THEMATIC_BREAK_RE.test(content)) return true;

  const fence = FENCE_OPEN_HEAD_RE.exec(content);
  if (fence) {
    if (fence[1][0] === "`" && fence[2].includes("`")) return false;
    const lastLineStart = content.lastIndexOf("\n") + 1;
    if (lastLineStart < fence[0].length) return false;
    return isClosingFenceSlice(content, lastLineStart, content.length, fence[1][0], fence[1].length);
  }

  if (content.charCodeAt(0) === 10 || INDENTED_START_RE.test(content)) return false;
  if (NON_PLAIN_BLOCK_START_RE.test(content)) return false;
  return !NESTED_STRUCTURAL_LINE_RE.test(content);
}

function startsWithPrefix(source: string, reference: string, length: number): boolean {
  if (source.length < length || reference.length < length) return false;
  if (source.charCodeAt(length - 1) !== reference.charCodeAt(length - 1)) return false;
  if (source.charCodeAt(0) !== reference.charCodeAt(0)) return false;
  return source.startsWith(reference.slice(0, length));
}

function recordCache(entry: StreamingBlockCacheEntry): void {
  if (streamingCache.length >= STREAMING_CACHE_LIMIT) {
    streamingCache.shift();
  }
  streamingCache.push(entry);
}

function parseFull(source: string): {
  blocks: string[];
  safeSplits: Array<{ blockIndex: number; offset: number }>;
  exactJoin: boolean;
} {
  const blocks = parseMarkdownIntoBlocks(source);
  if (blocks.length < 2) {
    return { blocks, safeSplits: [], exactJoin: blocks.join("") === source };
  }

  if (!/\$\$|\\\[/.test(source)) {
    const safeSplits: Array<{ blockIndex: number; offset: number }> = [];
    let offset = 0;
    let exact = true;
    for (let b = 0; b < blocks.length; b += 1) {
      const block = blocks[b];
      if (exact && !source.startsWith(block, offset)) exact = false;
      offset += block.length;
      if (!exact) continue;
      if (TRAILING_BLANK_LINE_RE.test(block)) {
        if (b + 1 < blocks.length && /\S/.test(blocks[b + 1]) && isClosedNonMathContent(block)) {
          safeSplits.push({ blockIndex: b + 1, offset });
        }
      } else if (
        b + 2 < blocks.length
        && BLANK_SPACE_TOKEN_RE.test(blocks[b + 1])
        && /\S/.test(blocks[b + 2])
        && source.startsWith(blocks[b + 1], offset)
        && isClosedNonMathContent(block)
      ) {
        safeSplits.push({ blockIndex: b + 2, offset: offset + blocks[b + 1].length });
      }
    }
    return { blocks, safeSplits, exactJoin: exact && offset === source.length };
  }

  if (blocks.join("") !== source) return { blocks: [source], safeSplits: [], exactJoin: false };

  const tree = boundaryParser.parse(source);
  const ranges: Array<{ start: number; end: number }> = [];
  const closedEnds = new Set<number>();
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return { blocks: [source], safeSplits: [], exactJoin: false };
    if (containsMath(node)) {
      ranges.push({ start, end });
    }
    if (SAFE_CLOSED_NODE_TYPES.has(node.type)) {
      closedEnds.add(end);
    }
  }
  if (ranges.length === 0) return { blocks, safeSplits: [], exactJoin: true };

  const merged: string[] = [];
  const safeSplits: Array<{ blockIndex: number; offset: number }> = [];
  let pending = "";
  let offset = 0;
  let rangeIndex = 0;
  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b];
    pending += block;
    offset += block.length;
    while (rangeIndex < ranges.length && offset >= ranges[rangeIndex].end) rangeIndex++;
    const range = ranges[rangeIndex];
    if (range && range.start < offset && offset < range.end) continue;
    merged.push(pending);
    if (b < blocks.length - 1 && pending.endsWith("\n\n")) {
      let contentEnd = offset;
      while (contentEnd > 0 && (source.charCodeAt(contentEnd - 1) === 10 || source.charCodeAt(contentEnd - 1) === 13 || source.charCodeAt(contentEnd - 1) === 32)) {
        contentEnd -= 1;
      }
      if (closedEnds.has(contentEnd)) {
        safeSplits.push({ blockIndex: merged.length, offset });
      }
    }
    pending = "";
  }
  if (pending) merged.push(pending);
  return { blocks: merged, safeSplits, exactJoin: true };
}

export function parseMathAwareMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  if (FOOTNOTE_RE.test(source)) return parseMarkdownIntoBlocks(source);

  let bestEntry: StreamingBlockCacheEntry | null = null;
  let bestSplit: { blockIndex: number; offset: number } | null = null;
  const hasCR = source.includes("\r");

  for (let i = streamingCache.length - 1; i >= 0; i -= 1) {
    const entry = streamingCache[i];
    if (entry.source === source) return entry.blocks;
    if (hasCR || !entry.safeSplits.length || source.length <= entry.safeSplits[0].offset) continue;
    for (let s = entry.safeSplits.length - 1; s >= 0; s -= 1) {
      const split = entry.safeSplits[s];
      if (split.offset >= source.length) continue;
      if (bestSplit && split.offset <= bestSplit.offset) break;
      if (
        entry.blocks.length - split.blockIndex >= 1
        && startsWithPrefix(source, entry.source, split.offset)
      ) {
        bestEntry = entry;
        bestSplit = split;
        break;
      }
    }
  }

  if (bestEntry && bestSplit) {
    const tail = source.slice(bestSplit.offset);
    const parsedTail = parseFull(tail);
    if (!/\$\$|\\\[/.test(source) || parsedTail.exactJoin) {
      const prefixBlocks = bestEntry.blocks.slice(0, bestSplit.blockIndex);
      const combinedBlocks = prefixBlocks.concat(parsedTail.blocks);
      const prefixSplits = bestEntry.safeSplits.filter((s) => s.blockIndex <= bestSplit!.blockIndex);
      const tailSplits = parsedTail.safeSplits.map((s) => ({
        blockIndex: bestSplit!.blockIndex + s.blockIndex,
        offset: bestSplit!.offset + s.offset,
      }));
      const combinedSplits = prefixSplits.concat(tailSplits);
      const idx = streamingCache.indexOf(bestEntry);
      if (idx >= 0) streamingCache.splice(idx, 1);
      recordCache({ source, blocks: combinedBlocks, safeSplits: combinedSplits });
      return combinedBlocks;
    }
  }

  const parsed = parseFull(source);
  if (!hasCR && parsed.blocks.length >= 2) {
    recordCache({ source, blocks: parsed.blocks, safeSplits: parsed.safeSplits });
  }
  return parsed.blocks;
}
