import { useCallback } from "react";
import { SCOPE_FORM, scopeProblem } from "../../../domain/designSpace/designSpaceScope";
import { DesignSpaceSpecificationEditor } from "../../workbench/designSpace/DesignSpaceSpecificationEditor";
import { editedLabel } from "../../workbench/designSpace/explorationInputStore";
import { ScopeInput } from "../../workbench/designSpace/ScopeInput";
import { FailureBudgetField, Field, FieldIssues, NumberField, ReplicasField, TimeoutField } from "./fields";
import { FAILURE_BUDGET_TIPS, REPLICA_TIPS, TIMEOUT_TIPS } from "./fieldTips";
import { reasonsOfEntry, splitByField, type Reason } from "./reasons";
import type { StepProps } from "./stepTypes";
import { MAX_EXPLORATION_SCOPES } from "./wizardState";

const FIELDS = ["specification", "scopes", "max_fecs", "timeout_s", "replicas", "failure_budget"];

const SCOPES_TIP = `How many objects of each class every model of a scope has, as an exact count or a range: ${SCOPE_FORM}. Each scope is explored on its own, and the later steps start for its FECs as soon as it is explored. A FEC two scopes find runs for each of them, so let scopes not overlap. A larger scope gives more FECs and a longer search.`;

/** The reasons of one scope's row: not what its box already says as it is typed. */
function rowReasons(reasons: readonly Reason[], index: number, scope: string): Reason[] {
  const typed = scopeProblem(scope);
  return reasons.filter((reason) => reason.field === `scopes.${index}` && (reason.source === "server" || reason.message !== typed));
}

/** The exploration's scopes, one box each: at least one, at most `MAX_EXPLORATION_SCOPES`. */
function ScopeList({ scopes, update, reasons }: { scopes: readonly string[]; update: StepProps["update"]; reasons: readonly Reason[] }) {
  return (
    <div className="wiz-scopes">
      <ol className="wiz-scope-list">
        {scopes.map((scope, index) => (
          // The rows hold no state of their own, so their place identifies them
          <li key={index} className="wiz-scope-row">
            <div className="wiz-scope-line">
              <ScopeInput
                id={`wiz-exploration-scope-${index}`}
                ariaLabel={`Scope ${index + 1}`}
                value={scope}
                onChange={(value) => update((next) => void (next.exploration.scopes[index] = value))}
              />
              {scopes.length > 1 && (
                <button type="button" className="wiz-remove" aria-label={`Remove scope ${index + 1}`} onClick={() => update((next) => void next.exploration.scopes.splice(index, 1))}>
                  Remove
                </button>
              )}
            </div>
            <FieldIssues reasons={rowReasons(reasons, index, scope)} />
          </li>
        ))}
      </ol>
      <div>
        <button type="button" className="wiz-add" disabled={scopes.length >= MAX_EXPLORATION_SCOPES} onClick={() => update((next) => void next.exploration.scopes.push(""))}>
          Add a scope
        </button>
      </div>
    </div>
  );
}

/**
 * Design space exploration: the specification (the metamodel and the well-formedness constraints), one or
 * more independent scopes, the limits of each scope's exploration, its replicas and the timeout and failure
 * budget of its tries. Written to the config's `design_space_exploration` section; the campaign then takes
 * no input of its own.
 */
export function ExplorationStep({ draft, update, reasons }: StepProps) {
  const { exploration } = draft;
  const own = splitByField(reasonsOfEntry(reasons, null), FIELDS);
  const scopeReasons = own.byField.get("scopes") ?? [];
  const laterSteps = draft.steps.length > 1;
  const onLoad = useCallback(
    (text: string, label: string) =>
      update((next) => {
        next.exploration.specification = text;
        next.exploration.specificationLabel = label;
      }),
    [update]
  );
  const onDefaultScope = useCallback(
    (scope: string) =>
      update((next) => {
        // The default's scope fills the one box while nothing is in it; a list of scopes is the operator's
        if (next.exploration.scopes.length === 1 && next.exploration.scopes[0].trim().length === 0) {
          next.exploration.scopes = [scope];
        }
      }),
    [update]
  );

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">
        The design space exploration enumerates every model of the specification within each scope. Each model is one functional equivalence class (FEC), a
        complete FEC specification; {laterSteps ? "the later steps run for every FEC it finds." : "the campaign ends with the list of FECs."} How many FECs
        there are is known only once the exploration ran.
      </p>
      <Field
        label="Metamodel and well-formedness constraints"
        hint="The first part of a FEC specification: classes, relations, error constraints and the lines that pin the own ship."
        tip="The Refinery text the exploration enumerates models of: the metamodel, the well-formedness constraints and what the family fixes. The control node's specification when you load the default."
        issues={own.byField.get("specification")}
      >
        <div className="wiz-exploration-editor">
          <DesignSpaceSpecificationEditor
            value={exploration.specification}
            label={exploration.specificationLabel}
            onEdit={(text) =>
              update((next) => {
                next.exploration.specification = text;
                next.exploration.specificationLabel = editedLabel(next.exploration.specificationLabel);
              })
            }
            onLoad={onLoad}
            onDefaultScope={onDefaultScope}
            autoLoadDefault
            exportName="design_space.problem"
          />
        </div>
      </Field>
      <Field
        label="Scopes"
        htmlFor="wiz-exploration-scope-0"
        hint={`How many objects of each class a model has: ${SCOPE_FORM}. Each scope is explored on its own.`}
        tip={SCOPES_TIP}
        issues={scopeReasons.filter((reason) => reason.field === "scopes")}
      >
        <ScopeList scopes={exploration.scopes} update={update} reasons={scopeReasons} />
      </Field>
      <div className="wiz-row">
        <Field label="Max FECs" htmlFor="wiz-exploration-max" hint="Each scope's exploration stops after this many; empty finds every FEC." tip="Each scope's exploration stops once it has found this many FECs. Empty searches until every FEC of the scope is found or the timeout ends it." issues={own.byField.get("max_fecs")}>
          <NumberField
            id="wiz-exploration-max"
            integer
            min={1}
            placeholder="every"
            value={exploration.maxFecs}
            invalid={own.byField.has("max_fecs")}
            onChange={(value) => update((next) => void (next.exploration.maxFecs = value))}
          />
        </Field>
        <ReplicasField
          id="wiz-exploration-replicas"
          value={exploration.replicas}
          hint="Replicas of each scope's exploration task, each with a different seed."
          tip={REPLICA_TIPS.exploration}
          issues={own.byField.get("replicas")}
          onChange={(value) => update((next) => void (next.exploration.replicas = value))}
        />
      </div>
      <div className="wiz-row">
        <TimeoutField
          id="wiz-exploration-timeout"
          integer
          value={exploration.timeoutS}
          hint="How long each try of a scope's exploration may run; the FECs found until then are kept."
          tip={TIMEOUT_TIPS.exploration}
          issues={own.byField.get("timeout_s")}
          onChange={(value) => update((next) => void (next.exploration.timeoutS = value))}
        />
        <FailureBudgetField
          id="wiz-exploration-budget"
          value={exploration.failureBudget}
          hint="New tries of an exploration that fails or finds no FEC, for each scope and replica."
          tip={FAILURE_BUDGET_TIPS.exploration}
          issues={own.byField.get("failure_budget")}
          onChange={(value) => update((next) => void (next.exploration.failureBudget = value))}
        />
      </div>
      <FieldIssues reasons={own.rest} showField />
    </div>
  );
}
