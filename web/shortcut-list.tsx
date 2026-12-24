/** A key, as a button or a list of keys shows it. `on`: it stands on a solid button. */
export function Key({ name, on = false }: { name: string; on?: boolean }) {
  return (
    <kbd
      className={`min-w-5 rounded-[5px] border px-1 text-center font-sans text-xs leading-[18px] font-normal ${on ? "border-current opacity-70" : "border-line text-muted"}`}
    >
      {name}
    </kbd>
  );
}

const KEYS = [
  { keys: ["J", "K"], does: "Older and newer mail" },
  { keys: ["E"], does: "Done" },
  { keys: ["S"], does: "Keep" },
  { keys: ["R"], does: "Reply" },
  { keys: ["F"], does: "Open files" },
  { keys: ["X"], does: "Select" },
  { keys: ["C"], does: "Copy the code" },
  { keys: ["/"], does: "Search" },
  { keys: ["Esc"], does: "Back to the list" },
];

/** The keys of the lists, where a mail will stand on a wide window (docs/web-client.md). */
export function ShortcutList() {
  return (
    <dl
      aria-label="Keyboard shortcuts"
      className="grid grid-cols-[auto_auto] items-center gap-x-5 gap-y-3 text-sm text-muted"
    >
      {KEYS.map(({ keys, does }) => (
        <div key={does} className="contents">
          <dt className="flex justify-end gap-1">
            {keys.map((key) => (
              <Key key={key} name={key} />
            ))}
          </dt>
          <dd>{does}</dd>
        </div>
      ))}
    </dl>
  );
}
