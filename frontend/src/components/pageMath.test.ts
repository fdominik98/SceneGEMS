import { describe, expect, it } from "vitest";
import { pageAfterResize, pageInfo, pageItems, typedPage } from "./pageMath";

describe("page arithmetic", () => {
  it("describes the page", () => {
    expect(pageInfo({ page: 1, pageSize: 20 }, 20, 45)).toEqual({ from: 21, to: 40, total: 45, pages: 3, exact: true, hasPrevious: true, hasNext: true });
    expect(pageInfo({ page: 2, pageSize: 20 }, 5, 45)).toMatchObject({ from: 41, to: 45, hasNext: false });
    expect(pageInfo({ page: 0, pageSize: 20 }, 0, 0)).toMatchObject({ from: 0, to: 0, pages: 1, hasNext: false, hasPrevious: false });
    // Without a total a full page may have a next one
    expect(pageInfo({ page: 0, pageSize: 10 }, 10, null)).toMatchObject({ hasNext: true, exact: false, total: 10 });
  });

  it("offers the first and last page, the pages around the current one, and a gap for what is left out", () => {
    expect(pageItems(0, 1)).toEqual([0]);
    expect(pageItems(0, 5)).toEqual([0, 1, 2, 3, 4]);
    expect(pageItems(9, 20)).toEqual([0, "gap", 7, 8, 9, 10, 11, "gap", 19]);
    expect(pageItems(0, 20)).toEqual([0, 1, 2, "gap", 19]);
    expect(pageItems(19, 20)).toEqual([0, "gap", 17, 18, 19]);
    // A gap never hides a single page
    expect(pageItems(4, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, "gap", 9]);
    expect(pageItems(5, 9)).toEqual([0, "gap", 3, 4, 5, 6, 7, 8]);
  });

  it("offers no page after the current one while the last page is not known", () => {
    expect(pageItems(6, 7, 2, false)).toEqual([0, "gap", 4, 5, 6]);
  });

  it("keeps the first row of the page in view when the page size changes", () => {
    expect(pageAfterResize(3, 20, 50)).toBe(1);
    expect(pageAfterResize(1, 50, 10)).toBe(5);
    expect(pageAfterResize(0, 20, 100)).toBe(0);
  });

  it("goes to a typed page number, kept inside the pages", () => {
    expect(typedPage("4", 10)).toBe(3);
    expect(typedPage(" 12 ", 10)).toBe(9);
    expect(typedPage("0", 10)).toBe(0);
    expect(typedPage("2.6", 10)).toBe(2);
    expect(typedPage("", 10)).toBeNull();
    expect(typedPage("abc", 10)).toBeNull();
  });
});
