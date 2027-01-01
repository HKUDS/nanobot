import { useId, useState, type ReactElement } from "react";
import { SquarePen } from "@/icons";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { HoverHint } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { useEditor, type EditorOptions } from "./useEditor";

export function SettingsTextEditor({ id, title, description, placeholder, trigger, ...options }: EditorOptions & {
  id?: string;
  title: string;
  description?: string;
  placeholder?: string;
  trigger?: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const errorId = useId();
  const { t, input, field, content, invalid, alert, footer, requestClose, confirmation } = useEditor<HTMLTextAreaElement>(options, () => setOpen(false), errorId);
  const help = description?.trim();
  const hasDescription = !!help && help !== title.trim();
  return <>
    <Dialog open={open} onOpenChange={next => {
      if (field.disabled) return;
      if (next) {
        field.onChange(options.value);
        setOpen(true);
      } else requestClose();
    }}>
      {trigger ? <DialogTrigger asChild id={id} disabled={options.disabled}>{trigger}</DialogTrigger> : <HoverHint content={t("settings.actions.edit")}>
        <DialogTrigger asChild>
          <Button size="icon" id={id} type="button" variant="ghost" disabled={options.disabled} aria-label={title}
            className="ml-auto flex h-9 w-9 shrink-0 rounded-full p-0 text-muted-foreground">
            <SquarePen className="h-4 w-4" aria-hidden />
          </Button>
        </DialogTrigger>
      </HoverHint>}
      <DialogContent className="max-w-xl grid-cols-1 p-5 sm:p-6" {...content} {...(hasDescription ? {} : { "aria-describedby": undefined })}>
        <DialogHeader>
          <DialogTitle className="text-base">{title}</DialogTitle>
          {hasDescription && <DialogDescription>{help}</DialogDescription>}
        </DialogHeader>
        <Textarea ref={input} value={field.value} disabled={field.disabled} {...invalid} aria-label={title} placeholder={placeholder}
          spellCheck={false} onChange={event => field.onChange(event.target.value)}
          rows={5} className="max-h-[max(8rem,40dvh)] min-h-32 resize-none rounded-xl sm:resize-y font-mono text-ui leading-6 [field-sizing:content]" />
        {alert}
        {footer()}
      </DialogContent>
    </Dialog>
    {confirmation}
  </>;
}
