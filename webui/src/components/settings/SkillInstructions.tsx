import { useTranslation } from "react-i18next";
import { MarkdownText } from "@/components/MarkdownText";
import { cn } from "@/lib/utils";

const frontmatter = /^\uFEFF?---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/;

export function SkillInstructions({ markdown, raw }: { markdown: string; raw: boolean }) {
  const { t } = useTranslation();
  const empty = t("settings.skills.rawInstructionsEmpty");
  if (raw) {
    return (
      <pre className="whitespace-pre-wrap font-mono text-[13px] leading-[1.8] text-foreground/85 [overflow-wrap:anywhere]">
        {markdown || empty}
      </pre>
    );
  }

  const body = markdown.replace(frontmatter, "");
  if (!body.trim()) return <p className="text-ui-body text-muted-foreground">{empty}</p>;
  return (
    <MarkdownText passive className={cn(
      "[--text-reading-size:14px] [--reading-line-height:1.8] text-foreground/85",
      "prose-headings:!text-[15px] prose-headings:!leading-6 prose-headings:text-foreground",
      "prose-blockquote:text-muted-foreground prose-code:rounded prose-code:bg-muted prose-code:px-1 prose-code:py-0.5",
    )}>{body}</MarkdownText>
  );
}
