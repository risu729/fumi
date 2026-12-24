import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import ArrowLeft from "lucide-react/icons/arrow-left";
import ChevronDown from "lucide-react/icons/chevron-down";
import Download from "lucide-react/icons/download";
import FileIcon from "lucide-react/icons/file";
import FileText from "lucide-react/icons/file-text";
import ImageIcon from "lucide-react/icons/image";
import X from "lucide-react/icons/x";
import { Suspense, useEffect, useId, useRef, useState } from "react";
import { LoadFailed } from "../load-failed.tsx";
import { MailStatePanel } from "../mail-state.tsx";
import { Code, Copyable, Glyph, Outcome } from "../mail-parts.tsx";
import { LaterConversation } from "../conversation.tsx";
import { darkenMail } from "../mail-dark.ts";
import { cutSideways, fitWidth, unfit, wrapLongLines } from "../mail-fit.ts";
import { MailInfo, useMailDetails } from "../mail-details.tsx";
import { Reservations } from "../reservations.tsx";
import { SignInLinks } from "../sign-in-link.tsx";
import { closePdfs, PDF_PAGES, PdfPage, usePdf } from "../pdf-view.tsx";
import { getConversation, getMail } from "../mail.ts";
import { Shell } from "../shell.tsx";
import { size } from "../size.ts";
import { receivedTime } from "../time.ts";
import { requestContext } from "../request-context.ts";
import { foldHtml, quotedHtml } from "../frame-quote.ts";
import { QuoteButton, ReplyText } from "../reply-text.tsx";
import { textLinks } from "../text-links.ts";
import { SenderLogo } from "../sender-logo.tsx";

export const Route = createFileRoute("/m/$id")({
  // `copy=code`: a notification's tap opened the page, which copies the code once
  // (docs/web-client.md#notifications) and drops the request from its address.
  validateSearch: (search: Record<string, unknown>): { copy?: "code" } =>
    search["copy"] === "code" ? { copy: "code" } : {},
  // The conversation is read beside the mail, which does not wait for it: its promise is
  // handed to the page (owner, 2026-12-24 11:30 UTC).
  loader: async ({ params }) => {
    // A failed request for it is a conversation that cannot be shown, not a failed page.
    const conversation = getConversation({ data: { id: params.id } }).catch(
      () => ({ status: "unavailable" }) as const,
    );
    return { ...(await getMail({ data: { id: params.id } })), conversation };
  },
  // The window's name is the mail's subject, written as text like the rest.
  head: ({ loaderData }) => ({
    meta:
      loaderData?.status === "ready" && loaderData.mail.subject
        ? [{ title: `${loaderData.mail.subject} · fumi` }]
        : [],
  }),
  component: MailPage,
  errorComponent: LoadFailed,
});

function MailPage() {
  const loaded = Route.useLoaderData();
  const router = useRouter();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  // A reload or a step back to this page copies nothing again. Only the search changes,
  // so the mail is not read again.
  const copyNow =
    search.copy === "code"
      ? () => void navigate({ to: ".", search: {}, replace: true, resetScroll: false })
      : undefined;
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="border-b border-line px-3 py-1.5">
          <Link
            to="/"
            aria-label="Back to the mail list"
            title="Back to the mail list"
            // Back in the app's history where there is one, so the list (or the search)
            // comes back as it was, at its place; else to the newest mail.
            onClick={(event) => {
              // A click that opens a new tab or window keeps the link's own address.
              if (
                !router.history.canGoBack() ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              event.preventDefault();
              router.history.back();
            }}
            className="flex size-11 items-center justify-center rounded-full text-muted hover:bg-hover"
          >
            <ArrowLeft aria-hidden="true" size={20} strokeWidth={1.8} />
          </Link>
        </header>
        {loaded.status === "ready" ? (
          <>
            {/* A new mail is a new page: no details of the one before stay open or loading. */}
            <Mail
              key={loaded.mail.id}
              mail={loaded.mail}
              now={loaded.now}
              timeZone={loaded.timeZone}
              copyNow={copyNow}
            />
            {/* A boundary of its own per mail: with one kept from the mail before, the
                navigation would wait for the conversation. */}
            <Suspense key={`conversation:${loaded.mail.id}`} fallback={null}>
              <LaterConversation conversation={loaded.conversation} subject={loaded.mail.subject} />
            </Suspense>
          </>
        ) : (
          <main className="px-5 py-6 text-sm text-muted">
            {loaded.status === "not_allowed"
              ? "This sign-in may not read mail."
              : loaded.status === "not_found"
                ? "There is no such mail."
                : "The mail could not be loaded. Reload to try again."}
          </main>
        )}
      </div>
    </Shell>
  );
}

type Loaded = Extract<Awaited<ReturnType<typeof getMail>>, { status: "ready" }>;

/** One mail. Every text here is the sender's: React writes it as text only. */
function Mail({
  mail,
  now,
  timeZone,
  copyNow,
}: {
  mail: Loaded["mail"];
  now: number;
  timeZone: string;
  /** Copies the code as the page opens (a notification's tap). */
  copyNow?: (() => void) | undefined;
}) {
  const received = receivedTime(mail.receivedAt, now, timeZone);
  // The HTML as its sender wrote it, or the text of the mail for a page that reads badly.
  const [asText, setAsText] = useState(false);
  // A mail treated as spam shows remote images only once the owner asks, for this viewing
  // (ADR 0019 decision 5): the mail they were shown for, so another mail starts held.
  const [imagesShownFor, setImagesShownFor] = useState<string | null>(null);
  const imagesHeld = mail.remoteImagesHeld && imagesShownFor !== mail.id;
  // How fumi handled it and how it arrived, which a tap on the sender opens in place (the
  // owner, 2026-12-11 17:13 UTC); the addresses and the outcome line stay on the page
  // (2026-12-12 03:15 UTC).
  const details = useMailDetails(mail.id);
  const infoId = useId();
  const sender = mail.from?.name ?? mail.from?.address ?? "Unknown sender";
  return (
    <main>
      <div className="border-b border-line px-5 py-4">
        <h1 className="text-xl font-semibold wrap-anywhere">{mail.subject || "(no subject)"}</h1>
        <p className="mt-2 flex items-center justify-between gap-3">
          <button
            type="button"
            aria-expanded={details.open !== null}
            aria-controls={details.open === null ? undefined : infoId}
            title="About this mail"
            onClick={() => (details.open === null ? details.show("sender") : details.close())}
            className="-ml-2 flex min-h-11 min-w-11 items-center gap-1 rounded-lg px-2 text-left wrap-anywhere hover:bg-hover"
          >
            <SenderLogo logo={mail.logo} />
            <span className="ml-0.5">
              <span className="text-[15px] font-semibold">{sender}</span>
              <span className="sr-only">, about this mail</span>
            </span>
            <ChevronDown
              aria-hidden="true"
              size={16}
              strokeWidth={2}
              className={`shrink-0 text-muted transition-transform ${details.open === null ? "" : "rotate-180"}`}
            />
          </button>
          {received && mail.receivedAt ? (
            <time
              dateTime={mail.receivedAt}
              className="shrink-0 text-[13px] text-muted tabular-nums"
            >
              {received.full}
            </time>
          ) : null}
        </p>
        <Addresses mail={mail} />
        {mail.outcome ? (
          <p className="mt-1.5 flex min-w-0 text-[14px]">
            <Outcome outcome={mail.outcome} />
          </p>
        ) : null}
        {mail.state ? (
          <MailStatePanel
            key={mail.id}
            id={mail.id}
            state={mail.state}
            now={now}
            timeZone={timeZone}
          />
        ) : null}
        {details.open === null ? null : <MailInfo id={infoId} state={details} />}
        {mail.code ? <Code code={mail.code} now={now} copyNow={copyNow} /> : null}
        {mail.signIn ? (
          <SignInLinks signIn={mail.signIn} receivedAt={mail.receivedAt} now={now} />
        ) : null}
        <Reservations reservations={mail.reservations} now={now} />
        {mail.html ? (
          <button
            type="button"
            aria-pressed={asText}
            onClick={() => setAsText(!asText)}
            className="mt-2 -ml-3 flex h-11 items-center rounded-full px-3 text-[13px] text-muted hover:bg-hover aria-pressed:font-medium aria-pressed:text-accent"
          >
            <Glyph icon={FileText} word="Text only" alone />
          </button>
        ) : null}
        {imagesHeld && !asText ? (
          <button
            type="button"
            onClick={() => setImagesShownFor(mail.id)}
            className="mt-2 -ml-3 flex h-11 items-center rounded-full px-3 text-[13px] text-muted hover:bg-hover"
          >
            <Glyph icon={ImageIcon} word="Show images" alone />
          </button>
        ) : null}
      </div>
      {mail.html && !asText ? (
        <MailFrame
          id={mail.id}
          showImages={mail.remoteImagesHeld && !imagesHeld}
          key={`${mail.id}:${imagesHeld}`}
        />
      ) : (
        <Body key={mail.id} body={mail.body} />
      )}
      {mail.attachments.length > 0 ? (
        // A new mail starts with its own tiles and frees the PDFs of the one before.
        <Attachments key={mail.id} files={mail.attachments} />
      ) : null}
      {/* The ID that fumi's MCP tools take, to name this mail to Claude or a bot (owner,
          2026-12-11 16:06 UTC). */}
      <footer className="border-t border-line px-5 py-2 text-[13px] text-muted">
        <Copyable value={mail.id} name="Copy mail ID" copied="Copied mail ID">
          <span className="min-w-0 wrap-anywhere">
            <span className="sr-only">Mail ID </span>
            <code className="font-mono">{mail.id}</code>
          </span>
        </Copyable>
      </footer>
    </main>
  );
}

/** Addresses of one field shown before "and N more": a mail to hundreds keeps its body near. */
const ADDRESSES_SHOWN = 10;

/**
 * The header's addresses, as a mail client shows them: the sender's address when its name
 * is the one above (the name alone is not who sent it), then every To, Cc and Bcc address,
 * the first ten of a field until its "and N more" is tapped, then the envelope recipient
 * when none of them is it.
 */
function Addresses({ mail }: { mail: Loaded["mail"] }) {
  const from = mail.from;
  const rows: [string, string[]][] = [
    ["From", from?.name && from.address && from.name !== from.address ? [from.address] : []],
    ["To", mail.to],
    ["Cc", mail.cc],
    ["Bcc", mail.bcc],
    // The address it arrived at, when the headers do not name it (owner, 2026-12-12 17:30
    // UTC: a mail with an empty To showed no recipient at all).
    ["Envelope to", mail.deliveredTo === null ? [] : [mail.deliveredTo]],
  ];
  const shown = rows.filter(([, addresses]) => addresses.length > 0);
  return shown.length ? (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[13px]">
      {shown.map(([word, addresses]) => (
        <div key={word} className="contents">
          <dt className="text-muted">{word}</dt>
          <dd className="min-w-0 wrap-anywhere">
            <AddressList addresses={addresses} />
          </dd>
        </div>
      ))}
    </dl>
  ) : null;
}

function AddressList({ addresses }: { addresses: string[] }) {
  const [all, setAll] = useState(false);
  const more = addresses.length - ADDRESSES_SHOWN;
  if (all || more <= 0) return addresses.join(", ");
  return (
    <>
      {`${addresses.slice(0, ADDRESSES_SHOWN).join(", ")} `}
      <button
        type="button"
        onClick={() => setAll(true)}
        className="-my-3 inline-flex h-11 items-center rounded-full px-1 font-medium text-accent hover:bg-hover"
      >
        {`and ${more} more`}
      </button>
    </>
  );
}

type Attachment = Loaded["mail"]["attachments"][number];

/** An attachment the viewer shows, as the tile found it can be shown. */
type Shown = { file: Attachment; as: "image" | "pdf" };

/**
 * The attachments as tiles, two in a row on a phone and three on a wider window: what the
 * file holds when fumi can show it (an image, whole, or a PDF's first page), which a tap
 * opens over the window, else a file icon with its extension, then its name and size and
 * a download button of 44 px. The owner asked to see attachments on opening the mail and
 * to enlarge them by a tap (2026-12-11 15:07 and 15:17 UTC).
 */
function Attachments({ files }: { files: Attachment[] }) {
  const [shown, setShown] = useState<Shown | null>(null);
  // The PDFs read for this mail go with its page.
  useEffect(() => closePdfs, []);
  return (
    <section aria-label="Attachments" className="border-t border-line px-3 py-3 md:px-5">
      <ul className="grid grid-cols-2 gap-2 md:grid-cols-3">
        {files.map((file, index) => (
          <li
            // The list never changes while the page is shown; names can repeat.
            // oxlint-disable-next-line react/no-array-index-key
            key={index}
            className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line"
          >
            <AttachmentTile file={file} open={(as) => setShown({ file, as })} />
          </li>
        ))}
      </ul>
      <Viewer shown={shown} close={() => setShown(null)} />
    </section>
  );
}

/** `PDF` for `report.pdf`: what an icon says of a file it cannot show. */
const extension = (name: string | null) =>
  /\.([A-Za-z0-9]{1,8})$/.exec(name ?? "")?.[1]?.toUpperCase() ?? null;

const FACE = "flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-hover";

function AttachmentTile(props: { file: Attachment; open: (as: Shown["as"]) => void }) {
  const { file } = props;
  const name = file.name ?? "(no name)";
  // A part declared as an image whose bytes are none: the route answers 404.
  const [broken, setBroken] = useState(false);
  const picture = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // The server's HTML can have failed to load it before this page's script ran.
    const image = picture.current;
    if (image?.complete && image.naturalWidth === 0) setBroken(true);
  }, []);
  const image = file.image !== null && !broken ? file.image : null;
  // A part declared as a PDF that PDF.js cannot read is a file like any other.
  const pdf = usePdf(image === null ? file.pdf : null);
  const icon = (
    <span className="flex flex-col items-center gap-1 text-muted">
      <FileIcon aria-hidden="true" size={36} strokeWidth={1.4} />
      <span className="text-xs font-medium tracking-wide">{extension(file.name)}</span>
    </span>
  );
  return (
    <>
      {image ? (
        <button
          type="button"
          aria-label={`Show ${name}`}
          onClick={() => props.open("image")}
          className={`${FACE} hover:opacity-90`}
        >
          <img
            ref={picture}
            src={image}
            alt=""
            loading="lazy"
            onError={() => setBroken(true)}
            // Whole, and no larger than it is: a 48 px stamp stays small.
            className="max-h-full max-w-full object-contain"
          />
        </button>
      ) : file.pdf !== null && pdf.status === "ready" ? (
        <button
          type="button"
          aria-label={`Show ${name}`}
          onClick={() => props.open("pdf")}
          className={`${FACE} p-2 hover:opacity-90`}
        >
          <PdfPage loaded={pdf.loaded} number={1} fit />
        </button>
      ) : file.download ? (
        // The same file as the download button, for a tap anywhere on the tile; the
        // button is the one a keyboard or screen reader reaches.
        <a
          href={file.download}
          tabIndex={-1}
          aria-hidden="true"
          className={`${FACE} hover:opacity-90`}
        >
          {icon}
        </a>
      ) : (
        <div className={FACE}>{icon}</div>
      )}
      <div className="flex min-h-14 items-center gap-1 border-t border-line py-1 pl-3">
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-[13px] leading-snug wrap-anywhere">{name}</span>
          <span className="block text-xs text-muted tabular-nums">
            {size(file.size)}
            {pdf.status === "ready" ? ` · ${pdf.pages} ${pdf.pages === 1 ? "page" : "pages"}` : ""}
          </span>
        </span>
        {file.download ? (
          // The Worker's `Content-Disposition` names the file and makes the browser save
          // it: the page stays.
          <a
            href={file.download}
            aria-label={`Download ${name}`}
            title="Download"
            className="mr-1 flex size-11 shrink-0 items-center justify-center rounded-full text-accent hover:bg-hover"
          >
            <Download aria-hidden="true" size={22} strokeWidth={1.8} />
          </a>
        ) : null}
      </div>
    </>
  );
}

/**
 * An attachment over the whole window with its name, a download button and a close
 * button: an image as large as it fits, or a PDF's pages one below the other, as wide as
 * the window allows (at most 900 px), to scroll through. Escape, and the back gesture on
 * Android, close it.
 */
function Viewer({ shown, close }: { shown: Shown | null; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (shown && !element.open) element.showModal();
    if (!shown && element.open) element.close();
  }, [shown]);
  const name = shown?.file.name ?? "(no name)";
  const download = shown?.file.download;
  return (
    <dialog
      ref={dialog}
      onClose={close}
      aria-label={name}
      className="m-0 size-full max-h-none max-w-none bg-black p-0 text-white backdrop:bg-black"
    >
      {shown ? (
        <div className="flex h-full flex-col">
          <div className="flex items-center gap-2 p-2">
            <button
              type="button"
              aria-label="Close"
              title="Close"
              onClick={() => dialog.current?.close()}
              className="flex size-12 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
            >
              <X aria-hidden="true" size={22} strokeWidth={1.8} />
            </button>
            <p className="min-w-0 flex-1 truncate text-sm">{name}</p>
            {download ? (
              <a
                href={download}
                aria-label={`Download ${name}`}
                title="Download"
                className="flex size-12 shrink-0 items-center justify-center rounded-full hover:bg-white/15"
              >
                <Download aria-hidden="true" size={22} strokeWidth={1.8} />
              </a>
            ) : null}
          </div>
          {shown.as === "image" && shown.file.image ? (
            <div className="flex min-h-0 flex-1 items-center justify-center p-2 pt-0">
              <img
                src={shown.file.image}
                alt={name}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          ) : shown.as === "pdf" && shown.file.pdf ? (
            <PdfPages path={shown.file.pdf} name={name} />
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}

/** Every page of a PDF, up to `PDF_PAGES`, each drawn when it comes near the screen. */
function PdfPages({ path, name }: { path: string; name: string }) {
  const pdf = usePdf(path);
  if (pdf.status !== "ready") return null;
  const pages = Math.min(pdf.pages, PDF_PAGES);
  return (
    <div
      role="document"
      aria-label={name}
      data-pdf-scroll
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-4"
    >
      <ol className="mx-auto flex max-w-[900px] flex-col gap-3">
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
    </div>
  );
}

// fumi's own host, the same in the server's render and the browser's.
const pageHost = createIsomorphicFn()
  .server(() => requestContext().host)
  .client(() => location.host);

/**
 * The mail's text, with its web addresses as links that open in a new tab (owner,
 * 2026-12-12 10:22 UTC), like the links of the frame.
 */
function LinkedText({ text }: { text: string }) {
  return textLinks(text, pageHost()).map((part, index) =>
    typeof part === "string" ? (
      part
    ) : (
      <a
        // The parts never move: their place is their identity.
        // oxlint-disable-next-line react/no-array-index-key
        key={index}
        href={part.href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-accent underline decoration-1 underline-offset-2"
      >
        {part.text}
      </a>
    ),
  );
}

/** The body as text: the text part, or the HTML part read as text. */
function Body({ body }: { body: Loaded["mail"]["body"] }) {
  if (body === null)
    return <p className="px-5 py-6 text-sm text-muted">The body of this mail is not available.</p>;
  return (
    <div className="px-5 py-5">
      {body.text.trim() === "" ? (
        body.omitted > 0 ? null : (
          <p className="text-sm text-muted">This mail has no text.</p>
        )
      ) : (
        <ReplyText
          text={body.text}
          complete={body.from === "text" && !body.truncated && body.omitted === 0}
          render={(text) => <LinkedText text={text} />}
        />
      )}
      {body.truncated ? (
        <p className="mt-4 text-sm text-muted">The mail is longer than what is shown here.</p>
      ) : null}
      {body.omitted > 0 ? (
        <p className="mt-4 text-sm text-muted first:mt-0">
          {body.text.trim() === ""
            ? "The text of this mail is too large to show here."
            : "Part of the text of this mail is too large to show here."}
        </p>
      ) : null}
      {body.from === "html" ? (
        <p className="mt-4 text-sm text-muted">Shown as text; the mail is written in HTML.</p>
      ) : null}
    </div>
  );
}

/** The tallest the frame grows; a mail whose CSS sizes it by the frame stops here. */
const FRAME_MAX = 20_000;

/**
 * The mail's HTML in a frame that runs no scripts (ADR 0013), as tall as the mail. The
 * frame shares fumi's origin (`allow-same-origin`) so this page can read its height;
 * its document's policy and the sandbox keep scripts, forms and remote loads out.
 */
function MailFrame({ id, showImages }: { id: string; showImages: boolean }) {
  // A held mail's frame again, with the remote images the owner asked for (ADR 0019).
  const src = `/api/web/mail/${id}/html${showImages ? "?images=shown" : ""}`;
  const frame = useRef<HTMLIFrameElement>(null);
  const frameId = useId();
  const [quote, setQuote] = useState<{ parts: HTMLElement[]; fit(): void } | null>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(
    () => (quote && !expanded ? foldHtml(quote.parts, quote.fit) : undefined),
    [quote, expanded],
  );
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let observer: ResizeObserver | undefined;
    // A fit asked for by a change of size runs at the next frame, not inside the
    // observer: the frame's new height or scale resizes what it observes, which the
    // browser would report as a loop.
    let refit: number | undefined;
    const fit = () => {
      const document = element.contentDocument;
      const root = document?.documentElement;
      const body = document?.body;
      if (!document || !root || !body) return;
      // Scaled to the frame's width first, so the mail never scrolls sideways (owner,
      // 2026-12-12 04:43 UTC). The body's scroll height is read unscaled, so it is
      // multiplied by the scale.
      // No scroll bar of its own while it is measured, or while it is as tall as the
      // mail: one shown while the frame is still short would narrow what is measured.
      root.style.setProperty("overflow-y", "hidden", "important");
      const zoom = fitWidth(document, element.clientWidth);
      const content = Math.max(
        Math.ceil(root.getBoundingClientRect().height),
        Math.ceil(body.scrollHeight * zoom),
      );
      // Taller than the frame grows: it scrolls down, and its scroll bar would make it
      // scroll sideways by as much.
      if (content > FRAME_MAX) {
        root.style.removeProperty("overflow-y");
        cutSideways(document);
      }
      // Set on the element, not as a `style` attribute: the page's policy refuses inline
      // styles in its HTML, but not a script's.
      element.style.height = `${Math.min(FRAME_MAX, Math.max(content, 80))}px`;
    };
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    // The scheme the frame's document was last drawn in.
    let drawnDark: boolean | undefined;
    let drawn: Document | null = null;
    // The mail's own document once the browser has read all of its HTML; until then the
    // frame holds its first empty page, or the document a reload replaces.
    const parsed = (): Document | null => {
      const document = element.contentDocument;
      return document &&
        document !== drawn &&
        document.readyState !== "loading" &&
        new URL(document.URL).pathname.endsWith("/html")
        ? document
        : null;
    };
    const prepare = (document: Document) => {
      drawn = document;
      drawnDark = scheme.matches;
      try {
        if (drawnDark) darkenMail(document);
      } catch (error) {
        // The mail stays as written; it is still shown and fitted.
        console.error(error);
      }
      try {
        wrapLongLines(document, element.clientWidth);
      } catch (error) {
        console.error(error);
      }
      // Measure and recolour the entire mail before folding anything. A reload
      // replaces the document, so keep only the new frame's own nodes.
      element.setAttribute("data-ready", "");
      fit();
      const parts = quotedHtml(document);
      setQuote(parts ? { parts, fit } : null);
      observer?.disconnect();
      observer = new ResizeObserver(() => {
        if (refit !== undefined) cancelAnimationFrame(refit);
        refit = requestAnimationFrame(fit);
      });
      // Images and fonts settle after this. Each image is observed too: one that arrives
      // in a body of a fixed height (`height: 100%`) leaves the body's own size as it was.
      if (document.body) observer.observe(document.body);
      for (const image of document.images) observer.observe(image);
    };
    // The mail is shown as soon as its HTML is read, not at the frame's load event, which
    // waits for its images (owner, 2026-12-24 11:30 UTC). No event tells the page of that
    // moment, so it looks at every animation frame.
    let watching: number | undefined;
    const watch = () => {
      if (watching !== undefined) cancelAnimationFrame(watching);
      watching = undefined;
      const document = parsed();
      if (document) prepare(document);
      // A page of the browser's own, such as a failed load: there is no mail to wait for.
      else if (element.contentDocument) watching = requestAnimationFrame(watch);
    };
    // The load event ends the watch: by then the images near the window have arrived, so
    // the lines a wide one made too long are let wrap as well. It is also what a page in
    // the background gets, whose animation frames do not run.
    const loaded = () => {
      // The document that a reload is about to replace: keep watching for the new one.
      if (drawn && drawn === element.contentDocument && !element.hasAttribute("data-ready")) return;
      if (watching !== undefined) cancelAnimationFrame(watching);
      watching = undefined;
      const document = parsed();
      if (document) prepare(document);
      else if (drawn && drawn === element.contentDocument) {
        try {
          unfit(drawn);
          wrapLongLines(drawn, element.clientWidth);
        } catch (error) {
          console.error(error);
        }
        fit();
      }
      // Whatever the frame holds, it does not stay hidden.
      else element.setAttribute("data-ready", "");
    };
    element.addEventListener("load", loaded);
    // A change of the system's scheme draws the mail again as written, then recoloured.
    // It waits a moment: a scheme can flip back at once (as a test browser's emulation
    // does when it navigates), and a page being left needs no new frame.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const redraw = () => {
      clearTimeout(pending);
      pending = setTimeout(() => {
        if (drawnDark === undefined || scheme.matches === drawnDark) return;
        element.removeAttribute("data-ready");
        element.contentWindow?.location.reload();
        watch();
      }, 300);
    };
    scheme.addEventListener("change", redraw);
    // The server's HTML can have loaded the frame before this page's script ran.
    watch();
    return () => {
      element.removeEventListener("load", loaded);
      scheme.removeEventListener("change", redraw);
      clearTimeout(pending);
      observer?.disconnect();
      if (refit !== undefined) cancelAnimationFrame(refit);
      if (watching !== undefined) cancelAnimationFrame(watching);
    };
  }, []);
  return (
    // Inset as the text is, so the mail's lines start under the subject and keep clear of
    // a phone's edges (owner, 2026-12-12 03:29 UTC). The frame's ground matches the page's.
    <div className="px-5 py-5">
      <iframe
        ref={frame}
        id={frameId}
        src={src}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        title="The mail as its sender wrote it"
        // Hidden in the dark scheme until recoloured, so no white page flashes first; shown
        // after 2 s whatever happens (`reveal` in web/app.css), should the script not run.
        className="block h-80 w-full border-0 bg-white dark:bg-surface dark:[&:not([data-ready])]:invisible dark:[&:not([data-ready])]:animate-[reveal_0s_2s_forwards]"
      />
      {quote ? (
        <QuoteButton controls={frameId} expanded={expanded} toggle={() => setExpanded(!expanded)} />
      ) : null}
    </div>
  );
}
