// Writing a mail (ADR 0030, docs/web-client.md "Writing"): a new one, an answer, a forward or
// a kept draft, as a screen of its own or under the mail it answers.
import { useRouter } from "@tanstack/react-router";
import Clock from "lucide-react/icons/clock";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Paperclip from "lucide-react/icons/paperclip";
import Quote from "lucide-react/icons/quote";
import Send from "lucide-react/icons/send";
import Trash2 from "lucide-react/icons/trash-2";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import X from "lucide-react/icons/x";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  DraftRevision,
  WriteOpening,
  WriteRefusal,
  WriteSource,
  Written,
  WrittenFile,
} from "../src/web/web-context.ts";
import { AddressField, Field, FIELD_TEXT } from "./address-field.tsx";
import { authorsText } from "./draft-authors.ts";
import { draftKeeper, type Keeping, newDraft } from "./draft-keeper.ts";
import { say } from "./notice.tsx";
import { useCorrespondents } from "./people.ts";
import { outboxChanged } from "./outbox-news.ts";
import { refusalOf } from "./refusal.ts";
import { SendLater } from "./send-later.tsx";
import { followSend, saySchedule, unsureWords } from "./sending.ts";
import { ICON_BUTTON } from "./shell.tsx";
import { useShortcuts } from "./shortcuts.ts";
import { size } from "./size.ts";
import { joined, typedAddresses } from "./typed-addresses.ts";
import { NotLoaded, WaitingText } from "./waiting.tsx";
import { attachFile, discardDraft, openWriting, saveDraft, sendWritten } from "./writing.ts";

/** What one mail can carry (src/outbound/outbound-input.ts). */
const FILE_BYTES = 10 * 1024 * 1024;

type Ready = Extract<WriteOpening, { status: "ready" }>;

interface Common {
  /** On a screen of its own, or under the mail it answers. */
  under: boolean;
  /** It is done with: sent, deleted or closed. */
  onLeave: () => void;
  /** It is a draft now, by this ID. */
  onDraft?: (id: string) => void;
}

/** The last saves of screens that were left: a draft is only opened once it holds them. */
const leaving = new Set<Promise<unknown>>();
/** How long to wait for them: one that takes longer has not reached fumi. */
const LEAVING_MS = 5000;

/** Reads what the screen starts with, and shows that it does. */
export function Writing(props: Common & { source: WriteSource }) {
  // Read anew, the draft is another one: what is in the fields belongs to the old.
  const [read, setRead] = useState({ tries: 0, source: props.source });
  return (
    <Opened
      key={read.tries}
      {...props}
      source={read.source}
      onReload={(draft) =>
        setRead({
          tries: read.tries + 1,
          source: draft === undefined ? read.source : { kind: "draft", id: draft },
        })
      }
    />
  );
}

type Reload = (draft?: string) => void;

function Opened(props: Common & { source: WriteSource; onReload: Reload }) {
  const { kind } = props.source;
  const id = "id" in props.source ? props.source.id : null;
  const [opening, setOpening] = useState<WriteOpening | null>(null);
  useEffect(() => {
    let gone = false;
    const open = async () => {
      if (leaving.size > 0)
        await Promise.race([
          Promise.allSettled(leaving),
          new Promise((resolve) => {
            setTimeout(resolve, LEAVING_MS);
          }),
        ]);
      if (gone) return;
      const answer = await openWriting({
        data: id === null ? { kind: "new" } : ({ kind, id } as WriteSource),
      }).catch((): WriteOpening => ({ status: "unavailable" }));
      if (!gone) setOpening(answer);
    };
    void open();
    return () => {
      gone = true;
    };
  }, [kind, id]);
  if (opening?.status === "ready") return <Composer {...props} opening={opening} />;
  return (
    <Frame under={props.under} title={titleOf(kind)} onClose={props.onLeave}>
      {opening === null ? (
        <>
          <output className="sr-only">Opening</output>
          <WaitingText />
        </>
      ) : opening.status === "unavailable" ? (
        <NotLoaded words="This could not be opened." onRetry={() => props.onReload()} />
      ) : (
        <p className="px-4 py-6 text-sm text-muted">
          {opening.status === "not_allowed"
            ? "This sign-in may not write mail."
            : kind === "draft"
              ? "There is no such draft. It may have been sent or deleted."
              : "This mail cannot be answered or forwarded: fumi does not have all of it, or it has no message ID to answer to."}
        </p>
      )}
    </Frame>
  );
}

const titleOf = (kind: WriteSource["kind"]) =>
  kind === "reply" || kind === "replyAll"
    ? "Reply"
    : kind === "forward"
      ? "Forward"
      : kind === "draft"
        ? "Draft"
        : "New mail";

/** The screen around the fields: its bar at the top on a phone, at the foot elsewhere. */
function Frame(props: {
  under: boolean;
  title: string;
  onClose: () => void;
  /** The buttons between closing and sending. */
  tools?: ReactNode;
  send?: ReactNode;
  /** Whether it is kept, in a word. */
  kept?: ReactNode;
  children: ReactNode;
}) {
  const close = (
    <button
      type="button"
      onClick={props.onClose}
      aria-label="Close and keep the draft"
      title="Close and keep the draft"
      className={ICON_BUTTON}
    >
      <X aria-hidden="true" size={21} strokeWidth={1.8} />
    </button>
  );
  if (props.under)
    return (
      <section
        aria-label={props.title}
        data-writing
        className="sticky bottom-4 z-[2] mx-5 mb-4 flex max-h-[70dvh] max-w-178 flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-lg print:hidden"
      >
        <div className="min-h-0 flex-1 overflow-y-auto">{props.children}</div>
        <div className="flex shrink-0 items-center gap-2 border-t border-line px-3 py-2">
          {props.send}
          {props.tools}
          <span className="min-w-0 flex-1 truncate text-right text-[13px]">{props.kept}</span>
          {close}
        </div>
      </section>
    );
  return (
    <main className="flex min-h-dvh flex-col lg:h-dvh lg:min-h-0">
      <header className="sticky top-0 z-[4] flex h-14 shrink-0 items-center gap-1 bg-surface pr-4 pl-1.5 lg:static lg:px-5">
        <span className="lg:hidden">{close}</span>
        <h1 className="min-w-0 truncate text-[17px] font-semibold lg:text-lg">{props.title}</h1>
        <span className="min-w-0 flex-1 truncate pl-2 text-[13px]">{props.kept}</span>
        <span className="contents lg:hidden">
          {props.tools}
          {props.send}
        </span>
      </header>
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col lg:mx-0 lg:min-h-0 lg:overflow-y-auto">
        {props.children}
      </div>
      <div className="hidden shrink-0 items-center gap-2 border-t border-line px-4 py-2.5 lg:flex">
        {props.send}
        {props.tools}
        <span className="flex-1" />
        {close}
      </div>
    </main>
  );
}

/** A file on its way to fumi, or one that did not get there. */
interface Coming {
  key: number;
  name: string;
  size: number;
  problem: string | null;
}

/** What stands in the fields. */
interface Fields {
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  html: string | null;
  files: WrittenFile[];
  quote: boolean;
  originals: boolean;
  replyTo: string | null;
}

/** The mail as it is saved: an address belongs to the first field that has it. */
function writtenOf(fields: Fields, opened: Written): Written {
  const seen = new Set<string>();
  const once = (typed: string) =>
    typedAddresses(typed).found.filter((one) => {
      const known = seen.has(one.toLowerCase());
      seen.add(one.toLowerCase());
      return !known;
    });
  return {
    ...opened,
    from: fields.from.trim(),
    to: once(fields.to),
    cc: once(fields.cc),
    bcc: once(fields.bcc),
    subject: fields.subject,
    text: fields.text,
    html: fields.html,
    files: fields.files,
    quote: fields.quote,
    originals: fields.originals,
    replyTo: fields.replyTo,
  };
}

const NOBODY: never[] = [];
const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function Composer(props: Common & { opening: Ready; onReload: Reload }) {
  const { opening, under, onLeave, onDraft } = props;
  const { written, about, senders, failed } = opening;
  const router = useRouter();
  const id = useId();
  const [fields, setFields] = useState<Fields>(() => ({
    from: written.from,
    to: joined(written.to),
    cc: joined(written.cc),
    bcc: joined(written.bcc),
    subject: written.subject,
    text: written.text,
    html: written.html,
    files: written.files,
    quote: written.quote,
    originals: written.originals,
    replyTo: written.replyTo,
  }));
  const [copies, setCopies] = useState(written.cc.length + written.bcc.length > 0);
  const [coming, setComing] = useState<Coming[]>([]);
  const [draft, setDraft] = useState<DraftRevision | null>(opening.draft);
  const [keeping, setKeeping] = useState<Keeping>({ status: "none" });
  // `unsure`: the answer to the send was lost, so it may have gone; it can only be asked again.
  const [phase, setPhase] = useState<"writing" | "sending" | "unsure">("writing");
  /** What stands in the way of sending; `at` is the field that says it. */
  const [problem, setProblem] = useState<{
    text: string;
    at: "from" | "to" | "cc" | "bcc" | null;
    /** The draft is another one by now. */
    conflict?: boolean;
  } | null>(null);
  const [keeper] = useState(() =>
    draftKeeper({
      draft: opening.draft,
      save: (current, next, lost) => saveDraft({ data: { draft: current, written: next, lost } }),
      onChange: (next, current) => {
        setKeeping(next);
        setDraft(current);
      },
    }),
  );
  // The attempt to send: asked again, it is the same mail and not a second one.
  const attempt = useRef<{ key: string; draft: DraftRevision; at: string | null } | null>(null);
  /** The button that Send later was opened with. */
  const [later, setLater] = useState<HTMLElement | null>(null);
  const [wantPeople, setWantPeople] = useState(false);
  const people = useCorrespondents(wantPeople ? "from" : null) ?? NOBODY;
  const toField = useRef<HTMLTextAreaElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const latest = useRef(fields);
  /** The owner has been told that closing loses something. */
  const closing = useRef(false);
  /** It is done with, or another screen has taken its place: it leaves no more. */
  const left = useRef(false);
  /** It was closed, sent or deleted: nothing is added to it any more. */
  const over = useRef(false);
  /** How many times files were added that are still on their way. */
  const uploads = useRef(0);
  const unsure = useRef(false);
  const leave = () => {
    over.current = true;
    outboxChanged();
    if (left.current) return;
    left.current = true;
    onLeave();
  };
  const change = useCallback(
    (some: Partial<Fields>) => {
      const next = { ...latest.current, ...some };
      latest.current = next;
      setFields(next);
      setProblem(null);
      closing.current = false;
      keeper.change(writtenOf(next, written));
    },
    [keeper, written],
  );

  useEffect(() => {
    // A new mail starts with whom it goes to, as one that did not arrive there; an answer
    // has that already.
    const asks = written.to.length === 0 || written.to.some((one) => failed.includes(one));
    const first = asks ? toField.current : textField.current;
    first?.focus({ preventScroll: !under });
    if (first === textField.current) first?.setSelectionRange(0, 0);
  }, [written, failed, under]);

  const saved = draft?.id;
  const opened = opening.draft?.id;
  useEffect(() => {
    if (saved && saved !== opened) onDraft?.(saved);
  }, [saved, opened, onDraft]);

  // What is not saved yet is, as the page goes to the back or another one opens.
  useEffect(() => {
    left.current = false;
    const hidden = () => {
      if (document.visibilityState === "hidden") void keeper.flush();
    };
    const online = () => void keeper.flush();
    const unload = (event: BeforeUnloadEvent) => {
      if (keeper.unsaved()) event.preventDefault();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("online", online);
    window.addEventListener("beforeunload", unload);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("online", online);
      window.removeEventListener("beforeunload", unload);
      left.current = true;
      if (over.current) return;
      // Another mail was opened from the list, say. Nothing is saved behind its back later.
      // A file that is still on its way is not waited for: the draft may be opened again first.
      over.current = true;
      if (unsure.current)
        say({ text: unsureWords(attempt.current?.at ?? null), undo: null }, keeper.id());
      const without = uploads.current > 0;
      if (!without && !keeper.unsaved()) return;
      const last = async () => {
        let kept = await keeper.flush();
        if (!kept && keeper.unreached()) {
          await pause(3000);
          kept = await keeper.flush();
        }
        await keeper.stop();
        if (!kept) say({ text: "The draft could not be kept.", undo: null });
        else if (without)
          say({ text: "The draft is kept, without the file still on its way.", undo: null });
      };
      const saving = last();
      leaving.add(saving);
      void saving.finally(() => leaving.delete(saving));
    };
  }, [keeper]);

  const toDraft = (one: string) => void router.navigate({ to: "/write", search: { draft: one } });

  const notSent = (text: string, field?: "from", conflict = false) => {
    if (left.current)
      say({ text: `Not sent; its draft is kept. ${text}`, undo: null, ms: 15_000 }, keeper.id());
    setPhase("writing");
    setProblem({ text, at: field ?? null, conflict });
  };
  const handOver = async () => {
    const asked = attempt.current;
    if (!asked) return;
    unsure.current = false;
    setPhase("sending");
    const start = performance.now();
    const answer = await sendWritten({ data: asked }).catch(
      () => ({ status: "unavailable" }) as const,
    );
    if (answer.status === "unavailable") {
      if (left.current) say({ text: unsureWords(asked.at), undo: null }, asked.draft.id);
      unsure.current = !left.current;
      setPhase("unsure");
      return;
    }
    attempt.current = null;
    if (answer.status === "scheduled") {
      await keeper.stop();
      leave();
      saySchedule({
        operation: answer.operation,
        draft: asked.draft.id,
        at: new Date(asked.at!),
        reopen: () => toDraft(asked.draft.id),
      });
      return;
    }
    if (answer.status === "waiting") {
      await keeper.stop();
      leave();
      followSend({
        operation: answer.operation,
        draft: asked.draft.id,
        // The seconds run since fumi stored it, a moment before its answer came.
        ms: Math.max(3000, answer.seconds * 1000 - (performance.now() - start)),
        reopen: () => toDraft(asked.draft.id),
        onSent: () => void router.invalidate(),
      });
      return;
    }
    if ("code" in answer || answer.status === "conflict" || answer.status === "not_allowed") {
      const { text, field } = refusalOf(answer as WriteRefusal);
      notSent(text, field, answer.status === "conflict");
      return;
    }
    if (answer.status !== "failed") {
      await keeper.stop();
      leave();
      say(
        { text: answer.status === "sent" ? "Sent" : unsureWords(asked.at), undo: null },
        asked.draft.id,
      );
      return;
    }
    notSent("It was not sent. Try again.");
  };

  /** Now, or at that time. */
  const send = async (at: Date | null = null) => {
    if (phase === "sending") return;
    if (phase === "unsure") {
      await handOver();
      return;
    }
    const now = latest.current;
    for (const name of ["to", "cc", "bcc"] as const) {
      const [wrong] = typedAddresses(now[name]).wrong;
      if (wrong !== undefined) {
        setProblem({ text: `"${wrong}" is not a mail address.`, at: name });
        return;
      }
    }
    const mail = writtenOf(now, written);
    if (mail.to.length === 0) {
      setProblem({ text: "Enter whom it goes to.", at: "to" });
      toField.current?.focus();
      return;
    }
    if (mail.text.trim() === "" && mail.html === null && mail.about?.how !== "forward") {
      setProblem({ text: "Write something first.", at: null });
      textField.current?.focus();
      return;
    }
    if (coming.length > 0) {
      setProblem({
        text: coming.some((file) => file.problem === null)
          ? "A file is still on its way."
          : "Take off the file that could not be added, or add it again.",
        at: null,
      });
      return;
    }
    setPhase("sending");
    if (draft === null) keeper.change(mail);
    const kept = await keeper.flush();
    // Why not stands where the draft's state does.
    if (!kept) {
      if (left.current)
        say(
          { text: "Not sent. Drafts has what could be kept.", undo: null, ms: 15_000 },
          keeper.id(),
        );
      setPhase("writing");
      return;
    }
    attempt.current = {
      key: crypto.randomUUID(),
      draft: kept,
      at: at === null ? null : at.toISOString(),
    };
    await handOver();
  };

  const refused = keeping.status === "failed" ? refusalOf(keeping.why) : null;
  const conflict =
    problem?.conflict === true ||
    (keeping.status === "failed" && keeping.why.status === "conflict");
  const busy = useRef(false);
  const close = async () => {
    if (phase === "sending" || busy.current || left.current) return;
    if (phase === "unsure") {
      leave();
      say({ text: unsureWords(attempt.current?.at ?? null), undo: null }, keeper.id());
      return;
    }
    const began = keeping.status !== "none";
    const adding = coming.some((file) => file.problem === null);
    busy.current = true;
    const kept = await keeper.flush();
    busy.current = false;
    // What cannot be kept is lost by a second try alone.
    if ((adding || (began && !kept)) && !closing.current) {
      closing.current = true;
      setProblem({
        text: adding
          ? "A file is still on its way. Close it again to go without the file."
          : "It could not be kept. Close it again to lose the last changes.",
        at: null,
      });
      return;
    }
    await keeper.stop();
    leave();
    if (began && kept) say({ text: "Draft kept", undo: null });
  };
  const bringBack = async (last: Written, again = newDraft()) => {
    say(null);
    const answer = await saveDraft({ data: { draft: again, written: last, lost: [] } }).catch(
      () => null,
    );
    if (answer?.status === "saved") toDraft(answer.draft.id);
    else
      say({
        text: "The draft could not be brought back yet.",
        undo: () => void bringBack(last, again),
        ms: 30_000,
      });
  };
  const discard = async () => {
    const last = writtenOf(latest.current, written);
    over.current = true;
    setPhase("sending");
    const kept = await keeper.stop();
    const gone =
      kept === null || (await discardDraft({ data: { id: kept.id } }).catch(() => false));
    leave();
    say(
      gone
        ? {
            text: "Draft deleted",
            undo: () => void bringBack(last),
          }
        : { text: "The draft could not be deleted.", undo: null },
    );
  };

  const attach = async (chosen: File[]) => {
    const stamp = Date.now();
    const waiting = chosen.map((file, index) => ({
      file,
      line: {
        key: stamp + index,
        name: file.name,
        size: file.size,
        problem:
          file.size > FILE_BYTES
            ? "Larger than 10 MB, the most one file can be."
            : file.size === 0
              ? "The file is empty."
              : null,
      },
    }));
    setComing((lines) => [...lines, ...waiting.map(({ line }) => line)]);
    uploads.current += 1;
    for (const { file, line } of waiting) {
      if (line.problem) continue;
      const form = new FormData();
      form.set("file", file);
      // oxlint-disable-next-line no-await-in-loop -- One at a time, as a phone's upload allows.
      const answer = await attachFile({ data: form }).catch(
        () => ({ status: "unavailable" }) as const,
      );
      if (over.current) return;
      if (answer.status === "stored") {
        setComing((lines) => lines.filter(({ key }) => key !== line.key));
        change({ files: [...latest.current.files, answer.file] });
      } else {
        const { text } = refusalOf(answer);
        setComing((lines) =>
          lines.map((one) => (one.key === line.key ? { ...one, problem: text } : one)),
        );
      }
    }
    uploads.current -= 1;
  };
  useShortcuts("mail", {
    Escape: () => {
      void close();
    },
  });

  // The fields were locked while it was sent, which took the focus from them.
  const locked = phase !== "writing";
  const wasLocked = useRef(false);
  useEffect(() => {
    if (wasLocked.current && !locked && document.activeElement === document.body)
      textField.current?.focus({ preventScroll: true });
    wasLocked.current = locked;
  }, [locked]);
  const solid =
    "flex h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-text px-4.5 text-[15px] font-semibold text-on hover:opacity-90 disabled:opacity-50 lg:h-10 lg:px-3.5 lg:text-sm";
  const at = (field: "from" | "to" | "cc" | "bcc") => (problem?.at === field ? problem.text : null);
  const mail = writtenOf(fields, written);
  const [notThere] = [...mail.to, ...mail.cc, ...mail.bcc].filter((one) => failed.includes(one));
  const authors = authorsText(opening, draft);
  const fromProblem = at("from") ?? (refused?.field === "from" ? refused.text : null);
  return (
    <Frame
      under={under}
      title={
        written.about === null
          ? opening.draft
            ? "Draft"
            : "New mail"
          : written.about.how === "forward"
            ? "Forward"
            : "Reply"
      }
      onClose={() => void close()}
      kept={<Kept keeping={keeping} />}
      tools={
        <>
          <button
            type="button"
            disabled={locked}
            onClick={(event) => setLater(event.currentTarget)}
            aria-haspopup="dialog"
            aria-label="Send later"
            title="Send later"
            className={`${ICON_BUTTON} disabled:opacity-50`}
          >
            <Clock aria-hidden="true" size={20} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            disabled={locked}
            onClick={() => picker.current?.click()}
            aria-label="Attach files"
            title="Attach files"
            className={`${ICON_BUTTON} disabled:opacity-50`}
          >
            <Paperclip aria-hidden="true" size={20} strokeWidth={1.8} />
          </button>
          {draft ? (
            <button
              type="button"
              disabled={locked}
              onClick={() => void discard()}
              aria-label="Delete the draft"
              title="Delete the draft"
              className={`${ICON_BUTTON} disabled:opacity-50`}
            >
              <Trash2 aria-hidden="true" size={19} strokeWidth={1.8} />
            </button>
          ) : null}
        </>
      }
      send={
        <button
          type="button"
          onClick={() => void send()}
          disabled={phase === "sending"}
          aria-keyshortcuts="Control+Enter Meta+Enter"
          title="Send (Ctrl+Enter)"
          className={solid}
        >
          {phase === "sending" ? (
            <LoaderCircle aria-hidden="true" size={17} strokeWidth={2} className="animate-spin" />
          ) : (
            <Send aria-hidden="true" size={17} strokeWidth={2} />
          )}
          {phase === "unsure" ? "Try again" : "Send"}
        </button>
      }
    >
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const chosen = [...(event.target.files ?? [])];
          // The same file can be chosen again.
          event.target.value = "";
          if (chosen.length) void attach(chosen);
        }}
      />
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- A key of the fields in it. */}
      <fieldset
        disabled={locked}
        className="flex min-w-0 flex-1 flex-col"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void send();
          } else if (event.key === "Escape") {
            event.preventDefault();
            if (!event.repeat) void close();
          }
        }}
      >
        {phase === "unsure" ? (
          <Problem>
            fumi could not be reached, so it is not known whether it took the mail. Trying again
            does not send it twice.
          </Problem>
        ) : conflict ? (
          <Problem>
            This draft was changed or sent elsewhere.
            <span className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  over.current = true;
                  void keeper.stop();
                  props.onReload(keeper.id());
                }}
                className={OUTLINED}
              >
                Open the latest
              </button>
              <button
                type="button"
                onClick={() => {
                  keeper.fork();
                  change({});
                  void keeper.flush();
                }}
                className={OUTLINED}
              >
                Keep mine as a new draft
              </button>
            </span>
          </Problem>
        ) : problem && problem.at === null ? (
          <Problem>{problem.text}</Problem>
        ) : refused && !refused.field ? (
          <Problem>{`Not kept: ${refused.text}`}</Problem>
        ) : notThere ? (
          <Problem>{`The last mail to ${notThere} did not arrive. Check the address.`}</Problem>
        ) : null}
        <AddressField
          name="From"
          single
          value={fields.from}
          onChange={(from) => change({ from })}
          people={senders.map((address) => ({ address, name: null, mails: 0 }))}
          problem={fromProblem}
        />
        <AddressField
          ref={toField}
          name="To"
          value={fields.to}
          onChange={(to) => change({ to })}
          onFocus={() => setWantPeople(true)}
          people={people}
          problem={at("to")}
          end={
            copies ? null : (
              <button
                type="button"
                onClick={() => setCopies(true)}
                className="-mr-3 h-12 shrink-0 rounded-xl px-3 text-sm text-muted hover:text-text lg:h-11"
              >
                Cc, Bcc
              </button>
            )
          }
        />
        {copies
          ? (["cc", "bcc"] as const).map((field) => (
              <AddressField
                key={field}
                name={field === "cc" ? "Cc" : "Bcc"}
                value={fields[field]}
                onChange={(value) => change({ [field]: value })}
                onFocus={() => setWantPeople(true)}
                people={people}
                problem={at(field)}
              />
            ))
          : null}
        {/* An answer that is begun here has the subject one expects; a kept one may have another. */}
        {under && opening.draft === null ? null : (
          <Field id={`${id}-subject`} name="Subject">
            <input
              id={`${id}-subject`}
              value={fields.subject}
              onChange={(event) => change({ subject: event.target.value })}
              maxLength={900}
              autoComplete="off"
              className={`${FIELD_TEXT} h-12 lg:h-11`}
            />
          </Field>
        )}
        <label htmlFor={`${id}-text`} className="sr-only">
          Message
        </label>
        <textarea
          ref={textField}
          id={`${id}-text`}
          value={fields.text}
          onChange={(event) => change({ text: event.target.value, html: null })}
          placeholder={
            written.about === null
              ? "Write your mail"
              : written.about.how === "forward"
                ? "Add a note"
                : "Write your answer"
          }
          className={`field-sizing-content w-full resize-none bg-transparent px-4 py-4 text-base leading-[26px] outline-none placeholder:text-faint lg:text-[15px] lg:leading-6 ${under ? "min-h-28" : "min-h-55 flex-1"}`}
        />
        {authors !== null ? <Line>{authors}</Line> : null}
        {fields.html !== null ? (
          <Line>This draft has its own formatting, which goes once you change its text.</Line>
        ) : null}
        {fields.files.length + coming.length > 0 ? (
          <ul aria-label="Files" className="border-t border-line py-1">
            {fields.files.map((file) => (
              <FileLine
                key={file.id}
                name={file.name}
                note={size(file.size)}
                onTakeOff={() =>
                  change({ files: fields.files.filter((one) => one.id !== file.id) })
                }
              />
            ))}
            {coming.map((file) => (
              <FileLine
                key={file.key}
                name={file.name}
                note={file.problem ?? "Adding"}
                state={file.problem ? "failed" : "coming"}
                onTakeOff={
                  file.problem
                    ? () => setComing((lines) => lines.filter(({ key }) => key !== file.key))
                    : null
                }
              />
            ))}
          </ul>
        ) : null}
        {written.about && about ? (
          written.about.how === "reply" ? (
            <Line
              icon
              button={fields.quote ? "Leave it out" : "Quote it"}
              onPick={() => change({ quote: !fields.quote })}
            >
              {fields.quote
                ? `Quoted text from ${about.who ?? "the mail"} is included`
                : "The mail is not quoted"}
            </Line>
          ) : (
            <Line icon>{`The mail from ${about.who ?? "its sender"} follows your text`}</Line>
          )
        ) : null}
        {fields.replyTo === null ? null : (
          <Line button="Take off" onPick={() => change({ replyTo: null })}>
            {`Answers to it go to ${fields.replyTo}`}
          </Line>
        )}
        {/* An agent's answer may carry them too. */}
        {(written.about?.how === "forward" || written.originals) &&
        about &&
        about.files.length > 0 ? (
          <Line
            button={fields.originals ? "Leave out" : "Add"}
            onPick={() => change({ originals: !fields.originals })}
          >
            {`${fields.originals ? "With" : "Without"} its ${about.files.length === 1 ? "file" : `${about.files.length} files`}: ${about.files.map((file) => file.name).join(", ")}`}
          </Line>
        ) : null}
      </fieldset>
      {later ? (
        <SendLater
          button={later}
          onPick={(time) => void send(time)}
          onClosed={() => setLater(null)}
        />
      ) : null}
    </Frame>
  );
}

const OUTLINED =
  "min-h-11 rounded-xl border border-line bg-surface px-3.5 text-sm font-semibold hover:bg-hover lg:min-h-10";

function Problem({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex gap-2 border-b border-line bg-hover px-4 py-3 text-sm">
      <TriangleAlert
        aria-hidden="true"
        size={17}
        strokeWidth={1.8}
        className="mt-0.5 shrink-0 text-warn"
      />
      <div className="min-w-0 flex-1 wrap-anywhere">{children}</div>
    </div>
  );
}

/** Whether the draft holds what is written. */
function Kept({ keeping }: { keeping: Keeping }) {
  switch (keeping.status) {
    case "none":
      return null;
    case "saved":
      return <span className="text-faint">Draft kept</span>;
    case "failed":
      return <span className="text-warn">Not kept</span>;
    default:
      return <span className="text-faint">Keeping</span>;
  }
}

function Line(props: {
  icon?: boolean;
  button?: string;
  onPick?: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 shrink-0 items-center gap-2.5 border-t border-line pr-2 pl-4 text-sm text-muted">
      {props.icon ? (
        <Quote aria-hidden="true" size={16} strokeWidth={1.8} className="shrink-0" />
      ) : null}
      <span className="min-w-0 flex-1 py-2.5 wrap-anywhere">{props.children}</span>
      {props.button ? (
        <button
          type="button"
          onClick={props.onPick}
          className="h-11 shrink-0 rounded-xl px-3 font-semibold text-text hover:bg-hover"
        >
          {props.button}
        </button>
      ) : null}
    </div>
  );
}

function FileLine(props: {
  name: string;
  note: string;
  state?: "coming" | "failed";
  onTakeOff: (() => void) | null;
}) {
  return (
    <li className="flex min-h-11 items-center gap-2.5 pr-2 pl-4 text-sm">
      {props.state === "coming" ? (
        <LoaderCircle
          aria-hidden="true"
          size={16}
          strokeWidth={1.8}
          className="shrink-0 animate-spin text-muted"
        />
      ) : (
        <Paperclip aria-hidden="true" size={16} strokeWidth={1.8} className="shrink-0 text-muted" />
      )}
      <span className="min-w-0 flex-1 py-1.5">
        <span className="block truncate">{props.name}</span>
        <span
          className={`block text-[13px] ${props.state === "failed" ? "text-warn" : "text-faint"}`}
        >
          {props.note}
        </span>
      </span>
      {props.onTakeOff ? (
        <button
          type="button"
          onClick={props.onTakeOff}
          aria-label={`Take off ${props.name}`}
          title="Take off"
          className={ICON_BUTTON}
        >
          <X aria-hidden="true" size={18} strokeWidth={1.8} />
        </button>
      ) : null}
    </li>
  );
}
