import type { ConfigArtifactRef } from "../../../domain/cluster/campaignApi";
import { listStepTasks, type OutputVerdict, type TaskRow } from "../../../domain/cluster/historyApi";
import type { ListPage, OperatorClient } from "../../../domain/cluster/operatorApi";
import type { CampaignStep, ClassView, TaskState } from "../../../domain/cluster/schemas";

/**
 * What the wizard's history picker lists and makes a campaign's input from: the tasks of a step of an entry with what
 * each made (a scene, planned trajectories, a recorded run), or, for the edge case generation, the FECs the entry's
 * edge case generation tasks found. A FEC several tasks found is one FEC, so it is listed from the entry's FECs and not per task.
 */
export interface PickableOutput {
  fec_id: string;
  step: CampaignStep;
  /** The task that made the output; null for a generated FEC (the task that found it is its `found_by`). */
  task_id: number | null;
  /** The task's path in its FEC (`2/1/0.3`); null for a generated FEC. */
  path: string | null;
  state: TaskState;
  reason: string | null;
  /** The output as a config's `ref` names it; null while there is none. A generated FEC's has no size (the control node fills it in). */
  artifact: ConfigArtifactRef | null;
  valid: boolean | null;
  complete: boolean | null;
  run_index: number | null;
  verdict: Pick<OutputVerdict, "state"> | null;
  /** A generated FEC's vessels and static obstacles. */
  vessel_count?: number | null;
  obstacle_count?: number | null;
}

const GENERATED_PREFIX = "generated/";

/** A task of a step as the picker lists it. */
export function pickableOfTask(row: TaskRow): PickableOutput {
  const artifact = row.artifact;
  return {
    fec_id: row.fec_id,
    step: row.step,
    task_id: row.task_id,
    path: row.path,
    state: row.state,
    reason: row.reason,
    artifact:
      artifact === null
        ? null
        : { sha256: artifact.sha256, size_bytes: artifact.size_bytes, kind: artifact.kind, media_type: artifact.media_type, ...(artifact.pointer ? { pointer: artifact.pointer } : {}) },
    valid: row.valid,
    complete: row.complete,
    run_index: row.run_index,
    verdict: row.verdict,
  };
}

/** A generated FEC of an entry as the picker lists it: its functional scenario by its content hash. */
export function pickableOfFec(fec: ClassView): PickableOutput {
  return {
    fec_id: fec.fec_id,
    step: "edge_case_generation",
    task_id: null,
    path: null,
    state: "complete",
    reason: null,
    artifact: { sha256: fec.content_hash, kind: "functional_scenario" },
    valid: true,
    complete: null,
    run_index: null,
    verdict: null,
    vessel_count: fec.vessel_count,
    obstacle_count: fec.obstacle_count,
  };
}

/** The generated FECs among an entry's FECs, by edge case generation task and index. */
export function generatedFecs(fecs: readonly ClassView[]): ClassView[] {
  return fecs.filter((fec) => fec.fec_id.startsWith(GENERATED_PREFIX)).sort((a, b) => a.fec_id.localeCompare(b.fec_id, undefined, { numeric: true }));
}

export type PickerClient = Pick<OperatorClient, "request" | "listClasses">;

/** A page of what an entry has of a step: its generated FECs (the edge case generation), or the step's tasks. */
export async function listPickable(
  client: PickerClient,
  campaignId: string,
  step: CampaignStep,
  page: { limit: number; offset: number },
  signal?: AbortSignal
): Promise<ListPage<PickableOutput>> {
  if (step === "edge_case_generation") {
    const generated = generatedFecs((await client.listClasses(campaignId, signal)).items);
    return { items: generated.slice(page.offset, page.offset + page.limit).map(pickableOfFec), total: generated.length };
  }
  const tasks = await listStepTasks(client, campaignId, { step, limit: page.limit, offset: page.offset }, signal);
  return { items: tasks.items.map(pickableOfTask), total: tasks.total };
}
