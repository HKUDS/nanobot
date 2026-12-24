import * as React from "react";
import { Eye, EyeOff } from "@/icons";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { BlurMorph } from "@/components/ui/motion-primitives";

export const secretToggleClassName = "absolute end-1 top-1/2 h-7 w-7 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground";

type SecretInputProps = Omit<React.ComponentPropsWithoutRef<typeof Input>, "type" | "onToggle" | "children"> & {
  visible: boolean;
  onToggle: () => void;
  toggleLabel: string;
  showToggle?: boolean;
  visibleType?: React.HTMLInputTypeAttribute;
  toggleClassName?: string;
  toggleControls?: string;
  iconClassName?: string;
  toggleDisabled?: boolean;
};

/** Controlled presentation only; the caller owns the draft and its save lifecycle. */
export const SecretInput = React.forwardRef<HTMLInputElement, SecretInputProps>(
  ({
    visible, onToggle, toggleLabel, showToggle = true, visibleType = "text",
    toggleClassName = secretToggleClassName, toggleDisabled,
    toggleControls, iconClassName = "h-3.5 w-3.5", ...props
  }, ref) => {
    const Icon = visible ? EyeOff : Eye;
    return <div className="relative w-full">
      <Input {...props} ref={ref} type={visible ? visibleType : "password"} />
      {showToggle ? <Button type="button" variant="ghost" size="icon" disabled={props.disabled || toggleDisabled}
        aria-label={toggleLabel} aria-controls={toggleControls} onClick={onToggle} className={toggleClassName}>
        <BlurMorph contentKey={visible ? "visible" : "hidden"} variant="icon">
          <Icon className={iconClassName} aria-hidden />
        </BlurMorph>
      </Button> : null}
    </div>;
  },
);
SecretInput.displayName = "SecretInput";
