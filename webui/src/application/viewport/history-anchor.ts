export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

interface RowPosition<Row> {
  identity: Row;
  offsetTop: number;
  scrollTop: number;
}

interface HistoryGeometry<Row> {
  visibleRow(): RowPosition<Row> | null;
  offsetTop(identity: Row): number | null;
  jumpTo(top: number): void;
}

function clamp(top: number, max: number) {
  return Math.max(0, Math.min(max, top));
}

/** A matched row survives replay and later resizes. Height compensation is only for the next prepend. */
export class HistoryAnchor<Row> {
  private row: RowPosition<Row> | null = null;
  private prepend: { height: number; top: number } | null = null;

  constructor(private readonly geometry: HistoryGeometry<Row>) {}

  capture(row = this.geometry.visibleRow()) {
    this.row = row;
  }

  observe(view: ScrollMetrics) {
    // A shorter layout can clamp scrollTop and dispatch scroll before ResizeObserver runs.
    if (!this.row || view.scrollTop !== clamp(this.row.scrollTop, view.scrollHeight - view.clientHeight)) this.capture();
  }

  reset() {
    this.row = this.prepend = null;
  }

  beforePrepend(view: ScrollMetrics) {
    this.capture();
    this.prepend = this.row ? null : { height: view.scrollHeight, top: view.scrollTop };
  }

  releaseHeader(distance: number) {
    if (this.row) this.row.offsetTop += distance;
  }

  afterRender(view: ScrollMetrics | null, streamingTail: boolean) {
    const pending = this.prepend;
    this.prepend = null;
    if (!view || (!pending && streamingTail)) return;
    this.reconcile(view);
    if (pending && !this.row) {
      const delta = view.scrollHeight - pending.height;
      this.geometry.jumpTo(clamp(pending.top + delta, view.scrollHeight - view.clientHeight));
    }
  }

  reconcile(view: ScrollMetrics | null) {
    const row = this.row;
    if (!view || !row) return;
    const max = Math.max(0, view.scrollHeight - view.clientHeight);
    // A native scroll may precede its event. Never pull the reader back to an old row.
    if (Math.abs(view.scrollTop - Math.min(row.scrollTop, max)) >= 0.5) return this.capture();
    const offset = this.geometry.offsetTop(row.identity);
    if (offset === null) return this.capture(null);
    const delta = offset - row.offsetTop;
    if (Math.abs(delta) < 0.5) return;
    const requested = view.scrollTop + delta;
    const next = clamp(requested, max);
    this.geometry.jumpTo(next);
    row.scrollTop = view.scrollTop;
    row.offsetTop += requested - next;
  }
}
