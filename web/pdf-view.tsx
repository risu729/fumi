// PDF attachments: how many pages one has, and every page in the viewer (owner, 2026-12-11
// 15:16 UTC). PDF.js is loaded only in the browser, and only when a
// mail has a PDF (web/pdf.ts).
import { useEffect, useRef, useState } from "react";
import { openPane } from "./wide.ts";
import type { drawPage as DrawPage, PDFDocumentProxy, pageSize as PageSize } from "./pdf.ts";

interface Loaded {
  document: PDFDocumentProxy;
  drawPage: typeof DrawPage;
  pageSize: typeof PageSize;
}

/** A PDF being shown somewhere: read once for the strip of its mail and the viewer. */
interface Entry {
  loaded: Promise<Loaded>;
  stop: AbortController;
  users: number;
  /** Bytes read so far. */
  read: number;
  hear: Set<(read: number) => void>;
}
const open = new Map<string, Entry>();

function hold(path: string): Entry {
  let entry = open.get(path);
  if (!entry) {
    const stop = new AbortController();
    const hear: Entry["hear"] = new Set();
    const loaded = import("./pdf.ts").then(async ({ openPdf, drawPage, pageSize }) => ({
      document: await openPdf(path, stop.signal, (read) => {
        made.read = read;
        for (const say of hear) say(read);
      }),
      drawPage,
      pageSize,
    }));
    const made: Entry = { loaded, stop, users: 0, read: 0, hear };
    entry = made;
    open.set(path, entry);
    // One that could not be read is read again the next time it is asked for.
    loaded.catch(() => {
      if (open.get(path) === made) open.delete(path);
    });
  }
  entry.users += 1;
  return entry;
}

/** Ends the read and frees the PDF once nothing shows it any more. */
function release(path: string, entry: Entry) {
  entry.users -= 1;
  if (entry.users > 0) return;
  // web/pdf.ts frees a document when its read is aborted.
  entry.stop.abort();
  if (open.get(path) === entry) open.delete(path);
}

export type PdfState =
  | { status: "loading"; read: number }
  | { status: "ready"; loaded: Loaded; pages: number }
  | { status: "failed" };

/** The PDF at `path` (`/api/web/mail/<id>/pdf/<index>`), once PDF.js has read it. */
export function usePdf(path: string | null): PdfState {
  const [state, setState] = useState<PdfState>({ status: "loading", read: 0 });
  useEffect(() => {
    if (path === null || import.meta.env.SSR) return;
    let live = true;
    const entry = hold(path);
    const hear = (read: number) => setState({ status: "loading", read });
    if (entry.read > 0) hear(entry.read);
    entry.hear.add(hear);
    entry.loaded
      .then((loaded) => {
        if (live) setState({ status: "ready", loaded, pages: loaded.document.numPages });
        return undefined;
      })
      // Not a PDF, one with a password, or not readable: it is shown as a file.
      .catch(() => {
        if (live) setState({ status: "failed" });
      });
    return () => {
      live = false;
      entry.hear.delete(hear);
      release(path, entry);
    };
  }, [path]);
  return state;
}

/**
 * Page `number` of a PDF on a canvas. It is drawn, at the width its box gives it, when it
 * comes within 400 px of what its scroll box (`data-pdf-scroll`) or the window shows, and
 * emptied again when it is 2,000 px away, so a long PDF holds only the pages near the
 * screen. It is as wide as its box and keeps its height while empty.
 */
export function PdfPage({ loaded, number }: { loaded: Loaded; number: number }) {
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
        drawing = loaded.drawPage(loaded.document, number, element, box.clientWidth);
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
      // A4's proportions until the page's own are read.
      className="block aspect-[1/1.414] h-auto w-full bg-white"
    />
  );
}

/** Pages the viewer draws at most; a longer PDF says so after them. */
export const PDF_PAGES = 100;
