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
  /** Verified safe split points (index into blocks, char offset in source) after closed top-level AST nodes. */
  safeSplits: Array<{ blockIndex: number; offset: number }>;
}

const STREAMING_CACHE_LIMIT = 8;
const streamingCache: StreamingBlockCacheEntry[] = [];
const SAFE_CLOSED_NODE_TYPES = new Set([
  "paragraph",
  "heading",
  "code",
  "math",
  "thematicBreak",
  "table",
]);

function startsWithPrefix(source: string, reference: string, length: number): boolean {
  if (source.length < length || reference.length < length) return false;
  // Fast mismatch check at the tail of the prefix (most likely place to differ) and start.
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
} {
  const blocks = parseMarkdownIntoBlocks(source);
  if (blocks.length < 2 || !/\$\$|\\\[/.test(source)) {
    return { blocks, safeSplits: [] };
  }

  // Marked normalizes line endings. Do not compare its offsets against different source bytes.
  if (blocks.join("") !== source) return { blocks: [source], safeSplits: [] };

  const tree = boundaryParser.parse(source);
  const ranges: Array<{ start: number; end: number }> = [];
  const closedEnds = new Set<number>();
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return { blocks: [source], safeSplits: [] };
    if (containsMath(node)) {
      // Protect the enclosing list/quote too: isolated continuation lines lose their container.
      ranges.push({ start, end });
    }
    if (SAFE_CLOSED_NODE_TYPES.has(node.type)) {
      closedEnds.add(end);
    }
  }
  if (ranges.length === 0) return { blocks, safeSplits: [] };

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
      // Check whether the non-whitespace content before trailing newlines ended at a closed safe AST node.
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
  return { blocks: merged, safeSplits };
}

/** Keep formula boundaries intact without replacing Streamdown's ordinary block grouping. */
export function parseMathAwareMarkdownBlocks(source: string): string[] {
  if (!source) return [];

  // Exact hit or streaming prefix hit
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
    if (parsedTail.blocks.join("") === tail) {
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
