export interface ImageDimensions {
  width: number;
  height: number;
}

// The gateway appends this display hint only to owned media; external URLs keep their own fragment semantics.
export function signedImageDimensions(url?: string): ImageDimensions | undefined {
  if (!url?.startsWith("/api/media/")) return;
  const match = /^\/api\/media\/[^/?#]+\/[^/?#]+#nb-size=([1-9]\d{0,8})x([1-9]\d{0,8})$/.exec(url);
  if (match) return { width: Number(match[1]), height: Number(match[2]) };
}

export interface ImageRow {
  start: number;
  widths: number[];
  height: number;
}

export const IMAGE_GAP = 8;

// Only multi-image galleries need bounded ratios to keep neighboring tiles readable.
export function imageFrameRatio(image: ImageDimensions | null, gallerySize: number): number {
  if (!image) return 1.5;
  const ratio = image.width / image.height;
  return gallerySize === 1 ? ratio : Math.max(0.5, Math.min(3, ratio));
}

/** Choose ordered, equal-height rows for the gallery's at most four previews. */
export function layoutImageRows(
  images: (ImageDimensions | null)[],
  width: number,
  targetHeight: number,
  maxHeight: number,
): ImageRow[] {
  let best: ImageRow[] = [];
  let bestScore = Infinity;
  const ratios = images.map(image => imageFrameRatio(image, images.length));

  function visit(start: number, rows: ImageRow[], score: number) {
    if (start === images.length) {
      if (score < bestScore) { best = rows; bestScore = score; }
      return;
    }
    if (rows.length === 2) return;
    for (let end = start + 1; end <= images.length; end += 1) {
      const count = end - start;
      const rowRatios = ratios.slice(start, end);
      const ratioSum = rowRatios.reduce((sum, ratio) => sum + ratio, 0);
      const naturalHeight = Math.min(...images.slice(start, end).map((image, i) =>
        image ? Math.min(image.height, image.width / rowRatios[i]) : maxHeight));
      const height = Math.min((width - IMAGE_GAP * (count - 1)) / ratioSum, maxHeight, naturalHeight);
      const widths = rowRatios.map((ratio) => ratio * height);
      const unusedWidth = (width - ratioSum * height - IMAGE_GAP * (count - 1)) / width;
      const rowScore = count * (Math.log(height / targetHeight) ** 2 + unusedWidth ** 2) + 0.55;
      const lonelyLast = end === images.length && count === 1 && images.length > 2 ? 0.25 : 0;
      visit(end, [...rows, { start, widths, height }], score + rowScore + lonelyLast);
    }
  }

  visit(0, [], 0);
  return best;
}
