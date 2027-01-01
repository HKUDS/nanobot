import {
  Children, isValidElement, useEffect, useMemo, useState,
  type ComponentProps, type ElementType, type ReactNode,
} from "react";
import { MotionGlobalConfig } from "motion/react";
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
import { AnimatedInlineChildren, StreamingBlurContext, useStreamingBlur } from "@/components/StreamingBlurText";
import { WebLink } from "@/components/WebLink";
import { INLINE_REFERENCE_HIGHLIGHT_COLOR, InlineTokenHighlight } from "@/components/InlineTokenHighlight";
import {
  useFilePreviewAvailabilityResolver, type FilePreviewAvailabilityResolver,
} from "@/components/FilePreviewAvailabilityContext";
import { FileReferenceChip, isFilePatternReference, isLikelyFilePath, splitFilePath } from "@/components/FileReferenceChip";
import { useLogoFallback } from "@/hooks/useLogoFallback";
import { inferMediaKind } from "@/lib/media";
import { browserSafeFaviconUrls } from "@/lib/provider-brand";
import { remarkCjkAutolinks } from "@/lib/remark-cjk-autolinks";
import { remarkTexMath } from "@/lib/remark-tex-math";
import { stabilizeStreamingMarkdown } from "@/lib/streaming-reveal";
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
  documentPath?: string;
  passive?: boolean;
}

type MarkdownAstNode = {
  type: string;
  value?: string;
  children?: MarkdownAstNode[];
  data?: { hName?: string };
};

// Keep raw HTML inert. Only these exact, attribute-free tags become HAST elements.
function safeHtml(hName: string, children: MarkdownAstNode[] = []): MarkdownAstNode {
  return { type: `nanobotSafeHtml${hName}`, data: { hName }, children };
}

function inlineTag(node: MarkdownAstNode) {
  if (node.type !== "html") return;
  const match = /^<\s*(\/?)\s*(mark|sub|sup)\s*>$/i.exec(node.value?.trim() ?? "");
  if (match) return match[1] + match[2].toLowerCase();
}

function groupInlineTags(nodes: MarkdownAstNode[]): MarkdownAstNode[] {
  const result: MarkdownAstNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const tag = inlineTag(node);
    if (tag && !tag.startsWith("/")) {
      let end = i + 1;
      while (end < nodes.length && inlineTag(nodes[end]) !== `/${tag}`) end++;
      if (end < nodes.length) {
        result.push(safeHtml(tag, groupInlineTags(nodes.slice(i + 1, end))));
        i = end;
        continue;
      }
    }
    result.push(node.type === "html" && /^<br\s*\/?>$/i.test(node.value ?? "") ? safeHtml("br") : node);
  }
  return result;
}

function detailsNode(summary: string, body: string, blocks: MarkdownAstNode[] = []) {
  const heading = safeHtml("summary", [{ type: "text", value: summary.trim() || "Details" }]);
  // Raw content on the opening node is literal text, unlike subsequent Markdown blocks.
  const paragraphs = body.trim() ? body.trim().split(/\r?\n\s*\r?\n/).map(paragraph => ({
    type: "paragraph",
    children: paragraph.split(/\r?\n/).flatMap((value, i) => {
      const text = { type: "text", value };
      return i ? [safeHtml("br"), text] : [text];
    }),
  })) : [];
  return safeHtml("details", [heading, ...paragraphs, ...blocks]);
}

function normalizeSafeHtml(nodes: MarkdownAstNode[]): MarkdownAstNode[] {
  let hasHtml = false;
  for (const node of nodes) {
    if (node.children) node.children = normalizeSafeHtml(node.children);
    if (node.type === "html") hasHtml = true;
  }
  if (!hasHtml) return nodes;

  // Fold matching details pairs inside-out, leaving unmatched openers as text.
  // Inline tags cannot span a matched details boundary.
  const open: { index: number; summary: string; body: string }[] = [];
  const result: MarkdownAstNode[] = [];
  for (const node of nodes) {
    if (node.type !== "html") {
      result.push(node);
      continue;
    }
    const raw = node.value?.trim() ?? "";
    if (open.length && /^<\s*\/\s*details\s*>$/i.test(raw)) {
      const { index, summary, body } = open.pop()!;
      const children = result.splice(index + 1);
      result[index] = detailsNode(summary, body, groupInlineTags(children));
      continue;
    }
    const start = /^<\s*details\s*>/i.exec(raw);
    if (start) {
      const content = raw.slice(start[0].length);
      const close = /<\s*\/\s*details\s*>$/i.exec(content);
      const inner = close ? content.slice(0, close.index) : content;
      const heading = /^\s*<\s*summary\s*>([\s\S]*?)<\s*\/\s*summary\s*>/i.exec(inner);
      const summary = heading?.[1] ?? "";
      const body = heading ? inner.slice(heading[0].length) : inner;
      if (close) {
        result.push(detailsNode(summary, body));
        continue;
      }
      if (heading || !content) open.push({ index: result.length, summary, body });
    }
    result.push(node);
  }
  return groupInlineTags(result);
}

function remarkSafeHtmlSubset() {
  return (tree: MarkdownAstNode) => {
    if (tree.children) tree.children = normalizeSafeHtml(tree.children);
  };
}

const remarkClosedMermaidFences: Plugin<[], Root> = function () {
  const data = this.data();
  (data.fromMarkdownExtensions ??= []).push({ enter: {
    // CommonMark also emits a code node for an unclosed fence at EOF.
    codeFencedFenceSequence() {
      const code = this.stack.at(-2);
      if (code?.type === "code" && code.lang?.toLowerCase() === "mermaid") {
        (code.data ??= {}).hProperties = { "data-fence-closed": "true" };
      }
    },
  } });
};

type PreviewProperties = {
  "data-link-preview-href": string;
  "data-link-preview-host": string;
  "data-link-preview-title": string;
  "data-link-preview-prefix"?: string;
};

function cleanLinkPreviewText(value: string) {
  return value.replace(/\s+/g, " ").replace(/^[\s"'“”‘’]+|[\s"'“”‘’]+$/g, "").trim();
}

function inlineLinkPreview(item: ListItem): PreviewProperties | undefined {
  if (typeof item.checked === "boolean" || item.children.length !== 1) return;
  const paragraph = item.children[0];
  if (paragraph.type !== "paragraph" || paragraph.children.length !== 3) return;
  const [heading, lineBreak, link] = paragraph.children;
  if (heading.type !== "text" || lineBreak.type !== "break" || link.type !== "link"
    || link.title || link.children.length !== 1 || link.children[0].type !== "text") return;
  let url: URL;
  try {
    url = new URL(link.url);
    if (new URL(link.children[0].value).href !== url.href) return;
  } catch { return; }
  const text = heading.value.trim();
  if (text.length < 4 || !/^https?:$/.test(url.protocol)) return;
  const match = /^(.*?)\s*(?:[—–]| - |:)\s*(.+)$/.exec(text);
  const title = cleanLinkPreviewText(match?.[2] ?? text);
  if (!title || /^https?:\/\//i.test(title)) return;
  return {
    "data-link-preview-href": link.url,
    "data-link-preview-host": url.hostname,
    "data-link-preview-title": title,
    "data-link-preview-prefix": match?.[1] ? cleanLinkPreviewText(match[1]) : undefined,
  };
}

function remarkInlineLinkPreviews() {
  return function visit(node: Nodes) {
    if (node.type === "list" && !node.ordered) {
      for (const item of node.children) {
        const preview = inlineLinkPreview(item);
        if (preview) (item.data ??= {}).hProperties = { ...item.data?.hProperties, ...preview };
      }
    }
    if ("children" in node) node.children.forEach(visit);
  };
}

const basicRemarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  remarkCjkFriendly,
  remarkClosedMermaidFences,
  remarkBreaks,
  [remarkGfm, { singleTilde: false }],
  remarkCjkAutolinks,
];
const remarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...basicRemarkPlugins,
  [remarkMath, { singleDollarTextMath: false }],
  remarkTexMath,
  remarkSafeHtmlSubset,
  remarkInlineLinkPreviews,
];

type MathPlugin = typeof import("@/lib/markdown-math").default;
let loadedMathPlugin: MathPlugin | undefined;
let mathPluginPromise: Promise<MathPlugin> | undefined;

function useMathPlugins(source: string) {
  const [plugin, setPlugin] = useState(() => loadedMathPlugin);
  const needed = /\$|\\[([]/.test(source);
  useEffect(() => {
    if (!needed || plugin) return;
    let cancelled = false;
    mathPluginPromise ??= import("@/lib/markdown-math").then(module => loadedMathPlugin = module.default);
    void mathPluginPromise.then(loaded => {
      if (!cancelled) setPlugin(() => loaded);
    }).catch(() => { mathPluginPromise = undefined; });
    return () => { cancelled = true; };
  }, [needed, plugin]);
  return useMemo<NonNullable<StreamdownProps["rehypePlugins"]>>(
    () => needed && plugin ? [plugin] : [], [needed, plugin],
  );
}

// Remend mistakes comparisons like j<i for incomplete HTML and truncates the rest of the formula.
const REMEND_OPTIONS = { htmlTags: false } as const;
const DIRECT_LINKS = { enabled: false } as const;
const safeMarkdownUrl: NonNullable<StreamdownProps["urlTransform"]> = url => {
  const separator = url.search(/[:/?#]/);
  return url[separator] !== ":" || /^(https?|ircs?|mailto|xmpp)$/i.test(url.slice(0, separator)) ? url : "";
};

function nodeText(value: ReactNode): string {
  return Children.toArray(value).map(child => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    return isValidElement<{ children?: ReactNode }>(child) ? nodeText(child.props.children) : "";
  }).join("");
}

function AvailableFileReferenceChip({ onOpen, ...props }: ComponentProps<typeof FileReferenceChip>) {
  const path = props.previewPath || props.tooltipPath || props.path;
  const resolve = useFilePreviewAvailabilityResolver();
  const [result, setResult] = useState<{ path: string; resolve: FilePreviewAvailabilityResolver }>();
  useEffect(() => {
    if (!resolve || !onOpen) return;
    let cancelled = false;
    const finish = (available: boolean) => {
      if (!cancelled) setResult(available ? { path, resolve } : undefined);
    };
    void resolve(path).then(finish, () => finish(false));
    return () => { cancelled = true; };
  }, [onOpen, path, resolve]);
  const available = !resolve || (result?.resolve === resolve && result.path === path);
  return <FileReferenceChip {...props} onOpen={available ? onOpen : undefined} />;
}

function cleanFileReferenceTarget(value: string): string {
  let target = value.trim();
  try {
    target = decodeURIComponent(/^file:\/\//i.test(target) ? new URL(target).pathname : target);
  } catch { /* Preserve undecodable paths. */ }
  target = target.split(/[?#]/, 1)[0].trim();
  return /^[A-Za-z]:[\\/]/.test(target) ? target : target.replace(/:\d+(?::\d+)?$/, "");
}

function DocumentLink({ href, path, onOpen, children }: {
  href: string; path: string; onOpen?: (path: string) => void; children: ReactNode;
}) {
  if (!href || href.startsWith("#")) return <>{children}</>;
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    return <WebLink href={href} className="text-content-link underline underline-offset-2">{children}</WebLink>;
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith("//")) return <>{children}</>;
  let target = href.split(/[?#]/, 1)[0];
  try { target = decodeURIComponent(target); } catch { return <>{children}</>; }
  if (!target) return <>{children}</>;
  const resolved = /^[\\/]|^[a-z]:[\\/]/i.test(target) ? target : `${splitFilePath(path).directory}${target}`;
  return <FileReferenceChip path={nodeText(children) || target} previewPath={resolved} tooltipPath={resolved} onOpen={onOpen} />;
}

function sessionLink(encoded: string, children: ReactNode) {
  try {
    const key = decodeURIComponent(encoded).trim();
    if (!isSessionKey(key)) return <>{children}</>;
    return (
      <a href={`#/chat/${encodeURIComponent(key)}`}
        className="rounded-sm underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        style={{ textDecorationColor: INLINE_REFERENCE_HIGHLIGHT_COLOR }}>
        <InlineTokenHighlight color={INLINE_REFERENCE_HIGHLIGHT_COLOR}>{children}</InlineTokenHighlight>
      </a>
    );
  } catch { return <>{children}</>; }
}

function InlineLinkPreviewRow({ preview }: { preview: PreviewProperties }) {
  const { t } = useTranslation();
  const host = preview["data-link-preview-host"];
  const candidates = useMemo(() => browserSafeFaviconUrls(host), [host]);
  const { logoUrl, logoLoaded, onLogoLoad, onLogoError } = useLogoFallback(candidates);
  const prefix = preview["data-link-preview-prefix"];
  const title = preview["data-link-preview-title"];
  const label = prefix ? `${prefix} - ${title}` : title;
  return (
    <WebLink href={preview["data-link-preview-href"]} target="_blank" rel="noreferrer noopener"
      aria-label={t("message.openLink", { label })}
      className={cn(
        "not-prose inline-flex max-w-full items-center gap-2 align-baseline",
        "text-content-link no-underline underline-offset-2 hover:underline",
      )}>
      <span aria-hidden className={cn(
        "relative grid h-4 w-4 shrink-0 place-items-center overflow-hidden rounded-mark",
        "border border-border/65 bg-background text-muted-foreground",
      )}>
        {logoUrl ? (
          <img src={logoUrl} alt="" decoding="async" loading="lazy" referrerPolicy="no-referrer" draggable={false}
            className={cn("h-3 w-3 rounded-mark object-contain transition-opacity duration-150", logoLoaded ? "opacity-100" : "opacity-0")}
            onLoad={onLogoLoad} onError={onLogoError} />
        ) : <Globe2 className="h-3 w-3" />}
      </span>
      <span className="min-w-0 [overflow-wrap:anywhere] leading-normal sm:truncate">{label}</span>
    </WebLink>
  );
}

function hasExtension(value: string): boolean {
  const clean = value.split(/[?#]/, 1)[0].trim();
  return clean.lastIndexOf(".") > clean.lastIndexOf("/") + 1;
}

function animatedBlock<Tag extends "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "blockquote" | "td" | "th" | "strong" | "em" | "del">(tag: Tag) {
  const Element = tag as ElementType;
  return function AnimatedBlock({ children, node: _node, ...props }: ComponentProps<Tag> & { node?: unknown }) {
    void _node;
    return <Element {...props}><AnimatedInlineChildren>{children}</AnimatedInlineChildren></Element>;
  };
}

function styledBlock<Tag extends "mark" | "sup" | "sub" | "details" | "summary">(tag: Tag, className: string) {
  const Element = tag as ElementType;
  return function StyledBlock({ children }: ComponentProps<Tag> & { node?: unknown }) {
    return <Element className={className}>{children}</Element>;
  };
}

// Keep element types independent of the stream phase, translation and file-preview handlers.
const staticComponents: Components = {
  h1: animatedBlock("h1"), h2: animatedBlock("h2"), h3: animatedBlock("h3"),
  h4: animatedBlock("h4"), h5: animatedBlock("h5"), h6: animatedBlock("h6"),
  blockquote: animatedBlock("blockquote"), td: animatedBlock("td"), th: animatedBlock("th"),
  strong: animatedBlock("strong"), em: animatedBlock("em"), del: animatedBlock("del"),
  mark: styledBlock("mark", "rounded-compact bg-yellow-200/75 px-1 py-0.5 text-inherit dark:bg-yellow-300/25"),
  sub: styledBlock("sub", "text-[0.72em] leading-none"),
  sup: styledBlock("sup", "text-[0.72em] leading-none"),
  details: styledBlock("details", "my-3 rounded-xl border border-border/65 bg-muted/25 px-4 py-3 open:pb-4"),
  summary: styledBlock("summary", "cursor-pointer select-none text-foreground/88 marker:text-muted-foreground"),
  pre({ children }) {
    const kids = Children.toArray(children);
    const child = kids[0];
    if (kids.length === 1 && isValidElement<{ children?: ReactNode; className?: unknown; "data-fence-closed"?: string }>(child)
      && "children" in child.props) {
      const { className } = child.props;
      const language = typeof className === "string" ? /language-([^\s]+)/.exec(className)?.[1] : undefined;
      return <MarkdownCodeBlock code={nodeText(child.props.children).replace(/\n$/, "")} language={language}
        closed={child.props["data-fence-closed"] === "true"} />;
    }
    return (
      <div className="my-3">
        <pre className={cn(
          "m-0 overflow-x-auto rounded-lg border border-border/60 bg-muted/35",
          "p-3 font-mono text-code text-foreground/90 whitespace-pre [overflow-wrap:normal]",
        )}>{children}</pre>
        <Scrollbar horizontal />
      </div>
    );
  },
  p({ children, node: _node, ...props }) {
    void _node;
    const list = Children.toArray(children).filter(child => child !== "");
    if (list.length === 1 && isValidElement<{ node?: { tagName?: string } }>(list[0]) && list[0].props.node?.tagName === "img") {
      return <>{children}</>;
    }
    return <p {...props}><AnimatedInlineChildren>{children}</AnimatedInlineChildren></p>;
  },
  span({ children, className, node: _node, ...props }) {
    void _node;
    return className?.split(" ").includes("katex-display")
      ? <DisplayMath>{children}</DisplayMath> : <span className={className} {...props}>{children}</span>;
  },
};

// Untrusted documents must not activate link previews, attachments, file actions or diagrams.
const passiveComponents: Components = {
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
  code: "code",
  pre: ({ children }) => <pre className="not-prose whitespace-pre-wrap rounded-lg bg-muted/50 p-3 text-[0.93em]">{children}</pre>,
};

const tableClass = cn(
  "w-full table-auto border-collapse text-reading-small",
  "[&_thead]:bg-muted/45 [&_thead]:text-muted-foreground",
  "[&_th]:border-b [&_th]:border-border/65 [&_th]:px-3 [&_th]:py-2 max-sm:[&_th]:min-w-[6.75rem] max-sm:[&_th]:px-2.5 max-sm:[&_th]:py-1.5",
  "[&_th]:text-start [&_th]:font-medium [&_th]:whitespace-normal [&_th]:[overflow-wrap:normal]",
  "[&_td]:border-b [&_td]:border-border/55 [&_td]:px-3 [&_td]:py-2 max-sm:[&_td]:min-w-[6.75rem] max-sm:[&_td]:px-2.5 max-sm:[&_td]:py-1.5",
  "[&_td]:whitespace-normal [&_td]:[overflow-wrap:normal]",
  "[&_th:not(:last-child)]:border-e [&_th:not(:last-child)]:border-border/45",
  "[&_td:not(:last-child)]:border-e [&_td:not(:last-child)]:border-border/45",
  "[&_tbody_tr:last-child_td]:border-b-0",
);

function useMarkdownComponents(documentPath: string | undefined, onOpen: MarkdownTextRendererProps["onOpenFilePreview"]) {
  const { t } = useTranslation();
  return useMemo<Components>(() => ({
    ...staticComponents,
    code({ className, children, node: _node, ...props }) {
      void _node;
      const raw = String(children).replace(/\n$/, "");
      if (!documentPath && isLikelyFilePath(raw)) {
        return <AvailableFileReferenceChip path={raw} display="inline-code" onOpen={onOpen} />;
      }
      const multiline = raw.includes("\n");
      const style = cn(
        multiline ? "block min-w-0 max-w-full overflow-x-auto whitespace-pre bg-transparent p-0 font-mono text-code text-inherit"
          : "markdown-inline-code rounded bg-muted px-1 py-0.5 font-mono",
        !multiline && raw.length > 120 && "markdown-wide-inline-code inline whitespace-break-spaces [overflow-wrap:anywhere]",
        className,
      );
      return <code className={style} {...props}>{children}</code>;
    },
    a({ href, children, node: _node, ...props }) {
      void _node;
      if (!href || href === "streamdown:incomplete-link") return <>{children}</>;
      if (documentPath) return <DocumentLink href={href} path={documentPath} onOpen={onOpen}>{children}</DocumentLink>;
      const session = /^#(?:session|\/chat)\//.exec(href);
      if (session) return sessionLink(href.slice(session[0].length), children);
      if (!/^https?:\/\//i.test(href) && !href.startsWith("#")) {
        const path = cleanFileReferenceTarget(href);
        if (isFilePatternReference(path)) return <>{children}</>;
        const filename = !/^[a-z][a-z0-9+.-]*:/i.test(path) && /^[^?#\\/]+\.[a-z0-9][a-z0-9_-]{0,12}$/i.test(path);
        if (filename || isLikelyFilePath(path)) {
          return <AvailableFileReferenceChip path={nodeText(children).trim() || path} tooltipPath={path} previewPath={path} onOpen={onOpen} />;
        }
      }
      return <WebLink href={href} className="text-content-link underline underline-offset-2 hover:text-content-link-hover" {...props}>{children}</WebLink>;
    },
    img({ src, alt }) {
      if (typeof src !== "string" || !src) return null;
      const name = typeof alt === "string" ? alt : "";
      if (documentPath) return <DocumentLink href={src} path={documentPath} onOpen={onOpen}>{name || src}</DocumentLink>;
      const inferred = inferMediaKind({ url: src, name });
      const kind = inferred === "file" && !hasExtension(name) && !hasExtension(src) ? "image" : inferred;
      return <AttachmentTile attachment={{ kind, url: src, name }} inline />;
    },
    table({ node: _node, ...props }) {
      void _node;
      return (
        <div className="not-prose mb-5 mt-3 w-full max-w-full">
          <div data-testid="markdown-data-table" data-table-kind="data" role="region" tabIndex={0}
            aria-label={t("message.dataTable", { defaultValue: "Data table" })}
            className={cn(
              "overflow-x-auto rounded-lg border border-border/65 bg-muted/20",
              "overscroll-x-contain outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}>
            <table className={tableClass} {...props} />
          </div>
          <Scrollbar horizontal />
        </div>
      );
    },
    li({ children, className, node }) {
      const preview = node?.properties as PreviewProperties | undefined;
      if (!documentPath && preview?.["data-link-preview-href"]) {
        return <li className={cn("list-none ps-0", className)}><InlineLinkPreviewRow preview={preview} /></li>;
      }
      const style = className?.includes("task-list-item") ? "flex min-w-0 items-start gap-2 [&>p]:m-0" : "[&>p]:inline";
      return <li className={cn(className, style)}><AnimatedInlineChildren>{children}</AnimatedInlineChildren></li>;
    },
    input({ type, checked }) {
      if (type !== "checkbox") return null;
      const label = checked ? t("thread.subagents.states.done", { defaultValue: "Completed" })
        : t("thread.subagents.states.incomplete", { defaultValue: "Incomplete" });
      return (
        <span role="img" aria-label={label} data-testid="markdown-task-checkbox" data-task-checked={checked ? "true" : "false"}
          className={cn(
            "mt-[0.35em] inline-grid h-[1em] w-[1em] shrink-0 place-items-center rounded-full",
            "border border-dashed border-muted-foreground/55 bg-background text-background",
            checked && "border-solid border-emerald-500 bg-emerald-500 text-white",
          )}>
          {checked ? <Check className="h-[0.75em] w-[0.75em]" aria-hidden /> : null}
        </span>
      );
    },
  }), [documentPath, onOpen, t]);
}

export default function MarkdownTextRenderer({
  children, className, highlightCode = true, streaming = false, preserveStreamingLayout = false,
  streamingBlur = false, onOpenFilePreview, documentPath, passive = false,
}: MarkdownTextRendererProps) {
  const blurConfigured = streamingBlur && !MotionGlobalConfig.skipAnimations;
  const blur = useStreamingBlur(children, streaming, blurConfigured);
  const rehypePlugins = useMathPlugins(passive ? "" : children);
  const components = useMarkdownComponents(documentPath, onOpenFilePreview);
  const code = useMemo(
    () => ({ streaming, highlight: highlightCode, blurStreaming: streaming && blurConfigured }),
    [streaming, highlightCode, blurConfigured],
  );
  const preparedSource = streaming
    ? remend(blurConfigured ? stabilizeStreamingMarkdown(children, true) : children, REMEND_OPTIONS)
    : children;

  return (
    <StreamingBlurContext.Provider value={blur}>
      <MarkdownCodeContext.Provider value={code}>
        <Streamdown
          key={rehypePlugins.length ? "math" : "text"}
          mode={streaming || preserveStreamingLayout ? "streaming" : "static"}
          parseIncompleteMarkdown={false}
          parseMarkdownIntoBlocksFn={parseMathAwareMarkdownBlocks}
          isAnimating={false}
          animated={false}
          linkSafety={DIRECT_LINKS}
          urlTransform={safeMarkdownUrl}
          remarkPlugins={passive ? basicRemarkPlugins : remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={passive ? { ...components, ...passiveComponents } : components}
          className={cn(
            "markdown-content prose max-w-none dark:prose-invert",
            (streaming || blur.active) && "markdown-streaming",
            blur.active && "markdown-blur-in",
            "prose-blockquote:my-3 prose-blockquote:border-s-2 prose-blockquote:font-normal",
            "prose-blockquote:not-italic prose-blockquote:text-foreground/80",
            "prose-a:text-content-link prose-a:underline-offset-2 hover:prose-a:text-content-link-hover",
            "prose-hr:my-6",
            "prose-pre:my-0 prose-pre:bg-transparent prose-pre:p-0",
            "prose-code:before:content-none prose-code:after:content-none prose-code:font-normal",
            className,
          )}
        >
          {preparedSource}
        </Streamdown>
      </MarkdownCodeContext.Provider>
    </StreamingBlurContext.Provider>
  );
}
