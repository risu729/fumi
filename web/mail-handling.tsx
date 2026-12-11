// How fumi handled a mail, on its page (docs/web-client.md, "Handling").
import Bell from "lucide-react/icons/bell";
import FlaskConical from "lucide-react/icons/flask-conical";
import Funnel from "lucide-react/icons/funnel";
import Route from "lucide-react/icons/route";
import ShieldCheck from "lucide-react/icons/shield-check";
import Sparkles from "lucide-react/icons/sparkles";
import UserCheck from "lucide-react/icons/user-check";
import type { ReactNode } from "react";
import type { MailAuth, MailHandling, MailHandlingLane } from "../src/web-context.ts";
import { Glyph } from "./mail-parts.tsx";
import { receivedTime } from "./time.ts";

/** `policy_exclusion` as words; the line's icon or word says where a `model_` code came from. */
const words = (code: string) => code.replace(/^model_/, "").replaceAll("_", " ");

/** A lane's state as a person reads it; others as their words. */
const LANE_STATES: Record<string, string> = {
  accepted: "accepted",
  handled: "handled",
  not_applicable: "declined",
  rejected: "rejected",
  revoked: "withdrawn",
  dead: "gave up",
  retry: "retrying",
  uncertain: "result unknown",
  ready: "sending",
  sending: "sending",
};
const JOB_STATES: Record<string, string> = {
  complete: "done",
  ignored: "not notified",
  held: "held",
  waiting: "waiting",
  dead: "gave up",
};

type Part = string | null | false | undefined;
/** Text parts joined by a middle dot, leaving out the missing ones. */
function joined(parts: Part[]): string {
  return parts.filter(Boolean).join(" · ");
}
/** The parts after a word already shown: ` · security · urgent`, or nothing. */
function after(parts: Part[]): string {
  const text = joined(parts);
  return text ? ` · ${text}` : "";
}

type Time = { now: number; timeZone: string };

function When({ at, time }: { at: string; time: Time }) {
  const shown = receivedTime(at, time.now, time.timeZone);
  return shown ? (
    <time dateTime={at} className="tabular-nums">
      {shown.full}
    </time>
  ) : null;
}

/** One fact: its icon and word, then what was recorded. */
function Row(props: {
  icon: Parameters<typeof Glyph>[0]["icon"];
  word: string;
  children: ReactNode;
}) {
  return (
    <>
      <dt className="text-muted">
        <Glyph icon={props.icon} word={props.word} alone />
      </dt>
      <dd className="min-w-0 wrap-anywhere">{props.children}</dd>
    </>
  );
}

/** What a lane carries: its state, classification, failure, attempts and time. */
function Lane({ lane, time }: { lane: MailHandlingLane; time: Time }) {
  // `no_sign_in` is fumi's own decline: nothing was sent to the owner.
  const state =
    lane.failure === "no_sign_in" ? "not offered" : (LANE_STATES[lane.state] ?? words(lane.state));
  return (
    <>
      <span className="font-medium">{state}</span>
      {after([
        lane.category,
        lane.urgent && "urgent",
        lane.reason && lane.reason !== "static_rule" && words(lane.reason),
        lane.failure && lane.failure !== "no_sign_in" && words(lane.failure),
        lane.attempts > 0 && `${lane.attempts} ${lane.attempts === 1 ? "attempt" : "attempts"}`,
      ])}
      <span className="block text-muted">
        <When at={lane.at} time={time} />
      </span>
    </>
  );
}

const METHOD_WORDS = { dkim: "DKIM", spf: "SPF", dmarc: "DMARC", arc: "ARC" } as const;

/**
 * Cloudflare's verdict, one result after another: "DKIM pass linear.app · SPF softfail
 * bounces.example.com · DMARC pass linear.app (policy reject) · ARC pass". An SPF result
 * of the HELO name alone is left out beside one of the envelope sender.
 */
function Authentication({ auth }: { auth: MailAuth }) {
  if (!auth.found)
    return <span className="text-muted">This mail holds no result from Cloudflare.</span>;
  const mailFrom = auth.results.some(
    (item) => item.method === "spf" && item.properties["smtp.mailfrom"] !== undefined,
  );
  const shown = auth.results.filter(
    (item) =>
      !(mailFrom && item.method === "spf" && item.properties["smtp.mailfrom"] === undefined),
  );
  return (
    <>
      {shown.length === 0 ? (
        <span className="text-muted">Cloudflare recorded no DKIM, SPF, DMARC or ARC result.</span>
      ) : (
        shown.map((item, index) => {
          const what =
            item.method === "dkim"
              ? item.properties["header.d"]
              : item.method === "spf"
                ? (item.properties["smtp.mailfrom"] ?? item.properties["smtp.helo"])
                : item.method === "dmarc"
                  ? item.properties["header.from"]
                  : undefined;
          const policy = item.properties["policy.dmarc"];
          return (
            // Results repeat (two DKIM signatures); their order never changes.
            // oxlint-disable-next-line react/no-array-index-key
            <span key={index}>
              {index > 0 ? " · " : ""}
              <span className="font-medium">{`${METHOD_WORDS[item.method]} ${item.result}`}</span>
              {what ? ` ${what}` : ""}
              {policy ? ` (policy ${policy})` : ""}
            </span>
          );
        })
      )}
      <span className="block text-muted">
        {auth.relayed
          ? "Cloudflare at receipt, of the delivery Gmail forwarded"
          : "Cloudflare at receipt"}
      </span>
    </>
  );
}

/**
 * The facts fumi recorded about the mail, one per line in a fixed order: Cloudflare's
 * authentication results, the rule, the classifier, the notification, each owner, the job and the candidate rules. Codes are
 * fumi's symbols, written as words.
 */
export function Handling(props: {
  handling: MailHandling | null;
  auth: MailAuth | null;
  now: number;
  timeZone: string;
}) {
  const { auth } = props;
  // Without `mail:routing` only the authentication results show.
  const handling: MailHandling = props.handling ?? {
    job: null,
    rule: null,
    notification: null,
    owners: [],
    classifications: [],
    candidate: null,
  };
  const time = { now: props.now, timeZone: props.timeZone };
  return (
    <section aria-labelledby="handling" className="border-b border-line px-5 py-4 text-[13px]">
      <h2 id="handling" className="mb-2 text-[13px] font-semibold text-muted">
        How fumi handled it
      </h2>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5">
        {auth ? (
          <Row icon={ShieldCheck} word="Authentication">
            <Authentication auth={auth} />
          </Row>
        ) : null}
        {handling.rule ? (
          <Row icon={Funnel} word="Rule">
            <span className="font-medium">{handling.rule.id}</span>
            {after([
              handling.rule.outcome,
              handling.rule.category,
              handling.rule.urgent && "urgent",
            ])}
            {handling.rule.match === null ? (
              <span className="block text-muted">
                {handling.rule.found === "unreadable"
                  ? "The rules could not be read."
                  : "No longer in the rules."}
              </span>
            ) : (
              <code className="mt-0.5 block font-mono text-[12px] whitespace-pre-wrap text-muted">
                {handling.rule.match}
              </code>
            )}
            {handling.rule.changed ? (
              <span className="block text-muted">
                The rules changed since this decision; it may have used another version.
              </span>
            ) : null}
          </Row>
        ) : null}
        {handling.classifications.map((row) => (
          <Row key={`${row.policy} ${row.at}`} icon={Sparkles} word="Classifier">
            <span className="font-medium">
              {row.state === "pending"
                ? "pending"
                : row.outcome === "hold" || row.state === "held"
                  ? "held"
                  : (row.outcome ?? "no answer")}
            </span>
            {after([
              row.category,
              row.urgent && "urgent",
              row.reason && words(row.reason),
              row.hold && row.hold !== row.reason && words(row.hold),
            ])}
            <span className="block text-muted">
              {`${joined([
                `policy ${row.policy}`,
                row.current === true ? "current" : row.current === false ? "earlier policy" : null,
                row.model,
              ])} · `}
              <When at={row.at} time={time} />
            </span>
          </Row>
        ))}
        {handling.notification ? (
          <Row icon={Bell} word="Notification">
            <Lane lane={handling.notification} time={time} />
          </Row>
        ) : null}
        {handling.owners.map((owner) => (
          <Row key={owner.id} icon={UserCheck} word="Owner">
            <span className="font-medium">{owner.id}</span>
            {owner.version ? <span className="text-muted">{` ${owner.version}`}</span> : null}
            {" · "}
            <Lane lane={owner} time={time} />
          </Row>
        ))}
        {handling.job ? (
          <Row icon={Route} word="Routing">
            <span className="font-medium">
              {JOB_STATES[handling.job.state] ?? words(handling.job.state)}
            </span>
            {after([
              handling.job.reason && words(handling.job.reason),
              `revision ${handling.job.revision}`,
            ])}
            <span className="block text-muted">
              <When at={handling.job.at} time={time} />
            </span>
          </Row>
        ) : null}
        {handling.candidate ? (
          <Row icon={FlaskConical} word="Candidate rules">
            {joined([
              handling.candidate.owner && `offer to ${handling.candidate.owner}`,
              handling.candidate.outcome,
              handling.candidate.category,
              handling.candidate.rule ? `rule ${handling.candidate.rule}` : "default",
            ])}
          </Row>
        ) : null}
      </dl>
    </section>
  );
}
