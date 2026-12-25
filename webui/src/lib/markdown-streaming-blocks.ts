import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { parseMarkdownIntoBlocks } from "streamdown";
import { unified } from "unified";

import { remarkTexMath } from "@/lib/remark-tex-math";
import { isClosingFence, matchesCachedPrefix } from "@/lib/streaming-reveal";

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

interface Split { blockIndex: number; offset: number }
interface Blocks { blocks: string[]; safeSplits: Split[] }
interface CacheEntry extends Blocks { source: string }

const STREAMING_CACHE_LIMIT = 8;
const streamingCache: CacheEntry[] = [];
const FOOTNOTE_RE = /\[\^[\w-]{1,200}\]/;
const DISPLAY_MATH_RE = /\$\$|\\\[/;
const ATX_HEADING_RE = /^[ \t]{0,3}#{1,6}(?:[ \t]+[^\n]*)?$/;
const THEMATIC_BREAK_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_OPEN_HEAD_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)\n/;
const INDENTED_START_RE = /^(?: {4,}|\t)/;
const NON_PLAIN_BLOCK_START_RE = /^[ \t]{0,3}(?:[-*+][ \t]|\d{1,9}[.)][ \t]|>|<|`|~|\||\[[^\]]+\]:)/;
const NESTED_STRUCTURAL_LINE_RE = /\n[ \t]{0,3}(?:<|`{3,}|~{3,}|\||>|[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}(?:[ \t]|$)|(?:=|-){2,}[ \t]*$)/m;
const TRAILING_BLANK_LINE_RE = /\n(?:[ \t]*\n)+$/;
const BLANK_SPACE_TOKEN_RE = /^\n(?:[ \t]*\n)+[ \t]*$/;
const SAFE_CLOSED_NODE_TYPES = new Set(["paragraph", "heading", "code", "math", "thematicBreak", "table"]);

function isClosedNonMathContent(raw: string): boolean {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 10) end--;
  if (!end) return false;
  const content = raw.slice(0, end);
  if (ATX_HEADING_RE.test(content) || THEMATIC_BREAK_RE.test(content)) return true;
  const fence = FENCE_OPEN_HEAD_RE.exec(content);
  if (fence) {
    if (fence[1][0] === "`" && fence[2].includes("`")) return false;
    const lastLine = content.lastIndexOf("\n") + 1;
    return lastLine >= fence[0].length && isClosingFence(content, lastLine, end, fence[1]);
  }
  return content[0] !== "\n" && !INDENTED_START_RE.test(content)
    && !NON_PLAIN_BLOCK_START_RE.test(content) && !NESTED_STRUCTURAL_LINE_RE.test(content);
}

function parseFull(source: string): Blocks & { exactJoin: boolean } {
  const blocks = parseMarkdownIntoBlocks(source);
  const safeSplits: Split[] = [];
  if (blocks.length < 2) return { blocks, safeSplits, exactJoin: blocks.join("") === source };
  let offset = 0;
  if (!DISPLAY_MATH_RE.test(source)) {
    // A blank separator may be attached to the block or emitted as a separate token.
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!source.startsWith(block, offset)) return { blocks, safeSplits, exactJoin: false };
      offset += block.length;
      let blockIndex = i + 1;
      let split = offset;
      if (!TRAILING_BLANK_LINE_RE.test(block)) {
        const space = blocks[blockIndex];
        if (!space || !BLANK_SPACE_TOKEN_RE.test(space) || !source.startsWith(space, offset)) continue;
        split += space.length;
        blockIndex++;
      }
      if (blockIndex < blocks.length && /\S/.test(blocks[blockIndex]) && isClosedNonMathContent(block)) {
        safeSplits.push({ blockIndex, offset: split });
      }
    }
    return { blocks, safeSplits, exactJoin: offset === source.length };
  }

  // Only trust offsets in the original source coordinate space.
  if (blocks.join("") !== source) return { blocks: [source], safeSplits, exactJoin: false };
  const ranges: Array<{ start: number; end: number }> = [];
  const closedEnds = new Set<number>();
  for (const node of boundaryParser.parse(source).children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return { blocks: [source], safeSplits, exactJoin: false };
    if (containsMath(node)) ranges.push({ start, end });
    if (SAFE_CLOSED_NODE_TYPES.has(node.type)) closedEnds.add(end);
  }
  if (!ranges.length) return { blocks, safeSplits, exactJoin: true };

  const merged: string[] = [];
  let pending = "";
  let rangeIndex = 0;
  for (let i = 0; i < blocks.length; i++) {
    pending += blocks[i];
    offset += blocks[i].length;
    while (rangeIndex < ranges.length && offset >= ranges[rangeIndex].end) rangeIndex++;
    if (ranges[rangeIndex]?.start < offset) continue;
    merged.push(pending);
    if (i < blocks.length - 1 && pending.endsWith("\n\n")) {
      let end = offset;
      while (end > 0 && (source[end - 1] === "\n" || source[end - 1] === "\r" || source[end - 1] === " ")) end--;
      if (closedEnds.has(end)) safeSplits.push({ blockIndex: merged.length, offset });
    }
    pending = "";
  }
  if (pending) merged.push(pending);
  return { blocks: merged, safeSplits, exactJoin: true };
}

function remember(entry: CacheEntry) {
  if (streamingCache.length >= STREAMING_CACHE_LIMIT) streamingCache.shift();
  streamingCache.push(entry);
  return entry.blocks;
}

export function parseMathAwareMarkdownBlocks(source: string): string[] {
  if (!source) return [];
  if (FOOTNOTE_RE.test(source)) return parseMarkdownIntoBlocks(source);
  if (source.includes("\r")) return parseFull(source).blocks;

  let best: { entry: CacheEntry; split: Split } | undefined;
  for (let i = streamingCache.length - 1; i >= 0; i--) {
    const entry = streamingCache[i];
    if (entry.source === source) return entry.blocks;
    if (!entry.safeSplits.length || source.length <= entry.safeSplits[0].offset) continue;
    for (let s = entry.safeSplits.length - 1; s >= 0; s--) {
      const split = entry.safeSplits[s];
      if (split.offset >= source.length) continue;
      if (best && split.offset <= best.split.offset) break;
      if (split.blockIndex < entry.blocks.length && matchesCachedPrefix(source, entry.source, split.offset)) {
        best = { entry, split };
        break;
      }
    }
  }

  if (best) {
    const { entry, split: { blockIndex, offset } } = best;
    const tail = parseFull(source.slice(offset));
    if (tail.exactJoin || !DISPLAY_MATH_RE.test(source)) {
      const blocks = entry.blocks.slice(0, blockIndex).concat(tail.blocks);
      const safeSplits = entry.safeSplits.filter(s => s.blockIndex <= blockIndex);
      for (const s of tail.safeSplits) safeSplits.push({ blockIndex: blockIndex + s.blockIndex, offset: offset + s.offset });
      streamingCache.splice(streamingCache.indexOf(entry), 1);
      return remember({ source, blocks, safeSplits });
    }
  }
  const { blocks, safeSplits } = parseFull(source);
  return blocks.length < 2 ? blocks : remember({ source, blocks, safeSplits });
}
