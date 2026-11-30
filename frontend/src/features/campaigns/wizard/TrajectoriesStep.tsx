import { describeOperatorError } from "../../../domain/cluster/operatorApi";
import { Disclosure } from "../../../components/Disclosure";
import { FailureBudgetField, FieldIssues, MonitorChoice, MonitorReplicasField, ParameterInput, ReplicasField, TimeoutField, Tip } from "./fields";
import { FAILURE_BUDGET_TIPS, monitorTimeoutTip, REPLICA_TIPS, sentence, TIMEOUT_TIPS } from "./fieldTips";
import { reasonsOfEntry, splitByField } from "./reasons";
import type { CatalogState, StepProps } from "./stepTypes";
import { HIDDEN_SEARCH_PARAMETER } from "./wizardState";

const MONITORED_OUTPUT = "trajectories as planned";

/**
 * Trajectory generation: the generator and its parameters, built from the generators the control node offers, the
 * monitor after the step and the replicas, timeout and failure budget of its tasks. The search's own timeout is not
 * offered: the step's timeout limits each try.
 */
export function TrajectoriesStep({ draft, update, reasons, catalog }: StepProps & { catalog: CatalogState }) {
  const generators = catalog.stacks?.trajectory_generators ?? [];
  const generator = generators.find((entry) => entry.id === draft.trajectories.generator);
  const parameters = generator?.parameters.filter((parameter) => parameter.key !== HIDDEN_SEARCH_PARAMETER) ?? [];
  const monitored = draft.trajectoryMonitor === "post_hoc";
  const own = reasonsOfEntry(reasons, null);
  const paramKeys = parameters.map((parameter) => parameter.key);
  const { byField, rest } = splitByField(own, ["generator", "replicas", "timeout_s", "monitor", "failure_budget", ...(monitored ? ["monitor_timeout_s"] : []), "params", ...paramKeys]);

  const issuesOfParameter = (key: string) => [...(byField.get(key) ?? []), ...(byField.get("params")?.filter((reason) => reason.field === `params.${key}`) ?? [])];

  if (catalog.stacksLoading) {
    return <p className="meta" role="status">Loading the generators the control node offers...</p>;
  }
  if (catalog.stacksError || !catalog.stacks) {
    return (
      <div className="wiz-error" role="alert">
        <p>The control node's generators did not load: {describeOperatorError(catalog.stacksError)}</p>
        <button type="button" onClick={catalog.retry}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="wiz-step">
      <fieldset className="wiz-choice">
        <legend>
          <Tip tip="How the trajectories of each scene are planned. A try whose trajectories are not valid, or not complete, fails and starts over within the failure budget.">Trajectory generator</Tip>
        </legend>
        {generators.map((entry) => (
          <label key={entry.id} className={`wiz-option${draft.trajectories.generator === entry.id ? " wiz-option--on" : ""}`} title={sentence(entry.description)}>
            <input
              type="radio"
              name="wiz-generator"
              checked={draft.trajectories.generator === entry.id}
              onChange={() =>
                update((next) => {
                  if (next.trajectories.generator !== entry.id) {
                    next.trajectories.generator = entry.id;
                    next.trajectories.parameters = {};
                  }
                })
              }
            />
            <span>
              <strong>{entry.label}</strong>
              <span className="wiz-hint">{entry.description}</span>
            </span>
          </label>
        ))}
        {!generator && <p className="error">The control node offers no generator {draft.trajectories.generator}. Choose one of the above.</p>}
        <FieldIssues reasons={byField.get("generator")} />
      </fieldset>

      {generator && (
        <Disclosure
          id="wizard:trajectories:parameters"
          title={`${generator.label} parameters`}
          hint={`${Object.keys(draft.trajectories.parameters).length} changed from the defaults`}
          forceOpen={parameters.some((parameter) => (issuesOfParameter(parameter.key)?.length ?? 0) > 0)}
          headingLevel={4}
        >
          <p className="meta wiz-explain">
            {generator.params_field
              ? "Only the values you enter are written to the config; the others keep the search's own defaults."
              : "These values go into the trajectories section of the config."}
          </p>
          <div className="wiz-params">
            {parameters.map((parameter) => (
              <ParameterInput
                key={parameter.key}
                parameter={parameter}
                value={draft.trajectories.parameters[parameter.key]}
                issues={issuesOfParameter(parameter.key)}
                onChange={(value) =>
                  update((next) => {
                    if (value === undefined) {
                      delete next.trajectories.parameters[parameter.key];
                    } else {
                      next.trajectories.parameters[parameter.key] = value;
                    }
                  })
                }
              />
            ))}
          </div>
        </Disclosure>
      )}

      <MonitorChoice
        name="wiz-trajectory-monitor"
        legend="Monitor after trajectory generation"
        output={MONITORED_OUTPUT}
        value={draft.trajectoryMonitor}
        onChange={(value) => update((next) => void (next.trajectoryMonitor = value))}
      />
      <FieldIssues reasons={byField.get("monitor")} />
      <div className="wiz-row">
        <ReplicasField
          id="wiz-trajectory-replicas"
          value={draft.trajectories.replicas}
          hint="Replicas of each scene's trajectory generation task, each with a different seed."
          tip={REPLICA_TIPS.trajectories}
          issues={byField.get("replicas")}
          onChange={(value) => update((next) => void (next.trajectories.replicas = value))}
        />
        <TimeoutField
          id="wiz-trajectory-timeout"
          value={draft.trajectories.timeoutS}
          hint="The time limit of each try for one scene."
          tip={TIMEOUT_TIPS.trajectories}
          issues={byField.get("timeout_s")}
          onChange={(value) => update((next) => void (next.trajectories.timeoutS = value))}
        />
        <FailureBudgetField
          id="wiz-trajectory-budget"
          value={draft.trajectories.failureBudget}
          hint="New tries of a failed or timed-out task, for each replica."
          tip={FAILURE_BUDGET_TIPS.trajectories}
          issues={byField.get("failure_budget")}
          onChange={(value) => update((next) => void (next.trajectories.failureBudget = value))}
        />
        {monitored && (
          <TimeoutField
            id="wiz-trajectory-monitor-timeout"
            label="Monitor timeout"
            value={draft.trajectories.monitorTimeoutS}
            hint="The time limit of each try of the monitor."
            tip={monitorTimeoutTip(MONITORED_OUTPUT)}
            issues={byField.get("monitor_timeout_s")}
            onChange={(value) => update((next) => void (next.trajectories.monitorTimeoutS = value))}
          />
        )}
        {monitored && <MonitorReplicasField id="wiz-trajectory-monitor-replicas" />}
      </div>
      <FieldIssues reasons={rest} showField />
    </div>
  );
}
