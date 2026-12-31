import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type SyntheticEvent } from "react";
import { File, FileArchive, FileAudio, FileChartColumn, FileCode2, FileImage, FileJson2, FileSpreadsheet, FileText, FileVideo2, type IconComponent } from "@/icons";
import { useTranslation } from "react-i18next";
import { FileActions, useFilePreviewLoader } from "@/components/FileActions";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { inferMediaKind } from "@/lib/media";
import { cn } from "@/lib/utils";

const family = (icon: IconComponent, ...extensions: string[]) => ({ icon, extensions });
const families = {
  default: family(File),
  archive: family(FileArchive, "zip", "7z", "rar", "tar", "gz", "bz2", "xz", "tgz"),
  audio: family(FileAudio, "mp3", "wav", "ogg", "m4a", "flac", "aac"),
  css: family(FileCode2, "css", "scss", "sass"),
  document: family(FileText, "pdf", "doc", "docx", "odt", "rtf"),
  html: family(FileCode2, "html", "htm"),
  image: family(FileImage, "avif"),
  javascript: family(FileCode2, "js", "mjs", "cjs"),
  json: family(FileJson2, "json", "jsonl"),
  markdown: family(FileText, "md", "mdx"),
  notebook: family(FileCode2, "ipynb"),
  presentation: family(FileChartColumn, "ppt", "pptx", "odp"),
  python: family(FileCode2, "py", "pyi"),
  react: family(FileCode2, "jsx", "tsx"),
  spreadsheet: family(FileSpreadsheet, "xls", "xlsx", "csv", "tsv", "ods"),
  text: family(FileText, "txt", "log"),
  typescript: family(FileCode2, "ts", "mts", "cts"),
  video: family(FileVideo2),
};
type FileReferenceKind = keyof typeof families;
const byExtension = new Map<string, FileReferenceKind>();
for (const kind of Object.keys(families) as FileReferenceKind[]) {
  for (const extension of families[kind].extensions) byExtension.set(extension, kind);
}

export function fileKindForPath(path: string): FileReferenceKind {
  const media = inferMediaKind({ url: path });
  if (media !== "file") return media;
  const ext = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase();
  return (ext && byExtension.get(ext)) || "default";
}

export function FileReferenceIcon({ kind, className }: { kind: FileReferenceKind; className?: string }) {
  const Icon = families[kind].icon;
  return <Icon aria-hidden className={cn("h-[1em] w-[1em] shrink-0", className)} />;
}

const standaloneName = /^(dockerfile|makefile|readme|package-lock\.json)$/i;

export function isLikelyFilePath(value: string): boolean {
  const raw = value.trim();
  if (raw.includes("\n") || /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || isFilePatternReference(raw)) return false;
  if (!/[\\/]/.test(raw)) return standaloneName.test(raw);
  const name = raw.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return standaloneName.test(name) || /\.[a-z0-9][a-z0-9_-]{0,12}$/i.test(name);
}

export function isFilePatternReference(value: string): boolean {
  return /[*?[\]{}]/.test(value);
}

export function splitFilePath(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const start = normalized.lastIndexOf("/") + 1;
  return { directory: normalized.slice(0, start), name: normalized.slice(start) || normalized };
}

interface FileReferenceChipProps {
  path: string;
  tooltipPath?: string;
  display?: "name" | "path" | "inline-code";
  showIcon?: boolean;
  truncateFromStart?: boolean;
  active?: boolean;
  className?: string;
  textClassName?: string;
  previewPath?: string;
  onOpen?: (path: string) => void;
  testId?: string;
}

export function FileReferenceChip({
  path, tooltipPath, display = "name", showIcon = true, truncateFromStart, active,
  className, textClassName, previewPath, onOpen, testId = "inline-file-path",
}: FileReferenceChipProps) {
  const { t } = useTranslation();
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const { directory, name } = splitFilePath(path);
  const inlineCode = display === "inline-code";
  const displayText = inlineCode ? path : display === "path" ? path.replace(/\\/g, "/") : name;
  const fullPath = tooltipPath || path;
  const targetPath = previewPath || fullPath;
  const kind = fileKindForPath(targetPath);
  const imageQuickLook = kind === "image" && Boolean(onOpen);
  const open = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    setTooltipOpen(false);
    onOpen?.(targetPath);
  };
  const Text = inlineCode ? "code" : truncateFromStart ? StartTruncatedText : "span";
  const layout = cn(truncateFromStart && "min-w-0", inlineCode && "inline");
  return <FileActions path={targetPath} className={layout}>
    <TooltipProvider>
      <Tooltip open={tooltipOpen} onOpenChange={setTooltipOpen}>
        <TooltipTrigger asChild>
          <span onContextMenuCapture={() => setTooltipOpen(false)}
            className={cn("not-prose inline-flex max-w-full align-baseline leading-[inherit]", layout, className)}>
            <span data-testid={testId} aria-label={fullPath} role={onOpen && "button"} tabIndex={onOpen && 0}
              onClick={onOpen && open} onKeyDown={onOpen && (event => {
                if (event.key === "Enter" || event.key === " ") open(event);
              })}
              className={cn("inline-flex max-w-full items-baseline gap-[0.28em] font-medium leading-[inherit] transition-colors duration-150", layout,
                onOpen ? "text-content-link hover:text-content-link-hover cursor-pointer rounded-compact focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--content-link)]" : "text-muted-foreground")}>
              {showIcon && <FileReferenceIcon kind={kind} className={cn("translate-y-[0.12em]", inlineCode && "mr-[0.28em] inline-block")} />}
              <Text data-sheen-text={active ? displayText : undefined} className={cn(
                "min-w-0 max-w-full select-text",
                !inlineCode && !truncateFromStart && "[overflow-wrap:anywhere] sm:truncate",
                inlineCode && "markdown-inline-code whitespace-break-spaces font-mono text-inherit [overflow-wrap:anywhere]",
                active && !truncateFromStart && "streaming-text-sheen file-reference-sheen", textClassName,
              )}>
                {display === "path" && directory ? <>
                  <span className="text-muted-foreground">{directory}</span>
                  <span className="font-semibold">{name}</span>
                </> : displayText}
              </Text>
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" align={truncateFromStart ? "start" : "center"} sideOffset={8} collisionPadding={12}
          aria-label={truncateFromStart ? fullPath : imageQuickLook ? t("filePreview.aria") : undefined}
          className={cn("rounded-control text-popover-foreground",
            imageQuickLook && truncateFromStart && "space-y-2",
            imageQuickLook && !truncateFromStart ? "max-w-[calc(100vw-2rem)]" : "max-w-[min(38rem,calc(100vw-2rem))]",
            imageQuickLook ? "w-max p-2" : "px-2.5 py-1.5 font-mono text-[11px] leading-snug",
            !imageQuickLook && (truncateFromStart ? "text-left [overflow-wrap:anywhere]" : "break-all"))}>
          {truncateFromStart ? <span className="block max-w-full select-text whitespace-pre-wrap text-left font-mono text-[11px] leading-snug [overflow-wrap:anywhere]">
            {fullPath.split(/([\\/])/).map((part, index) => <span key={index}>{part}{index % 2 === 1 && <wbr />}</span>)}
          </span> : !imageQuickLook && fullPath}
          {imageQuickLook && tooltipOpen && <FileImageQuickLook key={targetPath} path={targetPath} />}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  </FileActions>;
}

function StartTruncatedText({ children, className, ...props }: HTMLAttributes<HTMLSpanElement> & { "data-sheen-text"?: string }) {
  const container = useRef<HTMLSpanElement>(null);
  const content = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    let availableWidth = 0;
    let contentWidth = 0;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.borderBoxSize[0].inlineSize;
        if (entry.target === container.current) availableWidth = width;
        else contentWidth = width;
      }
      setClipped(contentWidth > availableWidth);
    });
    observer.observe(container.current!, { box: "border-box" });
    observer.observe(content.current!, { box: "border-box" });
    return () => observer.disconnect();
  }, []);
  return <span ref={container} className={cn("inline-flex items-baseline overflow-hidden whitespace-nowrap", className)}>
    {clipped ? <span aria-hidden className="shrink-0">…</span> : null}
    <span className="flex min-w-0 justify-end overflow-hidden">
      <span ref={content} className={cn("shrink-0", props["data-sheen-text"] && "streaming-text-sheen file-reference-sheen")} {...props}>{children}</span>
    </span>
  </span>;
}

function FileImageQuickLook({ path }: { path: string }) {
  const { t } = useTranslation();
  const load = useFilePreviewLoader();
  const [result, setResult] = useState<{ load: typeof load; source: string | null }>();
  const [loadedSource, setLoadedSource] = useState<string>();
  const source = result?.load === load ? result?.source : undefined;
  useEffect(() => {
    let cancelled = false;
    const finish = (source: string | null) => { if (!cancelled) setResult({ load, source }); };
    void load?.(path).then(payload => finish(payload.kind === "image" ? payload.data_url : null)).catch(() => finish(null));
    return () => { cancelled = true; };
  }, [path, load]);
  if (!load || source === null) return <span className="block px-1 py-1 text-xs text-muted-foreground">
    {t("filePreview.failed", { defaultValue: "Could not preview this file." })}
  </span>;
  return <span data-testid="file-image-quick-look" className="block w-max max-w-full overflow-hidden rounded-mark" aria-hidden>
    {source ? <img src={source} alt="" decoding="async" draggable={false}
      onLoad={() => setLoadedSource(source)} onError={() => setResult({ load, source: null })}
      className={cn("block h-auto max-h-36 w-auto max-w-[min(14rem,calc(100vw-3rem))] rounded-mark object-contain transition-opacity duration-200",
        loadedSource === source ? "opacity-100" : "opacity-0")} />
      : <span className="block h-36 w-56 max-w-[calc(100vw-3rem)] animate-pulse bg-muted/40 motion-reduce:animate-none" />}
  </span>;
}
