// pattern: Imperative Shell
// A button that opens a popover beside it, for keyboard and mouse alike: the
// due chip and a todo's topic. Focus goes into the popover as it opens and
// back to the button as it closes.
import { useContext, useLayoutEffect, useRef, useState, type ComponentProps,
         type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { PopoverOpenContext } from "../contexts";
import { Popover } from "../Popover";
import { island } from "../tables/island";

type Anchor = { x: number; y: number; above: number };

/** Between the button and its popover. */
const GAP = 4;

/** What the popover's content can do. */
export interface Opened {
  /** Closes it, giving the button the focus. A pick does this before it asks
   * for a change: the change may take the button off the page, and its list
   * finds the place again only for a control that had the focus. */
  close: () => void;
  /** A line the content shows, kept here so that it is measured again. */
  note: string | null;
  setNote: (note: string | null) => void;
}

interface Content {
  /** The popover's accessible name. */
  dialog: string;
  children: (opened: Opened) => ReactNode;
}

type ButtonProps = ComponentProps<"button">;
/** What the button shows and is called. */
export type Face = Pick<ButtonProps, "title" | "aria-describedby">
  & Required<Pick<ButtonProps, "aria-label" | "className" | "children">>;

/** Holds the open state itself, so opening one in an outline renders no other
 * button or row, and an edit context going away takes the popover with it. */
export function PopoverButton({ face, ...content }: Content & { face: Face }) {
  const button = useRef<HTMLButtonElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const dismiss = () => setAnchor(null);
  const close = () => {
    if (inside.current?.contains(document.activeElement)) {
      button.current?.focus();
    }
    dismiss();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // The island would keep Escape from Popover's own listener.
    if (anchor && e.key === "Escape") {
      e.preventDefault();
      close();
    }
    island.onKeyDown(e);
  };
  return (
    <span {...island} onKeyDown={onKeyDown}>
      <button type="button" ref={button} {...face}
              aria-haspopup="dialog" aria-expanded={anchor !== null}
              // Popover would close on the press, and the click reopen it.
              onMouseDown={(e) => { if (anchor) e.stopPropagation(); }}
              onClick={(e) => {
                if (anchor) {
                  e.currentTarget.focus();
                  dismiss();
                  return;
                }
                const rect = e.currentTarget.getBoundingClientRect();
                setAnchor({ x: rect.left, y: rect.bottom + GAP,
                            above: rect.top - GAP });
              }} />
      {anchor && (
        <ButtonPopover anchor={anchor} inside={inside} close={close}
                       onKeyDown={onKeyDown} onClose={dismiss} {...content} />
      )}
    </span>
  );
}

function ButtonPopover(
  { anchor, inside, close, onKeyDown, onClose, dialog, children }:
  Content & {
    anchor: Anchor; inside: RefObject<HTMLDivElement | null>;
    close: () => void; onClose: () => void;
    onKeyDown: (e: KeyboardEvent) => void;
  },
) {
  const [note, setNote] = useState<string | null>(null);
  const opened = useContext(PopoverOpenContext);
  useLayoutEffect(opened, [opened]);
  // Before the content's own effects, which may choose another place.
  useLayoutEffect(() => {
    inside.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [inside]);
  return (
    <Popover label={dialog} {...anchor} onClose={onClose} remeasure={[note]}>
      {/* Focusable because WebKit focuses not a pressed button but its
          nearest focusable parent: without one, focus leaves the popover. */}
      <div ref={inside} {...island} className="popover-content" tabIndex={-1}
           onKeyDown={onKeyDown}>
        {children({ close, note, setNote })}
      </div>
    </Popover>
  );
}
