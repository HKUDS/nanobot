import { forwardRef, type InputHTMLAttributes } from "react";
import { fieldClasses } from "./form-control";

type InputProps = InputHTMLAttributes<HTMLInputElement> & { variant?: "default" | "search" };

export const Input = forwardRef<HTMLInputElement, InputProps>(({ className, type, variant, ...props }, ref) => (
  <input type={type} data-variant={variant} ref={ref}
    className={fieldClasses(variant === "search" || type === "search" ? "search" : "input", className)} {...props} />
));
Input.displayName = "Input";

export const SearchInput = forwardRef<HTMLInputElement, Omit<InputProps, "variant">>(
  (props, ref) => <Input {...props} ref={ref} variant="search" />,
);
SearchInput.displayName = "SearchInput";
