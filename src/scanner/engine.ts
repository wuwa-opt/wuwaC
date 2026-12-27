import { createWorker, PSM, type Page, type Worker } from 'tesseract.js';
import { panelRect } from './layout.ts';
import type { OcrWord } from './parse.ts';
import { locateUpgradeButton, readPanel, type OcrFn, type PanelRead, type ParseFn, type PixelFn } from './pipeline.ts';

/**
 * Scanner layer, browser side: binds the pure pass plan (pipeline.ts)
 * to a small pool of tesseract.js workers, plus a canvas for its pixel
 * checks (the filter tag's box, the gold "Equipped by" line). Each
 * tesseract worker is its
 * own Web Worker, so recognition never blocks the UI; this module only
 * queues frames. One frame runs start-to-finish on one worker because the
 * passes switch worker-level parameters (page-segmentation mode, digit
 * whitelist) between calls.
 *
 * All runtime files come from our own origin (`__WUWA_OCR_DIR__`, served
 * by the vite.config.ts `ocrAssets` plugin) — never a CDN. tesseract.js's
 * built-in IndexedDB cache is OFF: it writes to idb-keyval's unprefixed
 * `keyval-store` database, and this origin is shared with other Pages
 * repos. The service worker's `wuwa-ocr` cache keeps the files instead.
 */

export interface FrameRead extends PanelRead {
  width: number;
  height: number;
}

/** OCR + parse one screenshot/frame (passes 1–5). Rejects if the image cannot be decoded. */
export type FrameReader = (image: Blob, parse: ParseFn) => Promise<FrameRead>;

export interface ScanEngine {
  read: FrameReader;
  terminate: () => Promise<void>;
}

function ocrBaseUrl(): string {
  // Absolute: tesseract's worker runs from a blob: URL, where relative paths do not resolve.
  return new URL(`${import.meta.env.BASE_URL}${__WUWA_OCR_DIR__}`, window.location.href).href;
}

function pageWords(page: Page): OcrWord[] {
  return (page.blocks ?? [])
    .flatMap((b) => b.paragraphs)
    .flatMap((p) => p.lines)
    .flatMap((l) => l.words)
    .map((w) => ({ text: w.text, confidence: w.confidence, bbox: w.bbox }));
}

function bindOcr(worker: Worker, image: Blob, bitmap: ImageBitmap, scratch: HTMLCanvasElement): OcrFn {
  const ctx = scratch.getContext('2d');
  return async (rect, mode) => {
    await worker.setParameters({
      tessedit_pageseg_mode: mode === 'sparse' ? PSM.SPARSE_TEXT : mode === 'line' || mode === 'tag' ? PSM.SINGLE_LINE : PSM.SINGLE_BLOCK,
      tessedit_char_whitelist: mode === 'digits' ? '0123456789.%' : '',
      // A canvas crop carries no DPI, and tesseract logs "Estimating resolution" to the
      // console for each one. A fixed DPI left all 62 tag and 22 grid-bar fixture reads unchanged.
      user_defined_dpi: mode === 'tag' ? '300' : '',
    });
    if (mode !== 'tag') {
      const { data } = await worker.recognize(image, { rectangle: rect }, { blocks: true });
      return pageWords(data);
    }
    // The tag: a crop of the decoded frame, so the worker decodes a few KB instead of the frame.
    if (scratch.width !== rect.width) scratch.width = rect.width;
    if (scratch.height !== rect.height) scratch.height = rect.height;
    if (ctx !== null) {
      ctx.clearRect(0, 0, rect.width, rect.height);
      ctx.drawImage(bitmap, rect.left, rect.top, rect.width, rect.height, 0, 0, rect.width, rect.height);
    }
    const { data } = await worker.recognize(scratch, {}, { blocks: true });
    return pageWords(data).map((w) => ({
      ...w,
      bbox: { x0: w.bbox.x0 + rect.left, y0: w.bbox.y0 + rect.top, x1: w.bbox.x1 + rect.left, y1: w.bbox.y1 + rect.top },
    }));
  };
}

/** Pixels of one region of the decoded frame, via a reused canvas (main thread; regions are small). */
function bindPixels(bitmap: ImageBitmap, scratch: HTMLCanvasElement = document.createElement('canvas')): PixelFn {
  const ctx = scratch.getContext('2d', { willReadFrequently: true });
  return (rect) => {
    if (ctx === null) return Promise.reject(new Error('No 2D canvas available to check the image.'));
    if (scratch.width !== rect.width) scratch.width = rect.width;
    if (scratch.height !== rect.height) scratch.height = rect.height;
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.drawImage(bitmap, rect.left, rect.top, rect.width, rect.height, 0, 0, rect.width, rect.height);
    const { data } = ctx.getImageData(0, 0, rect.width, rect.height);
    return Promise.resolve({ width: rect.width, height: rect.height, data });
  };
}

interface WorkerSlot {
  worker: Worker;
  ocrCanvas: HTMLCanvasElement;
  pixelCanvas: HTMLCanvasElement;
}

/** Start `size` OCR workers (each loads the ~3 MB core + ~3 MB model once). */
export async function createScanEngine(size = 2): Promise<ScanEngine> {
  const base = ocrBaseUrl();
  if (!Number.isInteger(size) || size < 1) throw new Error('OCR needs at least one worker.');
  const started = await Promise.allSettled(
    Array.from({ length: size }, async () => ({
      ocrCanvas: document.createElement('canvas'),
      pixelCanvas: document.createElement('canvas'),
      worker: await createWorker('eng', 1, {
        workerPath: `${base}worker.min.js`,
        corePath: base,
        langPath: base.replace(/\/$/, ''),
        cacheMethod: 'none',
        gzip: true,
      }),
    })),
  );
  const slots: WorkerSlot[] = started.flatMap((s) => s.status === 'fulfilled' ? [s.value] : []);
  const failed = started.find((s) => s.status === 'rejected');
  if (failed) {
    await Promise.allSettled(slots.map((s) => s.worker.terminate()));
    throw failed.reason;
  }
  const idle = [...slots];
  const waiting: ((slot: WorkerSlot) => void)[] = [];
  const acquire = (): Promise<WorkerSlot> => {
    const free = idle.pop();
    return free !== undefined ? Promise.resolve(free) : new Promise((resolve) => waiting.push(resolve));
  };
  const release = (slot: WorkerSlot): void => {
    const next = waiting.shift();
    if (next !== undefined) next(slot);
    else idle.push(slot);
  };

  return {
    read: async (image, parse) => {
      // Decoded once per frame, for its size and the pixel checks (tesseract decodes the Blob itself).
      const slot = await acquire();
      let bitmap: ImageBitmap | undefined;
      try {
        bitmap = await createImageBitmap(image);
        const { width, height } = bitmap;
        const read = await readPanel(
          bindOcr(slot.worker, image, bitmap, slot.ocrCanvas),
          width,
          height,
          parse,
          bindPixels(bitmap, slot.pixelCanvas),
        );
        return { ...read, width, height };
      } finally {
        release(slot);
        bitmap?.close();
      }
    },
    terminate: async () => {
      await Promise.all(slots.map((s) => s.worker.terminate()));
    },
  };
}

/**
 * Small preview of the detail-panel band (the same `panelRect` pass 1
 * reads, placed the same way) as an object URL, for the review list.
 * Memory only; the caller revokes it.
 */
export async function panelThumbnail(image: Blob, height = 320): Promise<string | null> {
  const canvas = document.createElement('canvas');
  const frame = await createImageBitmap(image);
  try {
    const r = panelRect(frame.width, frame.height, await locateUpgradeButton(bindPixels(frame), frame.width, frame.height));
    const targetHeight = Math.max(1, Math.round(height));
    const targetWidth = Math.max(1, Math.round((r.width * targetHeight) / r.height));
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (ctx !== null) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(frame, r.left, r.top, r.width, r.height, 0, 0, targetWidth, targetHeight);
    }
  } finally {
    frame.close();
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', 0.8));
  return blob === null ? null : URL.createObjectURL(blob);
}
