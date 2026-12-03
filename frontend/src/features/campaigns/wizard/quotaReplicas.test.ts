import { describe, expect, it } from "vitest";
import { quotasThatCount, replicasOfQuotas, type StatedQuotas } from "./quotaReplicas";

const stated = (overrides: Partial<StatedQuotas> = {}): StatedQuotas => ({ scope: [], scenarios: [], edgeCaseGeneration: undefined, ...overrides });

describe("quotasThatCount", () => {
  it("takes the scope's and the scenarios' quotas of a campaign that starts with scene generation", () => {
    const quotas = stated({ scope: [{ named: true, quota: 3 }, { named: true, quota: 5 }], scenarios: [1], edgeCaseGeneration: 9 });
    expect(quotasThatCount(["scene_generation", "trajectory_generation"], quotas)).toEqual([3, 5, 1]);
  });

  it("counts an entry that names nothing only when there is nothing else", () => {
    const empty = { named: false, quota: 8 };
    expect(quotasThatCount(["scene_generation"], stated({ scope: [empty, { named: true, quota: 2 }] }))).toEqual([2]);
    expect(quotasThatCount(["scene_generation"], stated({ scope: [empty], scenarios: [2] }))).toEqual([2]);
    expect(quotasThatCount(["scene_generation"], stated({ scope: [empty] }))).toEqual([8]);
  });

  it("takes the edge case generation's quota only while scene generation follows it, and none of a later start", () => {
    const quotas = stated({ scope: [{ named: true, quota: 3 }], edgeCaseGeneration: 4 });
    expect(quotasThatCount(["edge_case_generation", "scene_generation"], quotas)).toEqual([4]);
    expect(quotasThatCount(["edge_case_generation"], quotas)).toEqual([]);
    expect(quotasThatCount(["trajectory_generation"], quotas)).toEqual([]);
    expect(quotasThatCount(["simulation"], quotas)).toEqual([]);
  });

  it("leaves out what states no quota and keeps an emptied box", () => {
    expect(quotasThatCount(["scene_generation"], stated({ scope: [{ named: true, quota: undefined }], scenarios: [null, "3"] }))).toEqual([null]);
  });
});

describe("replicasOfQuotas", () => {
  it("takes the largest quota and keeps the quotas that differed", () => {
    expect(replicasOfQuotas([5, 2, 5, null])).toEqual({ replicas: 5, differing: [2, 5] });
    expect(replicasOfQuotas([3, 3])).toEqual({ replicas: 3, differing: null });
  });

  it("says nothing without a quota, and empty for only emptied boxes", () => {
    expect(replicasOfQuotas([])).toEqual({ replicas: undefined, differing: null });
    expect(replicasOfQuotas([null])).toEqual({ replicas: null, differing: null });
  });
});
