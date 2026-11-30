import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExportDialog } from "./ExportDialog";
import { exportOutputsText } from "./historyModel";

const mocks = vi.hoisted(() => ({ size: { data: undefined as unknown, isLoading: false, error: null as unknown } }));

vi.mock("./useHistoryData", () => ({ useExportSize: () => mocks.size }));
vi.mock("../campaigns/useCampaignData", () => ({
  useOperatorClient: () => ({
    url: (path: string, query?: Record<string, unknown>) => `http://control-node${path}${query ? `?${new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]))}` : ""}`,
  }),
}));

const SIZE = { outputs: 12, artifacts: 9, stored_bytes: 5 * 1024 * 1024, outputs_available: true };

beforeEach(() => {
  mocks.size = { data: SIZE, isLoading: false, error: null };
});

describe("the export of an entry", () => {
  it("says how many outputs an export would carry and how large they are", () => {
    expect(exportOutputsText(SIZE)).toBe("12 outputs in 9 files, 5.0 MiB as stored");
    expect(exportOutputsText({ ...SIZE, outputs: 0, artifacts: 0, stored_bytes: 0 })).toBe("the entry has none");
    expect(exportOutputsText({ ...SIZE, outputs_available: false })).toMatch(/no artifact store/);
    expect(exportOutputsText(undefined)).toBe("");
  });

  it("downloads the tables alone unless the outputs are asked for", async () => {
    const user = userEvent.setup();
    render(<ExportDialog campaignId="c 1" name="head-on sweep" running={false} onClose={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Export head-on sweep" })).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Download" });
    expect(link).toHaveAttribute("href", "http://control-node/cluster/campaigns/c%201/export");
    await user.click(screen.getByRole("checkbox", { name: /With the outputs/ }));
    expect(link).toHaveAttribute("href", "http://control-node/cluster/campaigns/c%201/export?outputs=true");
    expect(screen.getByText("12 outputs in 9 files, 5.0 MiB as stored")).toBeInTheDocument();
  });

  it("cannot carry outputs a control node without an artifact store does not hold, and says an entry still runs", () => {
    mocks.size = { data: { ...SIZE, outputs_available: false }, isLoading: false, error: null };
    render(<ExportDialog campaignId="c1" name="sweep" running onClose={() => {}} />);
    expect(screen.getByRole("checkbox", { name: /With the outputs/ })).toBeDisabled();
    expect(screen.getByText(/The entry still runs/)).toBeInTheDocument();
  });

  it("closes on Cancel and on Escape", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ExportDialog campaignId="c1" name="sweep" running={false} onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
