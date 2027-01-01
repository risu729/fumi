import { Link, createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import Clock from "lucide-react/icons/clock";
import Paperclip from "lucide-react/icons/paperclip";
import ReplyAll from "lucide-react/icons/reply-all";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import { useState } from "react";
import type { SentPage } from "../../src/web/web-context.ts";
import { type Answer, answerIn, useAnswer } from "../answering.tsx";
import { CopyId, MoreItem, Reading } from "../mail-bar.tsx";
import { Glyph } from "../mail-parts.tsx";
import { Conversation } from "../conversation.tsx";
import { getConversation, getSentMail } from "../mail.ts";
import { say } from "../notice.tsx";
import { outboxChanged } from "../outbox-news.ts";
import { useOwnZone } from "../own-zone.ts";
import { refusalOf } from "../refusal.ts";
import { ReplyText } from "../reply-text.tsx";
import { Delivery } from "../sent-parts.tsx";
import { size } from "../size.ts";
import { receivedTime } from "../time.ts";
import { PENDING, SentFailed, SentWaiting } from "../waiting.tsx";
import { reviseSend, takeSendBack } from "../writing.ts";

export const Route = createFileRoute("/_panes/sent_/$id")({
  // `write`: a follow-up is written under it, on a wide window.
  validateSearch: (search: Record<string, unknown>): { write?: Answer } => {
    const write = answerIn(search);
    return write && write !== "forward" ? { write } : {};
  },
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
  pendingComponent: SentWaiting,
  ...PENDING,
  errorComponent: SentFailed,
});

function SentMailPage() {
  const loaded = Route.useLoaderData();
  const { id } = Route.useParams();
  const { write } = Route.useSearch();
  if (loaded.status === "unavailable") return <SentFailed />;
  if (loaded.status !== "ready")
    return (
      <Reading id={id} state={null} list="/sent">
        <main className="px-4 py-6 text-sm text-muted lg:px-5">
          {loaded.status === "not_allowed"
            ? "This sign-in may not read mail."
            : loaded.status === "not_found"
              ? "There is no such sent mail."
              : "The content of this sent mail is not available."}
        </main>
      </Reading>
    );
  return (
    // A new mail is a new page: no answer to the one before stays open.
    <Opened
      key={loaded.mail.id}
      mail={loaded.mail}
      conversation={loaded.conversation}
      now={loaded.now}
      timeZone={loaded.timeZone}
      answer={write ?? null}
    />
  );
}

type Loaded = Extract<Awaited<ReturnType<typeof getSentMail>>, { status: "ready" }>;

function Opened(props: {
  mail: Loaded["mail"];
  conversation: Awaited<ReturnType<typeof getConversation>>;
  now: number;
  timeZone: string;
  answer: Answer | null;
}) {
  const { mail } = props;
  const { write, writing } = useAnswer("/sent/$id", mail.id, mail.followUp ? props.answer : null);
  return (
    <Reading
      id={mail.id}
      state={null}
      list="/sent"
      // Its ID is one of a sent mail for the tools, which this is not yet.
      more={
        mail.notSent ? null : (
          <>
            {mail.followUp && mail.cc.length > 0 ? (
              <MoreItem icon={ReplyAll} onPick={() => write("all")}>
                Reply to all
              </MoreItem>
            ) : null}
            <CopyId id={mail.id} name="sent mail ID" />
          </>
        )
      }
      {...(mail.followUp ? { onReply: () => write("reply") } : {})}
      answering={writing !== null}
    >
      <Mail mail={mail} now={props.now} timeZone={props.timeZone} />
      {mail.notSent ? null : (
        <Conversation conversation={props.conversation} subject={mail.subject} />
      )}
      {writing}
    </Reading>
  );
}

/** The states of a recipient whom a mail did not reach. */
const MISSED = new Set(["bounced", "rejected", "suppressed", "failed"]);

const ACTION =
  "h-11 flex-1 rounded-xl border border-line bg-surface px-3.5 font-semibold whitespace-nowrap hover:opacity-80 disabled:opacity-50 lg:h-10 lg:flex-none";

/** What became of a mail that has not gone, or did not arrive, and the way to change it. */
function NotSent({ mail, now, ...page }: { mail: SentPage; now: number; timeZone: string }) {
  const at = receivedTime(mail.sentAt, now, useOwnZone(page.timeZone))?.full;
  const router = useRouter();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const { notSent } = mail;
  const waits = notSent?.state === "scheduled";
  const missed = (mail.recipients ?? []).filter(({ state }) => MISSED.has(state));
  const words = !notSent
    ? `It did not reach ${missed[0]?.address ?? "everyone"}${missed.length > 1 ? ` and ${missed.length - 1} more` : ""}.${missed.length < (mail.recipients ?? []).length ? " Sent again, it goes to nobody else." : ""}`
    : notSent.state === "scheduled"
      ? `Goes ${at}`
      : notSent.state === "held"
        ? `Not sent. It was to go ${at}. ${notSent.why ?? ""}`
        : "Not sent. The mail service refused it.";
  const revise = async () => {
    if (busy) return;
    setBusy(true);
    const answer = await reviseSend({
      data: { id: mail.id, waits: waits || notSent?.state === "held" },
    }).catch(() => ({ status: "unavailable" }) as const);
    if (answer.status === "draft") {
      if (waits) say({ text: "Taken back. It does not go until you send it.", undo: null });
      outboxChanged();
      // In its place: there is no such mail to go back to any more.
      await navigate({ to: "/write", search: { draft: answer.id }, replace: !!notSent });
      return;
    }
    setBusy(false);
    if (answer.status !== "gone" && answer.status !== "newer") {
      say({ text: refusalOf(answer).text, undo: null });
      return;
    }
    say({
      text:
        answer.status === "newer"
          ? "It was sent again already."
          : waits
            ? "It is too late: it has gone, or was taken back elsewhere."
            : "It has changed since. This is how it is now.",
      undo: null,
    });
    outboxChanged();
    await router.invalidate();
  };
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    const answer = await takeSendBack({ data: { operation: mail.id.slice(5) } }).catch(
      () => "unavailable" as const,
    );
    outboxChanged();
    if (answer === "taken") {
      say({ text: "Removed from Scheduled", undo: null });
      await navigate({ to: "/scheduled", replace: true });
      return;
    }
    setBusy(false);
    say({ text: "It could not be removed. Try again.", undo: null });
  };
  const Icon = waits ? Clock : TriangleAlert;
  return (
    <div className="mt-3 rounded-xl bg-hover px-3.5 py-3 text-sm">
      <p className="flex gap-2">
        <Icon
          aria-hidden="true"
          size={17}
          strokeWidth={1.8}
          className={`mt-0.5 shrink-0 ${waits ? "text-muted" : "text-warn"}`}
        />
        <span className="min-w-0 wrap-anywhere">
          {words}
          {mail.newer ? (
            <>
              {" There is a newer send of it: "}
              <Link to="/sent/$id" params={{ id: mail.newer }} className="font-semibold underline">
                open that mail
              </Link>
              .
            </>
          ) : null}
        </span>
      </p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        {notSent && !waits && mail.newer ? null : (
          <button type="button" disabled={busy} onClick={() => void revise()} className={ACTION}>
            {!notSent
              ? "Fix the address and send again"
              : waits
                ? "Take it back and edit"
                : "Edit and send again"}
          </button>
        )}
        {notSent?.state === "held" && !mail.newer ? (
          <button type="button" disabled={busy} onClick={() => void remove()} className={ACTION}>
            Remove
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** `To`, `Cc` or `Bcc` and its addresses, when there are any. */
function Addresses(props: { label: string; addresses: string[] }) {
  if (props.addresses.length === 0) return null;
  return (
    <p className="text-[13px] wrap-anywhere text-muted">
      <span className="text-faint">{props.label} </span>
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
      <div className="px-4 pt-1 pb-1 lg:px-5 lg:pt-5">
        <h1 className="text-[21px] leading-7 font-semibold wrap-anywhere">
          {mail.subject || "(no subject)"}
        </h1>
        <p className="mt-2 flex items-baseline justify-between gap-3">
          <span className="min-w-0 text-base font-semibold wrap-anywhere">{mail.from}</span>
          {sent && !mail.notSent ? (
            <time dateTime={mail.sentAt} className="shrink-0 text-[13px] text-faint tabular-nums">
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
        {mail.notSent || mail.delivery === "failed" ? (
          <NotSent mail={mail} now={now} timeZone={timeZone} />
        ) : null}
      </div>
      {mail.body === null ? (
        <p className="px-4 py-6 lg:px-5 text-sm text-muted">
          The body of this mail is not available.
        </p>
      ) : (
        <div className="px-4 py-5 lg:px-5">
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
        <ul className="border-t border-line px-4 py-3 lg:px-5 text-sm">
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
        <section className="border-t border-line px-4 py-3 lg:px-5 text-sm">
          <h2 className="mb-1 text-[13px] font-semibold text-muted">Delivery</h2>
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
    </main>
  );
}
