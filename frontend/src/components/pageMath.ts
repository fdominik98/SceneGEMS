/**
 * Page arithmetic of a paged table: what the page shows, which page numbers to offer and where a
 * new page size lands. Pages count from 0 here; the pager shows them from 1.
 */

export interface PageInfo {
  /** The first and last row shown, counted from 1; both 0 for an empty page. */
  from: number;
  to: number;
  /** Every row, or as many as are known when the total is not. */
  total: number;
  pages: number;
  /** Whether the total is known, so the last page is. */
  exact: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
}

export function pageInfo(state: { page: number; pageSize: number }, shown: number, total: number | null): PageInfo {
  const known = total ?? state.page * state.pageSize + shown;
  const pages = Math.max(1, Math.ceil(known / state.pageSize));
  return {
    from: shown === 0 ? 0 : state.page * state.pageSize + 1,
    to: state.page * state.pageSize + shown,
    total: known,
    pages,
    exact: total !== null,
    hasPrevious: state.page > 0,
    hasNext: total === null ? shown === state.pageSize : (state.page + 1) * state.pageSize < total,
  };
}

/** A page number to offer, or a gap between two of them. */
export type PageItem = number | "gap";

/**
 * The page numbers a pager offers: the first and the last page, the current one and `around` pages
 * on each side, with a gap where pages are left out. A gap never stands for one page alone: that
 * page is shown instead. Without a known last page the pages after the current one are left out.
 */
export function pageItems(current: number, pages: number, around = 2, lastKnown = true): PageItem[] {
  const last = Math.max(0, pages - 1);
  const shown = new Set<number>([0, current]);
  for (let offset = 1; offset <= around; offset += 1) {
    shown.add(current - offset);
    if (lastKnown) {
      shown.add(current + offset);
    }
  }
  if (lastKnown) {
    shown.add(last);
  }
  const numbers = [...shown].filter((page) => page >= 0 && page <= (lastKnown ? last : current)).sort((a, b) => a - b);
  const items: PageItem[] = [];
  numbers.forEach((page, index) => {
    const before = numbers[index - 1];
    if (before !== undefined && page - before === 2) {
      items.push(before + 1);
    } else if (before !== undefined && page - before > 2) {
      items.push("gap");
    }
    items.push(page);
  });
  return items;
}

/** The page that keeps the first row of the current page in view after the page size changes. */
export function pageAfterResize(page: number, pageSize: number, nextSize: number): number {
  return Math.floor((page * pageSize) / nextSize);
}

/** The page a typed page number goes to (from 1), kept inside the known pages; null for text that is not a number. */
export function typedPage(text: string, pages: number): number | null {
  const value = Number(text.trim());
  if (text.trim() === "" || !Number.isFinite(value)) {
    return null;
  }
  return Math.min(Math.max(1, Math.round(value)), Math.max(1, pages)) - 1;
}
