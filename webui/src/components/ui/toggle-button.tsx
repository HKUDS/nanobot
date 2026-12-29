import { forwardRef, type ComponentProps } from "react";
import { cn } from "@/lib/utils";

const footprint = "h-5 w-9 shrink-0 rounded-full [@media(pointer:coarse)]:mx-1.5 [@media(pointer:coarse)]:my-3.5";

export function ToggleButtonSkeleton() {
  return <div data-skeleton-switch className={cn(footprint, "bg-muted-foreground/20")} />;
}

type ToggleButtonProps = Pick<ComponentProps<"button">, "id" | "aria-describedby" | "aria-invalid" | "disabled"> & {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel?: string;
  label: string;
};

export const ToggleButton = forwardRef<HTMLButtonElement, ToggleButtonProps>(function ToggleButton({
  checked, onChange, ariaLabel, label, ...props
}, ref) {
  const fill = checked
    ? "border-transparent bg-foreground"
    : "border-input bg-muted-foreground/70 hover:bg-muted-foreground/80 dark:bg-muted-foreground/25 dark:hover:bg-muted-foreground/35 contrast-more:border-foreground";
  return (
    <button ref={ref} {...props} type="button" role="switch"
      aria-checked={checked} aria-label={ariaLabel ?? label}
      onClick={() => { if (!props.disabled) onChange(!checked); }}
      className={cn(
        footprint,
        "glass-tint group/toggle [@media(pointer:coarse)]:after:size-12 relative inline-flex items-center border p-px",
        "after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']",
        "transition-colors duration-200 ease-out motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
        fill, props.disabled && "cursor-not-allowed opacity-60",
        props.disabled && !checked && "hover:bg-muted-foreground/70 dark:hover:bg-muted-foreground/25",
      )}
    >
      <span aria-hidden className={cn(
        "glass-tint h-4 w-4 rounded-full",
        checked ? "bg-background" : "bg-background dark:bg-foreground/85",
        "transition-transform duration-200 [transition-timing-function:cubic-bezier(0.34,1.35,0.64,1)] motion-reduce:transition-none",
        checked ? "origin-right rtl:origin-left translate-x-[16px] rtl:-translate-x-[16px]" : "origin-left rtl:origin-right translate-x-0",
        "motion-safe:group-enabled/toggle:group-active/toggle:scale-x-110",
      )} />
      <span className="sr-only">{label}</span>
    </button>
  );
});
