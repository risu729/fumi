import { useHydrated } from "@tanstack/react-router";
import Ellipsis from "lucide-react/icons/ellipsis";
import { type ReactNode, useId, useState } from "react";
import { quotedTextAt } from "./quoted-reply.ts";

/** The control stays in the app, outside the sender's HTML and style sheets. */
export function QuoteButton(props: { controls: string; expanded: boolean; toggle(): void }) {
  return (
    <button
      type="button"
      aria-expanded={props.expanded}
      aria-controls={props.controls}
      onClick={props.toggle}
      className="mt-1 -ml-3 flex min-h-11 items-center gap-2 rounded-full px-3 text-sm font-semibold text-text hover:bg-hover print:hidden"
    >
      <Ellipsis aria-hidden="true" size={18} />
      {props.expanded ? "Hide quoted text" : "Show quoted text"}
    </button>
  );
}

const TEXT = "text-[15px] leading-relaxed wrap-anywhere whitespace-pre-wrap";

/** The full text stays readable before hydration and on paper. */
function QuotedText({ children }: { children: ReactNode }) {
  const id = useId();
  const ready = useHydrated();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      {ready ? (
        <QuoteButton controls={id} expanded={expanded} toggle={() => setExpanded(!expanded)} />
      ) : null}
      <p id={id} className={`${TEXT} ${ready && !expanded ? "hidden print:block" : ""}`}>
        {children}
      </p>
    </>
  );
}

/** The sender's text, with the same link handling on either side of a quote boundary. */
export function ReplyText(props: {
  text: string;
  complete: boolean;
  render?: (text: string) => ReactNode;
}) {
  const at = props.complete ? quotedTextAt(props.text) : null;
  const render = props.render ?? ((value: string) => value);
  if (at === null) return <p className={TEXT}>{render(props.text)}</p>;
  return (
    <>
      <p className={TEXT}>{render(props.text.slice(0, at))}</p>
      <QuotedText>{render(props.text.slice(at))}</QuotedText>
    </>
  );
}
