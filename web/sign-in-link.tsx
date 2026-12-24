import Check from "lucide-react/icons/check";
import Copy from "lucide-react/icons/copy";
import ExternalLink from "lucide-react/icons/external-link";
import LinkIcon from "lucide-react/icons/link";
import ShieldCheck from "lucide-react/icons/shield-check";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import type { MailPage } from "../src/web-context.ts";
import { ago, phase, span, useNow } from "./expiry.ts";
import { useCopy } from "./mail-parts.tsx";

/**
 * Sign-in links (docs/sign-in-links.md#in-the-web-client): To do's one link of a mail
 * (web/live-codes.tsx) and the mail page's candidates, usable until the link expires, then for
 * 12 hours as expired without either, then nothing (the owner, 2026-12-11 16:20 UTC and
 * 2026-12-12 05:34 UTC). With no lifetime stated, the link is taken to expire 30 minutes
 * after receipt and is said to have likely expired. fumi never opens a link itself: a GET can use up a
 * one-time token. Every host and word here is the sender's text, written as text only.
 */

/** The host as the chip shows it: its end, where its registrable domain is, kept whole,
 * so `accounts.example.com.evil.example` cannot pass for `accounts.example.com`. */
export const hostEnd = (host: string, length: number) =>
  host.length > length ? `…${host.slice(-(length - 1))}` : host;
export const https = (url: string | null) => (url?.startsWith("https://") ? url : null);

/** One warning line. */
function Warning({ children }: { children: string }) {
  return (
    <li className="flex gap-1.5 text-[13px] text-warn">
      <TriangleAlert aria-hidden="true" size={14} strokeWidth={1.8} className="mt-0.5 shrink-0" />
      <span>{children}</span>
    </li>
  );
}

/** Copies a sign-in link, and says beside it, for a moment, what a click did. */
function CopyLink({ url, host }: { url: string; host: string }) {
  const { result, copy } = useCopy(url);
  const name = `Copy sign-in link on ${host}`;
  return (
    <>
      <button
        type="button"
        aria-label={name}
        title={name}
        onClick={() => void copy()}
        className="flex size-11 shrink-0 items-center justify-center rounded-full text-text hover:bg-hover"
      >
        {result?.copied ? (
          <Check aria-hidden="true" size={17} strokeWidth={1.8} />
        ) : (
          <Copy aria-hidden="true" size={17} strokeWidth={1.8} />
        )}
      </button>
      {/* Outside the button, whose name stays the action: a status is read out. */}
      <output className="shrink-0 text-sm text-muted">
        {result === null ? "" : result.copied ? "Copied" : "Not copied"}
      </output>
    </>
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
      className={`mt-3 rounded-lg border px-3 py-2 ${expired && signIn.stated ? "border-warn" : "border-line"}`}
    >
      <p className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted">
        {signIn.domain === null ? null : (
          <span className="flex items-center gap-1 text-text">
            <ShieldCheck aria-hidden="true" size={14} strokeWidth={1.8} className="text-muted" />
            From {signIn.domain} (verified)
          </span>
        )}
        {received ? <span>Received {received}</span> : null}
        {expired ? (
          signIn.stated ? (
            <span className="font-medium text-warn">Expired</span>
          ) : (
            <span className="font-medium">Likely expired (no expiry stated)</span>
          )
        ) : signIn.stated ? (
          <span>Expires in {left}</span>
        ) : (
          <span>No expiry stated</span>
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
              <div className="flex min-w-0 items-center gap-2">
                <a
                  href={https(candidate.url) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open sign-in link on ${candidate.host}`}
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-full border border-line px-4 font-semibold text-text hover:bg-hover"
                >
                  <ExternalLink
                    aria-hidden="true"
                    size={16}
                    strokeWidth={1.8}
                    className="shrink-0"
                  />
                  <span className="truncate">Open {candidate.host}</span>
                </a>
                <CopyLink url={candidate.url ?? ""} host={candidate.host} />
              </div>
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
