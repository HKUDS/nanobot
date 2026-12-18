import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { BookOpen, ExternalLink, MessageCircle } from "@/icons";
import { SettingsGroup } from "@/components/settings/shared/SettingsControls";

/** Official GitHub Invertocat mark (kept outside the custom icon set). */
function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

export function AboutSettingsLayout({ versionCheck, links, starLink }: {
  versionCheck: ReactNode;
  links: ReactNode;
  starLink: ReactNode;
}) {
  return <div className="flex flex-col gap-5">
    <div className="flex flex-col items-center gap-2.5 pb-2 pt-2 text-center">
      <img src="/brand/nanobot_mark.svg" alt="" className="h-12 w-12 select-none" draggable={false} />
      <h1><img src="/brand/nanobot_wordmark.svg" alt="nanobot" width={800} height={164} className="h-auto w-32 select-none dark:brightness-150" draggable={false} /></h1>
    </div>
    {versionCheck}
    {links}
    <div className="pt-2 text-center">{starLink}</div>
  </div>;
}

export function AboutSettingsView({ reportIssueUrl, versionCheck, starLink }: {
  reportIssueUrl: string;
  versionCheck: ReactNode;
  starLink: ReactNode;
}) {
  const { t } = useTranslation();
  const links = [
    { key: "sourceCode", icon: GithubMark, href: "https://github.com/HKUDS/nanobot" },
    { key: "documentation", icon: BookOpen, href: "https://nanobot.wiki/" },
    { key: "reportIssue", icon: MessageCircle, href: reportIssueUrl },
  ];
  return (
    <AboutSettingsLayout versionCheck={versionCheck} starLink={starLink} links={
      <SettingsGroup>
        {links.map(({ key, icon: Icon, href }) => (
          <a key={key} href={href} target="_blank" rel="noopener noreferrer"
            data-settings-target={`about:${key}`}
            className="group settings-list-row flex select-none items-center gap-3 text-[14px] settings-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <Icon className="h-4 w-4 text-muted-foreground" aria-hidden />
            <span className="flex-1">{t(`settings.about.${key}`)}</span>
            <ExternalLink className="h-3.5 w-3.5 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 motion-reduce:transition-none" aria-hidden />
          </a>
        ))}
      </SettingsGroup>
    } />
  );
}
