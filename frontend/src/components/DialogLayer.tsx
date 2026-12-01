import { useEffect, useId, type ReactNode } from "react";

export interface DialogLayerProps {
  title: string;
  onClose: () => void;
  /** A class of the panel, for a dialog of another width. */
  className?: string;
  children: ReactNode;
}

/**
 * A dialog over the page: a dimmed backdrop and a panel with a title. Escape and a click on the
 * backdrop close it. The caller renders it only while it is open.
 */
export function DialogLayer({ title, onClose, className, children }: DialogLayerProps) {
  const titleId = useId();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="dialog-layer" onClick={onClose}>
      <div className={`dialog-panel panel${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-labelledby={titleId} onClick={(event) => event.stopPropagation()}>
        <h3 id={titleId} className="dialog-title">
          {title}
        </h3>
        {children}
      </div>
    </div>
  );
}
