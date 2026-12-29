import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const buttonVariants = cva(
  "ui-button-transition inline-flex select-none items-center justify-center whitespace-nowrap rounded-control text-control-label font-medium ring-offset-background transition-[color,background-color,border-color,transform,scale] duration-150 motion-safe:enabled:active:[&:not(.composer-primary-action):not(.icon-action)]:scale-[0.975] motion-reduce:transition-none motion-reduce:active:transform-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/85 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "glass-tint bg-primary text-primary-foreground hover:bg-primary/90 disabled:hover:bg-primary",
        accent: "glass-tint bg-blue-600 text-white hover:bg-blue-700 disabled:hover:bg-blue-600 dark:bg-blue-400 dark:text-slate-950 dark:hover:bg-blue-300 dark:disabled:hover:bg-blue-400",
        destructive:
          "glass-tint bg-destructive text-destructive-foreground hover:bg-destructive/90 disabled:hover:bg-destructive",
        outline:
          "glass-control border border-border enabled:hover:text-accent-foreground",
        secondary: "glass-control border text-secondary-foreground",
        ghost: "quiet-control hover:text-accent-foreground disabled:hover:bg-transparent disabled:hover:text-current",
        icon: "icon-action relative hover:text-foreground active:text-foreground disabled:hover:text-current",
        link: "text-primary underline-offset-4 hover:underline disabled:hover:no-underline",
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-9 px-3",
        control: "control-layout",
        lg: "h-11 px-8",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    const resolvedVariant = size === "icon" && variant === "ghost" ? "icon" : variant;
    const pillPadding = size === "sm" && /\brounded-full\b/.test(className ?? "") && "px-4";
    const classes = cn(buttonVariants({ variant: resolvedVariant, size }), pillPadding, className);
    return <Comp className={classes} ref={ref} {...props} />;
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
