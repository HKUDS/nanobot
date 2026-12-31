import type { ToastController, ToastNotice } from "@/components/ui/toast";

type ToastEmitter = (notice: ToastNotice) => ToastController;

const activeProviderModalToasts: ToastEmitter[] = [];

export function registerProviderModalToast(emitter: ToastEmitter): () => void {
  activeProviderModalToasts.push(emitter);
  return () => {
    const index = activeProviderModalToasts.lastIndexOf(emitter);
    if (index >= 0) activeProviderModalToasts.splice(index, 1);
  };
}

export function emitProviderToast(
  notice: ToastNotice,
  fallback?: ToastEmitter | null,
): boolean {
  const target = activeProviderModalToasts.at(-1) ?? fallback ?? null;
  if (!target) return false;
  target(notice);
  return true;
}
