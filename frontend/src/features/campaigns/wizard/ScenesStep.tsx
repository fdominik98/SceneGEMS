import { FailureBudgetField, Field, FieldIssues, MonitorChoice, MonitorReplicasField, ReplicasField, TimeoutField } from "./fields";
import { FAILURE_BUDGET_TIPS, monitorTimeoutTip, REPLICA_TIPS, TIMEOUT_TIPS } from "./fieldTips";
import { reasonsOfEntry, splitByField } from "./reasons";
import { CAMPAIGN_STEP_OUTPUTS } from "./stepPlan";
import type { StepProps } from "./stepTypes";

/**
 * Scene generation: the monitor after the step, the replicas, timeout and failure budget of its tasks and the
 * generation's low TCPA option (a field of the config's domain section, written only while the campaign
 * generates scenes).
 */
export function ScenesStep({ draft, update, reasons }: StepProps) {
  const { domain, scenes } = draft;
  const monitored = draft.sceneMonitor === "post_hoc";
  const own = splitByField(reasonsOfEntry(reasons, null), ["monitor", "replicas", "timeout_s", "failure_budget", ...(monitored ? ["monitor_timeout_s"] : []), "enforce_low_tcpa"]);

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">A scene generation task turns a FEC into a concrete scene; its replicas do so again with other seeds.</p>
      <MonitorChoice
        name="wiz-scene-monitor"
        legend="Monitor after scene generation"
        output={CAMPAIGN_STEP_OUTPUTS.scene_generation}
        value={draft.sceneMonitor}
        onChange={(value) => update((next) => void (next.sceneMonitor = value))}
      />
      <FieldIssues reasons={own.byField.get("monitor")} />
      <div className="wiz-row">
        <ReplicasField
          id="wiz-scene-replicas"
          value={scenes.replicas}
          hint="Replicas of each FEC's scene generation task, each with a different seed."
          tip={REPLICA_TIPS.scenes}
          issues={own.byField.get("replicas")}
          onChange={(value) => update((next) => void (next.scenes.replicas = value))}
        />
        <TimeoutField
          id="wiz-scene-timeout"
          integer
          value={scenes.timeoutS}
          hint="The time limit of each try for one scene."
          tip={TIMEOUT_TIPS.scenes}
          issues={own.byField.get("timeout_s")}
          onChange={(value) => update((next) => void (next.scenes.timeoutS = value))}
        />
        <FailureBudgetField
          id="wiz-scene-budget"
          value={scenes.failureBudget}
          hint="New tries of a failed or timed-out task, for each replica."
          tip={FAILURE_BUDGET_TIPS.scenes}
          issues={own.byField.get("failure_budget")}
          onChange={(value) => update((next) => void (next.scenes.failureBudget = value))}
        />
        {monitored && (
          <TimeoutField
            id="wiz-scene-monitor-timeout"
            label="Monitor timeout"
            value={scenes.monitorTimeoutS}
            hint="The time limit of each try of the monitor."
            tip={monitorTimeoutTip(CAMPAIGN_STEP_OUTPUTS.scene_generation)}
            issues={own.byField.get("monitor_timeout_s")}
            onChange={(value) => update((next) => void (next.scenes.monitorTimeoutS = value))}
          />
        )}
        {monitored && <MonitorReplicasField id="wiz-scene-monitor-replicas" />}
      </div>
      <Field label="Enforce low TCPA" htmlFor="wiz-low-tcpa" hint="Scenes are generated with the low time to the closest point of approach enforced." tip="Every vessel pair that is at risk of collision must also reach its closest point of approach soon: within the safe temporal distance of the COLREGS constants. Off, the pair only has to be on a collision course and in sight." issues={own.byField.get("enforce_low_tcpa")}>
        <label className="wiz-check">
          <input id="wiz-low-tcpa" type="checkbox" checked={domain.enforceLowTcpa} onChange={(event) => update((next) => void (next.domain.enforceLowTcpa = event.target.checked))} />
          Generate with low TCPA
        </label>
      </Field>
      <FieldIssues reasons={own.rest} showField />
    </div>
  );
}
