import { InlineReference } from "@/components/InlineTokenHighlight";

export function SlashCommandText({ command, testId = "message-slash-command" }: {
  command: string;
  testId?: string;
}) {
  return <InlineReference prefix="/" testId={testId}>{command.slice(1)}</InlineReference>;
}
