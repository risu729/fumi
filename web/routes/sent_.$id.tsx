import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Paperclip from "lucide-react/icons/paperclip";
import type { SentPage } from "../../src/web-context.ts";
import { LoadFailed } from "../load-failed.tsx";
import { Copyable, Glyph } from "../mail-parts.tsx";
import { Conversation } from "../conversation.tsx";
import { getConversation, getSentMail } from "../mail.ts";
import { ReplyText } from "../reply-text.tsx";
import { Delivery } from "../sent-parts.tsx";
import { Shell } from "../shell.tsx";
import { size } from "../size.ts";
import { receivedTime } from "../time.ts";

export const Route = createFileRoute("/sent_/$id")({
  // The conversation is read beside the send; a failure to read it shows only the send.
  loader: async ({ params }) => {
    const [mail, conversation] = await Promise.all([
      getSentMail({ data: { id: params.id } }),
      // A failed request for it is a conversation that cannot be shown, not a failed page.
      getConversation({ data: { id: params.id } }).catch(
        () => ({ status: "unavailable" }) as const,
      ),
    ]);
    return { ...mail, conversation };
  },
  // The window's name is the mail's subject, written as text like the rest.
  head: ({ loaderData }) => ({
    meta:
      loaderData?.status === "ready" && loaderData.mail.subject
        ? [{ title: `${loaderData.mail.subject} · fumi` }]
        : [],
  }),
  component: SentMailPage,
  errorComponent: LoadFailed,
});

function SentMailPage() {
  const loaded = Route.useLoaderData();
  const router = useRouter();
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="border-b border-line px-3 py-1.5">
          <Link
            to="/sent"
            aria-label="Back to sent mail"
            title="Back to sent mail"
            // Back in the app's history where there is one, so the list comes back as it
            // was; else to the newest sent mail.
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
            <Mail
              key={loaded.mail.id}
              mail={loaded.mail}
              now={loaded.now}
              timeZone={loaded.timeZone}
            />
            <Conversation conversation={loaded.conversation} subject={loaded.mail.subject} />
          </>
        ) : (
          <main className="px-5 py-6 text-sm text-muted">
            {loaded.status === "not_allowed"
              ? "This sign-in may not read mail."
              : loaded.status === "not_found"
                ? "There is no such sent mail."
                : loaded.status === "content_unavailable"
                  ? "The content of this sent mail is not available."
                  : "The mail could not be loaded. Reload to try again."}
          </main>
        )}
      </div>
    </Shell>
  );
}

/** `To`, `Cc` or `Bcc` and its addresses, when there are any. */
function Addresses(props: { label: string; addresses: string[] }) {
  if (props.addresses.length === 0) return null;
  return (
    <p className="text-sm wrap-anywhere">
      <span className="text-muted">{props.label} </span>
      {props.addresses.join(", ")}
    </p>
  );
}

/** Each recipient's delivery state, as fumi's send records hold it. */
const STATES: Record<string, string> = {
  delivered: "Delivered",
  pending: "Sending",
  deferred: "Delayed",
  bounced: "Bounced",
  rejected: "Rejected",
  suppressed: "Suppressed",
  complained: "Marked as spam",
  failed: "Failed",
};

/**
 * One mail sent through fumi, as it was composed. The text is the owner's own, but the
 * subject or body of a reply can quote other mail: React writes it all as text only.
 */
function Mail({ mail, now, timeZone }: { mail: SentPage; now: number; timeZone: string }) {
  const sent = receivedTime(mail.sentAt, now, timeZone);
  return (
    <main>
      <div className="border-b border-line px-5 py-4">
        <h1 className="text-xl font-semibold wrap-anywhere">{mail.subject || "(no subject)"}</h1>
        <p className="mt-3 flex items-baseline justify-between gap-3">
          <span className="min-w-0 text-[15px] font-semibold wrap-anywhere">{mail.from}</span>
          {sent ? (
            <time dateTime={mail.sentAt} className="shrink-0 text-[13px] text-muted tabular-nums">
              {sent.full}
            </time>
          ) : null}
        </p>
        <Addresses label="To" addresses={mail.to} />
        <Addresses label="Cc" addresses={mail.cc} />
        <Addresses label="Bcc" addresses={mail.bcc} />
        {mail.delivery ? (
          <p className="mt-1 text-[13px] text-muted">
            <Delivery delivery={mail.delivery} />
          </p>
        ) : null}
      </div>
      {mail.body === null ? (
        <p className="px-5 py-6 text-sm text-muted">The body of this mail is not available.</p>
      ) : (
        <div className="px-5 py-5">
          {mail.body.text.trim() === "" ? (
            <p className="text-sm text-muted">This mail has no text.</p>
          ) : (
            <ReplyText key={mail.id} text={mail.body.text} complete={mail.body.from === "text"} />
          )}
          {mail.body.from === "html" ? (
            <p className="mt-4 text-sm text-muted">This mail was sent as HTML; shown as text.</p>
          ) : null}
        </div>
      )}
      {mail.attachments.length > 0 ? (
        <ul className="border-t border-line px-5 py-3 text-sm">
          {mail.attachments.map((file, index) => (
            // The list never changes while the page is shown; names can repeat.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={index} className="flex gap-2 py-1">
              <Glyph icon={Paperclip} word="Attachment" className="shrink-0 text-muted" />
              <span className="min-w-0 wrap-anywhere">{file.name}</span>
              <span className="ml-auto shrink-0 text-muted tabular-nums">{size(file.size)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {mail.recipients && mail.recipients.length > 0 ? (
        <section className="border-t border-line px-5 py-3 text-sm">
          <h2 className="mb-1 text-[13px] font-medium text-muted">Delivery</h2>
          <ul>
            {mail.recipients.map((recipient) => (
              <li key={recipient.address} className="flex justify-between gap-3 py-0.5">
                <span className="min-w-0 wrap-anywhere">{recipient.address}</span>
                <span className="shrink-0 text-muted">
                  {STATES[recipient.state] ?? recipient.state}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <footer className="border-t border-line px-5 py-2 text-[13px] text-muted">
        <Copyable value={mail.id} name="Copy sent mail ID" copied="Copied sent mail ID">
          <span className="min-w-0 wrap-anywhere">
            <span className="sr-only">Sent mail ID </span>
            <code className="font-mono">{mail.id}</code>
          </span>
        </Copyable>
      </footer>
    </main>
  );
}
