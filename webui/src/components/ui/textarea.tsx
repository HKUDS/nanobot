import * as React from "react";

import { formControlFocusClassName } from "@/components/ui/form-control";
import { cn } from "@/lib/utils";

type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, ...props }, ref) => {
    return (
      <textarea
        className={cn(
          "touch-text-input flex min-h-[60px] w-full rounded-control border border-input bg-background px-3 py-2 text-sm transition-[border-color,box-shadow,background-color] duration-150 motion-reduce:transition-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
          formControlFocusClassName,
          className,
        )}
        ref={ref}
        {...props}
      />
    );
  },
);
Textarea.displayName = "Textarea";

export { Textarea };
