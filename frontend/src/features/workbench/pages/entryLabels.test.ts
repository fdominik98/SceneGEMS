import { describe, expect, it } from "vitest";
import { shortEntryId, taskLabel } from "./entryLabels";

describe("entry labels", () => {
  it("names a task by its path counted from 1 and the entry by its first block", () => {
    const entry = "512039de-f185-444c-9a62-c2006c74c4ec";
    expect(shortEntryId(entry)).toBe("512039de");
    expect(taskLabel("0", "scene_generation", entry)).toBe("task 1 of entry 512039de");
    expect(taskLabel("2/1", "trajectory_generation", entry)).toBe("task 3 / 2 of entry 512039de");
    expect(taskLabel("2/1/0.0", "simulation", entry)).toBe("task 3 / 2 / run 1 of entry 512039de");
    expect(taskLabel("0/0/1.3", "simulation", entry)).toBe("task 1 / 1 / run 2, replica 4 of entry 512039de");
    expect(taskLabel("1.0", "design_space_exploration", entry)).toBe("task scope 2, replica 1 of entry 512039de");
    expect(taskLabel("0.2", "simulation", entry)).toBe("task run 1, replica 3 of entry 512039de");
  });
});
