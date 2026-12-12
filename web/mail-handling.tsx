// How fumi handled a mail, in its details (docs/web-client.md, "Handling").
import Bell from "lucide-react/icons/bell";
import Funnel from "lucide-react/icons/funnel";
import Route from "lucide-react/icons/route";
import Sparkles from "lucide-react/icons/sparkles";
import UserCheck from "lucide-react/icons/user-check";
import type { ReactNode } from "react";
import type { MailHandling, MailHandlingLane } from "../src/web-context.ts";
import { Glyph, ruleWords } from "./mail-parts.tsx";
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
  held: "undecided",
  waiting: "waiting",
  dead: "gave up",
};
/** ADR 0017's outcomes, for a job that ended with no notification and for answers. */
const OUTCOMES: Record<string, string> = {
  notify: "notify",
  leave: "not notified",
  ignore: "ignored",
  unknown: "undecided",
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

export type Time = { now: number; timeZone: string };

export function When({ at, time }: { at: string; time: Time }) {
  const shown = receivedTime(at, time.now, time.timeZone);
  return shown ? (
    <time dateTime={at} className="tabular-nums">
      {shown.full}
    </time>
  ) : null;
}

/** The grid of a list of facts: words on the left, what was recorded on the right. */
export const ROWS = "grid grid-cols-[auto_1fr] gap-x-4 gap-y-3 text-[14px]";

/** One fact: its icon and word, then what was recorded. */
export function Row(props: {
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

/**
 * An owner lane's state: fumi's own decline (`no_sign_in`: no fresh code or link) and a
 * lane ended because its granted text could not be built (`input_unavailable`) were never
 * sent; `not_applicable` otherwise is the owner's own answer (the owner asked why only
 * "not offered" showed and what it meant, 2026-12-12 03:12 UTC).
 */
function ownerState(lane: MailHandlingLane): { state: string; failure: string | null } {
  if (lane.failure === "no_sign_in") return { state: "not sent", failure: "no fresh code or link" };
  if (lane.failure === "input_unavailable")
    return { state: "not sent", failure: "input unavailable" };
  if (lane.state === "not_applicable") return { state: "declined by owner", failure: null };
  return laneState(lane);
}
const laneState = (lane: MailHandlingLane) => ({
  state: LANE_STATES[lane.state] ?? words(lane.state),
  failure: lane.failure && words(lane.failure),
});

/** What a lane carries: its state, classification, failure, attempts and time. */
function Lane(props: { lane: MailHandlingLane; time: Time; owner?: boolean }) {
  const { lane, time } = props;
  const { state, failure } = props.owner ? ownerState(lane) : laneState(lane);
  return (
    <>
      <span className="font-medium">{state}</span>
      {after([
        lane.category,
        lane.urgent && "urgent",
        lane.reason && lane.reason !== "static_rule" && words(lane.reason),
        failure,
        lane.attempts > 0 && `${lane.attempts} ${lane.attempts === 1 ? "attempt" : "attempts"}`,
      ])}
      <span className="block text-muted">
        <When at={lane.at} time={time} />
      </span>
    </>
  );
}

/**
 * The facts fumi recorded about how it handled the mail, one per line in a fixed order:
 * the rule, the classifier, the notification, each owner (with a note on the owners not
 * listed) and the result (the dispatch job). Codes are
 * fumi's symbols, written as words.
 */
export function HandlingRows(props: { handling: MailHandling; now: number; timeZone: string }) {
  const { handling } = props;
  const time = { now: props.now, timeZone: props.timeZone };
  return (
    <dl className={ROWS}>
      {handling.rule ? (
        <Row icon={Funnel} word="Rule">
          <span className="font-medium">{handling.rule.label ?? ruleWords(handling.rule.id)}</span>
          {after([handling.rule.outcome, handling.rule.category, handling.rule.urgent && "urgent"])}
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
          {handling.rule.ruleSets ? (
            <span className="block text-muted">
              {`Decided under rule set ${handling.rule.ruleSets.decided}; now rule set ${handling.rule.ruleSets.newest}.`}
            </span>
          ) : null}
        </Row>
      ) : null}
      {handling.classifications.map((row) => (
        <Row key={`${row.policy} ${row.at}`} icon={Sparkles} word="Classifier">
          <span className="font-medium">
            {row.state === "pending"
              ? "pending"
              : row.outcome === "unknown" || row.state === "held"
                ? "undecided"
                : row.outcome
                  ? (OUTCOMES[row.outcome] ?? words(row.outcome))
                  : "no answer"}
          </span>
          {after([
            row.category,
            row.urgent && "urgent",
            row.reason && words(row.reason),
            row.hold && row.hold !== row.reason && words(row.hold),
          ])}
          <span className="block text-muted">
            {`${joined([
              // The owner asked for no policy IDs on screen (2026-12-11 16:05 UTC).
              row.current === true
                ? "current policy"
                : row.current === false
                  ? "earlier policy"
                  : null,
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
          <Lane lane={owner} time={time} owner />
        </Row>
      ))}
      {handling.owners.length ? (
        // An owner is offered only mail its manifest's conditions match, and the owners
        // that match are offered it in turn until one takes it: the others have no line.
        <>
          <dt className="sr-only">Other owners</dt>
          <dd className="col-start-2 -mt-2 text-[13px] text-muted">
            Owners not listed did not match this mail, or were not reached: matching owners are
            offered it in turn until one takes it.
          </dd>
        </>
      ) : null}
      {handling.job ? (
        // The dispatch job's end, named for what it says rather than the machinery.
        <Row icon={Route} word="Result">
          <span className="font-medium">
            {(handling.job.outcome && handling.job.outcome !== "notify"
              ? OUTCOMES[handling.job.outcome]
              : JOB_STATES[handling.job.state]) ?? words(handling.job.state)}
          </span>
          {after([
            handling.job.reason && words(handling.job.reason),
            `rule set ${handling.job.revision}`,
          ])}
          <span className="block text-muted">
            <When at={handling.job.at} time={time} />
          </span>
        </Row>
      ) : null}
    </dl>
  );
}
