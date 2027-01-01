import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import type { WriteSource } from "../../src/web/web-context.ts";
import { Writing } from "../composer.tsx";

/** What the address asks to write: nothing for a new mail. */
interface WriteSearch {
  reply?: string;
  all?: string;
  forward?: string;
  draft?: string;
}

/**
 * Writing a mail as a screen of its own (web/composer.tsx). A phone also answers a mail here;
 * a wide window does that under the mail itself (web/routes/_panes.m.$id.tsx).
 */
export const Route = createFileRoute("/_panes/write")({
  validateSearch: (search: Record<string, unknown>): WriteSearch => {
    // One of them, the first there is.
    for (const name of ["draft", "reply", "all", "forward"] as const) {
      const id = search[name];
      if (typeof id === "string" && id !== "") return { [name]: id };
    }
    return {};
  },
  head: () => ({ meta: [{ title: "Write · fumi" }] }),
  component: Write,
});

function sourceOf(search: WriteSearch): WriteSource {
  if (search.draft) return { kind: "draft", id: search.draft };
  if (search.reply) return { kind: "reply", id: search.reply };
  if (search.all) return { kind: "replyAll", id: search.all };
  if (search.forward) return { kind: "forward", id: search.forward };
  return { kind: "new" };
}

function Write() {
  const search = Route.useSearch();
  const router = useRouter();
  const navigate = Route.useNavigate();
  const asked = JSON.stringify(search);
  // Once what is written here is a draft, the address names it, so that a reload goes on with
  // it. It stays the same screen, with what stands in its fields. Any other address is another
  // mail, also the one of a new mail pressed again.
  const [session, setSession] = useState({ key: 0, asked, source: sourceOf(search), draft: "" });
  if (session.asked !== asked)
    setSession(
      session.draft !== "" && session.draft === search.draft
        ? { ...session, asked }
        : { key: session.key + 1, asked, source: sourceOf(search), draft: "" },
    );
  const onDraft = useCallback(
    (draft: string) => {
      setSession((current) => ({ ...current, draft }));
      void navigate({ search: { draft }, replace: true, resetScroll: false });
    },
    [navigate],
  );
  return (
    <Writing
      key={session.key}
      source={session.source}
      under={false}
      onDraft={onDraft}
      onLeave={() => {
        if (router.history.canGoBack()) router.history.back();
        else void router.navigate({ to: "/" });
      }}
    />
  );
}
