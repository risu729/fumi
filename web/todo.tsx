import { Link } from "@tanstack/react-router";
import ChevronRight from "lucide-react/icons/chevron-right";
import Search from "lucide-react/icons/search";
import { LiveCodes } from "./live-codes.tsx";
import { LiveList, type Shown } from "./live-list.tsx";
import type { Section } from "./mail-list.tsx";
import { getToDo, type ListAnswer } from "./mail.ts";
import { SelectButton } from "./selection-bar.tsx";
import { Bar, Column, ICON_BUTTON, WriteButton } from "./shell.tsx";
import { WaitingList } from "./waiting.tsx";

const newRows = (shown: Shown) => {
  // The two lists are read side by side: mail kept meanwhile is in one of them alone. Mail
  // decided below the first page, which is not read again, leaves by its state.
  const kept = new Set(shown.kept?.map((row) => row.id));
  return shown.rows.filter((row) => row.state === "new" && !kept.has(row.id));
};

function sections(shown: Shown): Section[] {
  const kept = shown.kept ?? [];
  const fresh = newRows(shown);
  return [
    {
      key: "kept",
      heading: "Kept",
      count: `${kept.length}${shown.moreKept ? "+" : ""}`,
      state: "kept",
      rows: kept,
      end: shown.moreKept ? <More q="is:kept" words="See all kept mail" /> : null,
    },
    {
      key: "new",
      heading: "New",
      count: `${fresh.length}${shown.older === null ? "" : "+"}`,
      state: "new",
      rows: fresh,
    },
  ];
}

const header = (
  <Bar title="To do">
    <SelectButton />
    <WriteButton />
    <Link to="/mail" aria-label="Search all mail" title="Search all mail" className={ICON_BUTTON}>
      <Search aria-hidden="true" size={21} strokeWidth={1.8} />
    </Link>
  </Bar>
);
const live = (shown: Shown) => (
  <LiveCodes rows={[...(shown.kept ?? []), ...newRows(shown)]} now={shown.now} />
);

/**
 * To do, the home screen (ADR 0030): the codes and sign-in links that still work, then the
 * mail and SMS an agent or the owner kept, then the new ones nobody has decided on. `loaded` is null while they
 * are read.
 */
export function ToDo({ loaded }: { loaded: ListAnswer | null }) {
  return (
    <Column>
      {header}
      {loaded ? <Live loaded={loaded} /> : <WaitingList words="Loading mail" />}
    </Column>
  );
}

function Live({ loaded }: { loaded: ListAnswer }) {
  return (
    <LiveList
      listKey="todo"
      loaded={loaded}
      address="/"
      q="is:new"
      kind={null}
      read={(page, newer) => getToDo({ data: { page, newer } })}
      above={live}
      sections={sections}
      empty={
        <div className="py-28 text-center">
          <p className="text-xl font-semibold text-text">Nothing to do</p>
          <p className="mt-1 text-[15px]">New mail shows up here by itself.</p>
        </div>
      }
      end={<More q="is:done" words="See done mail" />}
    />
  );
}

/** A line that leads to more mail of a kind on All mail. */
function More({ q, words }: { q: string; words: string }) {
  return (
    <Link
      to="/mail"
      search={{ q }}
      className="flex min-h-14 items-center gap-2.5 px-4 text-sm text-muted hover:bg-hover"
    >
      <span className="flex-1">{words}</span>
      <ChevronRight aria-hidden="true" size={18} strokeWidth={1.8} />
    </Link>
  );
}
