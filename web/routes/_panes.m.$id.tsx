import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { createIsomorphicFn } from "@tanstack/react-start";
import FileText from "lucide-react/icons/file-text";
import Forward from "lucide-react/icons/forward";
import ImageOff from "lucide-react/icons/image-off";
import ReplyAll from "lucide-react/icons/reply-all";
import ShieldCheck from "lucide-react/icons/shield-check";
import User from "lucide-react/icons/user";
import {
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ConversationResult } from "../../src/web-context.ts";
import { Writing } from "../composer.tsx";
import { FileStrip } from "../files.tsx";
import { CopyId, MoreItem, Reading } from "../mail-bar.tsx";
import { StateBox } from "../mail-state.tsx";
import { Code, HandlingLine } from "../mail-parts.tsx";
import { LaterConversation } from "../conversation.tsx";
import { darkenMail } from "../mail-dark.ts";
import { cutSideways, fitWidth, unfit, wrapLongLines } from "../mail-fit.ts";
import { MailInfo, useMailDetails } from "../mail-details.tsx";
import { Reservations } from "../reservations.tsx";
import { SignInLinks } from "../sign-in-link.tsx";
import { getConversation, getMail } from "../mail.ts";
import { receivedTime } from "../time.ts";
import { requestContext } from "../request-context.ts";
import { NO_FILTERS, writeQuery } from "../search-query.ts";
import { foldHtml, quotedHtml } from "../frame-quote.ts";
import { QuoteButton, ReplyText } from "../reply-text.tsx";
import { Sheet } from "../sheet.tsx";
import { onShortcut } from "../shortcuts.ts";
import { textLinks } from "../text-links.ts";
import { SenderLogo } from "../sender-logo.tsx";
import { openPane, useWide, WIDE } from "../wide.ts";
import { MailFailed, MailWaiting, NotLoaded, PENDING, WaitingText } from "../waiting.tsx";

/** What can be written of a mail, as web/routes/_panes.write.tsx names it. */
const ANSWERS = ["reply", "all", "forward"] as const;
type Answer = (typeof ANSWERS)[number];
const KIND = { reply: "reply", all: "replyAll", forward: "forward" } as const;

export const Route = createFileRoute("/_panes/m/$id")({
  // `copy=code`: a notification's tap opened the page, which copies the code once
  // (docs/web-client.md#notifications) and drops the request from its address.
  // `write`: an answer or a forward is written under the mail, on a wide window.
  validateSearch: (search: Record<string, unknown>): { copy?: "code"; write?: Answer } => {
    const write = ANSWERS.find((one) => one === search["write"]);
    return {
      ...(search["copy"] === "code" ? { copy: "code" } : {}),
      ...(write ? { write } : {}),
    };
  },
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
  pendingComponent: MailWaiting,
  ...PENDING,
  errorComponent: MailFailed,
});

function MailPage() {
  const loaded = Route.useLoaderData();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  // A reload or a step back to this page copies nothing again. Only the search changes,
  // so the mail is not read again.
  const copyNow =
    search.copy === "code"
      ? () => void navigate({ to: ".", search: {}, replace: true, resetScroll: false })
      : undefined;
  if (loaded.status === "unavailable") return <MailFailed />;
  if (loaded.status !== "ready")
    return (
      <Reading id={id} state={null}>
        <main className="px-4 py-6 text-sm text-muted lg:px-5">
          {loaded.status === "not_allowed"
            ? "This sign-in may not read mail."
            : "There is no such mail."}
        </main>
      </Reading>
    );
  return (
    // A new mail is a new page: no details of the one before stay open or loading.
    <Mail
      key={loaded.mail.id}
      mail={loaded.mail}
      conversation={loaded.conversation}
      now={loaded.now}
      timeZone={loaded.timeZone}
      copyNow={copyNow}
      answer={search.write ?? null}
    />
  );
}

type Loaded = Extract<Awaited<ReturnType<typeof getMail>>, { status: "ready" }>;

/** One mail. Every text here is the sender's: React writes it as text only. */
function Mail({
  mail,
  conversation,
  now,
  timeZone,
  copyNow,
  answer,
}: {
  mail: Loaded["mail"];
  conversation: Promise<ConversationResult>;
  now: number;
  timeZone: string;
  /** Copies the code as the page opens (a notification's tap). */
  copyNow?: (() => void) | undefined;
  /** What is written under it. */
  answer: Answer | null;
}) {
  const navigate = useNavigate();
  const wide = useWide();
  // It stays under the mail while it is written, also in a window made narrow meanwhile.
  const [under, setUnder] = useState<Answer | null>(null);
  if (under !== answer && (wide || under !== null || answer === null)) setUnder(answer);
  // A phone writes on a screen of its own.
  const elsewhere = answer !== null && under === null;
  useEffect(() => {
    if (elsewhere && !matchMedia(WIDE).matches)
      void navigate({ to: "/write", search: { [answer]: mail.id }, replace: true });
  }, [elsewhere, answer, mail.id, navigate]);
  const write = (how: Answer) =>
    void (matchMedia(WIDE).matches
      ? navigate({
          to: "/m/$id",
          params: { id: mail.id },
          search: { write: how },
          replace: true,
          resetScroll: false,
        })
      : navigate({ to: "/write", search: { [how]: mail.id } }));
  const received = receivedTime(mail.receivedAt, now, timeZone);
  // The HTML as its sender wrote it, or the text of the mail for a page that reads badly.
  const [asText, setAsText] = useState(false);
  // A mail treated as spam shows remote images only once the owner asks, for this viewing
  // (ADR 0019 decision 5): the mail they were shown for, so another mail starts held.
  const [imagesShownFor, setImagesShownFor] = useState<string | null>(null);
  const imagesHeld = mail.remoteImagesHeld && imagesShownFor !== mail.id;
  // Each "Try again" of the mail's HTML is a frame of its own.
  const [tries, setTries] = useState(0);
  // How fumi handled it and how it arrived stand behind one tap (owner, 2026-12-11 17:13
  // UTC); the addresses and the outcome line stay on the page (2026-12-12 03:15 UTC).
  const details = useMailDetails(mail.id);
  const sender = mail.from?.name ?? mail.from?.address ?? "Unknown sender";
  const address = mail.from?.address ?? null;
  const more = (
    <>
      <MoreItem icon={ReplyAll} onPick={() => write("all")}>
        Reply to all
      </MoreItem>
      <MoreItem icon={Forward} onPick={() => write("forward")}>
        Forward
      </MoreItem>
      <MoreItem icon={ShieldCheck} onPick={details.show}>
        Sender and handling
      </MoreItem>
      {address ? (
        <MoreItem
          icon={User}
          onPick={() =>
            void navigate({
              to: "/mail",
              search: { q: writeQuery("", { ...NO_FILTERS, from: address }) },
            })
          }
        >
          {`All mail from ${sender}`}
        </MoreItem>
      ) : null}
      {mail.html ? (
        <MoreItem icon={FileText} onPick={() => setAsText(!asText)}>
          {asText ? "Show as the sender wrote it" : "Show as plain text"}
        </MoreItem>
      ) : null}
      {/* The ID that fumi's MCP tools take, to name this mail to Claude or a bot (owner,
          2026-12-11 16:06 UTC). */}
      <CopyId id={mail.id} name="mail ID" />
    </>
  );
  const part = (which: "earlier" | "later" | undefined, waiting: ReactNode) => (
    // A boundary of its own per mail: with one kept from the mail before, the navigation
    // would wait for the conversation.
    <Suspense key={`${which}:${mail.id}`} fallback={waiting}>
      <LaterConversation conversation={conversation} subject={mail.subject} part={which} />
    </Suspense>
  );
  return (
    <Reading
      id={mail.id}
      state={mail.state}
      more={more}
      onReply={() => write("reply")}
      answering={under !== null}
    >
      <main>
        <div className="px-4 pt-1 pb-1 lg:px-5 lg:pt-5">
          <h1 className="text-[21px] leading-7 font-semibold wrap-anywhere">
            {mail.subject || "(no subject)"}
          </h1>
          <div className="mt-2 flex min-w-0 items-center gap-2">
            <SenderLogo logo={mail.logo} />
            <p className="min-w-0 flex-1 font-semibold wrap-anywhere">{sender}</p>
            {received && mail.receivedAt ? (
              <time
                dateTime={mail.receivedAt}
                className="shrink-0 text-[13px] text-faint tabular-nums"
              >
                {received.full}
              </time>
            ) : null}
          </div>
          <Addresses mail={mail} />
          <HandlingLine outcome={mail.outcome} onOpen={details.show} />
          {mail.state ? <StateBox state={mail.state} now={now} timeZone={timeZone} /> : null}
          {mail.code ? <Code code={mail.code} now={now} copyNow={copyNow} /> : null}
          {mail.signIn ? (
            <SignInLinks signIn={mail.signIn} receivedAt={mail.receivedAt} now={now} />
          ) : null}
          <Reservations reservations={mail.reservations} now={now} />
          {imagesHeld && !asText ? (
            <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-hover pl-3 text-sm">
              <ImageOff aria-hidden="true" size={16} strokeWidth={1.8} className="shrink-0" />
              <span className="flex-1">Images are held back.</span>
              <button
                type="button"
                onClick={() => setImagesShownFor(mail.id)}
                className="min-h-12 rounded-xl px-3 font-semibold hover:opacity-80"
              >
                Show images
              </button>
            </div>
          ) : null}
          {/* The place of one message is kept while they are read: most replies have one. */}
          {mail.answers
            ? part("earlier", <div className="mt-3 h-[58px] rounded-xl border border-line" />)
            : null}
          {mail.attachments.length > 0 ? (
            // A new mail starts with its own files and frees the PDFs of the one before.
            <FileStrip key={mail.id} files={mail.attachments} />
          ) : null}
        </div>
        {mail.html && !asText ? (
          <MailFrame
            id={mail.id}
            showImages={mail.remoteImagesHeld && !imagesHeld}
            // Then the page as a whole: a sign-in that ended is renewed by nothing less.
            onRetry={() =>
              tries > 0 && navigator.onLine ? window.location.reload() : setTries(tries + 1)
            }
            key={`${mail.id}:${imagesHeld}:${tries}`}
          />
        ) : (
          <Body key={mail.id} body={mail.body} />
        )}
        {part(mail.answers ? "later" : undefined, null)}
        {details.open ? (
          <Sheet title="Sender and handling" place="side" onClosed={details.close}>
            <MailInfo state={details} />
          </Sheet>
        ) : null}
      </main>
      {under ? (
        <Writing
          key={under}
          under
          source={{ kind: KIND[under], id: mail.id }}
          onLeave={() => {
            // What had the focus goes with it: the keyboard goes on in the mail. Not what the
            // owner types elsewhere meanwhile.
            const at = document.activeElement;
            if (!at || at === document.body || at.closest("[data-writing]"))
              openPane()?.focus({ preventScroll: true });
            void navigate({
              to: "/m/$id",
              params: { id: mail.id },
              replace: true,
              resetScroll: false,
            });
          }}
        />
      ) : null}
    </Reading>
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
    <dl className="mt-0.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[13px]">
      {shown.map(([word, addresses]) => (
        <div key={word} className="contents">
          <dt className="text-faint">{word}</dt>
          <dd className="min-w-0 wrap-anywhere text-muted">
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
        className="-my-3 inline-flex h-11 items-center rounded-full px-1 font-semibold text-text hover:bg-hover"
      >
        {`and ${more} more`}
      </button>
    </>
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
        className="text-text underline decoration-1 underline-offset-2"
      >
        {part.text}
      </a>
    ),
  );
}

/** The body as text: the text part, or the HTML part read as text. */
function Body({ body }: { body: Loaded["mail"]["body"] }) {
  if (body === null)
    return (
      <p className="px-4 py-6 text-sm text-muted lg:px-5">
        The body of this mail is not available.
      </p>
    );
  return (
    <div className="px-4 py-5 lg:px-5">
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

/** Whether the page's script runs yet: not in the Worker's HTML. */
const useRunning = () =>
  useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

/** The answer to a mail's HTML, whether that or an error, and not the frame's first empty page. */
const answered = (document: Document) => new URL(document.URL).pathname.endsWith("/html");

/**
 * A picture still on its way is a gray place, as large as the mail says it is, until it is
 * there or cannot be.
 */
function holdPictures(document: Document) {
  for (const image of document.images) {
    if (image.complete) continue;
    const { style } = image;
    const ground = style.getPropertyValue("background-color");
    const priority = style.getPropertyPriority("background-color");
    style.setProperty("background-color", "rgba(128, 136, 144, 0.2)", "important");
    const done = () => {
      style.removeProperty("background-color");
      if (ground) style.setProperty("background-color", ground, priority);
      image.removeEventListener("load", done);
      image.removeEventListener("error", done);
    };
    image.addEventListener("load", done);
    image.addEventListener("error", done);
  }
}

/**
 * How tall each mail's frame was, so that one the owner returns to is as tall at once, and
 * its page can go back to its place: in a window as wide, with its images or without. Only
 * effects write it, in the browser alone.
 */
const heights = new Map<string, { tall: number; wide: number; images: boolean }>();

/** The tallest the frame grows; a mail whose CSS sizes it by the frame stops here. */
const FRAME_MAX = 20_000;

/**
 * The mail's HTML in a frame that runs no scripts (ADR 0013), as tall as the mail. The
 * frame shares fumi's origin (`allow-same-origin`) so this page can read its height;
 * its document's policy and the sandbox keep scripts, forms and remote loads out.
 */
function MailFrame(props: { id: string; showImages: boolean; onRetry: () => void }) {
  const { id, showImages, onRetry } = props;
  // A held mail's frame again, with the remote images the owner asked for (ADR 0019).
  const src = `/api/web/mail/${id}/html${showImages ? "?images=shown" : ""}`;
  const frame = useRef<HTMLIFrameElement>(null);
  const frameId = useId();
  // Gray lines cover it until the mail is there. Not over the frame of the Worker's HTML,
  // which has been in view since before this script ran.
  const [covered] = useState(useRunning());
  const [height] = useState(() => {
    const last = heights.get(id);
    return last && last.wide === window.innerWidth && last.images === showImages
      ? last.tall
      : undefined;
  });
  const [state, setState] = useState<"waiting" | "shown" | "failed">("waiting");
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
      const tall = Math.min(FRAME_MAX, Math.max(content, 80));
      element.style.height = `${tall}px`;
      heights.set(id, { tall, wide: window.innerWidth, images: showImages });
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
        answered(document) &&
        document.contentType === "text/html"
        ? document
        : null;
    };
    // Offline or a sign-in that ended leaves a page that is not fumi's, which cannot be read
    // from here; fumi answers an error as JSON.
    const refused = () => {
      const document = element.contentDocument;
      return !document || (answered(document) && document.contentType !== "text/html");
    };
    const prepare = (document: Document) => {
      drawn = document;
      drawnDark = scheme.matches;
      // A tap on its text takes the focus into the frame, and the page's keys with it. It
      // runs no script of its own to hear them.
      document.addEventListener("keydown", onShortcut);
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
      setState("shown");
      fit();
      holdPictures(document);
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
      else if (refused()) setState("failed");
      else watching = requestAnimationFrame(watch);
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
      } else if (refused()) setState("failed");
      // Whatever else the frame holds, it does not stay hidden.
      else {
        element.setAttribute("data-ready", "");
        setState("shown");
      }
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
  }, [id, showImages]);
  if (state === "failed")
    return <NotLoaded words="The text of this mail could not be loaded." onRetry={onRetry} />;
  return (
    // Inset as the text is, so the mail's lines start under the subject and keep clear of
    // a phone's edges (owner, 2026-12-12 03:29 UTC). The frame's ground matches the page's.
    <div className="relative px-4 py-5 lg:px-5">
      {covered && state === "waiting" ? (
        <div className="absolute inset-0 z-[1] bg-surface">
          <output className="sr-only">Loading the text</output>
          <WaitingText />
        </div>
      ) : null}
      <iframe
        ref={frame}
        id={frameId}
        src={src}
        style={height === undefined ? undefined : { height }}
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
