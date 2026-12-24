import { createFileRoute } from "@tanstack/react-router";
import { PaneFailed } from "../load-failed.tsx";
import { LIST_PENDING } from "../waiting.tsx";
import { getWaiting } from "../writing.ts";

/** Scheduled mail: web/scheduled-list.tsx, which the panes draw (web/routes/_panes.tsx). */
export const Route = createFileRoute("/_panes/scheduled")({
  loader: () => getWaiting(),
  component: () => null,
  // The panes draw the list's shape themselves; without this they would not be asked to.
  pendingComponent: () => null,
  ...LIST_PENDING,
  errorComponent: PaneFailed,
});
