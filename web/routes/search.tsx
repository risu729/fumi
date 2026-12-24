import { createFileRoute, redirect } from "@tanstack/react-router";
import type { Kind } from "../filters.tsx";
import { here, kindOf, queryOf } from "../list-address.ts";

/**
 * The search's own address before the list and the search became one screen (owner,
 * 2026-12-18 15:24 UTC): `/search?q=x` is `/mail?q=x`, with its `?type=`. A page token of the old address is
 * dropped, as the results start at the first page.
 */
export const Route = createFileRoute("/search")({
  validateSearch: (search: Record<string, unknown>): { q?: string; type?: Kind } =>
    here(queryOf(search), kindOf(search)),
  beforeLoad: ({ search }) => {
    // The router hands on the raw value beside the validated one, so it is checked again.
    throw redirect({ to: "/mail", search: here(queryOf(search), kindOf(search)) });
  },
});
