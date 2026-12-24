import { createFileRoute } from "@tanstack/react-router";
import { sentPosition } from "../list-address.ts";
import { PaneFailed } from "../load-failed.tsx";
import { getSentList } from "../mail.ts";

/** Sent: web/sent-list.tsx, which the panes draw (web/routes/_panes.tsx). */
export const Route = createFileRoute("/_panes/sent")({
  validateSearch: (search: Record<string, unknown>): { page?: string } => {
    const page = sentPosition(search);
    return page === null ? {} : { page };
  },
  loaderDeps: ({ search }) => ({ page: sentPosition(search) }),
  loader: ({ deps }) => getSentList({ data: { page: deps.page } }),
  component: () => null,
  errorComponent: PaneFailed,
});
