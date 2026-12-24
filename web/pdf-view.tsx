// PDF attachments on the mail page: the first page on the tile, every page in the viewer
// (owner, 2026-12-11 15:16 UTC). PDF.js is loaded only in the browser, and only when a
// mail has a PDF (web/pdf.ts).
import { useEffect, useRef, useState } from "react";
import { openPane } from "./wide.ts";
import type { drawPage as DrawPage, PDFDocumentProxy, pageSize as PageSize } from "./pdf.ts";

interface Loaded {
  document: PDFDocumentProxy;
  drawPage: typeof DrawPage;
  pageSize: typeof PageSize;
}

/** The PDFs of the open mail, read once each for its tile and its viewer. */
const open = new Map<string, { loaded: Promise<Loaded>; stop: AbortController }>();

function load(path: string): Promise<Loaded> {
  let entry = open.get(path);
  if (!entry) {
    const stop = new AbortController();
    const loaded = import("./pdf.ts").then(async ({ openPdf, drawPage, pageSize }) => ({
      document: await openPdf(path, stop.signal),
      drawPage,
      pageSize,
    }));
    entry = { loaded, stop };
    open.set(path, entry);
  }
  return entry.loaded;
}

/** Ends the reads and frees the PDFs of a mail whose page is left. */
export function closePdfs(): void {
  // web/pdf.ts frees a document when its read is aborted.
  for (const { stop } of open.values()) stop.abort();
  open.clear();
}

export type PdfState =
  | { status: "loading" }
  | { status: "ready"; loaded: Loaded; pages: number }
  | { status: "failed" };

/** The PDF at `path` (`/api/web/mail/<id>/pdf/<index>`), once PDF.js has read it. */
export function usePdf(path: string | null): PdfState {
  const [state, setState] = useState<PdfState>({ status: "loading" });
  useEffect(() => {
    if (path === null || import.meta.env.SSR) return;
    let live = true;
    load(path)
      .then((loaded) => {
        if (live) setState({ status: "ready", loaded, pages: loaded.document.numPages });
        return undefined;
      })
      // Not a PDF, one with a password, or not readable: the tile shows a file.
      .catch(() => {
        if (live) setState({ status: "failed" });
      });
    return () => {
      live = false;
    };
  }, [path]);
  return state;
}

/**
 * Page `number` of a PDF on a canvas. It is drawn, at the width its box gives it, when it
 * comes within 400 px of what its scroll box (`data-pdf-scroll`) or the window shows, and
 * emptied again when it is 2,000 px away, so a long PDF holds only the pages near the
 * screen. `fit` keeps it inside its box (a tile); otherwise it is as wide as its box (the
 * viewer) and keeps its height while empty.
 */
export function PdfPage({
  loaded,
  number,
  fit,
}: {
  loaded: Loaded;
  number: number;
  fit?: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current;
    const box = element?.parentElement;
    if (!element || !box) return;
    // The margins below reach beyond the element that scrolls only when it is the root.
    const root = element.closest("[data-pdf-scroll]") ?? openPane();
    let drawing: ReturnType<Loaded["drawPage"]> | null = null;
    let stopped = false;
    // The page's own proportions, so the list does not jump while pages are drawn.
    loaded
      .pageSize(loaded.document, number)
      .then(({ width, height }) => {
        if (!stopped) element.style.aspectRatio = `${width} / ${height}`;
        return undefined;
      })
      .catch(() => {});
    const near = new IntersectionObserver(
      (entries) => {
        if (drawing || !entries.some((entry) => entry.isIntersecting)) return;
        // The tile's button pads the page inside its box.
        const style = getComputedStyle(box);
        const width =
          box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        drawing = loaded.drawPage(loaded.document, number, element, width);
        // A page PDF.js cannot draw, or a drawing cancelled, stays blank.
        drawing.done.catch(() => {});
      },
      { root, rootMargin: "400px" },
    );
    const far = new IntersectionObserver(
      (entries) => {
        if (!drawing || entries.some((entry) => entry.isIntersecting)) return;
        drawing.cancel();
        drawing = null;
        // An empty canvas frees its pixels.
        element.width = 0;
        element.height = 0;
      },
      { root, rootMargin: "2000px" },
    );
    near.observe(box);
    far.observe(box);
    return () => {
      stopped = true;
      near.disconnect();
      far.disconnect();
      drawing?.cancel();
    };
  }, [loaded, number]);
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className={
        fit
          ? "h-auto max-h-full w-auto max-w-full bg-white"
          : // A4's proportions until the page's own are read.
            "block aspect-[1/1.414] h-auto w-full bg-white"
      }
    />
  );
}

/** Pages the viewer draws at most; a longer PDF says so after them. */
export const PDF_PAGES = 100;
