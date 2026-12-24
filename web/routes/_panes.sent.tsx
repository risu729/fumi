import { createFileRoute } from "@tanstack/react-router";
import { sentPosition } from "../list-address.ts";
import { PaneFailed } from "../load-failed.tsx";
import { getSentList } from "../mail.ts";
import { LIST_PENDING } from "../waiting.tsx";

/** Sent: web/sent-list.tsx, which the panes draw (web/routes/_panes.tsx). */
export const Route = createFileRoute("/_panes/sent")({
  validateSearch: (search: Record<string, unknown>): { page?: string } => {
    const page = sentPosition(search);
    return page === null ? {} : { page };
  },
  loaderDeps: ({ search }) => ({ page: sentPosition(search) }),
  loader: ({ deps }) => getSentList({ data: { page: deps.page } }),
  component: () => null,
  // The panes draw the list's shape themselves; without this they would not be asked to.
  pendingComponent: () => null,
  ...LIST_PENDING,
  errorComponent: PaneFailed,
});
