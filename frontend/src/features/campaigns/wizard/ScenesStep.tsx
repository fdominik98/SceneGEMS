import { Field, FieldIssues, MonitorChoice, NumberField } from "./fields";
import { reasonsOfEntry, splitByField } from "./reasons";
import { CAMPAIGN_STEP_OUTPUTS } from "./stepPlan";
import type { StepProps } from "./stepTypes";

/**
 * Scene generation: the monitor after the step and the generation's own settings. The timeout and the low TCPA option
 * are fields of the config's domain section, written only while the campaign generates scenes.
 */
export function ScenesStep({ draft, update, reasons }: StepProps) {
  const { domain } = draft;
  const own = splitByField(reasonsOfEntry(reasons, null), ["monitor", "scene_generation_timeout_s", "enforce_low_tcpa"]);

  return (
    <div className="wiz-step">
      <p className="meta wiz-explain">Scene generation turns each FEC of the input into concrete scenes, one per case.</p>
      <MonitorChoice
        name="wiz-scene-monitor"
        legend="Monitor after scene generation"
        output={CAMPAIGN_STEP_OUTPUTS.scene_generation}
        value={draft.sceneMonitor}
        onChange={(value) => update((next) => void (next.sceneMonitor = value))}
      />
      <FieldIssues reasons={own.byField.get("monitor")} />
      <div className="wiz-row">
        <Field label="Scene generation timeout" htmlFor="wiz-scene-timeout" hint="The generation's own time limit for one scene." tip="How long the scene generator may sample for one scene. A scene that does not satisfy its FEC when the time is up is not valid: the case is dropped and counts against the FEC's failure budget." issues={own.byField.get("scene_generation_timeout_s")}>
          <NumberField
            id="wiz-scene-timeout"
            integer
            min={1}
            suffix="s"
            value={domain.sceneGenerationTimeoutS}
            invalid={own.byField.has("scene_generation_timeout_s")}
            onChange={(value) => update((next) => void (next.domain.sceneGenerationTimeoutS = value))}
          />
        </Field>
        <Field label="Enforce low TCPA" htmlFor="wiz-low-tcpa" hint="Scenes are generated with the low time to the closest point of approach enforced." tip="Every vessel pair that is at risk of collision must also reach its closest point of approach soon: within the safe temporal distance of the COLREGS constants. Off, the pair only has to be on a collision course and in sight." issues={own.byField.get("enforce_low_tcpa")}>
          <label className="wiz-check">
            <input id="wiz-low-tcpa" type="checkbox" checked={domain.enforceLowTcpa} onChange={(event) => update((next) => void (next.domain.enforceLowTcpa = event.target.checked))} />
            Generate with low TCPA
          </label>
        </Field>
      </div>
      <FieldIssues reasons={own.rest} showField />
    </div>
  );
}
