import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "../../../app/uiStore";
import { useHistoryStore } from "../../history/historyStore";
import { PageEntryStatus } from "./PageEntryStatus";
import { useTrajectoryPageStore } from "./pageStore";

const ENTRY = "9fef90f7-2e6d-4f2b-af34-7fa03012f128";
const initialPage = useTrajectoryPageStore.getState();
const initialUi = useUiStore.getState();

describe("PageEntryStatus", () => {
  beforeEach(() => {
    useTrajectoryPageStore.setState(initialPage, true);
    useUiStore.setState(initialUi, true);
  });

  it("names the loaded task and links its entry, shortened, to Campaign History", async () => {
    const user = userEvent.setup();
    // The control node's task id is 7; the task is the first trajectory replica of the first scene.
    useTrajectoryPageStore.setState({ loaded: { page: "trajectoryGeneration", campaignId: ENTRY, taskId: 7, taskPath: "0/0", step: "trajectory_generation" } });
    render(<PageEntryStatus store={useTrajectoryPageStore} />);
    expect(screen.getByText(/Task 1 \/ 1 of/)).toBeInTheDocument();
    const link = screen.getByRole("button", { name: "entry 9fef90f7" });
    expect(link).toHaveAttribute("title", `Open entry ${ENTRY} in Campaign History`);
    await user.click(link);
    expect(useUiStore.getState().section).toBe("history");
    expect(useHistoryStore.getState().entryId).toBe(ENTRY);
  });

  it("says what is still on its way for the shown output", () => {
    useTrajectoryPageStore.setState({ loaded: { page: "trajectoryGeneration", campaignId: ENTRY, taskId: 7, taskPath: "0/0", step: "trajectory_generation" }, status: "shown", note: { tone: "busy", text: "The monitor is judging the run..." } });
    render(<PageEntryStatus store={useTrajectoryPageStore} />);
    expect(screen.getByText(/Task 1 \/ 1 of/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("The monitor is judging the run...");
  });

  it("reports a failed load as an alert", () => {
    useTrajectoryPageStore.setState({ status: "failed", message: "The entry is gone." });
    render(<PageEntryStatus store={useTrajectoryPageStore} />);
    expect(screen.getByRole("alert")).toHaveTextContent("The entry is gone.");
  });
});

describe("PageEntryStatus of a target that names no path", () => {
  it("does not show the control node's task id as a task number", () => {
    useTrajectoryPageStore.setState({ status: "shown", message: null, loaded: { page: "trajectoryGeneration", campaignId: ENTRY, taskId: 7, step: "trajectory_generation" } });
    render(<PageEntryStatus store={useTrajectoryPageStore} />);
    expect(screen.getByText(/A task of/)).toBeInTheDocument();
    expect(screen.queryByText(/Task 7/)).not.toBeInTheDocument();
  });
});
