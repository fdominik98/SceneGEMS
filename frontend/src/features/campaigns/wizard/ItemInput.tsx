import { useCallback } from "react";
import type { OutputRow } from "../../../domain/cluster/historyApi";
import type { OperatorClient } from "../../../domain/cluster/operatorApi";
import type { ArtifactRef, CampaignRow, CampaignStep } from "../../../domain/cluster/schemas";
import { shortHash } from "../../cluster/clusterFormat";
import { plural } from "../campaignFormat";
import { FieldIssues, Tip } from "./fields";
import { HistoryInputSelector } from "./HistoryInputSelector";
import { itemFromUpload, itemsFromOutputs, sameOutput, uploadNote } from "./inputItems";
import { reasonsOfEntry, splitByField, type Reason } from "./reasons";
import { CAMPAIGN_STEP_LABELS, firstStep, historyNounFor, itemKindsFor, sourceStepsFor, uploadKindFor } from "./stepPlan";
import type { StepProps } from "./stepTypes";
import { UploadControl } from "./UploadControl";
import type { InputItemDraft } from "./wizardState";

const ITEM_FIELDS = ["name", "ref"] as const;

function describeSource(item: InputItemDraft): string {
  const source = item.source;
  if ("file" in source) {
    return `file ${source.file}`;
  }
  const maker = "task_id" in source ? `task ${source.task_id}` : `case ${source.case_id}`;
  return `${maker} of ${CAMPAIGN_STEP_LABELS[source.step].toLowerCase()}, entry ${shortHash(source.campaign_id, 8)}`;
}

function ItemRow({ item, index, reasons, now, onChange, onRemove }: { item: InputItemDraft; index: number; reasons: readonly Reason[]; now: number; onChange: (change: (item: InputItemDraft) => void) => void; onRemove: () => void }) {
  const { byField, rest } = splitByField(reasons, ITEM_FIELDS);
  return (
    <tr aria-label={`Input item ${index + 1}`} className={reasons.length > 0 ? "wiz-item--invalid" : undefined}>
      <td className="camp-num">{index + 1}</td>
      <td>
        <input type="text" aria-label={`Name of item ${index + 1}`} value={item.name} maxLength={256} onChange={(event) => onChange((entry) => void (entry.name = event.target.value))} />
        <FieldIssues reasons={[...(byField.get("name") ?? []), ...(byField.get("ref") ?? []), ...rest]} showField />
      </td>
      <td title={`${item.ref.sha256}${item.ref.pointer ? ` at ${item.ref.pointer}` : ""}`}>
        {item.ref.kind.replace(/_/g, " ")}, {describeSource(item)}
      </td>
      <td>{uploadNote(item.uploadedAt, now)}</td>
      <td>
        <button type="button" className="wiz-remove" aria-label={`Remove item ${index + 1}`} onClick={onRemove}>
          Remove
        </button>
      </td>
    </tr>
  );
}

/**
 * The input of a campaign that starts after scene generation: scenes (trajectory generation) or
 * trajectories (simulation), taken from Campaign History (the selector's dialog) or uploaded as files.
 * Each becomes a FEC of its own.
 */
export function ItemInput({ draft, update, reasons, client, now }: StepProps & { client: OperatorClient | null; now: number }) {
  const first = firstStep(draft.steps);
  const kinds = itemKindsFor(draft.steps);
  const uploadKind = uploadKindFor(draft.steps) ?? "scene";
  const noun = historyNounFor(draft.steps).many;
  const items = draft.input.items;

  const isAdded = (entry: CampaignRow, step: CampaignStep, output: OutputRow) => items.some((item) => sameOutput(item, entry.campaign_id, step, output));
  const onPick = (entry: CampaignRow, step: CampaignStep, outputs: readonly OutputRow[]) => {
    const made = itemsFromOutputs(items, entry.name, entry.campaign_id, step, outputs, kinds);
    if (made.length > 0) {
      update((next) => void next.input.items.push(...made));
    }
    return made.length;
  };
  const onUploaded = useCallback(
    (fileName: string, ref: ArtifactRef) =>
      update((next) => {
        next.input.items.push(itemFromUpload(fileName, ref, next.input.items.map((item) => item.name.trim()), Date.now()));
      }),
    [update]
  );
  const change = (id: string, edit: (item: InputItemDraft) => void) =>
    update((next) => {
      const found = next.input.items.find((item) => item.id === id);
      if (found) {
        edit(found);
      }
    });
  const own = reasonsOfEntry(reasons, null).filter((reason) => reason.field === "items" || reason.field === "input" || reason.field === "scope" || reason.field === "functional_scenarios");

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">
        {first === "trajectory_generation"
          ? "Trajectory generation plans the trajectories of scenes you already have. Each scene is a FEC of its own."
          : "Simulation runs trajectories you already have: every run of the Simulation page is simulated for each of them."}
      </p>
      <FieldIssues reasons={own} showField />

      <section className="wiz-subsection wiz-subsection--first" aria-label="Where the input comes from">
        <div className="wiz-sources">
          <HistoryInputSelector client={client} sourceSteps={sourceStepsFor(draft.steps)} kinds={kinds} noun={noun} isAdded={isAdded} onPick={onPick} chosen={items.length} chosenNoun="item" />
          <UploadControl client={client} kind={uploadKind} label={first === "trajectory_generation" ? "Add scene files (JSON)" : "Add trajectory files (JSON)"} accept=".json,application/json" onUploaded={onUploaded} />
        </div>
        <p className="meta wiz-explain">
          Take {noun} from an entry of Campaign History, or upload files: a file is uploaded to the control node as soon as you pick it and used as one{" "}
          {first === "trajectory_generation" ? "scene" : "trajectory set"}. Uploaded files are kept for 24 hours; a campaign created with them keeps them.
        </p>
      </section>

      <h4 className="wiz-subhead">Chosen input ({plural(items.length, "item")})</h4>
      {items.length === 0 && <p className="meta">Nothing chosen yet. Choose {noun} from Campaign History or add files.</p>}
      {items.length > 0 && (
        <div className="camp-table-wrap wiz-class-scroll">
          <table className="camp-table camp-table--dense wiz-chosen-table">
            <thead>
              <tr>
                <th>#</th>
                <th>
                  <Tip tip="The item's name in the campaign and its results. Each item is a FEC of its own.">Name</Tip>
                </th>
                <th>
                  <Tip tip="What the item is and where it came from: an output of a step of an entry of Campaign History, or a file you uploaded.">Source</Tip>
                </th>
                <th>
                  <Tip tip="How long the control node keeps the item. An upload is deleted after 24 hours unless a campaign uses it; an output of Campaign History stays with its entry.">Kept</Tip>
                </th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((item, index) => (
                <ItemRow
                  key={item.id}
                  item={item}
                  index={index}
                  reasons={reasonsOfEntry(reasons, index, "item")}
                  now={now}
                  onChange={(edit) => change(item.id, edit)}
                  onRemove={() => update((next) => void (next.input.items = next.input.items.filter((entry) => entry.id !== item.id)))}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items.length > 1 && (
        <div>
          <button type="button" className="wiz-remove" onClick={() => update((next) => void (next.input.items = []))}>
            Remove all items
          </button>
        </div>
      )}
    </div>
  );
}
