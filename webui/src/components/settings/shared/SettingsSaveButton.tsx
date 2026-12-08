import { useId, useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";

/** For settings actions outside a form: keep validation reachable by keyboard and pointer. */
export function SettingsSaveButton({ reason, onSave, ...props }: Omit<ComponentProps<typeof Button>, "onClick" | "asChild"> & {
  reason?: string | false | null;
  onSave: () => void;
}) {
  const id = useId();
  const [attemptedReason, setAttemptedReason] = useState<string>();
  if (attemptedReason && attemptedReason !== reason) setAttemptedReason(undefined);
  return <>
    {attemptedReason && <span id={id} role="alert" className="min-w-0 text-[13px] text-destructive">{attemptedReason}</span>}
    <Button {...props} type="button" aria-describedby={attemptedReason ? id : undefined} onClick={() => {
      if (props.disabled) return;
      if (reason) { setAttemptedReason(reason); return; }
      onSave();
    }} />
  </>;
}
