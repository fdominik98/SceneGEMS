import { Disclosure } from "../../../components/Disclosure";
import { Field, FieldIssues, NumberField, Tip } from "./fields";
import { reasonsOfEntry, splitByField } from "./reasons";
import type { StepProps } from "./stepTypes";
import type { RetentionPolicy } from "./wizardState";

const RETENTION: { value: RetentionPolicy; label: string; description: string }[] = [
  { value: "all", label: "Keep everything", description: "Every artifact of every task is kept." },
  { value: "failures", label: "Keep failures", description: "Trajectories and state logs are kept only for failed monitor result summaries and failed tasks." },
  { value: "verdicts_only", label: "Monitor result summaries only", description: "No artifacts once a task has its monitor result summaries. A recorded run cannot be replayed afterwards." },
];

/** Policy: what is kept, the campaign seed and the conditions that end the campaign early. */
export function PolicyStep({ draft, update, reasons }: StepProps) {
  const { policy } = draft;
  const own = splitByField(reasonsOfEntry(reasons, null), ["retention", "keep_frames", "seed", "stop"]);
  const stopIssues = (key: string) => own.byField.get("stop")?.filter((reason) => reason.field === `stop.${key}`);

  return (
    <div className="wiz-step">
      <fieldset className="wiz-choice">
        <legend>
          <Tip tip="What the control node keeps of each task once it has its monitor result summaries. Keeping less saves disk space; what is not kept cannot be opened, exported or replayed later.">Retention</Tip>
        </legend>
        {RETENTION.map((option) => (
          <label key={option.value} className={`wiz-option${policy.retention === option.value ? " wiz-option--on" : ""}`} title={option.description}>
            <input type="radio" name="wiz-retention" checked={policy.retention === option.value} onChange={() => update((next) => void (next.policy.retention = option.value))} />
            <span>
              <strong>{option.label}</strong>
              <span className="wiz-hint">{option.description}</span>
            </span>
          </label>
        ))}
        <FieldIssues reasons={own.byField.get("retention")} />
      </fieldset>

      <div className="wiz-row">
        <Field label="Monitor frames" htmlFor="wiz-frames" hint="Store the monitor's frames of each run as artifacts. They are large; without them a recorded run's frames are computed on demand." tip="Store the frames the COLREGS monitor computed for every run as artifacts. They take much disk space; without them, a recorded run's frames are computed again when it is opened." issues={own.byField.get("keep_frames")}>
          <label className="wiz-check">
            <input id="wiz-frames" type="checkbox" checked={policy.keepFrames} onChange={(event) => update((next) => void (next.policy.keepFrames = event.target.checked))} />
            Keep the frames
          </label>
        </Field>
        <Field
          label="Base seed"
          htmlFor="wiz-seed"
          hint="Replica r of a FEC's first step runs with this seed + r (an input item also adds its number). Replica j of a later step takes the seed of the task before plus j x 100 (trajectory generation) or j x 10,000 (runs without a seed of their own), so replica 0 keeps it. The same seed gives the same tasks."
          issues={own.byField.get("seed")}
        >
          <NumberField id="wiz-seed" integer min={0} max={2147483647} value={policy.seed} invalid={own.byField.has("seed")} onChange={(value) => update((next) => void (next.policy.seed = value))} />
        </Field>
      </div>

      <Disclosure
        id="wizard:policy:stop"
        title="Stop conditions"
        hint="optional, none set by default"
        forceOpen={own.byField.has("stop")}
        headingLevel={4}
      >
        <p className="meta wiz-explain">Optional. The first one reached ends the campaign: no new tasks of the first step after the task limit, a drain after the failed monitor result summary limit or the duration.</p>
        <div className="wiz-row">
          <Field label="Max tasks of the first step" htmlFor="wiz-max-tasks" hint="No new tasks of the first step after this many, over all FECs." tip="The campaign starts no new task of its first step once this many were started, counted over all FECs. The later tasks that follow from those started still run. Empty: no limit." issues={stopIssues("max_tasks")}>
            <NumberField id="wiz-max-tasks" integer min={1} value={policy.maxTasks} placeholder="no limit" onChange={(value) => update((next) => void (next.policy.maxTasks = value))} />
          </Field>
          <Field label="Most failed monitor result summaries" htmlFor="wiz-max-failed" hint="Drain once this many monitor result summaries failed." tip="The campaign drains once this many monitor result summaries failed, over every monitored step (scenes and trajectory sets count too): it starts nothing new and the running tasks finish. Empty: no limit." issues={stopIssues("max_failed_verdicts")}>
            <NumberField id="wiz-max-failed" integer min={1} value={policy.maxFailedVerdicts} placeholder="no limit" onChange={(value) => update((next) => void (next.policy.maxFailedVerdicts = value))} />
          </Field>
          <Field label="Longest run" htmlFor="wiz-max-duration" hint="Drain after the campaign has run this long." tip="The campaign drains once it has run this many seconds since it started: it starts nothing new and the running tasks finish. Empty: no limit." issues={stopIssues("max_duration_s")}>
            <NumberField id="wiz-max-duration" min={1} suffix="s" value={policy.maxDurationS} placeholder="no limit" onChange={(value) => update((next) => void (next.policy.maxDurationS = value))} />
          </Field>
        </div>
      </Disclosure>
      <FieldIssues reasons={own.rest} showField />
    </div>
  );
}
