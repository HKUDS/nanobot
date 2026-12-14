import { useId, useState, type ComponentProps } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Button } from "@/components/ui/button";
import { BLUR_MORPH_TRANSITION } from "@/components/ui/motion-presets";
import { ShakeBox, useMotionAllowed } from "@/components/ui/motion-primitives";

/** For settings actions outside a form: keep validation reachable by keyboard and pointer. */
export function SettingsSaveButton({ reason, onSave, ...props }: Omit<ComponentProps<typeof Button>, "onClick" | "asChild"> & {
  reason?: string | false | null;
  onSave: () => void;
}) {
  const id = useId();
  const motionAllowed = useMotionAllowed();
  const [attemptedReason, setAttemptedReason] = useState<string>();
  const [shakeCount, setShakeCount] = useState(0);
  if (attemptedReason && attemptedReason !== reason) setAttemptedReason(undefined);
  return <>
    {motionAllowed ? (
      <AnimatePresence mode="popLayout" initial={false}>
        {attemptedReason ? (
          <motion.span
            key={attemptedReason}
            id={id}
            role="alert"
            initial={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
            animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, scale: 0.96, filter: "blur(3px)" }}
            transition={BLUR_MORPH_TRANSITION}
            className="min-w-0 text-[13px] text-destructive"
          >
            {attemptedReason}
          </motion.span>
        ) : null}
      </AnimatePresence>
    ) : (
      attemptedReason ? <span id={id} role="alert" className="min-w-0 text-[13px] text-destructive">{attemptedReason}</span> : null
    )}
    <ShakeBox trigger={shakeCount} className="inline-flex">
      <Button {...props} type="button" aria-describedby={attemptedReason ? id : undefined} onClick={() => {
        if (props.disabled) return;
        if (reason) {
          setAttemptedReason(reason);
          setShakeCount((count) => count + 1);
          return;
        }
        onSave();
      }} />
    </ShakeBox>
  </>;
}
