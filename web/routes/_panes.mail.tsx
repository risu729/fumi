import { createFileRoute } from "@tanstack/react-router";
import type { AllMailData } from "../all-mail.tsx";
import type { Kind } from "../filters.tsx";
import { here, kindOf, pageOf, position, queryOf } from "../list-address.ts";
import { PaneFailed } from "../load-failed.tsx";
import { getMailList, searchMail } from "../mail.ts";
import { listReads } from "../search-query.ts";
import { LIST_PENDING } from "../waiting.tsx";

/** All mail: web/all-mail.tsx, which the panes draw (web/routes/_panes.tsx). */
export const Route = createFileRoute("/_panes/mail")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { q?: string; type?: Kind; before?: string; page?: string } => {
    const q = queryOf(search);
    const kind = kindOf(search);
    const before = position(search);
    const page = pageOf(search);
    return {
      ...here(q, kind),
      ...(before === null ? {} : { before }),
      ...(page === null ? {} : { page }),
    };
  },
  // The router hands on what the address held beside the validated value, so each
  // value is taken with the same check everywhere it is read.
  loaderDeps: ({ search }) => ({
    q: queryOf(search),
    kind: kindOf(search),
    before: position(search),
    page: pageOf(search),
  }),
  loader: async ({ deps, abortController }): Promise<AllMailData> => {
    if (listReads(deps.q))
      return {
        reader: "list",
        list: await getMailList({ data: { page: deps.before, query: deps.q, kind: deps.kind } }),
      };
    // SMS are not searched: they have no filter but State and Handling.
    if (deps.kind === "sms") return { reader: "sms" };
    return {
      reader: "search",
      // Given up with the search itself (Cancel, or another one).
      found: await searchMail({
        data: { query: deps.q, page: deps.page },
        signal: abortController.signal,
      }),
    };
  },
  component: () => null,
  // The panes draw the list's shape themselves; without this they would not be asked to.
  pendingComponent: () => null,
  ...LIST_PENDING,
  errorComponent: PaneFailed,
});
