import { describe, expect, it, vi } from "vitest";
import { createOperatorClient } from "../../../domain/cluster/operatorApi";
import { sampleTaskDetail } from "../../../test/fixtures/clusterViews";
import { sceneInputSpecification } from "./inputSpecification";

const BASE = "http://127.0.0.1:5174";
const SHA = "e".repeat(64);

/** The scene task of a FEC: a root task, which names the functional scenario its step took. */
function taskView(classId: string, inputArtifact: string | null) {
  return sampleTaskDetail({ task_id: 3, campaign_id: "wb1", fec_id: classId, path: "0", replica_index: 0, output_artifact: "a".repeat(64), input_artifact: inputArtifact });
}

function operator(detail: Record<string, unknown>) {
  const paths: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    if (url.pathname.startsWith("/cluster/campaigns/")) {
      return new Response(JSON.stringify(detail), { headers: { "Content-Type": "application/json" } });
    }
    if (url.pathname === `/cluster/artifacts/${SHA}`) {
      return new Response("OS(os1).\r\nTS(ts1).\r\n", { headers: { "Content-Type": "text/plain" } });
    }
    if (url.pathname.startsWith("/cluster/catalog/fecs/")) {
      return new Response("OS(os1).\nTS(ts1).\nTS(ts2).\n", { headers: { "Content-Type": "text/plain" } });
    }
    return new Response("{}", { status: 404 });
  });
  return { client: createOperatorClient(BASE, { fetch: fetchImpl as unknown as typeof fetch }), fetch: fetchImpl as unknown as typeof fetch, paths };
}

describe("sceneInputSpecification", () => {
  it("reads a scenario class's uploaded functional scenario", async () => {
    const { client, fetch, paths } = operator(taskView("scenario/head_on", SHA));
    expect(await sceneInputSpecification(client, { campaignId: "wb1", taskId: 3 }, { fetch })).toEqual({ label: "head_on", text: "OS(os1).\nTS(ts1).\n" });
    expect(paths).toEqual(["/cluster/campaigns/wb1/tasks/3", `/cluster/artifacts/${SHA}`]);
  });

  it("reads a catalog class's functional scenario from the control node's catalog", async () => {
    const { client, fetch, paths } = operator(taskView("3vessel_0obstacle_scenarios/fec5", null));
    expect(await sceneInputSpecification(client, { campaignId: "wb1", taskId: 3 }, { fetch })).toEqual({
      label: "3vessel_0obstacle_scenarios/fec5",
      text: "OS(os1).\nTS(ts1).\nTS(ts2).\n",
    });
    expect(paths[1]).toBe("/cluster/catalog/fecs/3vessel_0obstacle_scenarios/fec5");
  });

  it("has none for an item class or a scenario class whose task names no input", async () => {
    expect(await sceneInputSpecification(operator(taskView("item/0", SHA)).client, { campaignId: "wb1", taskId: 3 })).toBeNull();
    expect(await sceneInputSpecification(operator(taskView("scenario/head_on", null)).client, { campaignId: "wb1", taskId: 3 })).toBeNull();
  });
});
