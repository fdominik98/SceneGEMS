import { useState } from "react";
import { shortHash } from "../../cluster/clusterFormat";
import { plural, splitClassId } from "../campaignFormat";
import { describeReason, reasonsByStep, type Reason } from "./reasons";
import type { StepTasks } from "./stepTries";
import type { ValidationState } from "./useValidation";
import { WIZARD_STEP_LABELS, WIZARD_STEPS, type WizardStepId } from "./wizardState";

const CLASSES_SHOWN = 30;

function entryLabel(step: WizardStepId, reason: Reason): string {
  const number = (reason.entry ?? 0) + 1;
  if (step === "runs") {
    return `Run ${number}`;
  }
  if (reason.list === "scenario") {
    return `Functional scenario ${number}`;
  }
  return reason.list === "item" ? `Input item ${number}` : `Scope entry ${number}`;
}

function ReasonGroup({ step, reasons, onGoTo }: { step: WizardStepId; reasons: readonly Reason[]; onGoTo: (step: WizardStepId) => void }) {
  if (reasons.length === 0) {
    return null;
  }
  return (
    <section className="wiz-reason-group" aria-label={`Problems in ${WIZARD_STEP_LABELS[step]}`}>
      <header>
        <h5>{WIZARD_STEP_LABELS[step]}</h5>
        {step !== "review" && (
          <button type="button" onClick={() => onGoTo(step)}>
            Go to {WIZARD_STEP_LABELS[step]}
          </button>
        )}
      </header>
      <ul>
        {reasons.map((reason, index) => (
          <li key={`${reason.raw}-${index}`}>
            <span className={`wiz-issue-source wiz-issue-source--${reason.source}`}>{reason.source === "server" ? "control node" : "here"}</span>
            {reason.entry !== null && <strong>{entryLabel(step, reason)}: </strong>}
            {describeReason(reason)}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What each step runs: its replicas, the tasks it plans, how often each may be tried and how long each try may take. */
function TasksAndTries({ steps, unit }: { steps: readonly StepTasks[]; unit: string }) {
  return (
    <section className="wiz-tries" aria-label="Tasks and tries">
      <h4>Tasks and tries</h4>
      <p className="meta wiz-explain">
        Each replica is a task with a seed and tries of its own. A task that fails or times out starts over, each try with the same timeout. A new try of a
        generation step takes a new seed; a run and a monitor keep theirs. A task whose last try fails is not replaced. A monitor has one replica.
      </p>
      <div className="camp-table-wrap">
        <table className="camp-table camp-table--dense">
          <thead>
            <tr>
              <th>Step</th>
              <th>Replicas</th>
              <th>Planned tasks per {unit}</th>
              <th>Tries</th>
              <th>Timeout of each try</th>
            </tr>
          </thead>
          <tbody>
            {steps.map((row) => (
              <tr key={row.step}>
                <td>{row.label}</td>
                <td className="camp-num">{row.replicas}</td>
                {row.perFec === null ? <td>{row.inAll} in all, before the FECs</td> : <td className="camp-num">{row.perFec}</td>}
                <td>{row.tries > 1 ? `up to ${row.tries}` : "1"}</td>
                <td>{row.timeouts.join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** "1, 3 and 5". */
function listed(values: readonly number[]): string {
  return values.length > 1 ? `${values.slice(0, -1).join(", ")} and ${values[values.length - 1]}` : values.join("");
}

export interface ReviewStepProps {
  yaml: string;
  /** The campaign's steps with their replicas, planned tasks, tries and timeouts. */
  steps: readonly StepTasks[];
  /** What the tasks are planned per: a FEC, an explored FEC or an item. */
  unit: string;
  /** The tasks planned per unit in words ("2 scenes x 3 trajectory sets x 4 runs per FEC"); null for an exploration alone. */
  planned: string | null;
  /** The differing quotas of a loaded config or stored draft, which became the replicas of scene generation; null otherwise. */
  mergedQuotas: readonly number[] | null;
  validation: ValidationState;
  /** Whether the validation answers the YAML shown. */
  current: boolean;
  /** What the browser found wrong without asking the control node. */
  localReasons: readonly Reason[];
  /** What the control node found wrong, from the last check or a refused create. */
  serverReasons: readonly Reason[];
  onGoTo: (step: WizardStepId) => void;
  onCheck: () => void;
  onCreate: (start: boolean) => void;
  creating: boolean;
  createMessage: string | null;
  /** Why the campaign cannot start on the cluster's machines, or null. */
  startBlocker: string | null;
  /** The base seed the tasks' seeds count up from. */
  baseSeed: number | null;
  /**
   * Whether the campaign starts with the design space exploration: its FECs are known only once the exploration ran,
   * so the review says what each explored FEC gets instead of counting them.
   */
  explored?: boolean;
}

/** Review: the tasks and tries of each step, the generated YAML, the control node's check of it (reasons attached to their steps) and the way to create the campaign. */
export function ReviewStep({ yaml, steps, unit, planned, mergedQuotas, validation, current, localReasons, serverReasons, onGoTo, onCheck, onCreate, creating, createMessage, startBlocker, baseSeed, explored = false }: ReviewStepProps) {
  const [copied, setCopied] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const all = [...localReasons, ...serverReasons];
  const grouped = reasonsByStep(all);
  const blocked = localReasons.length > 0;
  const result = validation.result;
  const ready = validation.status === "valid" && current && !blocked;

  const copy = () => {
    void navigator.clipboard?.writeText(yaml).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => setCopied(false)
    );
  };

  return (
    <div className="wiz-step wiz-review">
      <section className={`wiz-verdict wiz-verdict--${blocked ? "invalid" : validation.status}`} aria-live="polite">
        {blocked && (
          <p>
            <strong>Not ready to check.</strong> {plural(localReasons.length, "problem")} to fix first; the control node is asked once the config is complete.
          </p>
        )}
        {!blocked && validation.status === "idle" && <p>The config has not been checked on the control node yet.</p>}
        {!blocked && validation.status === "checking" && <p role="status">Checking the config on the control node...</p>}
        {!blocked && validation.status === "valid" && result && explored && (
          <p>
            <strong>The control node accepts this config{current ? "" : " (an earlier version of it)"}.</strong> Its FECs come from the design space exploration, so how many
            there are is known only once it ran: {planned ?? "the campaign ends with the list of FECs"}
            {result.runs.length > 0 ? `, ${plural(result.runs.length, "run config")}` : ""}, base seed <code>{baseSeed ?? 0}</code>. Config hash{" "}
            <code title={result.config_hash}>{shortHash(result.config_hash, 12)}</code>.
          </p>
        )}
        {!blocked && validation.status === "valid" && result && !explored && (
          <p>
            <strong>The control node accepts this config{current ? "" : " (an earlier version of it)"}.</strong> {plural(result.fecs.length, "FEC")} selected,{" "}
            <strong>{planned}</strong>
            {result.runs.length > 0 ? `, ${plural(result.runs.length, "run config")}` : ""}, base seed <code>{baseSeed ?? 0}</code>. Config hash{" "}
            <code title={result.config_hash}>{shortHash(result.config_hash, 12)}</code>.
          </p>
        )}
        {!blocked && validation.status === "invalid" && (
          <p>
            <strong>The control node refuses this config.</strong> {plural(validation.reasons.length, "reason")}, listed with the step they belong to.
          </p>
        )}
        {!blocked && validation.status === "error" && (
          <p role="alert">
            <strong>The check did not complete.</strong> {validation.message}
          </p>
        )}
        <div className="wiz-verdict-actions">
          <button type="button" onClick={onCheck} disabled={validation.status === "checking" || blocked}>
            {validation.status === "checking" ? "Checking..." : "Check on the control node"}
          </button>
        </div>
      </section>

      {mergedQuotas && (
        <p className="wiz-notice" role="note">
          The quotas this campaign was loaded with differed ({listed(mergedQuotas)}). Replicas count the same for every FEC, so the largest,{" "}
          {mergedQuotas[mergedQuotas.length - 1]}, became the replicas of scene generation.
        </p>
      )}

      {(Object.keys(grouped) as WizardStepId[]).length > 0 && all.length > 0 && (
        <div className="wiz-reasons">
          {WIZARD_STEPS.map((step) => (
            <ReasonGroup key={step} step={step} reasons={grouped[step]} onGoTo={onGoTo} />
          ))}
        </div>
      )}

      {result && validation.status === "valid" && (!explored || result.runs.length > 0) && (
        <div className="wiz-result">
          <h4>What the control node resolved</h4>
          {!explored && (
            <>
          <div className="camp-table-wrap wiz-class-scroll">
            <table className="camp-table camp-table--dense">
              <thead>
                <tr>
                  <th>FEC</th>
                  <th>Vessels</th>
                  <th>Obstacles</th>
                </tr>
              </thead>
              <tbody>
                {(showAll ? result.fecs : result.fecs.slice(0, CLASSES_SHOWN)).map((entry) => (
                  <tr key={entry.fec_id}>
                    <td title={entry.fec_id}>
                      <span className="camp-class-name">{splitClassId(entry.fec_id).name}</span>
                      <span className="camp-class-folder">{splitClassId(entry.fec_id).folder}</span>
                    </td>
                    <td className="camp-num">{entry.vessel_count}</td>
                    <td className="camp-num">{entry.obstacle_count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.fecs.length > CLASSES_SHOWN && (
            <button type="button" onClick={() => setShowAll((value) => !value)}>
              {showAll ? "Show fewer FECs" : `Show all ${result.fecs.length} FECs`}
            </button>
          )}
            </>
          )}
          <ul className="wiz-runs-result">
            {result.runs.map((run) => (
              <li key={run.run_index}>
                <strong>{run.name ?? `Run ${run.run_index}`}</strong> repeatability {run.repeatability_tier ?? "unknown"}
                {run.warnings.map((warning) => (
                  <span key={warning} className="wiz-plan-warning">
                    {" "}
                    {warning}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        </div>
      )}

      <TasksAndTries steps={steps} unit={unit} />

      <details className="wiz-yaml" open>
        <summary>
          <span>Generated config</span>
          <span className="meta">YAML, exactly what is sent to the control node</span>
        </summary>
        <div className="wiz-yaml-bar">
          <button type="button" onClick={copy}>
            {copied ? "Copied" : "Copy YAML"}
          </button>
        </div>
        <pre className="camp-yaml" tabIndex={0} aria-label="Generated campaign config">
          {yaml}
        </pre>
      </details>

      <section className="wiz-create" aria-label="Create the campaign">
        <h4>Create</h4>
        <p className="meta wiz-explain">A campaign is created paused unless you start it at once. A paused campaign holds its jobs until you start it in the campaign's page.</p>
        <div className="wiz-create-actions">
          <button type="button" disabled={!ready || creating} onClick={() => onCreate(false)}>
            {creating ? "Creating..." : "Create paused"}
          </button>
          <button
            type="button"
            className="primary-btn accent"
            disabled={!ready || creating || startBlocker !== null}
            title={startBlocker ?? undefined}
            onClick={() => onCreate(true)}
          >
            {creating ? "Creating..." : "Create and start"}
          </button>
        </div>
        {startBlocker && (
          <div className="wiz-start-blocked" role="status">
            <p>
              <strong>The campaign cannot start yet.</strong> {startBlocker} You can create it paused and start it from its page once the machines are there.
            </p>
            <button type="button" onClick={() => onGoTo("resources")}>
              Go to Resources
            </button>
          </div>
        )}
        {!ready && !creating && (
          <p className="wiz-hint">
            {blocked
              ? "Fix the problems above first."
              : validation.status === "checking"
                ? "Waiting for the control node's check."
                : validation.status === "valid" && !current
                  ? "The config changed since the check; check it again."
                  : "The control node has to accept the config first."}
          </p>
        )}
        {createMessage && (
          <p className="error" role="alert">
            {createMessage}
          </p>
        )}
      </section>
    </div>
  );
}
