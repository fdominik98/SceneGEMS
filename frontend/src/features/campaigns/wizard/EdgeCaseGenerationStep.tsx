import { useCallback } from "react";
import { SCOPE_FORM, scopeProblem } from "../../../domain/edgeCases/edgeCasesScope";
import { EdgeCasesSpecificationEditor } from "../../workbench/edgeCases/EdgeCasesSpecificationEditor";
import { editedLabel } from "../../workbench/edgeCases/edgeCaseGenerationInputStore";
import { ScopeInput } from "../../workbench/edgeCases/ScopeInput";
import { FailureBudgetField, Field, FieldIssues, NumberField, ReplicasField, TimeoutField } from "./fields";
import { FAILURE_BUDGET_TIPS, REPLICA_TIPS, TIMEOUT_TIPS } from "./fieldTips";
import { reasonsOfEntry, splitByField, type Reason } from "./reasons";
import type { StepProps } from "./stepTypes";
import { MAX_EDGE_CASE_GENERATION_SCOPES } from "./wizardState";

const FIELDS = ["specification", "scopes", "max_fecs", "timeout_s", "replicas", "failure_budget"];

const SCOPES_TIP = `How many objects of each class every model of a scope has, as an exact count or a range: ${SCOPE_FORM}. Each scope runs on its own, and the later steps start for its FECs as soon as it is generated. A FEC two scopes find runs for each of them, so let scopes not overlap. A larger scope gives more FECs and a longer search.`;

/** The reasons of one scope's row: not what its box already says as it is typed. */
function rowReasons(reasons: readonly Reason[], index: number, scope: string): Reason[] {
  const typed = scopeProblem(scope);
  return reasons.filter((reason) => reason.field === `scopes.${index}` && (reason.source === "server" || reason.message !== typed));
}

/** The edge case generation's scopes, one box each: at least one, at most `MAX_EDGE_CASE_GENERATION_SCOPES`. */
function ScopeList({ scopes, update, reasons }: { scopes: readonly string[]; update: StepProps["update"]; reasons: readonly Reason[] }) {
  return (
    <div className="wiz-scopes">
      <ol className="wiz-scope-list">
        {scopes.map((scope, index) => (
          // The rows hold no state of their own, so their place identifies them
          <li key={index} className="wiz-scope-row">
            <div className="wiz-scope-line">
              <ScopeInput
                id={`wiz-edge-case-generation-scope-${index}`}
                ariaLabel={`Scope ${index + 1}`}
                value={scope}
                onChange={(value) => update((next) => void (next.edgeCaseGeneration.scopes[index] = value))}
              />
              {scopes.length > 1 && (
                <button type="button" className="wiz-remove" aria-label={`Remove scope ${index + 1}`} onClick={() => update((next) => void next.edgeCaseGeneration.scopes.splice(index, 1))}>
                  Remove
                </button>
              )}
            </div>
            <FieldIssues reasons={rowReasons(reasons, index, scope)} />
          </li>
        ))}
      </ol>
      <div>
        <button type="button" className="wiz-add" disabled={scopes.length >= MAX_EDGE_CASE_GENERATION_SCOPES} onClick={() => update((next) => void next.edgeCaseGeneration.scopes.push(""))}>
          Add a scope
        </button>
      </div>
    </div>
  );
}

/**
 * Edge case generation: the specification (the metamodel and the well-formedness constraints), one or
 * more independent scopes, the limits of each scope's edge case generation, its replicas and the timeout and failure
 * budget of its tries. Written to the config's `edge_case_generation` section; the campaign then takes
 * no input of its own.
 */
export function EdgeCaseGenerationStep({ draft, update, reasons }: StepProps) {
  const { edgeCaseGeneration } = draft;
  const own = splitByField(reasonsOfEntry(reasons, null), FIELDS);
  const scopeReasons = own.byField.get("scopes") ?? [];
  const laterSteps = draft.steps.length > 1;
  const onLoad = useCallback(
    (text: string, label: string) =>
      update((next) => {
        next.edgeCaseGeneration.specification = text;
        next.edgeCaseGeneration.specificationLabel = label;
      }),
    [update]
  );
  const onDefaultScope = useCallback(
    (scope: string) =>
      update((next) => {
        // The default's scope fills the one box while nothing is in it; a list of scopes is the operator's
        if (next.edgeCaseGeneration.scopes.length === 1 && next.edgeCaseGeneration.scopes[0].trim().length === 0) {
          next.edgeCaseGeneration.scopes = [scope];
        }
      }),
    [update]
  );

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">
        The edge case generation enumerates every model of the specification within each scope. Each model is one functional equivalence class (FEC), a
        complete FEC specification; {laterSteps ? "the later steps run for every FEC it finds." : "the campaign ends with the list of FECs."} How many FECs
        there are is known only once the edge case generation ran.
      </p>
      <Field
        label="Metamodel and well-formedness constraints"
        hint="The first part of a FEC specification: classes, relations, error constraints and the lines that pin the own ship."
        tip="The Refinery text the edge case generation enumerates models of: the metamodel, the well-formedness constraints and what the family fixes. The control node's specification when you load the default."
        issues={own.byField.get("specification")}
      >
        <div className="wiz-edge-case-generation-editor">
          <EdgeCasesSpecificationEditor
            value={edgeCaseGeneration.specification}
            label={edgeCaseGeneration.specificationLabel}
            onEdit={(text) =>
              update((next) => {
                next.edgeCaseGeneration.specification = text;
                next.edgeCaseGeneration.specificationLabel = editedLabel(next.edgeCaseGeneration.specificationLabel);
              })
            }
            onLoad={onLoad}
            onDefaultScope={onDefaultScope}
            autoLoadDefault
            exportName="edge_cases.problem"
          />
        </div>
      </Field>
      <Field
        label="Scopes"
        htmlFor="wiz-edge-case-generation-scope-0"
        hint={`How many objects of each class a model has: ${SCOPE_FORM}. Each scope runs on its own.`}
        tip={SCOPES_TIP}
        issues={scopeReasons.filter((reason) => reason.field === "scopes")}
      >
        <ScopeList scopes={edgeCaseGeneration.scopes} update={update} reasons={scopeReasons} />
      </Field>
      <div className="wiz-row">
        <Field label="Max FECs" htmlFor="wiz-edge-case-generation-max" hint="Each scope's edge case generation stops after this many; empty finds every FEC." tip="Each scope's edge case generation stops once it has found this many FECs. Empty searches until every FEC of the scope is found or the timeout ends it." issues={own.byField.get("max_fecs")}>
          <NumberField
            id="wiz-edge-case-generation-max"
            integer
            min={1}
            placeholder="every"
            value={edgeCaseGeneration.maxFecs}
            invalid={own.byField.has("max_fecs")}
            onChange={(value) => update((next) => void (next.edgeCaseGeneration.maxFecs = value))}
          />
        </Field>
        <ReplicasField
          id="wiz-edge-case-generation-replicas"
          value={edgeCaseGeneration.replicas}
          hint="Replicas of each scope's edge case generation task, each with a different seed."
          tip={REPLICA_TIPS.edgeCaseGeneration}
          issues={own.byField.get("replicas")}
          onChange={(value) => update((next) => void (next.edgeCaseGeneration.replicas = value))}
        />
      </div>
      <div className="wiz-row">
        <TimeoutField
          id="wiz-edge-case-generation-timeout"
          integer
          value={edgeCaseGeneration.timeoutS}
          hint="How long each try of a scope's edge case generation may run; the FECs found until then are kept."
          tip={TIMEOUT_TIPS.edgeCaseGeneration}
          issues={own.byField.get("timeout_s")}
          onChange={(value) => update((next) => void (next.edgeCaseGeneration.timeoutS = value))}
        />
        <FailureBudgetField
          id="wiz-edge-case-generation-budget"
          value={edgeCaseGeneration.failureBudget}
          hint="New tries of an edge case generation that fails or finds no FEC, for each scope and replica."
          tip={FAILURE_BUDGET_TIPS.edgeCaseGeneration}
          issues={own.byField.get("failure_budget")}
          onChange={(value) => update((next) => void (next.edgeCaseGeneration.failureBudget = value))}
        />
      </div>
      <FieldIssues reasons={own.rest} showField />
    </div>
  );
}
