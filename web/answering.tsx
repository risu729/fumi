// An answer to what is open (docs/web-client.md, "Writing"): under it on a wide window, on a
// screen of its own on a phone.
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { Writing } from "./composer.tsx";
import { openPane, useWide, WIDE } from "./wide.ts";

/** What can be written of a mail, as web/routes/_panes.write.tsx names it. */
const ANSWERS = ["reply", "all", "forward"] as const;
export type Answer = (typeof ANSWERS)[number];
const KIND = { reply: "reply", all: "replyAll", forward: "forward" } as const;

/** The one that an address asks for, as its `write`. */
export const answerIn = (search: Record<string, unknown>): Answer | undefined =>
  ANSWERS.find((one) => one === search["write"]);

/** `answer`: what the address of this page asks to write under it. */
export function useAnswer(
  page: "/m/$id" | "/sent/$id",
  id: string,
  answer: Answer | null,
): { write: (how: Answer) => void; writing: ReactNode } {
  const navigate = useNavigate();
  const wide = useWide();
  // It stays under the mail while it is written, also in a window made narrow meanwhile.
  const [under, setUnder] = useState<Answer | null>(null);
  if (under !== answer && (wide || under !== null || answer === null)) setUnder(answer);
  // A phone writes on a screen of its own.
  const elsewhere = answer !== null && under === null;
  useEffect(() => {
    if (elsewhere && !matchMedia(WIDE).matches)
      void navigate({ to: "/write", search: { [answer]: id }, replace: true });
  }, [elsewhere, answer, id, navigate]);
  const here = (search: { write?: Answer }) =>
    void navigate({ to: page, params: { id }, search, replace: true, resetScroll: false });
  return {
    write: (how) =>
      matchMedia(WIDE).matches
        ? here({ write: how })
        : void navigate({ to: "/write", search: { [how]: id } }),
    writing: under ? (
      <Writing
        key={under}
        under
        source={{ kind: KIND[under], id }}
        onLeave={() => {
          // What had the focus goes with it: the keyboard goes on in the mail. Not what the
          // owner types elsewhere meanwhile.
          const at = document.activeElement;
          if (!at || at === document.body || at.closest("[data-writing]"))
            openPane()?.focus({ preventScroll: true });
          here({});
        }}
      />
    ) : null,
  };
}
