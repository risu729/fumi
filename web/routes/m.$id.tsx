import { Link, createFileRoute } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import Paperclip from "lucide-react/icons/paperclip";
import { LoadFailed } from "../load-failed.tsx";
import { Code, Glyph, Outcome, To } from "../mail-parts.tsx";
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
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
        <header className="border-b border-line px-3 py-1.5">
          <Link
            to="/"
            aria-label="Back to the mail list"
            title="Back to the mail list"
            className="flex size-10 items-center justify-center rounded-full text-muted hover:bg-hover"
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
      </div>
      {mail.body === null ? (
        <p className="px-5 py-6 text-sm text-muted">The body of this mail is not available.</p>
      ) : (
        <div className="px-5 py-5">
          {mail.body.text.trim() === "" ? (
            mail.body.omitted > 0 ? null : (
              <p className="text-sm text-muted">This mail has no text.</p>
            )
          ) : (
            <p className="text-[15px] leading-relaxed wrap-anywhere whitespace-pre-wrap">
              {mail.body.text}
            </p>
          )}
          {mail.body.truncated ? (
            <p className="mt-4 text-sm text-muted">The mail is longer than what is shown here.</p>
          ) : null}
          {mail.body.omitted > 0 ? (
            <p className="mt-4 text-sm text-muted first:mt-0">
              {mail.body.text.trim() === ""
                ? "The text of this mail is too large to show here."
                : "Part of the text of this mail is too large to show here."}
            </p>
          ) : null}
          {mail.body.from === "html" ? (
            <p className="mt-4 text-sm text-muted">Shown as text; the mail is written in HTML.</p>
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
              <span className="min-w-0 wrap-anywhere">{file.name ?? "(no name)"}</span>
              <span className="shrink-0 text-muted tabular-nums">{size(file.size)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </main>
  );
}
