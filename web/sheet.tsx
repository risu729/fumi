import { useLocation } from "@tanstack/react-router";
import X from "lucide-react/icons/x";
import {
  type MouseEvent,
  type ReactNode,
  createContext,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const PLACES = {
  // Under the button that opened it, at the top right of the mail.
  menu: "lg:mt-14 lg:mr-4 lg:mb-auto lg:ml-auto lg:w-80 lg:rounded-xl lg:border lg:border-line",
  // Over the button that opened it, at the foot of what is written.
  over: "lg:mt-auto lg:mr-auto lg:mb-(--over-y) lg:ml-(--over-x) lg:w-92 lg:rounded-xl lg:border lg:border-line",
  // Down the right side of the window, beside the mail.
  side: "lg:my-0 lg:mr-0 lg:ml-auto lg:h-dvh lg:max-h-none lg:w-96 lg:rounded-none lg:border-l lg:border-line",
} as const;

const Close = createContext(() => {});
/** Closes the sheet this is in; its button gets the focus back. */
export const useCloseSheet = () => use(Close);

/**
 * What stands behind a tap on a mail's page: from the foot of a phone's screen, and at the
 * right of a wide window. It closes on Escape, a tap outside, the cross, and when another
 * page opens under it.
 */
export function Sheet(props: {
  title: string;
  place: keyof typeof PLACES;
  /** The button that it stands over, for that place. */
  button?: HTMLElement;
  onClosed: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { button } = props;
  useEffect(() => {
    const element = dialog.current;
    if (!element || element.open) return;
    element.showModal();
    if (!button) return;
    const { left, top } = button.getBoundingClientRect();
    const most = document.documentElement.clientWidth - element.offsetWidth - 8;
    element.style.setProperty("--over-x", `${Math.max(8, Math.min(left, most))}px`);
    element.style.setProperty("--over-y", `${window.innerHeight - top + 8}px`);
  }, [button]);
  // What is written gets its draft into the address while this is open: the same page.
  const href = useLocation({ select: (at) => (button ? at.pathname : at.href) });
  const [opened] = useState(href);
  useEffect(() => {
    if (href !== opened) dialog.current?.close();
  }, [href, opened]);
  const close = useCallback(() => dialog.current?.close(), []);
  // A press that starts in the dialog and ends outside it, as text is marked, is no tap.
  const outside = useRef(false);
  const isOutside = ({ clientX: x, clientY: y, currentTarget }: MouseEvent<HTMLDialogElement>) => {
    const { left, right, top, bottom } = currentTarget.getBoundingClientRect();
    return x < left || x > right || y < top || y > bottom;
  };
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- A click on the backdrop; Escape closes it for the keyboard.
    <dialog
      ref={dialog}
      aria-label={props.title}
      onClose={props.onClosed}
      onPointerDown={(event) => {
        outside.current = isOutside(event);
      }}
      onClick={(event) => {
        // A key that clicks a button in it has no place of its own: its target tells.
        if (outside.current && event.target === event.currentTarget && isOutside(event)) close();
      }}
      className={`mx-auto mt-auto mb-0 max-h-[90dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-2xl bg-surface p-0 text-text shadow-xl outline-none backdrop:bg-black/40 md:max-w-lg lg:backdrop:bg-transparent ${PLACES[props.place]}`}
    >
      <div
        className={`sticky top-0 z-10 flex items-center bg-surface pt-2 pr-2 pl-5 ${props.place === "side" ? "" : "lg:hidden"}`}
      >
        <h2 className="flex-1 text-lg font-semibold">{props.title}</h2>
        <button
          type="button"
          onClick={close}
          aria-label="Close"
          title="Close"
          className="flex size-11 items-center justify-center rounded-xl hover:bg-hover"
        >
          <X aria-hidden="true" size={21} strokeWidth={1.8} />
        </button>
      </div>
      <Close value={close}>{props.children}</Close>
    </dialog>
  );
}
