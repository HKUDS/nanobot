import { useMemo } from "react";

import { codeHighlight } from "@/lib/code-highlighter";
import { CodeRow } from "./CodeRow";
import { Scrollbar } from "./ui/scrollbar";
import { CodeTokens } from "./CodeTokens";
import { ViewportCodeRows } from "./ViewportCodeRows";

export interface HighlightedCodeProps {
  language?: string;
  code: string;
  chrome: "default" | "none";
  showLineNumbers: boolean;
  wrapLongLines: boolean;
  viewportHighlight: boolean;
}

export function HighlightedCode({ language = "text", code, chrome, showLineNumbers, wrapLongLines, viewportHighlight }: HighlightedCodeProps) {
  const resource = useMemo(() => codeHighlight(code, language), [code, language]);
  const lines = resource.read();
  const block = <pre data-testid="highlighted-code" data-language={language} style={{
    background: "transparent", margin: 0,
    padding: viewportHighlight ? "0.75rem 1rem 0.75rem 0.5rem" : chrome === "none" ? "0.75rem 1rem" : "1rem var(--code-action-gutter, 3.5rem) 1rem 1.25rem",
    fontFamily: "inherit", fontSize: "inherit", lineHeight: "inherit", tabSize: 2,
    whiteSpace: wrapLongLines ? "pre-wrap" : "pre", overflow: viewportHighlight ? "visible" : "auto",
    overflowWrap: wrapLongLines ? "anywhere" : undefined,
  }}><code className={wrapLongLines || viewportHighlight ? "text-inherit" : "block w-max text-inherit"}>
    {viewportHighlight ? <ViewportCodeRows lines={lines} /> : showLineNumbers ? lines.map((line, index) => (
      <CodeRow key={index} lineNumber={index + 1}><CodeTokens lines={[line]} /></CodeRow>
    )) : <span data-code-text=""><CodeTokens lines={lines} /></span>}
  </code></pre>;
  return <>{block}{!viewportHighlight && !wrapLongLines && <Scrollbar horizontal />}</>;
}
