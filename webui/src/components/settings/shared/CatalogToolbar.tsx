import { useId, type ComponentProps, type ReactNode } from "react";
import { IconSearchField } from "@/components/ui/search";
import { ToggleButton } from "@/components/ui/toggle-button";
import { SETTINGS_SEARCH_INPUT_CLASS } from "@/components/settings/shared/SettingsControls";
import { cn } from "@/lib/utils";

type CatalogSearchProps = Omit<ComponentProps<typeof IconSearchField>, "className" | "containerClassName">;

export function CatalogSearch(props: CatalogSearchProps) {
  return <IconSearchField {...props} containerClassName="catalog-search"
    className={cn("h-9 rounded-control text-ui-label", SETTINGS_SEARCH_INPUT_CLASS)} />;
}

export function CatalogToolbar({ search, children }: { search?: CatalogSearchProps; children: ReactNode }) {
  return (
    <div className="catalog-toolbar">
      {children}
      {search && <CatalogSearch {...search} />}
    </div>
  );
}

export function CatalogControls({ children }: { children: ReactNode }) {
  return <div className="catalog-controls text-ui-label">{children}</div>;
}

export function CatalogToggle({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="catalog-toggle cursor-pointer text-muted-foreground hover:text-foreground">
      <span>{label}</span>
      <ToggleButton label={label} checked={checked} onChange={onChange} />
    </label>
  );
}

export function CatalogFilter<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: ReactNode }>;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div className="catalog-choices" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <label key={option.value} className="relative cursor-pointer">
          <input className="peer sr-only" type="radio" name={name} value={option.value}
            checked={value === option.value} onChange={() => onChange(option.value)} />
          <span className="flex min-h-8 items-center gap-1 rounded-compact px-2 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground peer-checked:bg-muted peer-checked:text-foreground peer-focus-visible:ring-2 peer-focus-visible:ring-inset peer-focus-visible:ring-ring">
            {option.label}
          </span>
        </label>
      ))}
    </div>
  );
}
