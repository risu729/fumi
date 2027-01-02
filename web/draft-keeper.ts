import { WEB_WRITE_LIMITS } from "../src/web/web-write-limits.ts";
import type {
  DraftRevision,
  SaveDraftResult,
  WriteRefusal,
  Written,
} from "../src/web/web-context.ts";

/** How long after the last change a draft is saved. */
const SETTLE_MS = 1500;
/** How long until a save that did not reach fumi is tried again. */
const AGAIN_MS = 10_000;

/** A draft that is not kept yet. Its ID is chosen here, so that a first save whose answer was
 * lost is not kept twice. */
export const newDraft = (): DraftRevision => ({ id: `draft_${crypto.randomUUID()}`, revision: 0 });

/** What became of the last change; `none` until there is one. */
export type Keeping =
  | { status: "none" | "changed" | "saving" | "saved" }
  | { status: "failed"; why: WriteRefusal };

/**
 * Keeps what is written as a draft: soon after each change, one save at a time, each on the
 * revision that the one before it gave. Used in the browser alone.
 */
export function draftKeeper(options: {
  draft: DraftRevision | null;
  /** `draft` has revision 0 until it is kept. `lost`: what earlier saves held that had no
   * answer, any of which the draft may hold by now. */
  save: (draft: DraftRevision, written: Written, lost: Written[]) => Promise<SaveDraftResult>;
  onChange: (keeping: Keeping, draft: DraftRevision | null) => void;
}) {
  let draft = options.draft ?? newDraft();
  const kept = () => (draft.revision > 0 ? draft : null);
  let unsaved: Written | null = null;
  let lost: Written[] = [];
  let failure: WriteRefusal["status"] | null = null;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tell = (keeping: Keeping) => {
    if (!stopped) options.onChange(keeping, kept());
  };
  const run = async () => {
    // oxlint-disable-next-line no-unmodified-loop-condition -- `stop` sets it during a save.
    while (unsaved && !stopped) {
      const written = unsaved;
      unsaved = null;
      tell({ status: "saving" });
      // oxlint-disable-next-line no-await-in-loop -- Each save needs the revision of the last.
      const answer = await options
        .save(draft, written, lost)
        .catch((): WriteRefusal => ({ status: "unavailable" }));
      if (answer.status !== "saved") {
        // What was typed meanwhile holds this too.
        unsaved ??= written;
        failure = answer.status;
        // The oldest stays: a connection is mostly lost after a save and before its answer.
        if (failure === "unavailable" && !lost.includes(written))
          lost = [
            ...lost.slice(0, 1),
            ...lost.slice(1).slice(2 - WEB_WRITE_LIMITS.lostSaves),
            written,
          ];
        tell({ status: "failed", why: answer });
        if (answer.status === "unavailable" && !stopped) later(AGAIN_MS);
        return;
      }
      ({ draft } = answer);
      lost = [];
      failure = null;
      tell({ status: unsaved ? "changed" : "saved" });
    }
  };
  const start = () => {
    clearTimeout(timer);
    running ??= run().finally(() => {
      running = null;
    });
    return running;
  };
  function later(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => void start(), ms);
  }
  return {
    /** Keeps this once the writing pauses. */
    change(written: Written) {
      if (stopped) return;
      unsaved = written;
      if (!running) tell({ status: "changed" });
      later(SETTLE_MS);
    },
    /** Saves what is not saved yet, now. The draft that then holds all of it, else null; also
     * null once it is stopped. */
    async flush(): Promise<DraftRevision | null> {
      // One that ends as another change comes takes that along; a failure ends it. Another
      // flush may have waited for the same one and begun the next: then for that too.
      if (running) await running;
      await (unsaved ? start() : running);
      return unsaved || running || stopped ? null : kept();
    },
    /** Whether something written is not in the draft yet. */
    unsaved: () => !stopped && (unsaved !== null || running !== null),
    /** Its ID, also before it is kept. */
    id: () => draft.id,
    /** Whether the last save did not reach fumi, so that another try may. */
    unreached: () => failure === "unavailable",
    /** Goes on as a draft of its own: the one it was has been changed or deleted elsewhere. */
    fork() {
      draft = newDraft();
      lost = [];
    },
    /** Nothing is saved from here on; the draft there is when the save under way has ended. */
    async stop(): Promise<DraftRevision | null> {
      stopped = true;
      clearTimeout(timer);
      if (running) await running;
      return kept();
    },
  };
}
