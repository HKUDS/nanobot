import { useId, useState, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import { ShakeBox, useBlurPresence } from "@/components/ui/motion-primitives";

export function SettingsSaveButton({ reason, onSave, ...props }: Omit<ComponentProps<typeof Button>, "onClick" | "asChild"> & {
  reason?: string | false | null;
  onSave: () => void;
}) {
  const id = useId();
  const [{ message, count }, setAttempt] = useState({ message: "", count: 0 });
  if (message && message !== reason) setAttempt({ message: "", count });
  const alert = useBlurPresence({
    id, role: "alert", contentKey: message, children: message, className: "min-w-0 text-[13px] text-destructive",
  }, !!message);
  return <>
    {alert}
    <ShakeBox trigger={count} className="inline-flex">
      <Button {...props} type="button" aria-describedby={message ? id : undefined} onClick={() => {
        if (props.disabled) return;
        if (!reason) return onSave();
        setAttempt(previous => ({ message: reason, count: previous.count + 1 }));
      }} />
    </ShakeBox>
  </>;
}
