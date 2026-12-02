import { useId, useState } from "react";
import { pageAfterResize, pageInfo, pageItems, typedPage } from "./pageMath";

export interface PaginationProps {
  /** The page shown, from 0. */
  page: number;
  pageSize: number;
  /** The choices of rows per page. */
  pageSizes: readonly number[];
  /** Rows on the page shown. */
  shown: number;
  /** Every row, or null when the control node did not say. */
  total: number | null;
  /** The rows counted, "12 tasks". */
  count: (total: number) => string;
  /** Added after the count, ", 4 on this page run the simulation". */
  note?: string;
  /** Names the pager for assistive technology, "Pages of the tasks". */
  label: string;
  onPage: (page: number) => void;
  /** The new size and the page that keeps the first row of the current page in view. */
  onPageSize: (pageSize: number, page: number) => void;
}

/**
 * The pager under a paged table: which rows it shows of how many, how many rows a page has, the
 * first, previous, next and last page, the page numbers around the current one, and a field to go
 * to a page by its number.
 */
export function Pagination({ page, pageSize, pageSizes, shown, total, count, note, label, onPage, onPageSize }: PaginationProps) {
  const info = pageInfo({ page, pageSize }, shown, total);
  const sizes = pageSizes.includes(pageSize) ? pageSizes : [...pageSizes, pageSize].sort((a, b) => a - b);
  const fieldId = useId();
  // What the operator types into the page field; null shows the current page
  const [typed, setTyped] = useState<string | null>(null);
  const go = () => {
    const target = typed === null ? null : typedPage(typed, info.pages);
    setTyped(null);
    if (target !== null && target !== page) {
      onPage(target);
    }
  };
  const several = info.pages > 1 || info.hasNext;

  return (
    <nav className="pager" aria-label={label}>
      <span className="meta pager-count">
        {info.total === 0 ? count(0) : `${info.from} to ${info.to} of ${count(info.total)}${info.exact ? "" : " so far"}`}
        {note ?? ""}
      </span>
      <span className="pager-controls">
        <label className="pager-size">
          <span className="meta">Rows per page</span>
          <select aria-label="Rows per page" value={pageSize} onChange={(event) => onPageSize(Number(event.target.value), pageAfterResize(page, pageSize, Number(event.target.value)))}>
            {sizes.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        {several && (
          <>
            <span className="pager-pages">
              <button type="button" className="pager-step" disabled={!info.hasPrevious} onClick={() => onPage(0)} aria-label="First page" title="First page">
                «
              </button>
              <button type="button" className="pager-step" disabled={!info.hasPrevious} onClick={() => onPage(page - 1)} aria-label="Previous page" title="Previous page">
                ‹
              </button>
              {pageItems(page, info.pages, 2, info.exact).map((item, index) =>
                item === "gap" ? (
                  <span key={`gap-${index}`} className="pager-gap" aria-hidden="true">
                    …
                  </span>
                ) : (
                  <button
                    key={item}
                    type="button"
                    className={item === page ? "pager-page pager-page--current" : "pager-page"}
                    aria-current={item === page ? "page" : undefined}
                    aria-label={`Page ${item + 1}`}
                    onClick={() => item !== page && onPage(item)}
                  >
                    {item + 1}
                  </button>
                )
              )}
              <button type="button" className="pager-step" disabled={!info.hasNext} onClick={() => onPage(page + 1)} aria-label="Next page" title="Next page">
                ›
              </button>
              {info.exact && (
                <button type="button" className="pager-step" disabled={!info.hasNext} onClick={() => onPage(info.pages - 1)} aria-label="Last page" title="Last page">
                  »
                </button>
              )}
            </span>
            <span className="pager-jump">
              <label className="meta" htmlFor={fieldId}>
                Go to page
              </label>
              <input
                id={fieldId}
                type="number"
                inputMode="numeric"
                min={1}
                max={info.exact ? info.pages : undefined}
                value={typed ?? String(page + 1)}
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    go();
                  }
                }}
                onBlur={go}
              />
              <span className="meta">of {info.exact ? info.pages : `${info.pages}+`}</span>
            </span>
          </>
        )}
      </span>
    </nav>
  );
}
