import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Scrollbar } from "@/components/ui/scrollbar";
import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { describeTimezones, type TimezoneRequest } from "./timezone-options";
import type { WindowedTimezoneRowsProps } from "./WindowedTimezoneRows";

let windowedRows: typeof import("./WindowedTimezoneRows").WindowedTimezoneRows | undefined;

function timezoneCatalog(request: TimezoneRequest) {
  let rows: ReturnType<typeof describeTimezones> | undefined;
  return {
    // An immediate open, an offline worker chunk, or a restricted host still gets the full list.
    read: () => rows ??= describeTimezones(request),
    prepare() {
      if (rows || typeof Worker === "undefined") return;
      let worker: Worker;
      try {
        worker = new Worker(new URL("./timezone-options.worker.ts", import.meta.url), { type: "module" });
      } catch { return; }
      worker.onmessage = (event: MessageEvent<ReturnType<typeof describeTimezones>>) => {
        rows ??= event.data;
        worker.terminate();
      };
      worker.onerror = (event) => { event.preventDefault(); worker.terminate(); };
      worker.postMessage(request);
      return () => worker.terminate();
    },
  };
}

export function TimezonePicker({ value, onChange, ...triggerProps }: {
  value: string;
  onChange: (value: string) => void;
} & Pick<ComponentProps<typeof Button>, "id" | "aria-label" | "aria-describedby" | "aria-invalid" | "disabled">) {
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const supported = useMemo(() => new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]), []);
  const catalog = useMemo(() => timezoneCatalog({
    zones: (value && !supported.has(value) ? [...supported, value] : [...supported]).sort(), locale: i18n.language, at: Date.now(),
  }), [i18n.language, supported, value]);
  useEffect(catalog.prepare, [catalog]);
  useEffect(() => {
    // A blocked or cold optional chunk never delays a click: ordinary listbox rows still work.
    if (typeof ResizeObserver !== "undefined" && !windowedRows)
      void import("./WindowedTimezoneRows").then(module => { windowedRows = module.WindowedTimezoneRows; }, () => {});
  }, []);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button {...triggerProps} type="button" variant="outline"
          className="h-9 w-full justify-between rounded-full ps-4 pe-3 text-[13px] font-normal">
          <span className="truncate">{value}</span>
          <ChevronDown className="ml-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-2rem)] p-1.5">
        <TimezoneChoices key={i18n.language + (supported.has(value) ? "" : value)} read={catalog.read} value={value} label={triggerProps["aria-label"]} open={open}
          onSelect={(zone) => { onChange(zone); setOpen(false); }} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function TimezoneChoices({ read, value, label, open, onSelect, onClose }: {
  read: () => ReturnType<typeof describeTimezones>;
  value: string;
  label?: string;
  open: boolean;
  onSelect: (zone: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState("");
  const search = useSettledSearch(query);
  const input = useRef<HTMLInputElement>(null);
  // Keep the visible choices stable through the popover's close animation.
  const [options] = useState(read);
  const needle = search.query.trim().toLocaleLowerCase(i18n.language);
  const filtered = useMemo(() => needle ? options.filter((row) => row.searchable.includes(needle)) : options, [needle, options]);
  const values = useMemo(() => filtered.map(({ zone }) => zone), [filtered]);
  const navigation = useComboboxNavigation({ open, values, selectedValue: value, onSelect, onClose });
  const list = useRef<HTMLDivElement>(null);
  // Don't replace a list under the user's pointer if the enhancement arrives while it is open.
  const [Windowed] = useState(() => windowedRows);
  const mark = (text: string) => search.query ? <SearchMark text={text} query={search.query} /> : text;
  const renderRow: WindowedTimezoneRowsProps["children"] = (index, position) => {
    const { zone, detail, offset } = filtered[index];
    return <ComboboxOption key={zone} {...navigation.getOptionProps(zone)} aria-label={`${zone} ${detail} ${offset}`.trimEnd()}
      aria-posinset={index + 1} aria-setsize={filtered.length} data-index={index}
      ref={position?.ref} style={position?.style} className={position ? "absolute inset-x-0 top-0 block" : "block"}>
      <span className="block">{mark(zone)}</span>
      <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
        <span>{mark(detail)}</span>{" "}<span className="tabular-nums">{mark(offset)}</span>
      </span>
    </ComboboxOption>;
  };
  useLayoutEffect(() => { if (open) setQuery(""); }, [open]);
  return (
    <>
      <IconSearchField inputRef={input} {...navigation.inputProps} {...search.inputProps} value={query} onChange={(event) => setQuery(event.target.value)}
        onClear={() => { setQuery(""); input.current?.focus(); }}
        aria-label={t("sidebar.searchAria")} placeholder={t("sidebar.searchPlaceholder")}
        containerClassName="mb-1.5" className="h-9 rounded-full" />
      <SearchSummary query={search.query} pending={search.pending} count={filtered.length} />
      <div ref={list} {...navigation.listProps} aria-label={label} className="max-h-64 overflow-y-auto">
        <Scrollbar compact />
        {Windowed && values.length > 32 ? <Windowed list={list} values={values} activeIndex={navigation.activeIndex}>{renderRow}</Windowed>
          : filtered.map((_, index) => renderRow(index))}
      </div>
      {!filtered.length ? <p className="px-3 py-6 text-center text-xs text-muted-foreground">{t("settings.timezoneNoMatches")}</p> : null}
    </>
  );
}
