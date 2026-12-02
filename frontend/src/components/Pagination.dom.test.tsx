import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Pagination } from "./Pagination";

function Harness({ total, initialPage = 0, onPageSize = () => {} }: { total: number | null; initialPage?: number; onPageSize?: (size: number, page: number) => void }) {
  const [page, setPage] = useState(initialPage);
  const [pageSize, setPageSize] = useState(20);
  const shown = total === null ? pageSize : Math.max(0, Math.min(pageSize, total - page * pageSize));
  return (
    <Pagination
      label="Pages of the tasks"
      page={page}
      pageSize={pageSize}
      pageSizes={[10, 20, 50]}
      shown={shown}
      total={total}
      count={(count) => `${count} tasks`}
      onPage={setPage}
      onPageSize={(size, next) => {
        onPageSize(size, next);
        setPageSize(size);
        setPage(next);
      }}
    />
  );
}

describe("the pager", () => {
  it("says which rows it shows, and goes to the first, previous, next, last and a numbered page", async () => {
    const user = userEvent.setup();
    render(<Harness total={412} />);
    const pager = screen.getByRole("navigation", { name: "Pages of the tasks" });
    expect(within(pager).getByText("1 to 20 of 412 tasks")).toBeInTheDocument();
    expect(within(pager).getByRole("button", { name: "Page 1" })).toHaveAttribute("aria-current", "page");
    expect(within(pager).getByRole("button", { name: "Previous page" })).toBeDisabled();
    expect(within(pager).getByRole("button", { name: "Page 21" })).toBeInTheDocument();
    expect(within(pager).queryByRole("button", { name: "Page 10" })).not.toBeInTheDocument();

    await user.click(within(pager).getByRole("button", { name: "Last page" }));
    expect(within(pager).getByText("401 to 412 of 412 tasks")).toBeInTheDocument();
    expect(within(pager).getByRole("button", { name: "Next page" })).toBeDisabled();
    await user.click(within(pager).getByRole("button", { name: "Page 19" }));
    expect(within(pager).getByRole("button", { name: "Page 19" })).toHaveAttribute("aria-current", "page");
    await user.click(within(pager).getByRole("button", { name: "Previous page" }));
    expect(within(pager).getByText("341 to 360 of 412 tasks")).toBeInTheDocument();
    await user.click(within(pager).getByRole("button", { name: "First page" }));
    expect(within(pager).getByText("1 to 20 of 412 tasks")).toBeInTheDocument();
  });

  it("goes to a typed page on Enter, kept inside the pages", async () => {
    const user = userEvent.setup();
    render(<Harness total={412} />);
    const field = screen.getByRole("spinbutton", { name: "Go to page" });
    await user.clear(field);
    await user.type(field, "12{Enter}");
    expect(screen.getByText("221 to 240 of 412 tasks")).toBeInTheDocument();
    expect(field).toHaveValue(12);
    await user.clear(field);
    await user.type(field, "999{Enter}");
    expect(screen.getByText("401 to 412 of 412 tasks")).toBeInTheDocument();
    expect(field).toHaveValue(21);
  });

  it("changes the rows per page and keeps the first row of the page in view", async () => {
    const user = userEvent.setup();
    const onPageSize = vi.fn();
    render(<Harness total={412} initialPage={5} onPageSize={onPageSize} />);
    expect(screen.getByText("101 to 120 of 412 tasks")).toBeInTheDocument();
    await user.selectOptions(screen.getByRole("combobox", { name: "Rows per page" }), "50");
    expect(onPageSize).toHaveBeenCalledWith(50, 2);
    expect(screen.getByText("101 to 150 of 412 tasks")).toBeInTheDocument();
  });

  it("offers no page buttons for one page, and no last page without a total", async () => {
    const { unmount } = render(<Harness total={7} />);
    expect(screen.getByText("1 to 7 of 7 tasks")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next page" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Rows per page" })).toBeInTheDocument();
    unmount();
    render(<Harness total={null} />);
    expect(screen.getByText("1 to 20 of 20 tasks so far")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next page" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Last page" })).not.toBeInTheDocument();
  });
});
