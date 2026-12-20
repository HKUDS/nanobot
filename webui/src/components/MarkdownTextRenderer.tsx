import {
  Children,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ElementType,
  type ReactNode,
} from "react";
import { MotionGlobalConfig, useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { Check, Globe2 } from "@/icons";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { Streamdown, type Components, type StreamdownProps } from "streamdown";
import remend from "remend";
import type { ListItem, Nodes, Root } from "mdast";
import type { Plugin } from "unified";

import { parseMathAwareMarkdownBlocks } from "@/lib/markdown-streaming-blocks";
import { isSessionKey } from "@/lib/session-identity";

import { DisplayMath } from "@/components/DisplayMath";
import { AttachmentTile } from "@/components/AttachmentTile";
import { MarkdownCodeBlock } from "@/components/markdown-diagrams/MarkdownCodeBlock";
import { MarkdownCodeContext } from "@/components/markdown-diagrams/context";
import {
  AnimatedInlineChildren,
  StreamingBlurContext,
  type StreamingBlurContextValue,
} from "@/components/StreamingBlurText";
import { WebLink } from "@/components/WebLink";
import {
  INLINE_REFERENCE_HIGHLIGHT_COLOR,
  InlineTokenHighlight,
} from "@/components/InlineTokenHighlight";
import {
  useFilePreviewAvailabilityResolver,
  type FilePreviewAvailabilityResolver,
} from "@/components/FilePreviewAvailabilityContext";
import {
  FileReferenceChip,
  isFilePatternReference,
  isLikelyFilePath,
  splitFilePath,
} from "@/components/FileReferenceChip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { inferMediaKind } from "@/lib/media";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { remarkCjkAutolinks } from "@/lib/remark-cjk-autolinks";
import { remarkTexMath } from "@/lib/remark-tex-math";
import {
  stabilizeStreamingMarkdown,
  STREAM_REVEAL_DEFAULTS,
} from "@/lib/streaming-reveal";
import { cn } from "@/lib/utils";
import { Scrollbar } from "@/components/ui/scrollbar";

import "streamdown/styles.css";

interface MarkdownTextRendererProps {
  children: string;
  className?: string;
  highlightCode?: boolean;
  streaming?: boolean;
  preserveStreamingLayout?: boolean;
  streamingBlur?: boolean;
  onOpenFilePreview?: (path: string) => void;
  /** Read-only documents must not load embedded resources or use chat routing. */
  documentPath?: string;
}

type MarkdownAstNode = {
  type: string;
  value?: string;
  children?: MarkdownAstNode[];
  data?: {
    hName?: string;
  };
};

type InlineLinkPreview = {
  href: string;
  host: string;
  prefix?: string;
  title: string;
};

type InlineLinkPreviewProperties = {
  "data-link-preview-href": string;
  "data-link-preview-host": string;
  "data-link-preview-title": string;
  "data-link-preview-prefix"?: string;
};

type AvailabilityResult = {
  available: boolean;
  path: string;
  resolve: FilePreviewAvailabilityResolver;
};

function AvailableFileReferenceChip({
  onOpen,
  ...props
}: ComponentProps<typeof FileReferenceChip>) {
  const path = props.previewPath || props.tooltipPath || props.path;
  const resolve = useFilePreviewAvailabilityResolver();
  const [result, setResult] = useState<AvailabilityResult | null>(null);

  useEffect(() => {
    if (!resolve || !onOpen) return;
    let cancelled = false;
    resolve(path)
      .then((available) => {
        if (!cancelled) setResult({ available, path, resolve });
      })
      .catch(() => {
        if (!cancelled) setResult({ available: false, path, resolve });
      });
    return () => {
      cancelled = true;
    };
  }, [onOpen, path, resolve]);

  const resolvedAvailable = !resolve || (
    result?.resolve === resolve
    && result.path === path
    && result.available
  );
  return (
    <FileReferenceChip
      {...props}
      onOpen={onOpen && resolvedAvailable ? onOpen : undefined}
    />
  );
}

const SAFE_INLINE_HTML_TAGS = new Set(["mark", "sub", "sup"]);

function extensionOf(value: string): string {
  const clean = value.split(/[?#]/, 1)[0]?.trim() ?? "";
  const slash = clean.lastIndexOf("/");
  const name = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function markdownAttachmentKind(source: string, label: string): "image" | "video" | "file" {
  const inferredKind = inferMediaKind({ url: source, name: label });
  if (inferredKind !== "file") return inferredKind;
  return extensionOf(label) || extensionOf(source) ? "file" : "image";
}

function safeHtmlNode(tagName: string, children: MarkdownAstNode[]): MarkdownAstNode {
  return {
    type: `nanobotSafeHtml${tagName}`,
    data: { hName: tagName },
    children,
  };
}

function safeText(value: string): MarkdownAstNode {
  return { type: "text", value };
}

function htmlTag(node: MarkdownAstNode): { tag: string; closing: boolean } | null {
  if (node.type !== "html" || typeof node.value !== "string") return null;
  const match = /^<\s*(\/?)\s*(mark|sub|sup)\s*>$/i.exec(node.value.trim());
  if (!match) return null;
  return { tag: match[2].toLowerCase(), closing: match[1] === "/" };
}

function normalizeSafeInlineHtml(children: MarkdownAstNode[]): MarkdownAstNode[] {
  const next: MarkdownAstNode[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index];
    if (node.children) {
      node.children = normalizeSafeInlineHtml(node.children);
    }

    if (node.type === "html" && /^<br\s*\/?>$/i.test(node.value ?? "")) {
      next.push(safeHtmlNode("br", []));
      continue;
    }

    const tag = htmlTag(node);
    if (!tag || tag.closing || !SAFE_INLINE_HTML_TAGS.has(tag.tag)) {
      next.push(node);
      continue;
    }

    let closeIndex = -1;
    for (let cursor = index + 1; cursor < children.length; cursor += 1) {
      const closeTag = htmlTag(children[cursor]);
      if (closeTag?.closing && closeTag.tag === tag.tag) {
        closeIndex = cursor;
        break;
      }
    }

    if (closeIndex === -1) {
      next.push(node);
      continue;
    }

    next.push(
      safeHtmlNode(
        tag.tag,
        normalizeSafeInlineHtml(children.slice(index + 1, closeIndex)),
      ),
    );
    index = closeIndex;
  }
  return next;
}

function safeDetailsNode(summary: string, body: MarkdownAstNode[]): MarkdownAstNode {
  return {
    type: "nanobotSafeHtmlDetails",
    data: { hName: "details" },
    children: [
      {
        type: "nanobotSafeHtmlSummary",
        data: { hName: "summary" },
        children: [safeText(summary)],
      },
      ...body,
    ],
  };
}

function detailsParagraphNodes(rawBody: string): MarkdownAstNode[] {
  const trimmed = rawBody.trim();
  if (!trimmed) return [];
  return trimmed.split(/\r?\n\s*\r?\n/).map((paragraph) => {
    const lines = paragraph.split(/\r?\n/);
    const inlineChildren: MarkdownAstNode[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      if (index > 0) inlineChildren.push(safeHtmlNode("br", []));
      inlineChildren.push(safeText(lines[index]));
    }
    return { type: "paragraph", children: inlineChildren };
  });
}

function parseSingleNodeDetails(node: MarkdownAstNode): { summary: string; body: string } | null {
  if (node.type !== "html" || typeof node.value !== "string") return null;
  const value = node.value.trim();
  const withSummary = /^<\s*details\s*>\s*<\s*summary\s*>([\s\S]*?)<\s*\/\s*summary\s*>([\s\S]*?)<\s*\/\s*details\s*>$/i.exec(value);
  if (withSummary) {
    return { summary: withSummary[1].trim() || "Details", body: withSummary[2] };
  }
  const withoutSummary = /^<\s*details\s*>([\s\S]*?)<\s*\/\s*details\s*>$/i.exec(value);
  if (withoutSummary) {
    return { summary: "Details", body: withoutSummary[1] };
  }
  return null;
}

function detailsOpen(node: MarkdownAstNode): { summary: string; leadingBody?: string } | null {
  if (node.type !== "html" || typeof node.value !== "string") return null;
  const value = node.value.trim();
  const match = /^<\s*details\s*>\s*<\s*summary\s*>([\s\S]*?)<\s*\/\s*summary\s*>([\s\S]*)$/i.exec(value);
  if (match) {
    const leadingBody = match[2].trim();
    return { summary: match[1].trim() || "Details", ...(leadingBody ? { leadingBody } : {}) };
  }
  if (/^<\s*details\s*>$/i.test(value)) return { summary: "Details" };
  return null;
}

function isDetailsClose(node: MarkdownAstNode): boolean {
  return node.type === "html"
    && typeof node.value === "string"
    && /^<\s*\/\s*details\s*>$/i.test(node.value.trim());
}

function normalizeSafeDetails(children: MarkdownAstNode[]): MarkdownAstNode[] {
  const next: MarkdownAstNode[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index];
    const single = parseSingleNodeDetails(node);
    if (single) {
      next.push(safeDetailsNode(single.summary, detailsParagraphNodes(single.body)));
      continue;
    }

    const open = detailsOpen(node);
    if (!open) {
      if (node.children) {
        node.children = normalizeSafeDetails(node.children);
      }
      next.push(node);
      continue;
    }

    let depth = 1;
    let closeIndex = -1;
    for (let candidateIndex = index + 1; candidateIndex < children.length; candidateIndex += 1) {
      const candidate = children[candidateIndex];
      if (!parseSingleNodeDetails(candidate) && detailsOpen(candidate)) {
        depth += 1;
      } else if (isDetailsClose(candidate)) {
        depth -= 1;
        if (depth === 0) {
          closeIndex = candidateIndex;
          break;
        }
      }
    }
    if (closeIndex === -1) {
      next.push(node);
      continue;
    }

    const leading = open.leadingBody ? detailsParagraphNodes(open.leadingBody) : [];
    const body = normalizeSafeInlineHtml(
      normalizeSafeDetails(children.slice(index + 1, closeIndex)),
    );
    next.push(safeDetailsNode(open.summary, [...leading, ...body]));
    index = closeIndex;
  }
  return next;
}

function remarkSafeHtmlSubset() {
  return (tree: MarkdownAstNode) => {
    if (tree.children) {
      tree.children = normalizeSafeInlineHtml(normalizeSafeDetails(tree.children));
    }
  };
}

// CommonMark also emits a code node at EOF without a closing fence. Mark only
// a real closing delimiter, while its code body is still on the compiler stack.
const remarkClosedMermaidFences: Plugin<[], Root> = function () {
  const data = this.data();
  (data.fromMarkdownExtensions ??= []).push({ enter: {
    codeFencedFenceSequence() {
      const code = this.stack.at(-2);
      if (code?.type === "code" && code.lang?.toLowerCase() === "mermaid") {
        (code.data ??= {}).hProperties = { "data-fence-closed": "true" };
      }
    },
  } });
};

const remarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  remarkCjkFriendly,
  remarkClosedMermaidFences,
  remarkBreaks,
  [remarkGfm, { singleTilde: false }],
  remarkCjkAutolinks,
  [remarkMath, { singleDollarTextMath: false }],
  remarkTexMath,
  remarkSafeHtmlSubset,
  remarkInlineLinkPreviews,
];
type MathPlugin = typeof import("@/lib/markdown-math").default;
let loadedMathPlugin: MathPlugin | undefined;
let mathPluginPromise: Promise<MathPlugin> | undefined;

function loadMathPlugin(): Promise<MathPlugin> {
  return mathPluginPromise ??= import("@/lib/markdown-math").then((module) => {
    loadedMathPlugin = module.default;
    return module.default;
  }).catch((error) => {
    mathPluginPromise = undefined;
    throw error;
  });
}

// Remend mistakes math comparisons like `j<i` for incomplete HTML and truncates
// the remaining text. HTML is handled by remarkSafeHtmlSubset, not raw rendering.
const REMEND_OPTIONS = { htmlTags: false } as const;
const DIRECT_LINKS = { enabled: false } as const;
const SAFE_MARKDOWN_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;

/** Preserve react-markdown's URL policy when rendering through Streamdown. */
const safeMarkdownUrl: NonNullable<StreamdownProps["urlTransform"]> = (url) => {
  const colon = url.indexOf(":");
  const questionMark = url.indexOf("?");
  const hash = url.indexOf("#");
  const slash = url.indexOf("/");
  const relative = colon === -1
    || (slash !== -1 && colon > slash)
    || (questionMark !== -1 && colon > questionMark)
    || (hash !== -1 && colon > hash);
  return relative || SAFE_MARKDOWN_PROTOCOL.test(url.slice(0, colon)) ? url : "";
};

function nodeText(value: ReactNode): string {
  return Children.toArray(value)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (!isValidElement<{ children?: ReactNode }>(child)) return "";
      return nodeText(child.props.children);
    })
    .join("");
}

function cleanFileReferenceTarget(value: string): string {
  let target = value.trim();
  if (!target) return "";
  try {
    if (/^file:\/\//i.test(target)) {
      target = decodeURIComponent(new URL(target).pathname);
    } else {
      target = decodeURIComponent(target);
    }
  } catch {
    // Keep the raw value when URL/path decoding is not possible.
  }
  target = target.split("?", 1)[0]?.split("#", 1)[0]?.trim() ?? "";
  if (!/^[A-Za-z]:[\\/]/.test(target)) {
    target = target.replace(/:\d+(?::\d+)?$/, "");
  }
  return target;
}

function isPreviewableFileTarget(value: string): boolean {
  if (isFilePatternReference(value)) return false;
  if (isLikelyFilePath(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  if (/[\\/]/.test(value)) return false;
  return /^[^?#]+\.[a-z0-9][a-z0-9_-]{0,12}$/i.test(value);
}

function isNonNavigableFilePatternLink(href: string | undefined): boolean {
  if (!href || /^https?:\/\//i.test(href) || href.startsWith("#")) return false;
  const target = cleanFileReferenceTarget(href);
  return Boolean(target && isFilePatternReference(target));
}

function fileReferenceFromLink(href: string | undefined): string | null {
  if (!href || /^https?:\/\//i.test(href) || href.startsWith("#")) return null;
  const target = cleanFileReferenceTarget(href);
  return isPreviewableFileTarget(target) ? target : null;
}

function DocumentLink({ href, path, onOpen, children }: {
  href: string;
  path: string;
  onOpen?: (path: string) => void;
  children: ReactNode;
}) {
  // Fragment-only links must not replace the application's hash route.
  if (!href || href.startsWith("#")) return <>{children}</>;
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    return <WebLink href={href} className="text-content-link underline underline-offset-2">{children}</WebLink>;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//")) return <>{children}</>;
  let target = href.split(/[?#]/, 1)[0];
  try { target = decodeURIComponent(target); } catch { return <>{children}</>; }
  if (!target) return <>{children}</>;
  // Resolve against the document, not the WebUI origin or the project root.
  // The gateway still resolves and authorizes the resulting path.
  const resolved = /^[\\/]|^[a-z]:[\\/]/i.test(target)
    ? target : `${splitFilePath(path).directory}${target}`;
  return <FileReferenceChip path={nodeText(children) || target} previewPath={resolved}
    tooltipPath={resolved} onOpen={onOpen} />;
}

function sessionReferenceHref(href: string): string | null {
  const prefix = href.startsWith("#session/")
    ? "#session/"
    : href.startsWith("#/chat/")
      ? "#/chat/"
      : null;
  if (!prefix) return null;
  try {
    const sessionKey = decodeURIComponent(href.slice(prefix.length)).trim();
    if (!isSessionKey(sessionKey)) return null;
    return `#/chat/${encodeURIComponent(sessionKey)}`;
  } catch {
    return null;
  }
}

function cleanLinkPreviewText(value: string): string {
  return value
    .replace(/\s+/g, " ")
    .replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "")
    .trim();
}

function inlineLinkPreviewFromListItem(item: ListItem): InlineLinkPreview | null {
  if (typeof item.checked === "boolean" || item.children.length !== 1) return null;
  const paragraph = item.children[0];
  if (paragraph.type !== "paragraph" || paragraph.children.length !== 3) return null;
  const [heading, lineBreak, link] = paragraph.children;
  if (heading.type !== "text" || lineBreak.type !== "break" || link.type !== "link"
    || link.title || link.children.length !== 1 || link.children[0].type !== "text") return null;

  let url: URL;
  try {
    url = new URL(link.url);
    if (new URL(link.children[0].value).href !== url.href) return null;
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const headingText = heading.value.trim();
  if (headingText.length < 4) return null;
  const sourceMatch = /^(.*?)\s*(?:[—–]| - |:)\s*(.+)$/.exec(headingText);
  const prefix = sourceMatch?.[1] ? cleanLinkPreviewText(sourceMatch[1]) : undefined;
  const title = cleanLinkPreviewText(sourceMatch?.[2] ?? headingText);
  if (!title || /^https?:\/\//i.test(title)) return null;

  return { href: link.url, host: url.hostname, prefix, title };
}

function remarkInlineLinkPreviews() {
  return (tree: Root) => {
    function visit(node: Nodes) {
      // Only the syntax tree knows both the whole item and its list's numbering.
      // Never infer a preview by flattening rendered descendants.
      if (node.type === "list" && !node.ordered) {
        for (const item of node.children) {
          const link = inlineLinkPreviewFromListItem(item);
          if (!link) continue;
          const properties: InlineLinkPreviewProperties = {
            "data-link-preview-href": link.href,
            "data-link-preview-host": link.host,
            "data-link-preview-title": link.title,
            "data-link-preview-prefix": link.prefix,
          };
          item.data = {
            ...item.data,
            hProperties: { ...item.data?.hProperties, ...properties },
          };
        }
      }
      if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
  };
}

function InlineLinkPreviewRow({ link }: { link: InlineLinkPreview }) {
  const { t } = useTranslation();
  const { favicon, faviconLoaded, onFaviconError, onFaviconLoad } = useFaviconFallback(link.host);
  const label = link.prefix
    ? `${link.prefix} - ${link.title}`
    : link.title;

  return (
    <WebLink
      href={link.href}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={t("message.openLink", { label })}
      className={cn(
        "not-prose inline-flex max-w-full items-center gap-2 align-baseline",
        "text-content-link no-underline underline-offset-2 hover:underline",
      )}
    >
      <span
        className={cn(
          "relative grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
          "border border-border/65 bg-background text-muted-foreground",
        )}
        aria-hidden
      >
        {favicon ? (
          <img
            src={favicon}
            alt=""
            className={cn(
              "h-3 w-3 rounded-mark object-contain transition-opacity duration-150",
              faviconLoaded ? "opacity-100" : "opacity-0",
            )}
            decoding="async"
            loading="lazy"
            referrerPolicy="no-referrer"
            draggable={false}
            onLoad={onFaviconLoad}
            onError={onFaviconError}
          />
        ) : (
          <Globe2 className="h-3 w-3" />
        )}
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere] leading-normal sm:truncate">
        {label}
      </span>
    </WebLink>
  );
}

function useFaviconFallback(host: string) {
  const faviconCandidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const { logoUrl, logoLoaded, onLogoError, onLogoLoad } = useLogoFallback(faviconCandidates);

  return {
    favicon: logoUrl ?? null,
    faviconLoaded: logoLoaded,
    onFaviconError: onLogoError,
    onFaviconLoad: onLogoLoad,
  };
}

function codeFenceFromPreChild(value: ReactNode): { code: string; language?: string; closed: boolean } | null {
  if (!isValidElement(value)) return null;
  const props = value.props as { className?: unknown; children?: ReactNode; "data-fence-closed"?: string };
  if (!("children" in props)) return null;
  const className = typeof props.className === "string" ? props.className : "";
  const language = /language-([^\s]+)/.exec(className)?.[1];
  return {
    closed: props["data-fence-closed"] === "true",
    code: nodeText(props.children).replace(/\n$/, ""),
    language,
  };
}

function animatedBlock<Tag extends "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "td" | "th" | "strong" | "em" | "del">(
  TagName: Tag,
) {
  return function AnimatedBlock({
    children: markdownChildren,
    node: _node,
    ...props
  }: ComponentProps<Tag> & { node?: unknown }) {
    void _node;
    const Element = TagName as ElementType;
    return (
      <Element {...props}>
        <AnimatedInlineChildren>{markdownChildren}</AnimatedInlineChildren>
      </Element>
    );
  };
}

export default function MarkdownTextRenderer({
  children,
  className,
  highlightCode = true,
  streaming = false,
  preserveStreamingLayout = false,
  streamingBlur = false,
  onOpenFilePreview,
  documentPath,
}: MarkdownTextRendererProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion() === true;
  const skipAnimations = Boolean(MotionGlobalConfig.skipAnimations);
  const blurConfigured = streamingBlur && !skipAnimations;
  const [blurSettling, setBlurSettling] = useState(false);
  if (streaming && blurConfigured && !blurSettling) {
    setBlurSettling(true);
  }
  const blurActive = blurConfigured && (streaming || blurSettling);
  const preSettledPassRef = useRef(
    !streaming || children.length > STREAM_REVEAL_DEFAULTS.initialBlurMaxChars,
  );

  useEffect(() => {
    preSettledPassRef.current = false;
  });

  useEffect(() => {
    if (!blurConfigured || streaming || !blurSettling) return;
    const waitMs = (reducedMotion
      ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
      : STREAM_REVEAL_DEFAULTS.blurInDurationMs) + 40;
    const timer = window.setTimeout(() => setBlurSettling(false), waitMs);
    return () => window.clearTimeout(timer);
  }, [blurConfigured, blurSettling, children, reducedMotion, streaming]);

  const blurContextValue = useMemo<StreamingBlurContextValue>(
    () => ({
      active: blurActive,
      reducedMotion,
      preSettledPassRef,
    }),
    [blurActive, reducedMotion],
  );

  const [mathPlugin, setMathPlugin] = useState(() => loadedMathPlugin);
  const needsMath = /\$|\\[([]/.test(children);
  useEffect(() => {
    if (!needsMath || mathPlugin) return;
    let cancelled = false;
    void loadMathPlugin().then((plugin) => {
      if (!cancelled) setMathPlugin(() => plugin);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [needsMath, mathPlugin]);
  const rehypePlugins = useMemo<NonNullable<StreamdownProps["rehypePlugins"]>>(
    () => needsMath && mathPlugin ? [mathPlugin] : [],
    [needsMath, mathPlugin],
  );
  const components = useMemo<Components>(
    () => ({
      code({ className: cls, children: kids, node: _node, ...props }) {
        void _node;
        const raw = String(kids).replace(/\n$/, "");
        if (!documentPath && isLikelyFilePath(raw)) {
          return (
            <AvailableFileReferenceChip
              path={raw}
              display="inline-code"
              onOpen={onOpenFilePreview}
            />
          );
        }
        const multiline = raw.includes("\n");
        if (multiline) {
          return (
            <code
              className={cn(
                "block min-w-0 max-w-full overflow-x-auto whitespace-pre bg-transparent p-0 font-mono text-code",
                "text-inherit",
                cls,
              )}
              {...props}
            >
              {kids}
            </code>
          );
        }
        return (
          <code
            className={cn(
              "markdown-inline-code rounded bg-muted px-1 py-0.5 font-mono",
              raw.length > 120 && "markdown-wide-inline-code inline whitespace-break-spaces [overflow-wrap:anywhere]",
              cls,
            )}
            {...props}
          >
            {kids}
          </code>
        );
      },
      pre({ children: markdownChildren }) {
        const kids = Children.toArray(markdownChildren);
        const lone = kids.length === 1 ? kids[0] : null;
        const fence = codeFenceFromPreChild(lone);
        if (fence) {
          return (
            <MarkdownCodeBlock {...fence} />
          );
        }
        return (
          <div className="my-3">
            <pre
              className={cn(
                "m-0 overflow-x-auto rounded-lg border border-border/60 bg-muted/35",
                "p-3 font-mono text-code text-foreground/90",
                "whitespace-pre [overflow-wrap:normal]",
              )}
            >
              {markdownChildren}
            </pre>
            <Scrollbar horizontal />
          </div>
        );
      },
      a({ href, children: markdownChildren, node: _node, ...props }) {
        void _node;
        if (!href) {
          return <>{markdownChildren}</>;
        }
        if (href === "streamdown:incomplete-link") {
          return <>{markdownChildren}</>;
        }
        if (documentPath) {
          return <DocumentLink href={href} path={documentPath} onOpen={onOpenFilePreview}>{markdownChildren}</DocumentLink>;
        }
        const sessionHref = sessionReferenceHref(href);
        if (sessionHref) {
          return (
            <a
              href={sessionHref}
              className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              style={{ textDecorationColor: INLINE_REFERENCE_HIGHLIGHT_COLOR }}
            >
              <InlineTokenHighlight color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>
                {markdownChildren}
              </InlineTokenHighlight>
            </a>
          );
        }
        if (href.startsWith("#/chat/") || href.startsWith("#session/")) {
          return <>{markdownChildren}</>;
        }
        const filePath = fileReferenceFromLink(href);
        if (filePath) {
          const label = nodeText(markdownChildren).trim();
          return (
            <AvailableFileReferenceChip
              path={label || filePath}
              tooltipPath={filePath}
              previewPath={filePath}
              onOpen={onOpenFilePreview}
            />
          );
        }
        if (isNonNavigableFilePatternLink(href)) {
          return <>{markdownChildren}</>;
        }
        return (
          <WebLink
            href={href}
            className="text-content-link underline underline-offset-2 hover:text-content-link-hover"
            {...props}
          >
            {markdownChildren}
          </WebLink>
        );
      },
      p({ children: markdownChildren, node: _node, ...props }) {
        void _node;
        const list = Children.toArray(markdownChildren).filter((child) => child !== "");
        if (list.length === 1 && isValidElement<{ node?: { tagName?: string } }>(list[0]) && list[0].props.node?.tagName === "img") {
          return <>{markdownChildren}</>;
        }
        return <p {...props}><AnimatedInlineChildren>{markdownChildren}</AnimatedInlineChildren></p>;
      },
      h1: animatedBlock("h1"),
      h2: animatedBlock("h2"),
      h3: animatedBlock("h3"),
      h4: animatedBlock("h4"),
      h5: animatedBlock("h5"),
      h6: animatedBlock("h6"),
      blockquote: animatedBlock("blockquote"),
      td: animatedBlock("td"),
      th: animatedBlock("th"),
      span({ children: spanChildren, className: spanClassName, node: _node, ...props }) {
        void _node;
        if (spanClassName?.split(" ").includes("katex-display")) {
          return <DisplayMath>{spanChildren}</DisplayMath>;
        }
        return <span className={spanClassName} {...props}>{spanChildren}</span>;
      },
      // Streamdown decorates emphasis with spans by default. Preserve native
      // semantics for accessibility and predictable typography.
      strong: animatedBlock("strong"),
      em: animatedBlock("em"),
      del: animatedBlock("del"),
      table({ children: tableChildren, node: _node, ...props }) {
        void _node;
        const surface = (
          <div
            data-testid="markdown-data-table"
            data-table-kind="data"
            role="region"
            tabIndex={0}
            aria-label={t("message.dataTable", { defaultValue: "Data table" })}
            className={cn(
              "overflow-x-auto rounded-lg",
              "border border-border/65 bg-muted/20",
              "overscroll-x-contain outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <table
              className={cn(
                "w-full table-auto border-collapse text-reading-small",
                "[&_thead]:bg-muted/45 [&_thead]:text-muted-foreground",
                "[&_th]:border-b [&_th]:border-border/65 [&_th]:px-3 [&_th]:py-2 max-sm:[&_th]:min-w-[6.75rem] max-sm:[&_th]:px-2.5 max-sm:[&_th]:py-1.5",
                "[&_th]:text-left [&_th]:font-medium [&_th]:whitespace-normal",
                "[&_th]:[overflow-wrap:normal]",
                "[&_td]:border-b [&_td]:border-border/55 [&_td]:px-3 [&_td]:py-2 max-sm:[&_td]:min-w-[6.75rem] max-sm:[&_td]:px-2.5 max-sm:[&_td]:py-1.5",
                "[&_td]:whitespace-normal [&_td]:[overflow-wrap:normal]",
                "[&_th:not(:last-child)]:border-r [&_th:not(:last-child)]:border-border/45",
                "[&_td:not(:last-child)]:border-r [&_td:not(:last-child)]:border-border/45",
                "[&_tbody_tr:last-child_td]:border-b-0",
              )}
              {...props}
            >
              {tableChildren}
            </table>
          </div>
        );
        return (
          <div className="not-prose mb-5 mt-3 w-full max-w-full">
            {surface}
            <Scrollbar horizontal />
          </div>
        );
      },
      li({ children: markdownChildren, className: itemClassName, node }) {
        const preview = node?.properties as InlineLinkPreviewProperties | undefined;
        if (!documentPath && preview?.["data-link-preview-href"]) {
          return (
            <li className={cn("list-none pl-0", itemClassName)}>
              <InlineLinkPreviewRow link={{
                href: preview["data-link-preview-href"],
                host: preview["data-link-preview-host"],
                title: preview["data-link-preview-title"],
                prefix: preview["data-link-preview-prefix"],
              }} />
            </li>
          );
        }
        const taskItem = itemClassName?.includes("task-list-item");
        return (
          <li
            className={cn(
              itemClassName,
              taskItem
                ? "flex min-w-0 items-start gap-2 [&>p]:m-0"
                : "[&>p]:inline",
            )}
          >
            <AnimatedInlineChildren>{markdownChildren}</AnimatedInlineChildren>
          </li>
        );
      },
      input({ type, checked }) {
        if (type !== "checkbox") return null;
        const label = checked
          ? t("thread.subagents.states.done", { defaultValue: "Completed" })
          : t("thread.subagents.states.incomplete", { defaultValue: "Incomplete" });
        return (
          <span
            role="img"
            aria-label={label}
            data-testid="markdown-task-checkbox"
            data-task-checked={checked ? "true" : "false"}
            className={cn(
              "mt-[0.35em] inline-grid h-[1em] w-[1em] shrink-0 place-items-center rounded-full",
              "border border-dashed border-muted-foreground/55 bg-background text-background",
              checked && "border-solid border-emerald-500 bg-emerald-500 text-white",
            )}
          >
            {checked ? <Check className="h-[0.75em] w-[0.75em]" aria-hidden /> : null}
          </span>
        );
      },
      mark({ children: markdownChildren }) {
        return (
          <mark className="rounded-compact bg-yellow-200/75 px-1 py-0.5 text-inherit dark:bg-yellow-300/25">
            {markdownChildren}
          </mark>
        );
      },
      sub({ children: markdownChildren }) {
        return <sub className="text-[0.72em] leading-none">{markdownChildren}</sub>;
      },
      sup({ children: markdownChildren }) {
        return <sup className="text-[0.72em] leading-none">{markdownChildren}</sup>;
      },
      details({ children: markdownChildren }) {
        return (
          <details className="my-3 rounded-xl border border-border/65 bg-muted/25 px-4 py-3 open:pb-4">
            {markdownChildren}
          </details>
        );
      },
      summary({ children: markdownChildren }) {
        return (
          <summary className="cursor-pointer select-none text-foreground/88 marker:text-muted-foreground">
            {markdownChildren}
          </summary>
        );
      },
      img({ src, alt, node: _node, className: imgClassName, ...props }) {
        void _node;
        void imgClassName;
        void props;
        const source = typeof src === "string" ? src : "";
        if (!source) return null;
        const label = typeof alt === "string" ? alt : "";
        if (documentPath) {
          return <DocumentLink href={source} path={documentPath} onOpen={onOpenFilePreview}>{label || source}</DocumentLink>;
        }
        const kind = markdownAttachmentKind(source, label);
        return (
          <AttachmentTile
            attachment={{
              kind,
              url: source,
              name: label,
            }}
            inline
          />
        );
      },
    }),
    [onOpenFilePreview, documentPath, t],
  );

  const codeContextValue = useMemo(
    () => ({ streaming, highlight: highlightCode, blurStreaming: streaming && blurConfigured }),
    [streaming, highlightCode, blurConfigured],
  );

  const preparedSource = streaming
    ? remend(
        blurConfigured ? stabilizeStreamingMarkdown(children, true) : children,
        REMEND_OPTIONS,
      )
    : children;

  return (
    <StreamingBlurContext.Provider value={blurContextValue}>
    <MarkdownCodeContext.Provider value={codeContextValue}>
    <Streamdown
      key={needsMath && mathPlugin ? "math" : "text"}
      mode={streaming || preserveStreamingLayout ? "streaming" : "static"}
      parseIncompleteMarkdown={false}
      parseMarkdownIntoBlocksFn={parseMathAwareMarkdownBlocks}
      isAnimating={false}
      animated={false}
      linkSafety={DIRECT_LINKS}
      urlTransform={safeMarkdownUrl}
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={components}
      className={cn(
        "markdown-content prose max-w-none dark:prose-invert",
        (streaming || blurActive) && "markdown-streaming",
        blurActive && "markdown-blur-in",
        "prose-blockquote:my-3 prose-blockquote:border-l-2 prose-blockquote:font-normal",
        "prose-blockquote:not-italic prose-blockquote:text-foreground/80",
        "prose-a:text-content-link prose-a:underline-offset-2 hover:prose-a:text-content-link-hover",
        "prose-hr:my-6",
        "prose-pre:my-0 prose-pre:bg-transparent prose-pre:p-0",
        "prose-code:before:content-none prose-code:after:content-none prose-code:font-normal",
        className,
      )}
    >
      {/* Repair follows generation, independently of the preserved layout mode. */}
      {preparedSource}
    </Streamdown>
    </MarkdownCodeContext.Provider>
    </StreamingBlurContext.Provider>
  );
}
