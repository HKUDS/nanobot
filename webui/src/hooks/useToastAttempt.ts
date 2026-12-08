import { useCallback, useLayoutEffect, useMemo } from "react";
import { useToast, type ToastController, type ToastNotice } from "@/components/ui/toast";

/** A recovery action belongs to the operation that failed, not the next item or host. */
export function useToastAttempt(scope: unknown) {
  const showToast = useToast();
  const owner = useMemo(() => ({ live: false, generation: 0, handle: undefined as ToastController | undefined }), [scope, showToast]);
  useLayoutEffect(() => {
    owner.live = true;
    return () => {
      owner.live = false;
      owner.generation++;
      owner.handle?.dismiss();
    };
  }, [owner]);
  return useCallback(() => {
    owner.handle?.dismiss();
    const generation = ++owner.generation;
    const current = () => owner.live && owner.generation === generation;
    return { current, show: showToast && ((notice: ToastNotice) => {
      if (current()) owner.handle = showToast(notice);
    }) };
  }, [owner, showToast]);
}
