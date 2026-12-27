import type { ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert, Trash2 } from "@/icons";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PersistentToast, ToastViewport, useToast } from "@/components/ui/toast";

// Reads may outlive a query, inventory or sheet. Mutations still publish after the sheet closes.
export function watchSkillRequest<T>(request: Promise<T>, receive: (value: T) => void, options?: {
  failed?: (reason: unknown) => void;
  finished?: () => void;
}) {
  let active = true;
  request
    .then(value => { if (active) receive(value); })
    .catch(reason => { if (active) options?.failed?.(reason); })
    .finally(() => { if (active) options?.finished?.(); });
  return () => { active = false; };
}

export function SkillError({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  const { t } = useTranslation();
  const showToast = useToast();
  if (showToast || !message) return null;
  return (
    <ToastViewport>
      <PersistentToast tone="error" message={message} secondaryAction={{ label: t("common.dismiss"), run: onDismiss }} />
    </ToastViewport>
  );
}

function focus(target: RefObject<HTMLElement | null>) {
  return (event: Event) => {
    event.preventDefault();
    target.current?.focus();
  };
}

export function SkillConfirmation({ kind, name, description, open, onClose, initialFocus, trigger, onConfirm, disabled, children }: {
  kind: "install" | "delete";
  name: string;
  description: ReactNode;
  open: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  trigger: RefObject<HTMLElement | null>;
  onConfirm: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const install = kind === "install";
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <AlertDialogContent className={install ? undefined : "max-w-[26rem] grid-cols-1 gap-5 p-5 sm:p-6"}
        onOpenAutoFocus={initialFocus && focus(initialFocus)} onCloseAutoFocus={focus(trigger)}>
        <AlertDialogHeader className={install ? undefined : "space-y-1.5 text-start"}>
          {install ? (
            <>
              <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-control bg-amber-500/10 text-amber-700 dark:text-amber-300">
                <ShieldAlert className="h-5 w-5" aria-hidden />
              </div>
              <AlertDialogTitle>{t("settings.skills.marketplaceConfirmTitle", { name, defaultValue: "Install {{name}}?" })}</AlertDialogTitle>
            </>
          ) : (
            <AlertDialogTitle aria-label={t("settings.skills.deleteConfirmTitle", { name })} className="text-base tracking-tight">
              {t("settings.skills.deleteTitle")}
            </AlertDialogTitle>
          )}
          <AlertDialogDescription className={install ? "space-y-2" : "text-ui"}>
            {description}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter className={install ? undefined : "flex-row flex-wrap justify-end"}>
          <AlertDialogCancel className={install ? undefined : "mt-0 rounded-full border-0 px-4 text-ui font-medium sm:h-9"}>
            {t("common.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={disabled}
            onClick={onConfirm}
            className={install ? undefined : "gap-1.5 rounded-full bg-destructive/10 text-ui font-medium text-destructive hover:bg-destructive/20 disabled:hover:bg-destructive/10 sm:h-9"}
          >
            {!install && <Trash2 className="size-4" aria-hidden />}
            {install
              ? t("settings.skills.marketplaceConfirmInstall", { defaultValue: "Install skill" })
              : t("settings.skills.deleteConfirmAction", { defaultValue: "Delete skill" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
