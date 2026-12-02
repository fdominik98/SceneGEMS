import { describe, expect, it } from "vitest";
import { inParallel, readAllPages } from "./useAnalyticsData";

const ROWS = Array.from({ length: 23 }, (_, index) => index);

describe("reading every page of a list", () => {
  it("asks for what the first page says there is, each row once and in order", async () => {
    const asked: number[] = [];
    const rows = await readAllPages(async ({ limit, offset }) => {
      asked.push(offset);
      return { items: ROWS.slice(offset, offset + limit), total: ROWS.length };
    }, 5);
    expect(rows).toEqual(ROWS);
    expect(asked).toEqual([0, 5, 10, 15, 20]);
  });

  it("stops after a page that is the only one", async () => {
    const asked: number[] = [];
    const read = async ({ offset }: { limit: number; offset: number }) => {
      asked.push(offset);
      return { items: [1, 2], total: 2 };
    };
    expect(await readAllPages(read, 5)).toEqual([1, 2]);
    expect(asked).toEqual([0]);
  });

  it("reads until a page is not full when the control node does not count", async () => {
    const rows = await readAllPages(async ({ limit, offset }) => ({ items: ROWS.slice(offset, offset + limit), total: null }), 10);
    expect(rows).toEqual(ROWS);
  });

  it("fails when a page fails", async () => {
    const read = async ({ offset, limit }: { limit: number; offset: number }) => {
      if (offset > 0) {
        throw new Error("the link is down");
      }
      return { items: ROWS.slice(0, limit), total: ROWS.length };
    };
    await expect(readAllPages(read, 5)).rejects.toThrow("the link is down");
  });
});

describe("work in parallel", () => {
  it("keeps the order of the items and never has more on its way than the limit", async () => {
    let running = 0;
    let most = 0;
    const doubled = await inParallel(ROWS, 4, async (item) => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      return item * 2;
    });
    expect(doubled).toEqual(ROWS.map((item) => item * 2));
    expect(most).toBe(4);
  });

  it("has nothing to do for no items", async () => {
    expect(await inParallel([], 4, async (item) => item)).toEqual([]);
  });
});
