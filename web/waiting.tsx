// What stands in place of a list or a mail while it is read, and when that failed (ADR 0030,
// docs/web-client.md "While something loads").
import { useNavigate, useParams, useRouter } from "@tanstack/react-router";
import LoaderCircle from "lucide-react/icons/loader-circle";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import { useState } from "react";
import { Reading } from "./mail-bar.tsx";
import { openingOf } from "./opening.ts";
import { useWaitingScreen } from "./places.ts";
import { SenderLogo } from "./sender-logo.tsx";
import { receivedTime } from "./time.ts";

/**
 * A route shows what waits once its read has taken 200 ms, so that a quick one does not
 * flash, and gives way as soon as the answer is there: both have the same shape.
 */
export const PENDING = { pendingMs: 200, pendingMinMs: 0 } as const;

/**
 * The same for a list, whose answer is kept for hours: going back to it draws it at once, at
 * its place, and reads it again behind that.
 */
export const LIST_PENDING = { ...PENDING, gcTime: 6 * 3_600_000 } as const;

/** A gray line in place of text. */
function Line({ size }: { size: string }) {
  return (
    <span
      className={`block max-w-full animate-pulse rounded-md bg-hover motion-reduce:animate-none ${size}`}
    />
  );
}

/** Uneven, so that they read as text; the two lines of a row in turn. */
const ROWS = [
  ["w-32", "w-11/12"],
  ["w-44", "w-3/4"],
  ["w-24", "w-10/12"],
  ["w-36", "w-7/12"],
  ["w-28", "w-full"],
] as const;

/** Rows of a list that are still being read, as tall as the ones that take their place. */
export function WaitingRows({ rows }: { rows: number }) {
  return (
    <span aria-hidden="true" data-waiting className="block">
      {Array.from({ length: rows }, (_, index) => {
        const [who, title] = ROWS[index % ROWS.length]!;
        return (
          <span
            key={index}
            className="flex h-[55px] flex-col justify-center gap-[9px] border-b border-line px-4"
          >
            <span className="flex items-center justify-between">
              <Line size={`h-3 ${who}`} />
              <Line size="h-2.5 w-8" />
            </span>
            <Line size={`h-3 ${title}`} />
          </span>
        );
      })}
    </span>
  );
}

/** A list that is still being read: rows down to the end of the screen, and no further. */
export function WaitingList({ words }: { words: string }) {
  useWaitingScreen();
  return (
    <div className="relative h-[calc(100dvh-7rem)] overflow-hidden md:h-[calc(100dvh-4.5rem)]">
      <output className="sr-only">{words}</output>
      <WaitingRows rows={24} />
    </div>
  );
}

/** A search on its way, which can take seconds: Cancel goes back to what was there before. */
export function Searching() {
  useWaitingScreen();
  const router = useRouter();
  const navigate = useNavigate();
  return (
    <>
      <div className="flex min-h-11 items-center gap-2.5 pr-1 pl-4 text-sm text-muted">
        <LoaderCircle
          aria-hidden="true"
          size={17}
          strokeWidth={1.8}
          className="shrink-0 animate-spin"
        />
        <output className="flex-1">Searching mail</output>
        <button
          type="button"
          onClick={() =>
            router.history.canGoBack() ? router.history.back() : void navigate({ to: "/mail" })
          }
          className="h-11 rounded-xl px-3 font-semibold text-text hover:bg-hover"
        >
          Cancel
        </button>
      </div>
      <div className="h-[calc(100dvh-10rem)] overflow-hidden md:h-[calc(100dvh-7.25rem)]">
        <WaitingRows rows={24} />
      </div>
    </>
  );
}

/** The text of a mail that is still being read. */
export function WaitingText() {
  return (
    <div aria-hidden="true" data-waiting className="flex flex-col gap-3.5 px-4 py-6 lg:px-5">
      {["w-11/12", "w-full", "w-10/12", "w-[96%]", "w-7/12"].map((width) => (
        <Line key={width} size={`h-3.5 ${width}`} />
      ))}
    </div>
  );
}

/** Says that a mail, or a part of it, could not be read. */
export function NotLoaded({ words, onRetry }: { words: string; onRetry: () => void }) {
  return (
    <div role="alert" className="mx-4 mt-5 rounded-2xl bg-hover p-4 lg:mx-5">
      <p className="flex gap-2 text-[15px] leading-[22px]">
        <TriangleAlert
          aria-hidden="true"
          size={18}
          strokeWidth={1.8}
          className="mt-0.5 shrink-0 text-warn"
        />
        {words}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-3 h-11 rounded-xl border border-line bg-surface px-4 text-[15px] font-semibold"
      >
        Try again
      </button>
    </div>
  );
}

/**
 * A mail, SMS or sent mail on its way: what its row said stands where the page will have it,
 * so that opening one is seen at once and nothing jumps when the rest is there.
 */
function Opened(props: { list?: "/sent"; failed?: boolean }) {
  const { id = "" } = useParams({ strict: false });
  const [known] = useState(() => openingOf(id));
  const sms = id.startsWith("sms_");
  const time = known ? receivedTime(known.at, 0, known.timeZone) : null;
  const clock = time ? (
    <span className="shrink-0 text-[13px] text-faint tabular-nums">{time.full}</span>
  ) : null;
  const heading = "min-w-0 text-[21px] leading-7 font-semibold wrap-anywhere";
  return (
    <Reading
      id={id}
      state={null}
      waiting={!props.failed}
      {...(props.list ? { list: props.list } : {})}
    >
      <main className="relative">
        {known ? (
          <div className="px-4 pt-1 pb-1 lg:px-5 lg:pt-5">
            {sms ? (
              <div className="flex items-baseline justify-between gap-3">
                <h1 className={heading}>{known.who}</h1>
                {clock}
              </div>
            ) : (
              <>
                <h1 className={heading}>{known.subject || "(no subject)"}</h1>
                <div className="mt-2 flex min-w-0 items-center gap-2">
                  <SenderLogo logo={known.logo} />
                  <p className="min-w-0 flex-1 font-semibold wrap-anywhere">
                    {known.who ?? <Line size="my-[5px] h-3.5 w-40" />}
                  </p>
                  {clock}
                </div>
              </>
            )}
          </div>
        ) : props.failed ? null : (
          <div aria-hidden="true" className="flex flex-col gap-4 px-4 pt-2 pb-1 lg:px-5 lg:pt-6">
            <Line size="h-5 w-10/12" />
            <Line size="h-3.5 w-40" />
          </div>
        )}
        {props.failed ? (
          <NotLoaded
            words={`${known && !sms ? "The text of this mail" : sms ? "This SMS" : "This mail"} could not be loaded.`}
            // The address anew: a sign-in that ended can only be renewed by a navigation.
            onRetry={() => window.location.reload()}
          />
        ) : (
          <>
            <output className="sr-only">{sms ? "Loading the SMS" : "Loading the mail"}</output>
            <WaitingText />
          </>
        )}
      </main>
    </Reading>
  );
}

export function MailWaiting() {
  useWaitingScreen();
  return <Opened />;
}
export function SentWaiting() {
  useWaitingScreen();
  return <Opened list="/sent" />;
}
export const MailFailed = () => <Opened failed />;
export const SentFailed = () => <Opened list="/sent" failed />;
