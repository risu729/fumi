/// <reference types="vite/client" />
// PDF attachments drawn in the page by PDF.js (owner, 2026-12-11 15:16 UTC). The mail
// page imports this module only in the browser, when a mail has a PDF: PDF.js and its
// worker are not part of the page's first load or of the Worker.
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, version } from "pdfjs-dist";
// `?url`: Vite emits the worker as a file of the build and gives its path.
// oxlint-disable-next-line import/default -- The linter reads the module, not its URL.
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = worker;

/** Where vite.config.ts copies PDF.js's data files. */
const data = `/assets/pdfjs-${version}/`;

/**
 * The most pixels one page's canvas holds (2048 × 2048, 16 MB): a tall page is drawn
 * less sharp rather than past the browser's canvas limit, where it would stay blank.
 */
const MAX_CANVAS_PIXELS = 2048 * 2048;

export type { PDFDocumentProxy };

/**
 * The PDF at `path` (`/api/web/mail/<id>/pdf/<index>`), read by this page's script and
 * parsed in PDF.js's worker. PDF.js runs no script of the PDF: fumi never loads its
 * scripting module (`pdf.sandbox.mjs`), whose script engine the build leaves out
 * (vite.config.ts), and only canvases reach the page. Aborting `signal` ends the read
 * and frees the document and its worker. `onRead` hears how many bytes have come so far.
 */
export async function openPdf(
  path: string,
  signal: AbortSignal,
  onRead: (bytes: number) => void,
): Promise<PDFDocumentProxy> {
  const response = await fetch(path, {
    headers: { "X-Requested-With": "XMLHttpRequest" },
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`pdf_${response.status}`);
  let read = 0;
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        read += chunk.byteLength;
        onRead(read);
        controller.enqueue(chunk);
      },
    }),
  );
  const bytes = new Uint8Array(await new Response(counted).arrayBuffer());
  signal.throwIfAborted();
  const task = getDocument({
    data: bytes,
    cMapUrl: `${data}cmaps/`,
    standardFontDataUrl: `${data}standard_fonts/`,
    wasmUrl: `${data}wasm/`,
    iccUrl: `${data}iccs/`,
  });
  signal.addEventListener("abort", () => void task.destroy());
  try {
    return await task.promise;
  } catch (error) {
    // Not a PDF, or one with a password: its worker goes now.
    void task.destroy();
    throw error;
  }
}

/** The size page `number` (from 1) has at a scale of 1, for its place before it is drawn. */
export async function pageSize(document: PDFDocumentProxy, number: number) {
  const { width, height } = (await document.getPage(number)).getViewport({ scale: 1 });
  return { width, height };
}

/**
 * Draws page `number` on `canvas`, `width` CSS pixels wide, sharp on the screen's pixels
 * up to `MAX_CANVAS_PIXELS`. `cancel` stops a drawing that is no longer wanted.
 */
export function drawPage(
  document: PDFDocumentProxy,
  number: number,
  canvas: HTMLCanvasElement,
  width: number,
): { done: Promise<void>; cancel: () => void } {
  let cancelled = false;
  let cancel = () => {
    cancelled = true;
  };
  const done = (async () => {
    const page = await document.getPage(number);
    // Cancelled while the page was read: the canvas is no longer this drawing's.
    if (cancelled) return;
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(
      (width / base.width) * window.devicePixelRatio,
      Math.sqrt(MAX_CANVAS_PIXELS / (base.width * base.height)),
    );
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const task = page.render({ canvas, viewport });
    cancel = () => task.cancel();
    try {
      await task.promise;
    } finally {
      // The page's parsed resources are not kept once it is drawn.
      page.cleanup();
    }
  })();
  return { done, cancel: () => cancel() };
}
