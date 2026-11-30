import { Disclosure } from "../../../components/Disclosure";
import { describeOperatorError } from "../../../domain/cluster/operatorApi";
import type { CatalogStack, CatalogStacks } from "../../../domain/cluster/campaignApi";
import { findStack, supportsEnvironment } from "./configBuilder";
import { plural } from "../campaignFormat";
import { FailureBudgetField, Field, FieldIssues, MonitorReplicasField, NumberField, ParameterInput, ReplicasField, TimeoutField, Tip } from "./fields";
import { CALIBRATION_TIMEOUT_TIP, FAILURE_BUDGET_TIPS, monitorTimeoutTip, REPEATS_TIP, REPLICA_TIPS, sentence, TIMEOUT_TIPS } from "./fieldTips";
import { reasonsOfEntry, splitByField, type Reason } from "./reasons";
import { StackPicker } from "./StackPicker";
import { calibrates, monitorsRuns, replicasOf } from "./stepTries";
import type { CatalogState, StepProps } from "./stepTypes";
import { emptyRun, newEntryId, type RunDraft } from "./wizardState";

const RUN_FIELDS = ["stack", "name", "seed", "repeats", "monitor", "early_stop"] as const;

function UnavailableStacks({ catalog }: { catalog: CatalogStacks }) {
  const unavailableOffered = catalog.stacks.filter((stack) => !stack.available);
  const others = catalog.unavailable_stacks;
  const count = unavailableOffered.length + others.length;
  if (count === 0) {
    return null;
  }
  return (
    <details className="wiz-unavailable">
      <summary>
        {count} stacks the control node cannot run in a campaign <span className="meta">(why, collapsed)</span>
      </summary>
      <p className="meta">{catalog.note}</p>
      <ul className="wiz-unavailable-list">
        {unavailableOffered.map((stack) => (
          <li key={stack.id}>
            <strong>{stack.label}</strong>
            <span className="wiz-unavailable-reasons">{stack.reasons.join("; ") || "no reason given"}</span>
          </li>
        ))}
        {others.map((stack) => {
          const name = `${stack.asv_system} on ${stack.simulation_layer}${stack.control_layer !== "none" ? ` with ${stack.control_layer}` : ""}`;
          return (
            <li key={`${stack.asv_system}-${stack.control_layer}-${stack.simulation_layer}`}>
              <strong>{name}</strong>
              <span className="wiz-unavailable-status">{stack.status}</span>
              <span className="wiz-unavailable-reasons">{stack.reasons.join("; ") || "no reason given"}</span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function RunCard({
  run,
  index,
  catalog,
  stacks,
  reasons,
  canRemove,
  onChange,
  onRemove,
  onDuplicate,
}: {
  run: RunDraft;
  index: number;
  catalog: CatalogStacks;
  stacks: readonly CatalogStack[];
  reasons: readonly Reason[];
  canRemove: boolean;
  onChange: (change: (run: RunDraft) => void) => void;
  onRemove: () => void;
  onDuplicate: () => void;
}) {
  const stack = findStack({ stacks, generators: [] }, run.stackId);
  const monitor = catalog.monitors.find((entry) => entry.id === run.monitor);
  const support = supportsEnvironment(stack);
  const shown = [
    ...RUN_FIELDS,
    ...(support.wind ? ["environment.wind_vector"] : []),
    ...(support.waves ? ["environment.waves"] : []),
    ...(stack?.parameters.map((parameter) => `stack.${parameter.key}`) ?? []),
    ...(stack?.groups.map((group) => `stack.${group.key}`) ?? []),
  ];
  const { byField, rest } = splitByField(reasons, shown);
  const underGroup = (key: string) => byField.get(`stack.${key}`) ?? [];
  const runParameter = (key: string) => catalog.run_parameters.find((parameter) => parameter.key === key);
  const seedParameter = runParameter("seed");
  const repeatsParameter = runParameter("repeats");

  const setStackParameter = (key: string, value: unknown) =>
    onChange((item) => {
      if (value === undefined) {
        delete item.stackParameters[key];
      } else {
        item.stackParameters[key] = value;
      }
    });

  return (
    <section id={`wiz-run-${run.id}`} className={`wiz-card wiz-run${reasons.length > 0 ? " wiz-card--invalid" : ""}`} aria-label={`Run ${index + 1}`}>
      <header className="wiz-card-head">
        <h4>Run {index + 1}{run.name.trim() ? `: ${run.name.trim()}` : ""}</h4>
        <button type="button" onClick={onDuplicate}>
          Duplicate
        </button>
        {canRemove && (
          <button type="button" className="wiz-remove" onClick={onRemove}>
            Remove run
          </button>
        )}
      </header>
      <div className="wiz-row">
        <Field label="Name" htmlFor={`run-name-${run.id}`} hint="Labels the run in the results. Optional." tip="The run's label in Campaign History and Results, to tell the runs of a campaign apart. Empty: the run is called by its number." issues={byField.get("name")}>
          <input id={`run-name-${run.id}`} type="text" value={run.name} onChange={(event) => onChange((item) => void (item.name = event.target.value))} />
        </Field>
        <Field label="Stack" htmlFor={`run-stack-${run.id}`} tip={`What simulates the vessels: the simulation layer, the control layer and the ASV system of the own ship.${stack ? ` ${sentence(stack.description)}` : " Browse the stacks to compare them."}`} hint={stack ? <>{stack.description} Repeatability: {stack.repeatability_tier ?? "unknown"}.</> : "Browse the stacks the control node offers, by layer, software and what they support."} issues={byField.get("stack")}>
          <StackPicker
            id={`run-stack-${run.id}`}
            stacks={stacks}
            stackId={run.stackId}
            onPick={(stackId) =>
              onChange((item) => {
                item.stackId = stackId;
                if (catalog.stacks.find((entry) => entry.id === item.stackId)?.supports_early_stop === false) {
                  item.earlyStop = false;
                }
                item.stackParameters = {};
                item.groups = {};
                item.windVector = null;
                item.waves = null;
              })
            }
          />
        </Field>
      </div>
      <div className="wiz-row">
        <Field label="Monitor" htmlFor={`run-monitor-${run.id}`} hint={monitor?.description} tip={`The COLREGS monitor that judges each simulated run.${monitor?.description ? ` ${sentence(monitor.description)}` : ""}`} issues={byField.get("monitor")}>
          <select
            id={`run-monitor-${run.id}`}
            value={run.monitor}
            onChange={(event) =>
              onChange((item) => {
                item.monitor = event.target.value;
                if (!catalog.monitors.find((entry) => entry.id === item.monitor)?.supports_early_stop) {
                  item.earlyStop = false;
                }
              })
            }
          >
            {catalog.monitors.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Early stop"
          htmlFor={`run-early-${run.id}`}
          hint={!stack?.supports_early_stop && stack ? "This stack runs to the end: a run on it does not stop early." : monitor?.supports_early_stop ? "Stop the run once every rule is decided." : "Needs the live monitor."}
          tip="Ends a run as soon as the live monitor has decided every rule, which saves simulation time. Only the live monitor on a stack that supports it can stop a run early."
          issues={byField.get("early_stop")}
        >
          <label className="wiz-check">
            <input
              id={`run-early-${run.id}`}
              type="checkbox"
              checked={run.earlyStop}
              disabled={!monitor?.supports_early_stop || stack?.supports_early_stop === false}
              onChange={(event) => onChange((item) => void (item.earlyStop = event.target.checked))}
            />
            Stop the run early
          </label>
        </Field>
      </div>
      <div className="wiz-row">
        <Field label="Seed" htmlFor={`run-seed-${run.id}`} hint="A seed of this run's own, which its replicas count up from. Empty: the seeds come from the base seed, like those of the other steps." tip="A seed of this run's own for every trajectory set it simulates: replica 0 runs with it and each further replica counts up from it. Empty: the seeds come from the base seed of the Policy page, like those of the other steps." issues={byField.get("seed")}>
          <NumberField id={`run-seed-${run.id}`} integer min={0} max={seedParameter?.maximum ?? undefined} placeholder="from the base seed" value={run.seed} invalid={byField.has("seed")} onChange={(value) => onChange((item) => void (item.seed = value))} />
        </Field>
        <Field label="Repeats" htmlFor={`run-repeats-${run.id}`} hint={repeatsParameter?.description} tip={REPEATS_TIP} issues={byField.get("repeats")}>
          <NumberField id={`run-repeats-${run.id}`} integer min={1} value={run.repeats} invalid={byField.has("repeats")} onChange={(value) => onChange((item) => void (item.repeats = value))} />
        </Field>
      </div>

      {stack && stack.parameters.length > 0 && (
        <Disclosure
          id={`wizard:run:${run.id}:stack-parameters`}
          title="Stack parameters"
          hint={`${stack.parameters.length} values`}
          defaultOpen={stack.parameters.some((parameter) => parameter.required)}
          forceOpen={stack.parameters.some((parameter) => (byField.get(`stack.${parameter.key}`)?.length ?? 0) > 0)}
          variant="plain"
          headingLevel={5}
        >
          {stack.parameters.map((parameter) => (
            <ParameterInput key={parameter.key} parameter={parameter} value={run.stackParameters[parameter.key]} issues={byField.get(`stack.${parameter.key}`)} onChange={(value) => setStackParameter(parameter.key, value)} />
          ))}
        </Disclosure>
      )}

      {stack?.groups.map((group) => {
        const values = run.groups[group.key];
        const set = values !== undefined;
        return (
          <Disclosure
            key={group.key}
            id={`wizard:run:${run.id}:group:${group.key}`}
            title={group.label}
            hint={group.optional ? (set ? "set" : "optional") : "required"}
            defaultOpen={!group.optional}
            forceOpen={underGroup(group.key).length > 0}
            variant="plain"
            headingLevel={5}
          >
            {group.optional && (
              <label className="wiz-check" title={`Set these values for every task of the run. ${group.derived_when_absent ?? "Unticked, the group is left out of the config."}`}>
                <input
                  type="checkbox"
                  checked={set}
                  onChange={(event) =>
                    onChange((item) => {
                      if (event.target.checked) {
                        item.groups[group.key] = {};
                      } else {
                        delete item.groups[group.key];
                      }
                    })
                  }
                />
                Set these values (the same for every task)
              </label>
            )}
            {!set && group.derived_when_absent && <p className="wiz-hint">{group.derived_when_absent}</p>}
            {(set || !group.optional) &&
              group.parameters.map((parameter) => (
                <ParameterInput
                  key={parameter.key}
                  parameter={parameter}
                  value={values?.[parameter.key]}
                  issues={underGroup(group.key).filter((reason) => reason.field === `stack.${group.key}.${parameter.key}`)}
                  onChange={(value) =>
                    onChange((item) => {
                      const target = (item.groups[group.key] ??= {});
                      if (value === undefined) {
                        delete target[parameter.key];
                      } else {
                        target[parameter.key] = value;
                      }
                    })
                  }
                />
              ))}
            <FieldIssues reasons={underGroup(group.key).filter((reason) => !group.parameters.some((parameter) => reason.field === `stack.${group.key}.${parameter.key}`))} />
          </Disclosure>
        );
      })}

      {(support.wind || support.waves) && (
        <Disclosure
          id={`wizard:run:${run.id}:environment`}
          title="Environment"
          hint="wind and waves"
          forceOpen={byField.has("environment.wind_vector") || (byField.get("environment.waves")?.length ?? 0) > 0}
          variant="plain"
          headingLevel={5}
        >
          {support.wind && (
            <ParameterInput
              parameter={{ key: "environment.wind_vector", type: "number_triple", default: null, required: false, description: "the wind the simulation applies, [east, north, up]; all zero is calm", unit: "m/s" }}
              value={run.windVector ?? undefined}
              issues={byField.get("environment.wind_vector")}
              onChange={(value) => onChange((item) => void (item.windVector = Array.isArray(value) ? (value as number[]) : null))}
            />
          )}
          {support.waves && (
            <WavesInput
              waves={run.waves}
              issues={byField.get("environment.waves") ?? []}
              onChange={(waves) => onChange((item) => void (item.waves = waves))}
            />
          )}
        </Disclosure>
      )}
      <FieldIssues reasons={rest} showField />
    </section>
  );
}

const WAVE_TIPS: Record<"amplitude" | "period" | "steepness", string> = {
  amplitude: "Half the height from a trough to a crest, in meters.",
  period: "Seconds between two crests passing a point. The Gazebo wave field takes the wavelength from it.",
  steepness: "How sharp the crests are; 0 gives smooth sine waves. The Gazebo wave field draws regular sine waves and does not use it.",
};

function WavesInput({ waves, onChange, issues }: { waves: Record<string, unknown> | null; onChange: (waves: Record<string, unknown> | null) => void; issues: readonly Reason[] }) {
  const set = waves !== null;
  const number = (key: string) => (typeof waves?.[key] === "number" ? (waves[key] as number) : null);
  const direction = Array.isArray(waves?.direction) ? (waves.direction as number[]) : [];
  return (
    <div className="wiz-waves">
      <label className="wiz-check" title="Regular waves on the water of the run. Unticked, the water is calm.">
        <input type="checkbox" checked={set} onChange={(event) => onChange(event.target.checked ? {} : null)} />
        Set waves
      </label>
      {set && (
        <div className="wiz-row">
          {(["amplitude", "period", "steepness"] as const).map((key) => (
            <Field key={key} label={key} tip={WAVE_TIPS[key]} issues={issues.filter((reason) => reason.field?.endsWith(`.${key}`))}>
              <NumberField value={number(key)} min={0} ariaLabel={key} onChange={(value) => onChange({ ...waves, [key]: value ?? undefined })} />
            </Field>
          ))}
          <Field label="direction" hint="Propagation vector [east, north]; its length is the wave speed." tip="The way the waves travel, [east, north]; the vector's length is the wave speed in m/s. All zero means no waves." issues={issues.filter((reason) => reason.field?.endsWith(".direction"))}>
            <span className="wiz-tuple">
              {["east", "north"].map((axis, at) => (
                <span key={axis} className="wiz-tuple-part">
                  <span className="wiz-axis">{axis}</span>
                  <NumberField value={typeof direction[at] === "number" ? direction[at] : null} ariaLabel={`direction ${axis}`} onChange={(value) => onChange({ ...waves, direction: [at === 0 ? (value ?? 0) : (direction[0] ?? 0), at === 1 ? (value ?? 0) : (direction[1] ?? 0)] })} />
                </span>
              ))}
            </span>
          </Field>
        </div>
      )}
    </div>
  );
}

/** The repeats of every run in words, beside the step's replicas: "2", or "1 for run 1, 3 for run 2" where they differ. */
function repeatsOfRuns(runs: readonly RunDraft[]): string {
  const repeats = runs.map((run) => run.repeats ?? 1);
  return new Set(repeats).size > 1 ? repeats.map((count, index) => `${count} for run ${index + 1}`).join(", ") : String(repeats[0] ?? 1);
}

/** How often each trajectory set is simulated: every run for every replica, and each of those as often as the run repeats. */
function simulationsPerSet(draft: StepProps["draft"]): string {
  const replicas = replicasOf(draft.execution.replicas);
  const tasks = replicas * draft.runs.length;
  const simulations = replicas * draft.runs.reduce((total, run) => total + (run.repeats ?? 1), 0);
  const planned = `Each trajectory set gets ${plural(tasks, "simulation task")} (${plural(draft.runs.length, "run config")} x ${plural(replicas, "replica")})`;
  return simulations === tasks ? `${planned}.` : `${planned}, ${plural(simulations, "simulation")} with the repeats.`;
}

/**
 * The simulation step's replicas, timeout and failure budget, the same for every run, with the repeats of the runs
 * beside the replicas, the monitor's time limit while a run is judged post hoc and the calibration's while a run has
 * repeats.
 */
function RunLimits({ draft, update, reasons }: StepProps) {
  const { execution } = draft;
  const monitored = monitorsRuns(draft);
  const repeated = calibrates(draft);
  const judged = draft.runs.some((run) => run.monitor !== "empty");
  const { byField, rest } = splitByField(reasons, ["replicas", "timeout_s", "failure_budget", ...(monitored ? ["monitor_timeout_s"] : []), ...(repeated ? ["calibration_timeout_s"] : [])]);

  return (
    <section className="wiz-subsection" aria-label="Replicas, tries and timeouts of the runs">
      <h4 className="wiz-subhead">Replicas, tries and timeouts</h4>
      <p className="meta wiz-explain">The same for every run. A new try keeps the seed; a run whose last try fails is not replaced.</p>
      <div className="wiz-row">
        <ReplicasField
          id="wiz-run-replicas"
          value={execution.replicas}
          hint="Replicas of each run's simulation task, each with a different seed."
          tip={REPLICA_TIPS.runs}
          issues={byField.get("replicas")}
          onChange={(value) => update((next) => void (next.execution.replicas = value))}
        />
        <div className="wiz-field">
          <span className="wiz-label">
            <Tip tip={REPEATS_TIP}>Repeats</Tip>
          </span>
          <div className="wiz-control">
            <output className="wiz-readout" aria-label="Repeats of the runs">
              {repeatsOfRuns(draft.runs)}
            </output>
            <p className="wiz-hint wiz-field-hint">Set on each run above: the same seed again, for the repeatability calibration.</p>
          </div>
        </div>
      </div>
      <p className="wiz-plan" role="note">
        Replicas run with other seeds, repeats with the same seed. {simulationsPerSet(draft)}
      </p>
      <div className="wiz-row">
        <TimeoutField
          id="wiz-run-timeout"
          placeholder="the stack's default"
          value={execution.timeoutS}
          hint="The time limit of each try of a run. Empty: each stack's own default."
          tip={TIMEOUT_TIPS.runs}
          issues={byField.get("timeout_s")}
          onChange={(value) => update((next) => void (next.execution.timeoutS = value))}
        />
        <FailureBudgetField
          id="wiz-run-budget"
          value={execution.failureBudget}
          hint="New tries of a failed or timed-out task, for each replica."
          tip={FAILURE_BUDGET_TIPS.runs}
          issues={byField.get("failure_budget")}
          onChange={(value) => update((next) => void (next.execution.failureBudget = value))}
        />
        {monitored && (
          <TimeoutField
            id="wiz-run-monitor-timeout"
            label="Monitor timeout"
            value={execution.monitorTimeoutS}
            hint="The time limit of each try of the post hoc monitor."
            tip={monitorTimeoutTip("simulated runs")}
            issues={byField.get("monitor_timeout_s")}
            onChange={(value) => update((next) => void (next.execution.monitorTimeoutS = value))}
          />
        )}
        {repeated && (
          <TimeoutField
            id="wiz-calibration-timeout"
            label="Calibration timeout"
            value={execution.calibrationTimeoutS}
            hint="The time limit of each try of the calibration of the repeats."
            tip={CALIBRATION_TIMEOUT_TIP}
            issues={byField.get("calibration_timeout_s")}
            onChange={(value) => update((next) => void (next.execution.calibrationTimeoutS = value))}
          />
        )}
        {judged && <MonitorReplicasField id="wiz-run-monitor-replicas" />}
      </div>
      <FieldIssues reasons={rest} />
    </section>
  );
}

/** Runs: one or more, each with a stack, a monitor, a seed, repeats and the stack's own parameters, then the step's replicas, tries and timeouts. */
export function RunsStep({ draft, update, reasons, catalog }: StepProps & { catalog: CatalogState }) {
  if (catalog.stacksLoading) {
    return <p className="meta" role="status">Loading the stacks the control node offers...</p>;
  }
  if (catalog.stacksError || !catalog.stacks) {
    return (
      <div className="wiz-error" role="alert">
        <p>The control node's stacks did not load: {describeOperatorError(catalog.stacksError)}</p>
        <button type="button" onClick={catalog.retry}>
          Try again
        </button>
      </div>
    );
  }
  const stacks = catalog.stacks;
  const firstAvailable = stacks.stacks.find((entry) => entry.available);
  const own = reasonsOfEntry(reasons, null);
  const changeRun = (id: string, edit: (run: RunDraft) => void) =>
    update((next) => {
      const found = next.runs.find((run) => run.id === id);
      if (found) {
        edit(found);
      }
    });

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">
        Every trajectory set is simulated by each run, once per replica and repeat. Add more runs to compare stacks, monitors or seeds on the same scenes.
      </p>
      {draft.runs.map((run, index) => (
        <RunCard
          key={run.id}
          run={run}
          index={index}
          catalog={stacks}
          stacks={stacks.stacks}
          reasons={reasonsOfEntry(reasons, index)}
          canRemove={draft.runs.length > 1}
          onChange={(edit) => changeRun(run.id, edit)}
          onRemove={() => update((next) => void (next.runs = next.runs.filter((item) => item.id !== run.id)))}
          onDuplicate={() =>
            update((next) => {
              const at = next.runs.findIndex((item) => item.id === run.id);
              next.runs.splice(at + 1, 0, { ...structuredClone(run), id: newEntryId("run") });
            })
          }
        />
      ))}
      <div>
        <button type="button" className="wiz-add" onClick={() => update((next) => void next.runs.push(emptyRun(firstAvailable?.id ?? "", "post_hoc")))}>
          Add a run
        </button>
      </div>
      <RunLimits draft={draft} update={update} reasons={own} />
      <UnavailableStacks catalog={stacks} />
    </div>
  );
}
