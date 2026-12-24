import { createFileRoute } from "@tanstack/react-router";
import type { SmsPage } from "../../src/web-context.ts";
import { CopyId, Reading } from "../mail-bar.tsx";
import { StateBox } from "../mail-state.tsx";
import { Code, HandlingLine } from "../mail-parts.tsx";
import { getSms } from "../mail.ts";
import { receivedTime } from "../time.ts";
import { MailFailed, MailWaiting, PENDING } from "../waiting.tsx";

export const Route = createFileRoute("/_panes/sms/$id")({
  loader: ({ params }) => getSms({ data: { id: params.id } }),
  // The window's name is the sender, written as text like the rest.
  head: ({ loaderData }) => ({
    meta:
      loaderData?.status === "ready" ? [{ title: `SMS from ${loaderData.sms.sender} · fumi` }] : [],
  }),
  component: SmsScreen,
  pendingComponent: MailWaiting,
  ...PENDING,
  errorComponent: MailFailed,
});

function SmsScreen() {
  const loaded = Route.useLoaderData();
  const { id } = Route.useParams();
  if (loaded.status === "unavailable") return <MailFailed />;
  if (loaded.status !== "ready")
    return (
      <Reading id={id} state={null}>
        <main className="px-4 py-6 text-sm text-muted lg:px-5">
          {loaded.status === "not_allowed"
            ? "This sign-in may not read SMS."
            : "There is no such SMS."}
        </main>
      </Reading>
    );
  return (
    <Reading
      id={loaded.sms.id}
      state={loaded.sms.state}
      // The ID that fumi's MCP tools take (`read_sms`), as a mail's page has its own.
      more={<CopyId id={loaded.sms.id} name="SMS ID" />}
    >
      <Sms sms={loaded.sms} now={loaded.now} timeZone={loaded.timeZone} />
    </Reading>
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
      <div className="px-4 pt-1 pb-1 lg:px-5 lg:pt-5">
        <div className="flex items-baseline justify-between gap-3">
          <h1 className="min-w-0 text-[21px] leading-7 font-semibold wrap-anywhere">
            <span className="sr-only">SMS from </span>
            {sms.sender}
          </h1>
          {received ? (
            <time
              dateTime={sms.receivedAt}
              className="shrink-0 text-[13px] text-faint tabular-nums"
            >
              {received.full}
            </time>
          ) : null}
        </div>
        {sms.line ? (
          <p className="mt-1 text-[13px] wrap-anywhere text-muted">
            <span className="text-faint">To </span>
            {sms.line}
          </p>
        ) : null}
        {sms.outcome ? <HandlingLine outcome={sms.outcome} /> : null}
        {sms.state ? <StateBox state={sms.state} now={now} timeZone={timeZone} /> : null}
        {sms.code ? <Code code={sms.code} now={now} /> : null}
      </div>
      <div className="px-4 py-5 lg:px-5">
        {sms.text.trim() === "" ? (
          <p className="text-sm text-muted">This SMS has no text.</p>
        ) : (
          <p className="text-[15px] leading-relaxed wrap-anywhere whitespace-pre-wrap">
            {sms.text}
          </p>
        )}
      </div>
    </main>
  );
}
