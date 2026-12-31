import { useTranslation } from "react-i18next";

import { TranscriptSkeleton } from "@/components/StartupConversation";
import { SkeletonStatus } from "@/components/settings/shared/SkeletonStatus";

import "@/components/conversation-placeholders.css";

export function ThreadLoadingSkeleton() {
  const { t } = useTranslation();
  return (
    <SkeletonStatus label={t("thread.loadingConversation")} className="conversation-transcript">
      <TranscriptSkeleton />
    </SkeletonStatus>
  );
}
