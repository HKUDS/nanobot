import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ArrowRight, CircleHelp, Eye, EyeOff } from "@/icons";
import { LoadingRing } from "@/components/ui/loading-ring";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { HoverHint } from "@/components/ui/hover-hint";

const LanguageSwitcher = lazy(() => import("@/components/LanguageSwitcher").then(({ LanguageSwitcher }) => ({ default: LanguageSwitcher })));
const inlineCode = { code: <code className="font-mono text-xs text-foreground [overflow-wrap:anywhere]" /> };
const codeBlock = "block rounded-compact bg-muted px-3 py-2 font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]";
const passwordId = "webui-access-password";

export function AuthForm({ onSecret, sessionExpired = false }: {
  onSecret: (secret: string, onAuthRejected: () => void) => void;
  sessionExpired?: boolean;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [visible, setVisible] = useState(false);
  const [status, setStatus] = useState<"idle" | "submitting" | "required" | "invalid">("idle");
  const [helpOpen, setHelpOpen] = useState(false);
  const helpTrigger = useRef<HTMLButtonElement | null>(null);
  const helpTitle = t("app.auth.helpTitle");
  const passwordLabel = t("app.auth.label");
  const VisibilityIcon = visible ? EyeOff : Eye;
  const submitting = status === "submitting";
  const messages = { required: t("app.auth.required"), invalid: t("app.auth.invalid") };
  const error = status === "required" || status === "invalid" ? messages[status] : null;

  useEffect(() => {
    if (status === "invalid") {
      input.current?.focus();
      input.current?.select();
    }
  }, [status]);

  function reject(reason: keyof typeof messages) {
    if (reason === "required") setValue("");
    if (reason === "invalid") setVisible(false);
    setStatus(reason);
    input.current?.focus();
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;
    const secret = value.trim();
    if (!secret) return reject("required");
    setStatus("submitting");
    onSecret(secret, () => reject("invalid"));
  }
  function rememberTrigger(event: React.MouseEvent<HTMLButtonElement>) {
    helpTrigger.current = event.currentTarget;
  }

  return (
    <main className="flex h-full w-full flex-col overflow-y-auto bg-background">
      <div className="mx-5 mt-3.5 flex shrink-0 items-center gap-2 self-end sm:mx-8">
        <Suspense fallback={null}>
          <LanguageSwitcher className="h-8 min-w-0 gap-2 px-3 text-xs" />
        </Suspense>
        <Dialog open={helpOpen} onOpenChange={setHelpOpen}>
          <HoverHint content={helpTitle} side="bottom" align="end">
            <DialogTrigger asChild>
              <Button type="button" variant="ghost" size="icon" aria-label={helpTitle}
                onClick={rememberTrigger} className="h-11 w-11 rounded-full text-muted-foreground">
                <CircleHelp className="h-[18px] w-[18px]" aria-hidden />
              </Button>
            </DialogTrigger>
          </HoverHint>
          <DialogContent className="max-w-md gap-4" onCloseAutoFocus={event => {
            if (!helpTrigger.current) return;
            event.preventDefault();
            helpTrigger.current.focus();
          }}>
            <DialogTitle className="pe-9 leading-snug">{helpTitle}</DialogTitle>
            <div className="min-w-0 space-y-4 text-sm leading-6 text-muted-foreground">
              <div>
                <DialogDescription className="leading-6">{t("app.auth.helpLoginLink")}</DialogDescription>
                <code className={`mt-2 ${codeBlock}`}>nanobot webui --no-open</code>
              </div>
              <div className="space-y-2">
                <p><Trans i18nKey="app.auth.helpConfig" components={inlineCode} /></p>
                <code className={codeBlock}>channels.websocket.tokenIssueSecret</code>
                <p className="text-xs leading-5"><Trans i18nKey="app.auth.helpFallback" components={inlineCode} /></p>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      </div>
      <div className="flex flex-1 shrink-0 items-center justify-center px-4 pb-14 pt-6 sm:px-6 sm:pb-20">
        <section aria-labelledby="webui-auth-title"
          className="w-full max-w-[27rem] rounded-modal border border-border/70 bg-muted/55 px-6 pb-6 pt-12 sm:px-12 sm:pb-8 sm:pt-14">
          <div className="text-center">
            <div className="mx-auto mb-7 grid h-24 w-24 place-items-center rounded-full bg-gradient-to-b from-card to-card/35 shadow-[0_16px_28px_hsl(var(--foreground)/0.10)] dark:shadow-[0_16px_28px_rgba(0,0,0,0.28)]">
              <img src="/brand/nanobot_mark.svg" alt="" width={56} height={56}
                draggable={false} className="h-14 w-14 select-none" />
            </div>
            <h1 id="webui-auth-title" className="text-balance text-2xl font-semibold tracking-tight text-foreground">
              {t("app.auth.title")}
            </h1>
            {sessionExpired && (
              <p role="status" className="mt-2 text-balance text-sm leading-5 text-muted-foreground">
                {t("app.auth.sessionExpired")}
              </p>
            )}
          </div>
          <form onSubmit={submit} className="mt-8">
            <label htmlFor={passwordId} className="sr-only">{passwordLabel}</label>
            <div className="relative">
              <Input ref={input} id={passwordId} name={passwordId} autoFocus
                type={visible ? "text" : "password"} autoComplete="current-password"
                placeholder={passwordLabel} value={value} readOnly={submitting}
                onChange={event => {
                  setValue(event.target.value);
                  if (!submitting) setStatus("idle");
                }}
                aria-invalid={error ? true : undefined} aria-describedby={error ? "webui-auth-error" : undefined}
                className="h-12 rounded-full border-border bg-background/85 ps-4 pe-14 text-base" />
              <Button type="button" variant="ghost" size="icon" disabled={submitting}
                aria-label={t(visible ? "app.auth.hidePassword" : "app.auth.showPassword")}
                aria-controls={passwordId} onClick={() => setVisible(current => !current)}
                className="absolute end-0.5 top-1/2 h-11 w-11 -translate-y-1/2 rounded-full text-muted-foreground hover:text-foreground">
                <VisibilityIcon className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            <div className="mt-2 grid px-4 text-[13px] leading-5 text-destructive">
              {Object.entries(messages).map(([key, message]) => (
                <span key={key} aria-hidden="true" className="invisible col-start-1 row-start-1">{message}</span>
              ))}
              {error && <p id="webui-auth-error" role="alert" className="col-start-1 row-start-1">{error}</p>}
            </div>
            <Button type="submit" size="lg" disabled={submitting} aria-busy={submitting || undefined}
              className="relative mt-3 w-full rounded-full px-11">
              {t("app.auth.submit")}
              {submitting ? <LoadingRing className="absolute end-4 h-4 w-4" />
                : <ArrowRight className="absolute end-4 h-4 w-4 rtl:rotate-180" aria-hidden />}
            </Button>
          </form>
          <div className="mt-5 text-center">
            <Button type="button" variant="link" size="sm" data-testid="auth-inline-help-trigger"
              onClick={event => { rememberTrigger(event); setHelpOpen(true); }}
              className="h-auto gap-1.5 px-1 py-1 text-xs text-muted-foreground hover:text-foreground">
              <CircleHelp className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {helpTitle}
            </Button>
          </div>
        </section>
      </div>
    </main>
  );
}
