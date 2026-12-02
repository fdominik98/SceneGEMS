import type { ReactNode } from "react";
import { Disclosure } from "../../components/Disclosure";

export interface EntrySectionProps {
  /** Stable name of the section, part of the id its open state is remembered under. */
  name: string;
  title: string;
  /** What is inside, in a few words, read while the section is closed. */
  hint?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}

/**
 * One section of an entry's or a task's page. Every section of these pages is one of these: the
 * same card with the same toggle row, opened and closed by it and remembered per browser, so a page
 * shows only what the operator opened. Its content is mounted, and read from the control node, only while it is open.
 */
export function EntrySection({ name, title, hint, defaultOpen = false, children }: EntrySectionProps) {
  return (
    <Disclosure id={`history:${name}`} title={title} hint={hint} defaultOpen={defaultOpen} headingLevel={3} className="history-section">
      {children}
    </Disclosure>
  );
}
