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

export type { PDFDocumentProxy };

/**
 * The PDF at `path` (`/api/web/mail/<id>/pdf/<index>`), read by this page's script and
 * parsed in PDF.js's worker. PDF.js runs no script of the PDF: this build has no
 * scripting, its data files leave out the script engine (vite.config.ts), and it draws on
 * a canvas only. Aborting `signal` ends the read and frees the document.
 */
export async function openPdf(path: string, signal: AbortSignal): Promise<PDFDocumentProxy> {
  const response = await fetch(path, {
    headers: { "X-Requested-With": "XMLHttpRequest" },
    signal,
  });
  if (!response.ok) throw new Error(`pdf_${response.status}`);
  const task = getDocument({
    data: new Uint8Array(await response.arrayBuffer()),
    enableXfa: false,
    cMapUrl: `${data}cmaps/`,
    standardFontDataUrl: `${data}standard_fonts/`,
    wasmUrl: `${data}wasm/`,
    iccUrl: `${data}iccs/`,
  });
  signal.addEventListener("abort", () => void task.destroy());
  return task.promise;
}

/**
 * Draws page `number` (from 1) on `canvas`, `width` CSS pixels wide, sharp on the
 * screen's pixels. The canvas keeps the page's proportions.
 */
export async function drawPage(
  document: PDFDocumentProxy,
  number: number,
  canvas: HTMLCanvasElement,
  width: number,
): Promise<void> {
  const page = await document.getPage(number);
  const scale = width / page.getViewport({ scale: 1 }).width;
  const viewport = page.getViewport({ scale: scale * window.devicePixelRatio });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  await page.render({ canvas, viewport }).promise;
}
