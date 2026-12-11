import { useRouter } from "@tanstack/react-router";

/** Shown in place of a screen when its loader fails, in the browser or on the Worker. */
export function LoadFailed() {
  const router = useRouter();
  return (
    <main className="mx-auto max-w-3xl px-4 py-6">
      <p className="text-sm">The page could not be loaded.</p>
      <button
        type="button"
        className="mt-2 rounded border border-line px-3 py-2 text-sm hover:bg-hover"
        onClick={() => void router.invalidate()}
      >
        Try again
      </button>
    </main>
  );
}
