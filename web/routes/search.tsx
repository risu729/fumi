import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * The search's own address before the list and the search became one screen (owner,
 * 2026-12-18 15:24 UTC): `/search?q=x` is `/?q=x`. A page token of the old address is
 * dropped, as the results start at the first page.
 */
export const Route = createFileRoute("/search")({
  validateSearch: (search: Record<string, unknown>): { q?: string } =>
    typeof search["q"] === "string" && search["q"].trim() !== "" ? { q: search["q"].trim() } : {},
  beforeLoad: ({ search }) => {
    // The router hands on the raw value beside the validated one, so it is checked again.
    const q: unknown = search.q;
    const query = typeof q === "string" ? q.trim() : "";
    // oxlint-disable-next-line only-throw-error -- The router's own redirect is thrown.
    throw redirect({ to: "/", search: query === "" ? {} : { q: query } });
  },
});
