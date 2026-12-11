// PDF attachments on the mail page: the first page on the tile, every page in the viewer
// (owner, 2026-12-11 15:16 UTC). PDF.js is loaded only in the browser, and only when a
// mail has a PDF (web/pdf.ts).
import { useEffect, useRef, useState } from "react";
import type { drawPage as DrawPage, PDFDocumentProxy } from "./pdf.ts";

interface Loaded {
  document: PDFDocumentProxy;
  drawPage: typeof DrawPage;
}

/** The PDFs of the open mail, read once each for its tile and its viewer. */
const open = new Map<string, { loaded: Promise<Loaded>; stop: AbortController }>();

function load(path: string): Promise<Loaded> {
  let entry = open.get(path);
  if (!entry) {
    const stop = new AbortController();
    const loaded = import("./pdf.ts").then(async ({ openPdf, drawPage }) => ({
      document: await openPdf(path, stop.signal),
      drawPage,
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
 * Page `number` of a PDF on a canvas, drawn at the width its box gives it once it is
 * near the screen. `fit` keeps it inside its box (a tile); otherwise it is as wide as
 * its box (the viewer).
 */
export function PdfPage(props: { loaded: Loaded; number: number; fit?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const element = canvas.current;
    const box = element?.parentElement;
    if (!element || !box) return;
    let done = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (done || !entries.some((entry) => entry.isIntersecting)) return;
        done = true;
        observer.disconnect();
        props.loaded.drawPage(props.loaded.document, props.number, element, box.clientWidth).then(
          () => setDrawn(true),
          () => {},
        );
      },
      { rootMargin: "400px" },
    );
    observer.observe(box);
    return () => {
      done = true;
      observer.disconnect();
    };
  }, [props.loaded, props.number]);
  return (
    <canvas
      ref={canvas}
      aria-hidden="true"
      className={
        props.fit
          ? "h-auto max-h-full w-auto max-w-full bg-white"
          : `block h-auto w-full bg-white ${drawn ? "" : "aspect-[1/1.414]"}`
      }
    />
  );
}

/** Pages the viewer draws at most; a longer PDF says so after them. */
export const PDF_PAGES = 100;
