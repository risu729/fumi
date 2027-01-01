// The codes and sign-in links that still work, at the top of To do (ADR 0030): what the
// owner opens fumi for in a hurry, one tap from the clipboard or the site.
import { Link } from "@tanstack/react-router";
import Check from "lucide-react/icons/check";
import Copy from "lucide-react/icons/copy";
import ExternalLink from "lucide-react/icons/external-link";
import ShieldCheck from "lucide-react/icons/shield-check";
import { useLayoutEffect, useRef } from "react";
import type { MailListRow } from "../src/web/web-context.ts";
import { ago, phase, span, useNow } from "./expiry.ts";
import { useCopy } from "./mail-parts.tsx";
import { SenderLogo } from "./sender-logo.tsx";
import { useShortcuts } from "./shortcuts.ts";
import { hostEnd, https } from "./sign-in-link.tsx";
import { listPane, listScroll } from "./wide.ts";

const ACTION =
  "flex h-11 min-w-24 shrink-0 items-center justify-center gap-2 rounded-xl bg-text px-4 text-[15px] font-semibold text-on hover:opacity-90";
const TEXT =
  "flex min-h-12 min-w-0 flex-1 flex-col justify-center rounded-lg hover:bg-hover focus-visible:outline-2 focus-visible:outline-text";

/** Newest first; each leaves by itself once it has expired. A mail with both shows its code. */
export function LiveCodes({ rows, now: initial }: { rows: MailListRow[]; now: number }) {
  const now = useNow(initial);
  const works = (thing: { expiresAt: string } | null) =>
    thing !== null && phase(thing, now) === "live";
  const live = rows
    .filter((row) => works(row.code) || (works(row.signInLink) && https(row.signInLink!.url)))
    .toSorted((a, b) => ((a.receivedAt ?? "") < (b.receivedAt ?? "") ? 1 : -1));
  // A line that leaves by itself would move the rows below it under the owner's finger, so
  // a list that is scrolled moves back by its height.
  const lines = useRef<HTMLElement>(null);
  const height = useRef<number | null>(null);
  useLayoutEffect(() => {
    const was = height.current;
    height.current = lines.current?.offsetHeight ?? 0;
    if (was !== null && was !== height.current && listScroll() > 0)
      (listPane() ?? window).scrollBy(0, height.current - was);
  });
  if (live.length === 0) return null;
  const first = live.find((row) => works(row.code));
  return (
    <section ref={lines} aria-label="Codes and links">
      <ul>
        {live.map((row) => (
          <li
            key={row.id}
            className="flex min-h-[52px] items-center gap-3 border-b border-line px-4"
          >
            {row.code && works(row.code) ? (
              <CodeLine row={row} code={row.code} now={now} first={row === first} />
            ) : (
              <LinkLine row={row} link={row.signInLink!} now={now} />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

const left = (thing: { expiresAt: string }, now: number) => span(Date.parse(thing.expiresAt) - now);
const received = (row: MailListRow, now: number) => {
  const since = ago(row.receivedAt, now);
  return since === null ? null : since === "just now" ? "Arrived just now" : `Arrived ${since}`;
};

function CodeLine(props: {
  row: MailListRow;
  code: NonNullable<MailListRow["code"]>;
  now: number;
  /** The newest code, which the key copies while no mail is open. */
  first: boolean;
}) {
  const { row, code, now } = props;
  const { result, copy } = useCopy(code.value);
  useShortcuts("list", props.first ? { c: () => void copy() } : {});
  return (
    <>
      <Link to={row.sms ? "/sms/$id" : "/m/$id"} params={{ id: row.id }} className={TEXT}>
        <span className="flex min-w-0 items-baseline gap-2.5">
          <span className="min-w-0 truncate font-code text-[23px] leading-[26px]">
            {code.display}
          </span>
          <span className="shrink-0 text-[13px] text-muted">
            {/* Without a lifetime in the mail, how old it is says more than a guess. */}
            {code.stated ? `Expires in ${left(code, now)}` : received(row, now)}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] leading-[18px] text-muted">
          <SenderLogo logo={row.logo} />
          <span className="truncate">{row.from ?? "Unknown sender"}</span>
        </span>
      </Link>
      <button
        type="button"
        aria-label={`Copy code ${code.value}`}
        onClick={() => void copy()}
        className={ACTION}
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={17} strokeWidth={2} />
        ) : (
          <Copy aria-hidden="true" size={17} strokeWidth={2} />
        )}
        {result === null ? "Copy" : result.copied ? "Copied" : "Not copied"}
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="sr-only">
        {result === null ? "" : result.copied ? `Copied ${code.value}` : "Not copied"}
      </output>
    </>
  );
}

/**
 * Only a link the list may show: from a sender Cloudflare verified, to the address it
 * arrived at (docs/sign-in-links.md). Where it leads and who sent it stand beside the
 * button, as the two can differ.
 */
function LinkLine(props: {
  row: MailListRow;
  link: NonNullable<MailListRow["signInLink"]>;
  now: number;
}) {
  const { row, link, now } = props;
  return (
    <>
      <Link to="/m/$id" params={{ id: row.id }} className={TEXT}>
        <span className="block truncate text-[15px] leading-[21px] font-semibold">
          {`Opens ${hostEnd(link.host, 28)}`}
        </span>
        <span className="flex min-w-0 items-center gap-1 text-[13px] leading-[18px] text-muted">
          <ShieldCheck aria-hidden="true" size={14} strokeWidth={1.8} className="shrink-0" />
          <span className="truncate">
            {`From ${link.domain}, verified · ${link.stated ? `expires in ${left(link, now)}` : received(row, now)}`}
          </span>
        </span>
      </Link>
      <a
        href={https(link.url) ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`Sign in on ${link.host}`}
        title={`Sign in on ${link.host}`}
        className={ACTION}
      >
        <ExternalLink aria-hidden="true" size={17} strokeWidth={2} />
        Sign in
      </a>
    </>
  );
}
