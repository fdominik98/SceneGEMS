import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "../../../components/IconButton";
import { CloseIcon } from "../../../components/icons";

const FOCUSABLE = ":is(button, input, select, textarea, a[href]):not(:disabled)";

export interface DialogLayerProps {
  title: string;
  /** The accessible name of the close button. */
  closeLabel: string;
  onClose: () => void;
  /** More of the header after the title (a search box). */
  head?: ReactNode;
  /** What takes the focus when the dialog opens; the first control of the dialog when left out. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** A modifier of the dialog's box, such as `wiz-catalog--narrow`. */
  className?: string;
  children: ReactNode;
}

/**
 * A dialog of the wizard laid over the page in a fixed layer (the scrollbars' layer stays above it, which a native
 * modal dialog would cover). It takes the focus, keeps Tab inside, closes on Escape and on a click beside it, and
 * gives the focus back to what had it when it closes. The catalogs and the Campaign History selector use it.
 */
export function DialogLayer({ title, closeLabel, onClose, head, initialFocus, className, children }: DialogLayerProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    const target = initialFocus?.current ?? dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();
    return () => {
      if (opener instanceof HTMLElement) {
        opener.focus();
      }
    };
    // Once, when the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) {
      return;
    }
    // The page behind stays out of the tab order
    const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className="wiz-catalog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div ref={dialogRef} className={`wiz-catalog${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}>
        <header className="wiz-catalog-head">
          <h3 id={titleId}>{title}</h3>
          {head}
          <IconButton label={closeLabel} icon={<CloseIcon />} onClick={onClose} />
        </header>
        {children}
      </div>
    </div>,
    document.body
  );
}
