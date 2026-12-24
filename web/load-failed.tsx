import { Shell } from "./shell.tsx";

/**
 * Shown in place of a screen when its loader fails, in the browser or on the Worker.
 * "Try again" loads the address anew instead of asking the loader again: a sign-in that
 * ended can only be renewed by a navigation.
 */
export function LoadFailed() {
  return (
    <Shell>
      <PaneFailed />
    </Shell>
  );
}

/** The same within a frame that is already drawn: a pane of a list, or the mail beside it. */
export function PaneFailed() {
  return (
    <main className="mx-auto max-w-3xl px-5 py-6">
      <p className="text-sm">The page could not be loaded.</p>
      <button
        type="button"
        className="mt-2 rounded border border-line px-3 py-2 text-sm hover:bg-hover"
        onClick={() => window.location.reload()}
      >
        Try again
      </button>
    </main>
  );
}
