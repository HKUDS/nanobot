import { forwardRef, type TextareaHTMLAttributes } from "react";
import { fieldClasses } from "./form-control";

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => <textarea ref={ref} className={fieldClasses("textarea", className)} {...props} />,
);
Textarea.displayName = "Textarea";
