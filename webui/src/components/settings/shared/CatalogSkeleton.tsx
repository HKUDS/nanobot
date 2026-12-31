import { bar, block, SkeletonStatus } from "./SkeletonStatus";
import { ToggleButtonSkeleton } from "@/components/ui/toggle-button";
import { cn } from "@/lib/utils";

export function CatalogSkeleton({ label, layout, appActionLabel }: {
  label: string;
  layout: "apps" | "channels" | "skills";
  appActionLabel?: string;
}) {
  const channels = layout === "channels";
  const skills = layout === "skills";
  const icon = bar(cn("shrink-0", skills ? "h-1.5 w-1.5 rounded-full"
    : channels ? "h-8 w-8 rounded-[9px]" : "h-9 w-9 rounded-[10px]"));

  return (
    <SkeletonStatus
      label={label}
      className={cn(
        skills ? "space-y-1 px-3 pb-3 pt-2 sm:px-4" : "grid grid-cols-1 gap-y-1",
        layout === "apps" && "gap-x-10 py-3 xl:grid-cols-2",
        channels && "gap-x-4 min-[640px]:grid-cols-2",
      )}
    >
      {skills ? (
        <div className="flex h-8 items-center gap-2 px-2 py-1.5">
          {bar("h-3 w-16")}
          {bar("h-3 w-3 opacity-60")}
        </div>
      ) : null}
      {Array.from({ length: 6 }, (_, index) => {
        const text = <div className="min-w-0 flex-1">
          {bar(index % 2 ? "h-3.5 w-1/2" : "h-3.5 w-2/3", "flex h-5 items-center")}
          {!channels && bar("h-3 w-4/5 opacity-60", "mt-0.5 flex h-5 items-center")}
        </div>;
        return <div key={index} className={cn(
          "flex min-w-0 items-center gap-3",
          channels ? "settings-list-row py-2.5" : skills ? "px-2 py-3" : "px-3 py-3",
          appActionLabel && "flex-wrap gap-x-3 gap-y-2",
        )}>
          {appActionLabel ? (
            <div className="flex min-w-0 flex-[1_1_8rem] items-center gap-3">
              {icon}{text}
            </div>
          ) : <>{icon}{text}</>}
          <div className={cn("flex shrink-0 items-center justify-center",
            channels && "min-w-11", skills && "hidden h-[16.5px] w-[92px] justify-end sm:flex",
            appActionLabel && "ml-auto")}>
            {appActionLabel ? <div className={cn(block, "flex h-8 items-center gap-1.5 rounded-full ps-3 pe-3.5 text-[12px] font-semibold")}>
              <span className="h-4 w-4 shrink-0" />
              <span className="invisible">{appActionLabel}</span>
            </div> : channels ? <ToggleButtonSkeleton /> : bar(skills ? "h-3 w-20" : "h-9 w-9 [@media(pointer:coarse)]:min-w-11 rounded-full")}
          </div>
        </div>;
      })}
    </SkeletonStatus>
  );
}
