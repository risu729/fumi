import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import ArrowLeft from "lucide-react/icons/arrow-left";
import type { SmsPage } from "../../src/web-context.ts";
import { LoadFailed } from "../load-failed.tsx";
import { MailStatePanel } from "../mail-state.tsx";
import { Code, Copyable, Outcome } from "../mail-parts.tsx";
import { getSms } from "../mail.ts";
import { Shell } from "../shell.tsx";
import { receivedTime } from "../time.ts";

export const Route = createFileRoute("/sms/$id")({
  loader: ({ params }) => getSms({ data: { id: params.id } }),
  // The window's name is the sender, written as text like the rest.
  head: ({ loaderData }) => ({
    meta:
      loaderData?.status === "ready" ? [{ title: `SMS from ${loaderData.sms.sender} · fumi` }] : [],
  }),
  component: SmsScreen,
  errorComponent: LoadFailed,
});

function SmsScreen() {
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
            // Back in the app's history where there is one, so the list comes back as it
            // was, at its place; else to the newest mail.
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
          <Sms sms={loaded.sms} now={loaded.now} timeZone={loaded.timeZone} />
        ) : (
          <main className="px-5 py-6 text-sm text-muted">
            {loaded.status === "not_allowed"
              ? "This sign-in may not read SMS."
              : loaded.status === "not_found"
                ? "There is no such SMS."
                : "The SMS could not be loaded. Reload to try again."}
          </main>
        )}
      </div>
    </Shell>
  );
}

/**
 * One SMS: who sent it, to which of the owner's lines, when, how fumi handled it, its
 * code and its text. Every text here is the sender's, and an SMS can show any number as
 * its sender: React writes it all as text only.
 */
function Sms({ sms, now, timeZone }: { sms: SmsPage; now: number; timeZone: string }) {
  const received = receivedTime(sms.receivedAt, now, timeZone);
  return (
    <main>
      <div className="border-b border-line px-5 py-4">
        <div className="flex items-baseline justify-between gap-3">
          <h1 className="min-w-0 text-xl font-semibold wrap-anywhere">
            <span className="sr-only">SMS from </span>
            {sms.sender}
          </h1>
          {received ? (
            <time
              dateTime={sms.receivedAt}
              className="shrink-0 text-[13px] text-muted tabular-nums"
            >
              {received.full}
            </time>
          ) : null}
        </div>
        {sms.line ? (
          <p className="mt-1 text-sm wrap-anywhere">
            <span className="text-muted">To </span>
            {sms.line}
          </p>
        ) : null}
        {sms.outcome ? (
          <p className="mt-2 flex min-w-0 text-[14px]">
            <Outcome outcome={sms.outcome} />
          </p>
        ) : null}
        {sms.state ? (
          <MailStatePanel
            key={sms.id}
            id={sms.id}
            state={sms.state}
            now={now}
            timeZone={timeZone}
          />
        ) : null}
        {sms.code ? <Code code={sms.code} now={now} /> : null}
      </div>
      <div className="px-5 py-5">
        {sms.text.trim() === "" ? (
          <p className="text-sm text-muted">This SMS has no text.</p>
        ) : (
          <p className="text-[15px] leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {sms.text}
          </p>
        )}
      </div>
      {/* The ID that fumi's MCP tools take (`read_sms`), as the mail page shows its own. */}
      <footer className="border-t border-line px-5 py-2 text-[13px] text-muted">
        <Copyable value={sms.id} name="Copy SMS ID" copied="Copied SMS ID">
          <span className="min-w-0 wrap-anywhere">
            <span className="sr-only">SMS ID </span>
            <code className="font-mono">{sms.id}</code>
          </span>
        </Copyable>
      </footer>
    </main>
  );
}
