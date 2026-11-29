import { useCallback, useState } from "react";
import { Disclosure } from "../../../components/Disclosure";
import type { OutputRow } from "../../../domain/cluster/historyApi";
import type { OperatorClient } from "../../../domain/cluster/operatorApi";
import type { ArtifactRef, CampaignRow } from "../../../domain/cluster/schemas";
import { shortHash } from "../../cluster/clusterFormat";
import { plural } from "../campaignFormat";
import { FailureBudgetField, FieldIssues, NumberField, Tip } from "./fields";
import { HistoryInputSelector } from "./HistoryInputSelector";
import { sameScenario, scenarioFromUpload, scenariosFromOutputs, uploadNote } from "./inputItems";
import { reasonsOfEntry, splitByField, type Reason } from "./reasons";
import { historyKindsFor, historyNounFor, sourceStepsFor } from "./stepPlan";
import type { StepProps } from "./stepTypes";
import { UploadControl } from "./UploadControl";
import type { FailureBudgetDraft, ScenarioFileDraft } from "./wizardState";

const SCENARIO_FIELDS = ["name", "quota", "failure_budget", "ref"] as const;

const QUOTA_TIP = "How many complete cases the scenario needs. Each case generates its own scene, with its own seed, and runs the later steps.";
const BUDGET_TIP = "How many dropped or failed cases the scenario may use up. A new case replaces each one until the budget is gone; then the scenario is abandoned. Unlimited never abandons it.";
const KEPT_TIP = "How long the control node keeps the scenario's text. An upload is deleted after 24 hours unless a campaign uses it; a FEC of Campaign History stays with its entry.";

function describeSource(scenario: ScenarioFileDraft): string {
  return scenario.source ? scenario.fileName : `file ${scenario.fileName}`;
}

function ScenarioRow({
  scenario,
  index,
  reasons,
  now,
  onChange,
  onRemove,
}: {
  scenario: ScenarioFileDraft;
  index: number;
  reasons: readonly Reason[];
  now: number;
  onChange: (change: (scenario: ScenarioFileDraft) => void) => void;
  onRemove: () => void;
}) {
  const { byField, rest } = splitByField(reasons, SCENARIO_FIELDS);
  const number = index + 1;
  return (
    <tr aria-label={`Functional scenario ${number}`} className={reasons.length > 0 ? "wiz-item--invalid" : undefined}>
      <td className="camp-num">{number}</td>
      <td>
        <input
          type="text"
          aria-label={`Name of functional scenario ${number}`}
          title={`The scenario's name in the campaign: its FEC is scenario/${scenario.name.trim() || "name"}. Distinct from the other scenarios, without a slash.`}
          value={scenario.name}
          maxLength={200}
          onChange={(event) => onChange((item) => void (item.name = event.target.value))}
        />
        <FieldIssues reasons={[...(byField.get("name") ?? []), ...(byField.get("ref") ?? []), ...rest]} showField />
      </td>
      <td title={`${scenario.ref.sha256}${scenario.source ? ` from entry ${scenario.source.campaign_id}, ${scenario.source.fec_id}` : ""}`}>
        {describeSource(scenario)}, {shortHash(scenario.ref.sha256, 10)}
      </td>
      <td>
        <NumberField
          integer
          min={1}
          value={scenario.quota}
          ariaLabel={`Quota of functional scenario ${number}`}
          invalid={byField.has("quota")}
          onChange={(value) => onChange((item) => void (item.quota = value))}
        />
        <FieldIssues reasons={byField.get("quota")} />
      </td>
      <td>
        <FailureBudgetField
          id={`scenario-budget-${scenario.id}`}
          ariaLabel={`Failure budget of functional scenario ${number}`}
          value={scenario.failureBudget}
          invalid={byField.has("failure_budget")}
          onChange={(value) => onChange((item) => void (item.failureBudget = value))}
        />
        <FieldIssues reasons={byField.get("failure_budget")} />
      </td>
      <td>{uploadNote(scenario.uploadedAt, now)}</td>
      <td>
        <button type="button" className="wiz-remove" aria-label={`Remove functional scenario ${number}`} onClick={onRemove}>
          Remove
        </button>
      </td>
    </tr>
  );
}

/** One quota and failure budget for every scenario at once, for the many FECs an exploration gives. */
function SetForAll({ onApply }: { onApply: (quota: number | null, failureBudget: FailureBudgetDraft) => void }) {
  const [quota, setQuota] = useState<number | null>(1);
  const [budget, setBudget] = useState<FailureBudgetDraft>(0);
  return (
    <Disclosure id="wizard:input:scenarios:all" variant="link" headingLevel={null} title="Set the quota and failure budget of every scenario" openTitle="Hide setting every scenario">
      <div className="wiz-class-bar">
        <span className="wiz-check">
          <Tip tip={QUOTA_TIP}>Quota</Tip>
          <NumberField integer min={1} value={quota} ariaLabel="Quota of every scenario" onChange={setQuota} />
        </span>
        <span className="wiz-check">
          <Tip tip={BUDGET_TIP}>Failure budget</Tip>
          <FailureBudgetField id="wiz-scenarios-budget" ariaLabel="Failure budget of every scenario" value={budget} onChange={setBudget} />
        </span>
        <button type="button" disabled={quota === null || quota < 1} onClick={() => onApply(quota, budget)}>
          Apply to every scenario
        </button>
      </div>
    </Disclosure>
  );
}

/**
 * Functional scenarios for scene generation, from files or from the FECs a design space exploration of Campaign
 * History found: each is a class of its own (`scenario/<name>`) with a quota and failure budget. Uploads go to the
 * control node as soon as they are picked; the history selector opens in a dialog of its own.
 */
export function ScenarioFiles({ draft, update, reasons, client, now }: StepProps & { client: OperatorClient | null; now: number }) {
  const scenarios = draft.input.scenarios;
  const onUploaded = useCallback(
    (fileName: string, ref: ArtifactRef) =>
      update((next) => {
        next.input.scenarios.push(scenarioFromUpload(fileName, ref, next.input.scenarios.map((scenario) => scenario.name.trim()), Date.now()));
      }),
    [update]
  );
  const isAdded = (entry: CampaignRow, _step: unknown, output: OutputRow) => scenarios.some((scenario) => sameScenario(scenario, entry.campaign_id, output));
  const onPick = (entry: CampaignRow, _step: unknown, outputs: readonly OutputRow[]) => {
    const made = scenariosFromOutputs(scenarios, entry.name, entry.campaign_id, outputs);
    if (made.length > 0) {
      update((next) => void next.input.scenarios.push(...made));
    }
    return made.length;
  };
  const change = (id: string, edit: (scenario: ScenarioFileDraft) => void) =>
    update((next) => {
      const found = next.input.scenarios.find((scenario) => scenario.id === id);
      if (found) {
        edit(found);
      }
    });
  const own = reasonsOfEntry(reasons, null).filter((reason) => reason.field === "functional_scenarios");
  const noun = historyNounFor(draft.steps);

  return (
    <section className="wiz-subsection wiz-subsection--first" aria-label="Functional scenarios">
      <h4 className="wiz-subhead">Functional scenarios</h4>
      <p className="meta wiz-explain">
        Optional. A functional scenario becomes a FEC of its own and is generated like a FEC of the catalog: a <code>.problem</code> file you wrote, or a FEC a design
        space exploration of Campaign History found. Uploaded files are kept for 24 hours; a campaign created with them keeps them.
      </p>
      <div className="wiz-sources">
        <UploadControl client={client} kind="functional_scenario" label="Add scenario files" accept=".problem,.txt,text/plain" onUploaded={onUploaded} />
        <HistoryInputSelector
          client={client}
          sourceSteps={sourceStepsFor(draft.steps)}
          kinds={historyKindsFor(draft.steps)}
          noun={noun.many}
          isAdded={isAdded}
          onPick={onPick}
          chosen={scenarios.length}
          chosenNoun="functional scenario"
        />
      </div>
      <FieldIssues reasons={own} />
      {scenarios.length > 0 && (
        <>
          <div className="camp-table-wrap wiz-class-scroll">
            <table className="camp-table camp-table--dense wiz-chosen-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>
                    <Tip tip="The scenario's name in the campaign; its FEC is scenario/ and the name.">Name</Tip>
                  </th>
                  <th>
                    <Tip tip="Where the scenario's text came from: a file you uploaded, or a FEC a design space exploration found, with the entry it belongs to.">Source</Tip>
                  </th>
                  <th>
                    <Tip tip={QUOTA_TIP}>Quota</Tip>
                  </th>
                  <th>
                    <Tip tip={BUDGET_TIP}>Failure budget</Tip>
                  </th>
                  <th>
                    <Tip tip={KEPT_TIP}>Kept</Tip>
                  </th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {scenarios.map((scenario, index) => (
                  <ScenarioRow
                    key={scenario.id}
                    scenario={scenario}
                    index={index}
                    reasons={reasonsOfEntry(reasons, index, "scenario")}
                    now={now}
                    onChange={(edit) => change(scenario.id, edit)}
                    onRemove={() => update((next) => void (next.input.scenarios = next.input.scenarios.filter((item) => item.id !== scenario.id)))}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {scenarios.length > 1 && (
            <>
              <SetForAll
                onApply={(quota, failureBudget) =>
                  update((next) => {
                    for (const scenario of next.input.scenarios) {
                      scenario.quota = quota;
                      scenario.failureBudget = failureBudget;
                    }
                  })
                }
              />
              <div>
                <button type="button" className="wiz-remove" onClick={() => update((next) => void (next.input.scenarios = []))}>
                  Remove all {plural(scenarios.length, "scenario")}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
