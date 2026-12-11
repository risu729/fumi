import Check from "lucide-react/icons/check";
import Copy from "lucide-react/icons/copy";
import ExternalLink from "lucide-react/icons/external-link";
import LinkIcon from "lucide-react/icons/link";
import ShieldCheck from "lucide-react/icons/shield-check";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import { useSyncExternalStore } from "react";
import type { MailListRow, MailPage } from "../src/web-context.ts";
import { Copyable, useCopy } from "./mail-parts.tsx";

/**
 * Sign-in links (docs/sign-in-links.md#in-the-web-client): the list row's one link and
 * the mail page's candidates, each with Open and Copy until the link expires, then for
 * 15 minutes as expired without either when the mail stated the lifetime, then nothing
 * (the owner, 2026-12-11 16:20 UTC). fumi never opens a link itself: a GET can use up a
 * one-time token. Every host and word here is the sender's text, written as text only.
 */

/** How long after expiry an expired link stays as an "Expired" line. */
const EXPIRED_MS = 15 * 60_000;

/**
 * The time now, in whole seconds: `initial` (the server's) while the page hydrates, so
 * the first render matches the server's HTML, then the browser's clock, read again every
 * second. A list or page restored from an earlier read is judged by the clock, not by
 * the time it was read.
 */
function useNow(initial: number) {
  return useSyncExternalStore(everySecond, nowInSeconds, () => Math.floor(initial / 1000) * 1000);
}
const everySecond = (changed: () => void) => {
  const timer = setInterval(changed, 1000);
  return () => clearInterval(timer);
};
const nowInSeconds = () => Math.floor(Date.now() / 1000) * 1000;

type Phase = "live" | "expired" | "gone";
function phase(link: { expiresAt: string; stated: boolean }, now: number): Phase {
  const expiresAt = Date.parse(link.expiresAt);
  if (!Number.isFinite(expiresAt)) return "gone";
  if (now < expiresAt) return "live";
  return link.stated && now < expiresAt + EXPIRED_MS ? "expired" : "gone";
}

/** "4 min", "1 h 5 min", or "less than 1 min". */
function span(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "less than 1 min";
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}
const ago = (from: string | null, now: number) => {
  const at = from === null ? Number.NaN : Date.parse(from);
  if (!Number.isFinite(at)) return null;
  return now - at < 60_000 ? "just now" : `${span(now - at)} ago`;
};
/** The host as the chip shows it: its end, where its registrable domain is, kept whole,
 * so `accounts.example.com.evil.example` cannot pass for `accounts.example.com`. */
const hostEnd = (host: string, length: number) =>
  host.length > length ? `…${host.slice(-(length - 1))}` : host;
const https = (url: string | null) => (url?.startsWith("https://") ? url : null);

/**
 * A list row's sign-in link, on a line of its own under the row's text: who verifiably
 * sent it on the left, and on the right Open (a plain link to a new tab, its host in the
 * name) and Copy, or a red "Link expired" once expired; nothing once it is gone. The line
 * lets taps through to the row's link beneath, except on Open and Copy, which are drawn
 * 28 px tall and reach 44 px with their `::after` inside the row's padding.
 */
export function SignInLinkLine({
  link,
  receivedAt,
  now: initial,
}: {
  link: NonNullable<MailListRow["signInLink"]>;
  receivedAt: string | null;
  now: number;
}) {
  const now = useNow(initial);
  const url = https(link.url);
  const { result, copy } = useCopy(url ?? "");
  const state = phase(link, now);
  if (state === "gone") return null;
  const expired = state === "expired" || url === null;
  const received = ago(receivedAt, now);
  const left = span(Date.parse(link.expiresAt) - now);
  const about = [
    `From ${link.domain} (verified)`,
    received && `received ${received}`,
    `${link.stated ? "expires" : "hidden"} in ${left}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="pointer-events-none col-start-2 mt-1 flex min-w-0 items-center gap-2">
      <span className="flex min-w-24 flex-1 items-center gap-1 text-[13px] text-muted">
        <span className="sr-only">Verified sender: </span>
        <ShieldCheck
          aria-hidden="true"
          size={14}
          strokeWidth={1.8}
          className="shrink-0 text-good"
        />
        <span className="truncate">{link.domain}</span>
      </span>
      {expired ? (
        <span
          title={`Sign-in link on ${link.host} expired`}
          className="flex h-7 shrink-0 items-center gap-1 text-[13px] font-medium text-bad"
        >
          <LinkIcon aria-hidden="true" size={14} strokeWidth={1.8} />
          Link expired
        </span>
      ) : (
        <span className="pointer-events-auto flex shrink-0 items-center gap-1">
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open sign-in link on ${link.host}`}
            title={`Open sign-in link on ${link.host}. ${about}`}
            className="relative flex h-7 items-center gap-1 rounded-md border border-line bg-hover px-2 text-[13px] font-medium whitespace-nowrap text-accent after:absolute after:inset-x-0 after:-inset-y-2"
          >
            <ExternalLink aria-hidden="true" size={14} strokeWidth={1.8} className="shrink-0" />
            {/* Short on a phone, so the verified sender beside it keeps room. */}
            <span className="sm:hidden">{hostEnd(link.host, 16)}</span>
            <span className="hidden sm:inline">{hostEnd(link.host, 28)}</span>
          </a>
          <button
            type="button"
            aria-label={`Copy sign-in link on ${link.host}`}
            title={`Copy sign-in link on ${link.host}`}
            onClick={() => void copy()}
            className="relative flex h-7 w-8 items-center justify-center rounded-md border border-line bg-hover text-accent after:absolute after:-inset-x-1.5 after:-inset-y-2"
          >
            {result?.copied ? (
              <Check aria-hidden="true" size={14} strokeWidth={1.8} />
            ) : (
              <Copy aria-hidden="true" size={14} strokeWidth={1.8} />
            )}
          </button>
          {/* Outside the button, whose name stays the action. Never the URL itself. */}
          <output className="sr-only">
            {result === null ? "" : result.copied ? "Copied sign-in link" : "Not copied"}
          </output>
        </span>
      )}
    </div>
  );
}

/** One warning line. */
function Warning({ children }: { children: string }) {
  return (
    <li className="flex gap-1.5 text-[13px] text-warn">
      <TriangleAlert aria-hidden="true" size={14} strokeWidth={1.8} className="mt-0.5 shrink-0" />
      <span>{children}</span>
    </li>
  );
}

/**
 * The mail page's sign-in links: up to three, each with Open and Copy, under what fumi
 * found about the mail (who verifiably sent it, whom it was addressed to, wording about
 * another device) and each link's own warnings (owner, 2026-12-11 17:36 and 17:37 UTC:
 * shown with warnings rather than refused).
 */
export function SignInLinks({
  signIn,
  receivedAt,
  now: initial,
}: {
  signIn: NonNullable<MailPage["signIn"]>;
  receivedAt: string | null;
  now: number;
}) {
  const now = useNow(initial);
  const state = phase(signIn, now);
  if (state === "gone" || signIn.candidates.length === 0) return null;
  // The server's word counts too: its URLs are gone once it read the link as expired.
  const expired = state === "expired" || signIn.expired;
  const received = ago(receivedAt, now);
  const left = span(Date.parse(signIn.expiresAt) - now);
  // Expired links have no URL any more: one line for each host.
  const shown = expired
    ? signIn.candidates.filter(
        (candidate, index) =>
          signIn.candidates.findIndex((other) => other.host === candidate.host) === index,
      )
    : signIn.candidates;
  const warnings: string[] = [];
  if (signIn.domain === null)
    warnings.push(
      signIn.checked
        ? "fumi could not verify who sent this mail."
        : "fumi could not finish checking who sent this mail.",
    );
  if (!signIn.addressed)
    warnings.push("Not addressed to you: it may be a sign-in for another account.");
  if (signIn.crossDevice !== null)
    warnings.push(
      `This mail may be about a sign-in on another device (warning word "${signIn.crossDevice}"). Open a link only for a sign-in you just started yourself.`,
    );
  return (
    <section
      aria-label="Sign-in links"
      className={`mt-3 rounded-lg border px-3 py-2 ${expired ? "border-bad" : "border-line"}`}
    >
      <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted">
        {signIn.domain === null ? null : (
          <span className="flex items-center gap-1 text-text">
            <ShieldCheck aria-hidden="true" size={14} strokeWidth={1.8} className="text-good" />
            From {signIn.domain} (verified)
          </span>
        )}
        {received ? <span>Received {received}</span> : null}
        {expired ? (
          <span className="font-medium text-bad">Expired</span>
        ) : (
          <span>
            {signIn.stated ? "Expires" : "Hidden"} in {left}
          </span>
        )}
      </p>
      {warnings.length ? (
        <ul className="mt-1 space-y-0.5">
          {warnings.map((text) => (
            <Warning key={text}>{text}</Warning>
          ))}
        </ul>
      ) : null}
      <ul className="mt-1">
        {shown.map((candidate) => (
          <li key={expired ? candidate.host : (candidate.url ?? candidate.host)} className="py-1">
            {expired || https(candidate.url) === null ? (
              <p className="flex min-h-11 items-center gap-2 text-sm text-muted">
                <LinkIcon aria-hidden="true" size={16} strokeWidth={1.8} />
                <span className="line-through">{candidate.host}</span>
              </p>
            ) : (
              <Copyable
                value={candidate.url ?? ""}
                name={`Copy sign-in link on ${candidate.host}`}
                copied="Copied"
              >
                <a
                  href={https(candidate.url) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open sign-in link on ${candidate.host}`}
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-full px-3 -ml-3 font-medium text-accent hover:bg-hover"
                >
                  <ExternalLink
                    aria-hidden="true"
                    size={16}
                    strokeWidth={1.8}
                    className="shrink-0"
                  />
                  <span className="truncate">Open {candidate.host}</span>
                </a>
              </Copyable>
            )}
            {candidate.label === "neutral" || candidate.words.length ? (
              <ul className="space-y-0.5">
                {candidate.label === "neutral" ? (
                  <Warning>The mail does not label this link as a sign-in.</Warning>
                ) : null}
                {candidate.words.map((word) => (
                  <Warning key={word}>
                    {word === "bidi"
                      ? "The text near this link has characters that change its direction."
                      : `Warning word near this link: "${word}".`}
                  </Warning>
                ))}
              </ul>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
