// A mail's files: the strip over its text, and the viewer that both the strip and a row's
// paperclip open (ADR 0030, docs/web-client.md#files-of-a-mail).
import { Link } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import ArrowRight from "lucide-react/icons/arrow-right";
import ChevronRight from "lucide-react/icons/chevron-right";
import Download from "lucide-react/icons/download";
import X from "lucide-react/icons/x";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import type { MailPage } from "../src/web/web-context.ts";
import { getMailFiles } from "./mail.ts";
import { PDF_PAGES, PdfPage, usePdf } from "./pdf-view.tsx";
import { useShortcuts } from "./shortcuts.ts";
import { size, sizeSoFar } from "./size.ts";

type MailFile = MailPage["attachments"][number];

const nameOf = (file: MailFile) => file.name ?? "(no name)";

/** `PDF` for `report.pdf`: what stands for a file. */
const typeOf = (file: MailFile) =>
  /\.([A-Za-z0-9]{1,5})$/.exec(file.name ?? "")?.[1]?.toUpperCase() ?? "FILE";

/** The largest PDF read only to say how many pages it has. */
const COUNTED_BYTES = 5_000_000;

/**
 * The files over the mail's text, side by side: a type or the picture itself, the name and
 * the size. A tap opens the viewer, whose files a finger or the arrow keys move between.
 */
export function FileStrip({ files }: { files: MailFile[] }) {
  const [shown, setShown] = useState<number | null>(null);
  useShortcuts("mail", { f: () => setShown(0) });
  return (
    <section aria-label="Attachments" className="mt-2.5">
      <ul className="-mx-4 flex gap-2 overflow-x-auto overscroll-x-contain px-4 lg:-mx-5 lg:px-5">
        {files.map((file, index) => (
          <li
            // The list never changes while the page is shown; names can repeat.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className="flex h-14 max-w-80 min-w-0 shrink-0 grow basis-[212px] items-center rounded-xl border border-line"
          >
            <Chip file={file} onOpen={() => setShown(index)} />
          </li>
        ))}
      </ul>
      {shown === null ? null : (
        <FileViewer files={files} first={shown} onClosed={() => setShown(null)} />
      )}
    </section>
  );
}

function Chip({ file, onOpen }: { file: MailFile; onOpen: () => void }) {
  const name = nameOf(file);
  // A part declared as an image whose bytes are none: the route answers 404.
  const [broken, setBroken] = useState(false);
  const picture = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // The server's HTML can have failed to load it before this page's script ran.
    const image = picture.current;
    if (image?.complete && image.naturalWidth === 0) setBroken(true);
  }, []);
  const pdf = usePdf(file.size <= COUNTED_BYTES ? file.pdf : null);
  const pages = pdf.status === "ready" ? pdf.pages : null;
  return (
    <>
      <button
        type="button"
        aria-label={`Show ${name}`}
        title={name}
        onClick={onOpen}
        className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-xl pl-2.5 text-left hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
      >
        <span className="flex h-10 w-9 shrink-0 items-center justify-center overflow-hidden rounded bg-hover text-[10px] font-semibold text-muted">
          {file.image !== null && !broken ? (
            <img
              ref={picture}
              src={file.image}
              alt=""
              onError={() => setBroken(true)}
              className="size-full object-cover"
            />
          ) : (
            typeOf(file)
          )}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[13px] leading-[18px] font-semibold">{name}</span>
          <span className="block text-xs leading-[17px] text-muted tabular-nums">
            {pages === null ? "" : `${pages} ${pages === 1 ? "page" : "pages"} · `}
            {size(file.size)}
          </span>
        </span>
      </button>
      {file.download ? (
        // The Worker's `Content-Disposition` names the file and makes the browser save it:
        // the page stays.
        <a
          href={file.download}
          aria-label={`Download ${name}`}
          title="Download"
          className="mr-1 flex size-11 shrink-0 items-center justify-center rounded-xl text-muted hover:bg-hover hover:text-text"
        >
          <Download aria-hidden="true" size={19} strokeWidth={1.8} />
        </a>
      ) : null}
    </>
  );
}

/** What the viewer says of the mail when a list opened it, and leads to. */
export interface FilesOf {
  id: string;
  from: string;
  title: string;
}

/** The viewer over a list: the row knows how many files its mail has, not which. */
export function MailFiles({ mail, onClosed }: { mail: FilesOf; onClosed: () => void }) {
  const [files, setFiles] = useState<MailFile[] | "loading" | "failed">("loading");
  // Asked again as a new object.
  const [asked, setAsked] = useState(() => ({ data: { id: mail.id } }));
  useEffect(() => {
    let live = true;
    getMailFiles(asked)
      .then((read) => {
        if (live) setFiles(read ?? "failed");
        return undefined;
      })
      .catch(() => {
        if (live) setFiles("failed");
      });
    return () => {
      live = false;
    };
  }, [asked]);
  if (typeof files !== "string" && files.length > 0)
    return <FileViewer key="files" files={files} first={0} mail={mail} onClosed={onClosed} />;
  return (
    <FileViewer key="files" files={[]} first={0} mail={mail} onClosed={onClosed}>
      {files === "loading" ? (
        <output>Loading the files</output>
      ) : files === "failed" ? (
        <>
          <p role="alert">The files could not be loaded.</p>
          <button
            type="button"
            onClick={() => {
              setFiles("loading");
              setAsked({ ...asked });
            }}
            className={BUTTON}
          >
            Try again
          </button>
        </>
      ) : (
        // A row counts the parts; the mail's page leaves out those its HTML shows.
        <p>The mail shows its files in its text.</p>
      )}
    </FileViewer>
  );
}

const BUTTON =
  "mt-3.5 flex h-12 items-center rounded-xl bg-white px-5 text-[15px] font-semibold text-black hover:opacity-90";
const ICON_BUTTON =
  "flex size-11 shrink-0 items-center justify-center rounded-xl hover:bg-white/15";
const ARROW =
  "absolute top-1/2 z-[1] -mt-[26px] hidden size-[52px] items-center justify-center rounded-full bg-[#2a2e32] hover:bg-[#3a3f44] aria-disabled:opacity-30 lg:flex";

/**
 * Files over the whole window, dark in either theme, one beside the other: a swipe, the
 * left and right arrow keys, the round buttons of a wide window and the types at the foot
 * move between them. An image is as large as it fits, a PDF's pages lie one below the
 * other, and anything else says that it has no preview. Two fingers enlarge, as on any
 * page. Escape, and the back gesture on Android, close it.
 */
function FileViewer(props: {
  files: MailFile[];
  first: number;
  /** Set when a list opened it: its foot then leads to the mail. */
  mail?: FilesOf;
  onClosed: () => void;
  /** Said in place of the files when there are none. */
  children?: ReactNode;
}) {
  const { files, mail } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const track = useRef<HTMLUListElement>(null);
  const types = useRef<HTMLUListElement>(null);
  const [index, setIndex] = useState(props.first);
  // A PDF is read once it is looked at, and kept while the viewer is open.
  const [seen, setSeen] = useState<ReadonlySet<number>>(() => new Set([props.first]));
  if (!seen.has(index)) setSeen(new Set(seen).add(index));
  const file = files[index];
  const many = files.length > 1;

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, []);
  const { length } = files;
  const resting = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef(props.first);
  // Its place is in pixels: a new width (a phone turned, a window resized) keeps the file.
  useEffect(() => {
    const element = track.current;
    if (!element || length === 0) return;
    const place = () => {
      // The browser may have snapped to another one first; that was nobody's choice.
      clearTimeout(resting.current);
      element.scrollTo({ left: current.current * element.clientWidth, behavior: "instant" });
    };
    const sized = new ResizeObserver(place);
    sized.observe(element);
    return () => {
      sized.disconnect();
      clearTimeout(resting.current);
    };
  }, [length]);
  // The file has the focus, so that up, down and space scroll it; a button that was
  // pressed to get here keeps it.
  const pressed = useRef(false);
  useEffect(() => {
    current.current = index;
    if (length === 0) return;
    if (!pressed.current)
      track.current?.children[index]
        ?.querySelector<HTMLElement>("[data-pdf-scroll]")
        ?.focus({ preventScroll: true });
    pressed.current = false;
    types.current?.children[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index, length]);

  const go = (to: number, button: boolean) => {
    const element = track.current;
    if (!element || to < 0 || to >= length || to === index) return;
    pressed.current = button;
    setIndex(to);
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollTo({ left: to * element.clientWidth, behavior: still ? "instant" : "smooth" });
  };
  // A swipe is the browser's own scroll; the file it comes to rest on is the one shown.
  const onScroll = () => {
    clearTimeout(resting.current);
    resting.current = setTimeout(() => {
      const element = track.current;
      if (element?.clientWidth) setIndex(Math.round(element.scrollLeft / element.clientWidth));
    }, 100);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    go(index + (event.key === "ArrowRight" ? 1 : -1), false);
  };
  const name = file ? nameOf(file) : "Files";
  return (
    <dialog
      ref={dialog}
      onClose={props.onClosed}
      onKeyDown={onKeyDown}
      aria-label={name}
      data-files
      className="m-0 size-full max-h-none max-w-none bg-[#0b0c0d] p-0 text-white scheme-dark backdrop:bg-[#0b0c0d]"
    >
      <div className="flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center gap-1 px-1.5">
          <button
            type="button"
            aria-label="Close"
            title="Close"
            onClick={() => dialog.current?.close()}
            className={ICON_BUTTON}
          >
            <X aria-hidden="true" size={22} strokeWidth={1.8} />
          </button>
          <div aria-live="polite" aria-atomic="true" className="flex min-w-0 flex-1 items-center">
            {file ? (
              <p className="min-w-0 flex-1">
                <span className="block truncate text-[15px] leading-5 font-semibold">{name}</span>
                <span className="block text-xs leading-4 text-white/70 tabular-nums">
                  {size(file.size)}
                </span>
              </p>
            ) : null}
            {many ? (
              <p className="shrink-0 px-1.5 text-[13px] text-white/70 tabular-nums">
                {`${index + 1} of ${length}`}
              </p>
            ) : null}
          </div>
          {file?.download ? (
            <a
              href={file.download}
              aria-label={`Download ${name}`}
              title="Download"
              className={ICON_BUTTON}
            >
              <Download aria-hidden="true" size={21} strokeWidth={1.8} />
            </a>
          ) : null}
        </header>
        {file ? (
          <div className="relative min-h-0 flex-1">
            {many ? (
              <>
                <button
                  type="button"
                  aria-label="Previous file"
                  title="Previous file (left arrow)"
                  aria-disabled={index === 0}
                  onClick={() => go(index - 1, true)}
                  className={`${ARROW} left-5`}
                >
                  <ArrowLeft aria-hidden="true" size={24} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  aria-label="Next file"
                  title="Next file (right arrow)"
                  aria-disabled={index === length - 1}
                  onClick={() => go(index + 1, true)}
                  className={`${ARROW} right-5`}
                >
                  <ArrowRight aria-hidden="true" size={24} strokeWidth={1.8} />
                </button>
              </>
            ) : null}
            <ul
              ref={track}
              onScroll={onScroll}
              className="flex h-full snap-x snap-mandatory overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
            >
              {files.map((one, at) => (
                <li
                  // oxlint-disable-next-line react/no-array-index-key -- As in the strip.
                  key={at}
                  aria-label={nameOf(one)}
                  inert={at !== index}
                  className="h-full w-full shrink-0 snap-center snap-always"
                >
                  <div
                    role="document"
                    aria-label={nameOf(one)}
                    data-pdf-scroll
                    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- It scrolls by the keys.
                    tabIndex={0}
                    className="flex h-full flex-col overflow-y-auto overscroll-y-contain px-2 pb-3 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white/70"
                  >
                    {one.image !== null && Math.abs(at - index) <= 1 ? (
                      <Picture file={one} path={one.image} />
                    ) : one.pdf !== null && seen.has(at) ? (
                      <Pdf file={one} path={one.pdf} />
                    ) : one.image === null && one.pdf === null ? (
                      <NoPreview file={one} why="This type has no preview." />
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="m-auto flex flex-col items-center px-6 text-center text-[15px]">
            {props.children}
          </div>
        )}
        {many ? (
          <div className="shrink-0 overflow-x-auto px-3 py-2 [scrollbar-width:none]">
            <ul ref={types} aria-label="Files of this mail" className="mx-auto flex w-max gap-2">
              {files.map((one, at) => (
                // oxlint-disable-next-line react/no-array-index-key -- As in the strip.
                <li key={at}>
                  <button
                    type="button"
                    aria-label={`File ${at + 1}: ${nameOf(one)}`}
                    title={nameOf(one)}
                    aria-current={at === index}
                    onClick={() => go(at, true)}
                    className="h-11 w-[52px] rounded-lg border-2 border-transparent bg-[#2a2e32] text-[11px] font-semibold text-white/75 hover:text-white aria-[current=true]:border-white aria-[current=true]:text-white"
                  >
                    {typeOf(one)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {mail ? (
          <Link
            to="/m/$id"
            params={{ id: mail.id }}
            onClick={() => dialog.current?.close()}
            className="flex min-h-14 shrink-0 items-center gap-2.5 border-t border-[#2a2e32] px-4 py-1.5 hover:bg-white/10"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] leading-[18px] text-white/70">
                {mail.from}
              </span>
              <span className="block truncate text-sm leading-5">{mail.title}</span>
            </span>
            <span className="shrink-0 text-sm font-semibold">Open mail</span>
            <ChevronRight aria-hidden="true" size={18} strokeWidth={1.8} className="shrink-0" />
          </Link>
        ) : null}
      </div>
    </dialog>
  );
}

/** A file that is still read: how much of it has come, when that is known. */
function Waiting({ file, read }: { file: MailFile; read: number | null }) {
  return (
    <div className="relative mx-auto flex min-h-[60%] w-full max-w-[640px] flex-col items-center justify-center gap-3 bg-[#1c1f22] text-sm text-white/85">
      {/* Said once: the count changes many times a second. */}
      <output className="sr-only">Loading</output>
      <span aria-hidden="true" className="tabular-nums">
        {read === null ? "Loading" : `Loading ${sizeSoFar(read, file.size)}`}
      </span>
      {read === null || file.size === 0 ? null : (
        <span aria-hidden="true" className="h-1 w-44 overflow-hidden rounded-full bg-[#3a3f44]">
          <span
            className="block h-full bg-white"
            style={{ width: `${Math.min(100, (read / file.size) * 100)}%` }}
          />
        </span>
      )}
    </div>
  );
}

function Picture({ file, path }: { file: MailFile; path: string }) {
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  if (state === "failed") return <NoPreview file={file} why="This file cannot be shown." />;
  return (
    <>
      {state === "loading" ? <Waiting file={file} read={null} /> : null}
      <img
        src={path}
        alt={nameOf(file)}
        onLoad={() => setState("ready")}
        onError={() => setState("failed")}
        className={state === "ready" ? "m-auto max-h-full max-w-full object-contain" : "size-0"}
      />
    </>
  );
}

/** Every page of a PDF, up to `PDF_PAGES`, each drawn when it comes near the screen. */
function Pdf({ file, path }: { file: MailFile; path: string }) {
  const pdf = usePdf(path);
  if (pdf.status === "failed") return <NoPreview file={file} why="This file cannot be shown." />;
  if (pdf.status === "loading") return <Waiting file={file} read={pdf.read} />;
  const pages = Math.min(pdf.pages, PDF_PAGES);
  return (
    <>
      <ol className="mx-auto flex w-full max-w-[900px] flex-col gap-3">
        {Array.from({ length: pages }, (_, index) => (
          <li key={index} aria-label={`Page ${index + 1} of ${pdf.pages}`}>
            <PdfPage loaded={pdf.loaded} number={index + 1} />
          </li>
        ))}
      </ol>
      {pdf.pages > pages ? (
        <p className="mt-4 text-center text-sm text-white/70">
          {`The first ${pages} of ${pdf.pages} pages are shown. Download the file to read the rest.`}
        </p>
      ) : null}
    </>
  );
}

function NoPreview({ file, why }: { file: MailFile; why: string }) {
  return (
    <div className="m-auto flex max-w-full flex-col items-center px-4 text-center text-[15px] leading-[22px]">
      <p className="text-[17px] font-semibold wrap-anywhere">{nameOf(file)}</p>
      <p className="mt-1 text-white/85">{why}</p>
      {file.download ? (
        <a href={file.download} className={BUTTON}>
          {`Download ${size(file.size)}`}
        </a>
      ) : null}
    </div>
  );
}
