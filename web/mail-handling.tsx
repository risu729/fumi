// How fumi handled a mail or an SMS, in its details (docs/web-client.md, "Handling").
import Bell from "lucide-react/icons/bell";
import Funnel from "lucide-react/icons/funnel";
import Route from "lucide-react/icons/route";
import Sparkles from "lucide-react/icons/sparkles";
import UserCheck from "lucide-react/icons/user-check";
import type { ReactNode } from "react";
import type { MailHandling, MailHandlingLane } from "../src/web/web-context.ts";
import {
  classifierAnswer,
  offerState,
  reasonText,
  routingResult,
  ruleAction,
  rulesUsed,
} from "./handling-text.ts";
import { Glyph, ruleWords } from "./mail-parts.tsx";
import { receivedTime } from "./time.ts";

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

function Note({ children }: { children: ReactNode }) {
  return children ? <span className="block text-[13px] text-muted">{children}</span> : null;
}

function Updated({ at, time }: { at: string; time: Time }) {
  return (
    <Note>
      Updated <When at={at} time={time} />
    </Note>
  );
}

function Category({ category, urgent }: { category: string | null; urgent: boolean | null }) {
  return (
    <>
      {category ? ` · Category ${category.replaceAll("_", " ")}` : null}
      {urgent ? " · urgent" : null}
    </>
  );
}

function Lane(props: { lane: MailHandlingLane; time: Time; owner?: boolean }) {
  const { lane, time, owner = false } = props;
  return (
    <>
      <span className="font-medium">{offerState(lane, owner)}</span>
      <Category category={lane.category} urgent={lane.urgent} />
      {lane.attempts > 0
        ? ` · ${lane.attempts} ${lane.attempts === 1 ? "attempt" : "attempts"}`
        : null}
      <Note>{reasonText(lane.reason)}</Note>
      <Note>
        {owner && lane.state === "not_applicable" && !lane.failure
          ? "The plugin reported that it did not handle this message."
          : reasonText(lane.failure)}
      </Note>
      <Updated at={lane.at} time={time} />
    </>
  );
}

function Rule({ rule }: { rule: NonNullable<MailHandling["rule"]> }) {
  return (
    <Row icon={Funnel} word="Rule">
      <span className="font-medium">{rule.label ?? ruleWords(rule.id)}</span>
      {rule.match === null ? (
        <Note>
          {rule.found === "unreadable"
            ? "The latest routing rules could not be read."
            : "This rule is no longer configured."}
        </Note>
      ) : (
        <>
          <span className="block">
            {ruleAction(rule.outcome)}
            <Category category={rule.category} urgent={rule.urgent} />
          </span>
          {rule.ruleSets ? (
            <Note>
              Showing version {rule.ruleSets.newest}. This rule may differ from version{" "}
              {rule.ruleSets.decided} used for this message.
            </Note>
          ) : null}
          <details>
            <summary className="-my-1 min-h-11 cursor-pointer py-3 text-[13px] font-medium text-text">
              Match condition
            </summary>
            <code className="block font-mono text-[12px] whitespace-pre-wrap text-muted">
              {rule.match}
            </code>
          </details>
        </>
      )}
    </Row>
  );
}

/** The recorded routing decisions and the latest definition of the rule they name. */
export function HandlingRows(props: { handling: MailHandling; now: number; timeZone: string }) {
  const { handling } = props;
  const time = { now: props.now, timeZone: props.timeZone };
  return (
    <dl className={ROWS}>
      {handling.rule ? <Rule rule={handling.rule} /> : null}
      {handling.classifications.map((row) => (
        <Row key={`${row.policy} ${row.at}`} icon={Sparkles} word="Classifier">
          <span className="font-medium">{classifierAnswer(row)}</span>
          <Category category={row.category} urgent={row.urgent} />
          <Note>{reasonText(row.reason)}</Note>
          {row.hold !== row.reason ? <Note>{reasonText(row.hold)}</Note> : null}
          <Note>
            {/* The owner asked for no policy IDs on screen (2026-12-11 16:05 UTC). */}
            {row.current === true
              ? "Current policy"
              : row.current === false
                ? "Earlier policy"
                : "Policy version unknown"}
            {row.model ? ` · Model ${row.model}` : null}
          </Note>
          <Updated at={row.at} time={time} />
        </Row>
      ))}
      {handling.notification ? (
        <Row icon={Bell} word="Notification">
          <Lane lane={handling.notification} time={time} />
        </Row>
      ) : null}
      {handling.owners.map((owner) => (
        <Row key={owner.id} icon={UserCheck} word="Owner">
          <span className="block">
            {owner.id}
            {owner.version ? (
              <span className="text-muted">{` · plugin manifest ${owner.version}`}</span>
            ) : null}
          </span>
          <Lane lane={owner} time={time} owner />
        </Row>
      ))}
      {handling.owners.length ? (
        <>
          <dt className="sr-only">Other owners</dt>
          <dd className="col-start-2 -mt-2 text-[13px] text-muted">
            fumi tries matching plugins in priority order. Other plugins did not match or were never
            reached.
          </dd>
        </>
      ) : null}
      {handling.job ? (
        <Row icon={Route} word="Result">
          <span className="font-medium">{routingResult(handling.job)}</span>
          <Note>{reasonText(handling.job.reason)}</Note>
          <Note>{rulesUsed(handling.job)}</Note>
          <Updated at={handling.job.at} time={time} />
        </Row>
      ) : null}
    </dl>
  );
}
