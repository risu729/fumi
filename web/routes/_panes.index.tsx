import { createFileRoute, redirect } from "@tanstack/react-router";
import { here, kindOf, queryOf } from "../list-address.ts";
import { PaneFailed } from "../load-failed.tsx";
import { getToDo } from "../mail.ts";
import { LIST_PENDING } from "../waiting.tsx";

/**
 * Old addresses of the list, which was `/` until To do took its place (ADR 0030):
 * `?q=`, `?type=` and `?before=` go to All mail as they are. `?show=todo` is this screen,
 * or the query `is:todo` for one kind of mail alone, and `?show=not-notified` the query `-outcome:notified` (owner, 2026-12-18 15:30 UTC).
 */
const MOVED = ["q", "type", "before", "page"] as const;

/** To do, the home screen: web/todo.tsx, which the panes draw (web/routes/_panes.tsx). */
export const Route = createFileRoute("/_panes/")({
  beforeLoad: ({ search }) => {
    const asked = search as Record<string, unknown>;
    const text = (key: string) => (typeof asked[key] === "string" ? asked[key] : "");
    if (text("show") === "not-notified")
      throw redirect({
        to: "/mail",
        search: here("-outcome:notified", kindOf(asked)),
        replace: true,
      });
    // The old filter could be narrowed to one kind, which this screen cannot.
    if (text("show") === "todo" && kindOf(asked) !== null)
      throw redirect({ to: "/mail", search: here("is:todo", kindOf(asked)), replace: true });
    if (MOVED.some((key) => text(key) !== ""))
      throw redirect({
        to: "/mail",
        search: {
          ...here(queryOf(asked), kindOf(asked)),
          ...(text("before") === "" ? {} : { before: text("before") }),
          ...(text("page") === "" ? {} : { page: text("page") }),
        },
        replace: true,
      });
  },
  loader: () => getToDo({ data: { page: null } }),
  component: () => null,
  // The panes draw the list's shape themselves; without this they would not be asked to.
  pendingComponent: () => null,
  ...LIST_PENDING,
  errorComponent: PaneFailed,
});
