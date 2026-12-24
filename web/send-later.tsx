import Clock from "lucide-react/icons/clock";
import { useId, useState } from "react";
import { inputTime, pickedFrom, sendTimes, shortTime } from "./send-times.ts";
import { Sheet, useCloseSheet } from "./sheet.tsx";

/** When a mail goes, in place of now: a morning, or a time that is chosen. */
export function SendLater(props: {
  /** What opened it. */
  button: HTMLElement;
  onPick: (at: Date) => void;
  onClosed: () => void;
}) {
  return (
    <Sheet title="Send later" place="over" button={props.button} onClosed={props.onClosed}>
      <Times onPick={props.onPick} />
    </Sheet>
  );
}

function Times({ onPick }: { onPick: (at: Date) => void }) {
  const close = useCloseSheet();
  const id = useId();
  const [now] = useState(() => new Date());
  const { first, last } = pickedFrom(now);
  const [chosen, setChosen] = useState(first);
  const at = new Date(chosen);
  const pick = (time: Date) => {
    close();
    onPick(time);
  };
  return (
    <div className="pt-1 pb-4 lg:py-1.5">
      {sendTimes(now).map((time) => (
        <button
          key={time.words}
          type="button"
          onClick={() => pick(time.at)}
          className="flex min-h-13 w-full items-center gap-4 px-5 text-left text-[15px] hover:bg-hover lg:min-h-11 lg:px-4 lg:text-sm"
        >
          <Clock aria-hidden="true" size={19} strokeWidth={1.8} className="shrink-0 text-muted" />
          <span className="flex-1">{time.words}</span>
          <span className="text-muted tabular-nums">{shortTime(time.at)}</span>
        </button>
      ))}
      <form
        className="mt-1 border-t border-line px-5 pt-3 lg:px-4"
        onSubmit={(event) => {
          event.preventDefault();
          pick(at);
        }}
      >
        <label htmlFor={id} className="text-[13px] text-muted">
          Another time
        </label>
        <div className="mt-1.5 flex flex-wrap gap-2">
          <input
            id={id}
            type="datetime-local"
            required
            min={inputTime(now)}
            max={last}
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
            className="h-11 min-w-52 flex-1 rounded-xl border border-line bg-transparent px-3 text-base tabular-nums lg:h-10 lg:text-sm"
          />
          <button
            type="submit"
            disabled={!(at.getTime() > now.getTime())}
            className="h-11 shrink-0 rounded-xl bg-text px-4 text-[15px] font-semibold text-on hover:opacity-90 disabled:opacity-50 lg:h-10 lg:text-sm"
          >
            Send then
          </button>
        </div>
        <p className="mt-2 text-[13px] text-faint">It goes within five minutes of that time.</p>
      </form>
    </div>
  );
}
