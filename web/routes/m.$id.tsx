import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Download from "lucide-react/icons/download";
import FileText from "lucide-react/icons/file-text";
import Paperclip from "lucide-react/icons/paperclip";
import { useEffect, useRef, useState } from "react";
import { LoadFailed } from "../load-failed.tsx";
import { Code, Glyph, Outcome, To } from "../mail-parts.tsx";
import { Handling } from "../mail-handling.tsx";
import { getMail } from "../mail.ts";
import { Shell } from "../shell.tsx";
import { receivedTime } from "../time.ts";

export const Route = createFileRoute("/m/$id")({
  loader: ({ params }) => getMail({ data: { id: params.id } }),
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

/** `12 kB`: a size as a person reads it, in decimal units as file managers show them. */
function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ["kB", "MB", "GB"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function MailPage() {
  const loaded = Route.useLoaderData();
  const router = useRouter();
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
          <Mail mail={loaded.mail} now={loaded.now} timeZone={loaded.timeZone} />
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
function Mail({ mail, now, timeZone }: { mail: Loaded["mail"]; now: number; timeZone: string }) {
  const received = receivedTime(mail.receivedAt, now, timeZone);
  const first = mail.to[0];
  // The HTML as its sender wrote it, or the text of the mail for a page that reads badly.
  const [asText, setAsText] = useState(false);
  return (
    <main>
      <div className="border-b border-line px-5 py-4">
        <h1 className="text-xl font-semibold wrap-anywhere">{mail.subject || "(no subject)"}</h1>
        <p className="mt-3 flex items-baseline justify-between gap-3">
          <span className="min-w-0 wrap-anywhere">
            <span className="text-[15px] font-semibold">
              {mail.from?.name ?? mail.from?.address ?? "Unknown sender"}
            </span>
            {mail.from?.name && mail.from.address ? (
              <span className="text-sm text-muted">{` ${mail.from.address}`}</span>
            ) : null}
          </span>
          {received && mail.receivedAt ? (
            <time
              dateTime={mail.receivedAt}
              className="shrink-0 text-[13px] text-muted tabular-nums"
            >
              {received.full}
            </time>
          ) : null}
        </p>
        {mail.code ? <Code code={mail.code} /> : null}
        {mail.outcome || first !== undefined ? (
          <p className="mt-1 flex gap-3 text-[13px] text-muted">
            {mail.outcome ? <Outcome outcome={mail.outcome} /> : null}
            {first === undefined ? null : (
              <To address={first} others={mail.to.length - 1 + mail.cc.length} />
            )}
          </p>
        ) : null}
        {mail.html ? (
          <button
            type="button"
            aria-pressed={asText}
            onClick={() => setAsText(!asText)}
            className="mt-2 -ml-2 flex h-9 items-center rounded-full px-2 text-[13px] text-muted hover:bg-hover aria-pressed:font-medium aria-pressed:text-accent"
          >
            <Glyph icon={FileText} word="Text only" alone />
          </button>
        ) : null}
      </div>
      {mail.handling || mail.auth ? (
        <Handling handling={mail.handling} auth={mail.auth} now={now} timeZone={timeZone} />
      ) : null}
      {mail.html && !asText ? <MailFrame id={mail.id} /> : <Body body={mail.body} />}
      {mail.attachments.length > 0 ? (
        <ul className="border-t border-line px-5 py-3 text-sm">
          {mail.attachments.map((file, index) => (
            // The list never changes while the page is shown; names can repeat.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={index}>
              {file.download === null ? (
                <span className="flex gap-2 py-1">
                  <Attachment name={file.name} bytes={file.size} />
                </span>
              ) : (
                // The Worker's `Content-Disposition` names the file and makes the browser
                // save it: the page stays.
                <a
                  href={file.download}
                  className="-mx-2 flex gap-2 rounded-md px-2 py-1 hover:bg-hover"
                >
                  <Attachment name={file.name} bytes={file.size} />
                  <Glyph icon={Download} word="Download" className="shrink-0 text-accent" />
                </a>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </main>
  );
}

/** An attachment's name and size, after its paper clip. */
function Attachment(props: { name: string | null; bytes: number }) {
  return (
    <>
      <Glyph icon={Paperclip} word="Attachment" className="shrink-0 text-muted" />
      <span className="min-w-0 wrap-anywhere">{props.name ?? "(no name)"}</span>
      <span className="ml-auto shrink-0 text-muted tabular-nums">{size(props.bytes)}</span>
    </>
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
        <p className="text-[15px] leading-relaxed wrap-anywhere whitespace-pre-wrap">{body.text}</p>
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
function MailFrame({ id }: { id: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    let observer: ResizeObserver | undefined;
    const fit = () => {
      const root = element.contentDocument?.documentElement;
      const body = element.contentDocument?.body;
      if (!root || !body) return;
      const content = Math.max(Math.ceil(root.getBoundingClientRect().height), body.scrollHeight);
      // Set on the element, not as a `style` attribute: the page's policy refuses inline
      // styles in its HTML, but not a script's.
      element.style.height = `${Math.min(FRAME_MAX, Math.max(content, 80))}px`;
    };
    const loaded = () => {
      fit();
      observer?.disconnect();
      // Images and fonts settle after the load event.
      const body = element.contentDocument?.body;
      if (body) {
        observer = new ResizeObserver(fit);
        observer.observe(body);
      }
    };
    element.addEventListener("load", loaded);
    // The server's HTML can have loaded the frame before this page's script ran.
    if (
      element.contentDocument?.readyState === "complete" &&
      element.contentDocument.URL.endsWith("/html")
    )
      loaded();
    return () => {
      element.removeEventListener("load", loaded);
      observer?.disconnect();
    };
  }, []);
  return (
    <iframe
      ref={frame}
      src={`/api/web/mail/${id}/html`}
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      title="The mail as its sender wrote it"
      className="block h-80 w-full border-0 bg-white"
    />
  );
}
