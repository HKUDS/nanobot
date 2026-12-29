import { IconSearchField, SearchMark, SearchSummary, useSettledSearch } from "@/components/ui/search";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PickerTriggerProps, ValueField } from "./SettingsControls";
import { ChevronDown } from "@/icons";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Scrollbar } from "@/components/ui/scrollbar";
import { ComboboxOption, useComboboxNavigation } from "@/components/ui/combobox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  createInitialTimezoneOptions,
  formatTimezoneOption,
  type TimezoneOption,
  type TimezoneRequest,
} from "./timezone-options";
import type { WindowedTimezoneRowsProps } from "./WindowedTimezoneRows";

let windowedRows: typeof import("./WindowedTimezoneRows").WindowedTimezoneRows | undefined;

const HYDRATE_CHUNK_SIZE = 24;
const FALLBACK_WINDOW_SIZE = 60;

type TimezoneCatalog = {
  request: TimezoneRequest;
  read: () => TimezoneOption[];
  isHydrated: () => boolean;
  hydrateNextChunk: () => boolean;
  subscribe: (listener: () => void) => () => void;
  prepare: () => (() => void) | undefined;
};

function timezoneCatalog(request: TimezoneRequest): TimezoneCatalog {
  let rows: TimezoneOption[] | undefined;
  let hydrated = false;
  let cursor = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const ensureRows = () => {
    rows ??= createInitialTimezoneOptions(request.zones, request.locale);
    return rows;
  };
  return {
    request,
    read: ensureRows,
    isHydrated: () => hydrated,
    hydrateNextChunk() {
      if (hydrated) return false;
      const list = ensureRows();
      const limit = Math.min(list.length, cursor + HYDRATE_CHUNK_SIZE);
      let changed = false;
      for (; cursor < limit; cursor += 1) {
        if (!list[cursor].formatted) {
          formatTimezoneOption(list[cursor], request.locale, request.at);
          changed = true;
        }
      }
      if (cursor >= list.length) hydrated = true;
      if (changed || hydrated) notify();
      return !hydrated;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    prepare() {
      if (hydrated || typeof Worker === "undefined") return;
      let worker: Worker;
      try {
        worker = new Worker(new URL("./timezone-options.worker.ts", import.meta.url), { type: "module" });
      } catch { return; }
      worker.onmessage = (event: MessageEvent<TimezoneOption[]>) => {
        if (!hydrated) {
          rows = event.data;
          hydrated = true;
          cursor = rows.length;
          notify();
        }
        worker.terminate();
      };
      worker.onerror = (event) => { event.preventDefault(); worker.terminate(); };
      worker.postMessage(request);
      return () => worker.terminate();
    },
  };
}

export function TimezonePicker({ value, onChange, ...triggerProps }: ValueField & PickerTriggerProps) {
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const supported = useMemo(() => new Set(["UTC", ...Intl.supportedValuesOf("timeZone")]), []);
  const catalog = useMemo(() => timezoneCatalog({
    zones: (value && !supported.has(value) ? [...supported, value] : [...supported]).sort(), locale: i18n.language, at: Date.now(),
  }), [i18n.language, supported, value]);
  useEffect(catalog.prepare, [catalog]);
  useEffect(() => {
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
        <TimezoneChoices key={i18n.language + (supported.has(value) ? "" : value)} catalog={catalog} value={value} label={triggerProps["aria-label"]} open={open}
          onSelect={(zone) => { onChange(zone); setOpen(false); }} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

function fallbackWindowRange(total: number, activeIndex: number): [number, number] {
  if (total <= FALLBACK_WINDOW_SIZE) return [0, total];
  if (activeIndex < 0 || activeIndex < FALLBACK_WINDOW_SIZE / 2) return [0, FALLBACK_WINDOW_SIZE];
  const start = Math.min(total - FALLBACK_WINDOW_SIZE, Math.max(0, activeIndex - Math.floor(FALLBACK_WINDOW_SIZE / 2)));
  return [start, start + FALLBACK_WINDOW_SIZE];
}

function TimezoneChoices({ catalog, value, label, open, onSelect, onClose }: {
  catalog: TimezoneCatalog;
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
  const [revision, setRevision] = useState(0);
  const options = catalog.read();

  useEffect(() => catalog.subscribe(() => setRevision(count => count + 1)), [catalog]);

  // Incrementally hydrate remaining timezone descriptions across frames while open so opening never stalls.
  useEffect(() => {
    if (!open || catalog.isHydrated()) return;
    let cancelled = false;
    let timer = 0;
    const schedule = () => {
      if (cancelled || catalog.isHydrated()) return;
      timer = window.setTimeout(() => {
        if (cancelled) return;
        if (catalog.hydrateNextChunk()) schedule();
      }, 0);
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [catalog, open]);

  const needle = search.query.trim().toLocaleLowerCase(i18n.language);
  const filtered = useMemo(() => {
    void revision;
    return needle ? options.filter((row) => row.searchable.includes(needle)) : options;
  }, [needle, options, revision]);
  const values = useMemo(() => filtered.map(({ zone }) => zone), [filtered]);
  const navigation = useComboboxNavigation({ open, values, selectedValue: value, onSelect, onClose });
  const list = useRef<HTMLDivElement>(null);
  const [Windowed] = useState(() => windowedRows);
  const mark = (text: string) => search.query ? <SearchMark text={text} query={search.query} /> : text;
  const renderRow: WindowedTimezoneRowsProps["children"] = (index, position) => {
    const raw = filtered[index];
    if (!raw) return null;
    const entry = formatTimezoneOption(raw, catalog.request.locale, catalog.request.at);
    const { zone, detail, offset } = entry;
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

  const useVirtual = Boolean(Windowed && values.length > 32);
  const [sliceStart, sliceEnd] = useVirtual ? [0, filtered.length] : fallbackWindowRange(filtered.length, navigation.activeIndex);
  const fallbackTruncated = !useVirtual && filtered.length > FALLBACK_WINDOW_SIZE;

  return (
    <>
      <IconSearchField inputRef={input} {...navigation.inputProps} {...search.inputProps} value={query} onChange={(event) => setQuery(event.target.value)}
        onClear={() => { setQuery(""); input.current?.focus(); }}
        aria-label={t("sidebar.searchAria")} placeholder={t("sidebar.searchPlaceholder")}
        containerClassName="mb-1.5" className="h-9 rounded-full" />
      <SearchSummary query={search.query} pending={search.pending} count={filtered.length} />
      <div ref={list} {...navigation.listProps} aria-label={label} className="max-h-64 overflow-y-auto">
        <Scrollbar compact />
        {useVirtual && Windowed ? <Windowed list={list} values={values} activeIndex={navigation.activeIndex}>{renderRow}</Windowed>
          : filtered.slice(sliceStart, sliceEnd).map((_, offsetIndex) => renderRow(sliceStart + offsetIndex))}
      </div>
      {fallbackTruncated ? (
        <p className="px-2 pt-1.5 text-center text-[11px] text-muted-foreground">
          {t("settings.timezoneFilterHint", { shown: sliceEnd - sliceStart, total: filtered.length })}
        </p>
      ) : null}
      {!filtered.length ? <p className="px-3 py-6 text-center text-xs text-muted-foreground">{t("settings.timezoneNoMatches")}</p> : null}
    </>
  );
}
