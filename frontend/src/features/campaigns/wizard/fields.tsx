import { useId, useState, type ReactNode } from "react";
import type { CatalogParameter, StepMonitor } from "../../../domain/cluster/campaignApi";
import { plural } from "../campaignFormat";
import type { Reason } from "./reasons";
import { constraintText, defaultText, MONITOR_REPLICAS_TIP, monitorTip, parameterTip } from "./fieldTips";
import { MAX_FAILURE_BUDGET, MAX_REPLICAS } from "./wizardState";

/**
 * Form pieces of the wizard: labelled fields with their reasons, number inputs, and an input for each catalog parameter type.
 * Every field explains itself in a tooltip on its name (`has-tip`), whether or not the wizard shows its explanations.
 */

/** A name whose tooltip says what it means; plain text without a tip. */
export function Tip({ tip, children }: { tip?: string; children: ReactNode }) {
  if (!tip) {
    return <>{children}</>;
  }
  return (
    <span className="has-tip" title={tip}>
      {children}
    </span>
  );
}

export function FieldIssues({ reasons, showField = false }: { reasons: readonly Reason[] | undefined; showField?: boolean }) {
  if (!reasons || reasons.length === 0) {
    return null;
  }
  return (
    <ul className="wiz-issues" role="alert">
      {reasons.map((reason, index) => (
        <li key={`${reason.raw}-${index}`} className={`wiz-issue wiz-issue--${reason.source}`}>
          {reason.source === "server" && <span className="wiz-issue-source">control node</span>}
          {showField && reason.field ? `${reason.field}: ` : ""}
          {reason.message}
        </li>
      ))}
    </ul>
  );
}

const MONITOR_CHOICES: { value: StepMonitor; label: string; hint: (output: string) => string }[] = [
  { value: "empty", label: "No monitor", hint: (output) => `The ${output} are kept without a monitor result summary.` },
  { value: "post_hoc", label: "Post hoc monitor", hint: (output) => `The COLREGS monitor judges the ${output} after the step.` },
];

/** The monitor after a generation step: none, or the post hoc monitor that judges what the step produced. */
export function MonitorChoice({ name, legend, output, value, onChange }: { name: string; legend: string; output: string; value: StepMonitor; onChange: (value: StepMonitor) => void }) {
  return (
    <fieldset className="wiz-choice">
      <legend>
        <Tip tip={monitorTip(output)}>{legend}</Tip>
      </legend>
      {MONITOR_CHOICES.map((choice) => (
        <label key={choice.value} className={`wiz-option${value === choice.value ? " wiz-option--on" : ""}`} title={choice.hint(output)}>
          <input type="radio" name={name} checked={value === choice.value} onChange={() => onChange(choice.value)} />
          <span>
            <strong>{choice.label}</strong>
            <span className="wiz-hint">{choice.hint(output)}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  /** The tooltip of the field's name: what it does. The hint when left out and the hint is text. */
  tip?: string;
  issues?: readonly Reason[];
  htmlFor?: string;
  children: ReactNode;
  /** Lay the label and the input side by side. */
  inline?: boolean;
}

export function Field({ label, hint, tip, issues, htmlFor, children, inline }: FieldProps) {
  const invalid = issues !== undefined && issues.length > 0;
  const explained = tip ?? (typeof hint === "string" ? hint : undefined);
  return (
    <div className={`wiz-field${inline ? " wiz-field--inline" : ""}${invalid ? " wiz-field--invalid" : ""}`}>
      <label className="wiz-label" htmlFor={htmlFor}>
        <Tip tip={explained}>{label}</Tip>
      </label>
      <div className="wiz-control">
        {children}
        {hint && <p className="wiz-hint wiz-field-hint">{hint}</p>}
        <FieldIssues reasons={issues} />
      </div>
    </div>
  );
}

function formatNumber(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "" : String(value);
}

export interface NumberFieldProps {
  id?: string;
  value: number | null | undefined;
  onChange: (value: number | null) => void;
  integer?: boolean;
  min?: number;
  max?: number;
  placeholder?: string;
  invalid?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  /** What the value does, for assistive technology (the tooltip of the field's name says it on hover). */
  ariaDescription?: string;
  suffix?: string;
}

/** A number input that keeps what is typed until it reads as a number; an empty box is null. */
export function NumberField({ id, value, onChange, integer, min, max, placeholder, invalid, disabled, ariaLabel, ariaDescription, suffix }: NumberFieldProps) {
  const [draft, setDraft] = useState(formatNumber(value));
  const [seen, setSeen] = useState(value);
  if (value !== seen) {
    // Follow a change made elsewhere (a reset), not the user's own typing
    setSeen(value);
    const typed = draft.trim() === "" ? null : Number(draft);
    if (typed !== (value ?? null)) {
      setDraft(formatNumber(value));
    }
  }

  const commit = (text: string) => {
    setDraft(text);
    if (text.trim() === "") {
      onChange(null);
      return;
    }
    const parsed = Number(text);
    if (Number.isFinite(parsed) && (!integer || Number.isInteger(parsed))) {
      onChange(parsed);
    }
  };

  const typed = draft.trim() === "" ? null : Number(draft);
  const unreadable = typed !== null && (!Number.isFinite(typed) || (integer === true && !Number.isInteger(typed)));
  return (
    <span className="wiz-number">
      <input
        id={id}
        type="number"
        inputMode={integer ? "numeric" : "decimal"}
        step={integer ? 1 : "any"}
        min={min}
        max={max}
        value={draft}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-description={ariaDescription}
        aria-invalid={invalid || unreadable ? true : undefined}
        className={invalid || unreadable ? "wiz-input-invalid" : undefined}
        onChange={(event) => commit(event.target.value)}
      />
      {suffix && <span className="wiz-unit">{suffix}</span>}
    </span>
  );
}

export interface StepLimitFieldProps {
  id: string;
  value: number | null;
  onChange: (value: number | null) => void;
  /** What the field does, for its tooltip. */
  tip: string;
  hint?: ReactNode;
  issues?: readonly Reason[];
}

/** The time limit of each try of a step's task, in seconds; `placeholder` says what an empty box means. */
export function TimeoutField({ id, label = "Timeout", value, onChange, tip, hint, issues, integer, placeholder }: StepLimitFieldProps & { label?: string; integer?: boolean; placeholder?: string }) {
  return (
    <Field label={label} htmlFor={id} hint={hint} tip={tip} issues={issues}>
      <NumberField id={id} integer={integer} min={integer ? 1 : 0} suffix="s" placeholder={placeholder} value={value} invalid={(issues?.length ?? 0) > 0} onChange={onChange} />
    </Field>
  );
}

/** A step's replicas: the tasks of it, each with a seed and tries of its own. */
export function ReplicasField({ id, value, onChange, tip, hint, issues }: StepLimitFieldProps) {
  return (
    <Field label="Replicas" htmlFor={id} hint={hint} tip={tip} issues={issues}>
      <NumberField id={id} integer min={1} max={MAX_REPLICAS} value={value} invalid={(issues?.length ?? 0) > 0} onChange={onChange} />
    </Field>
  );
}

/** The replicas of a step's monitor, which are always one: shown, not set. */
export function MonitorReplicasField({ id }: { id: string }) {
  return (
    <Field label="Monitor replicas" htmlFor={id} hint="Always 1: a monitor judges each output once." tip={MONITOR_REPLICAS_TIP}>
      <NumberField id={id} integer value={1} disabled onChange={() => undefined} />
    </Field>
  );
}

/** A step's failure budget: the new tries a failed or timed-out task gets, with the tries that makes beside it. */
export function FailureBudgetField({ id, value, onChange, tip, hint, issues }: StepLimitFieldProps) {
  const inRange = value !== null && value >= 0 && value <= MAX_FAILURE_BUDGET;
  const note = inRange ? `up to ${plural(value + 1, "try", "tries")}` : undefined;
  return (
    <Field label="Failure budget" htmlFor={id} hint={hint} tip={tip} issues={issues}>
      <NumberField id={id} integer min={0} max={MAX_FAILURE_BUDGET} suffix={note} ariaDescription={note} value={value} invalid={(issues?.length ?? 0) > 0} onChange={onChange} />
    </Field>
  );
}

function MapInput({ value, onChange }: { value: Record<string, number>; onChange: (value: Record<string, number> | undefined) => void }) {
  const entries = Object.entries(value);
  const [draft, setDraft] = useState<{ key: string; value: number | null }[]>(() => entries.map(([key, number]) => ({ key, value: number })));
  const update = (next: { key: string; value: number | null }[]) => {
    setDraft(next);
    const result: Record<string, number> = {};
    for (const row of next) {
      if (row.key.trim() && row.value !== null) {
        result[row.key.trim()] = row.value;
      }
    }
    onChange(Object.keys(result).length > 0 ? result : undefined);
  };
  return (
    <div className="wiz-map">
      {draft.map((row, index) => (
        <div key={index} className="wiz-map-row">
          <input
            type="text"
            value={row.key}
            placeholder="name"
            aria-label={`Name ${index + 1}`}
            onChange={(event) => update(draft.map((item, at) => (at === index ? { ...item, key: event.target.value } : item)))}
          />
          <NumberField value={row.value} ariaLabel={`Value ${index + 1}`} onChange={(next) => update(draft.map((item, at) => (at === index ? { ...item, value: next } : item)))} />
          <button type="button" onClick={() => update(draft.filter((_item, at) => at !== index))} aria-label={`Remove ${row.key || `row ${index + 1}`}`}>
            Remove
          </button>
        </div>
      ))}
      <button type="button" className="wiz-add" onClick={() => setDraft([...draft, { key: "", value: null }])}>
        Add a value
      </button>
    </div>
  );
}

export interface ParameterInputProps {
  parameter: CatalogParameter;
  value: unknown;
  /** Undefined takes the parameter out of the config. */
  onChange: (value: unknown) => void;
  issues?: readonly Reason[];
  /** What a missing value means when the catalog gives no default (for example "derived from the scene"). */
  absentText?: string;
}

function tuple(value: unknown, size: number): (number | null)[] {
  const list = Array.isArray(value) ? (value as unknown[]) : [];
  return Array.from({ length: size }, (_unused, index) => (typeof list[index] === "number" ? (list[index] as number) : null));
}

/** An input for one catalog parameter, by its type; an empty box leaves the parameter out. */
export function ParameterInput({ parameter, value, onChange, issues, absentText }: ParameterInputProps) {
  const id = useId();
  const fallback = defaultText(parameter);
  const placeholder = fallback ?? (parameter.required ? "required" : (absentText ?? "left out"));
  const constraints = constraintText(parameter);
  const tip = parameterTip(parameter, absentText);
  const hint = (
    <>
      {parameter.description}
      {constraints && <span className="wiz-constraint"> ({constraints})</span>}
      {fallback !== undefined && <span className="wiz-constraint"> Default {fallback}.</span>}
    </>
  );
  const label = (
    <>
      {parameter.key}
      {parameter.required && <span className="wiz-required" title="Required"> *</span>}
    </>
  );
  const invalid = issues !== undefined && issues.length > 0;
  let control: ReactNode;
  switch (parameter.type) {
    case "number":
    case "integer":
      control = (
        <NumberField
          id={id}
          value={typeof value === "number" ? value : null}
          integer={parameter.type === "integer"}
          min={parameter.minimum ?? undefined}
          max={parameter.maximum ?? undefined}
          placeholder={placeholder}
          suffix={parameter.unit ?? undefined}
          invalid={invalid}
          onChange={(next) => onChange(next === null ? undefined : next)}
        />
      );
      break;
    case "boolean":
      control = (
        <select id={id} value={typeof value === "boolean" ? String(value) : ""} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value === "true")}>
          <option value="">{fallback !== undefined ? `Default (${fallback})` : "Left out"}</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      );
      break;
    case "string":
      control = parameter.choices && parameter.choices.length > 0 ? (
        <select id={id} value={typeof value === "string" ? value : ""} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)}>
          <option value="">{fallback !== undefined ? `Default (${fallback})` : "Left out"}</option>
          {parameter.choices.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : (
        <input id={id} type="text" value={typeof value === "string" ? value : ""} placeholder={placeholder} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value)} />
      );
      break;
    case "number_pair":
    case "number_triple": {
      const size = parameter.type === "number_pair" ? 2 : 3;
      const parts = tuple(value, size);
      const axes = size === 2 ? ["x", "y"] : ["east", "north", "up"];
      control = (
        <span className="wiz-tuple">
          {parts.map((part, index) => (
            <span key={axes[index]} className="wiz-tuple-part">
              <span className="wiz-axis">{axes[index]}</span>
              <NumberField
                id={index === 0 ? id : undefined}
                value={part}
                ariaLabel={`${parameter.key} ${axes[index]}`}
                invalid={invalid}
                onChange={(next) => {
                  const updated = parts.map((item, at) => (at === index ? next : item));
                  onChange(updated.every((item) => item === null) ? undefined : updated.map((item) => item ?? 0));
                }}
              />
            </span>
          ))}
          {parameter.unit && <span className="wiz-unit">{parameter.unit}</span>}
        </span>
      );
      break;
    }
    case "number_map":
      control = <MapInput value={(value as Record<string, number> | undefined) ?? {}} onChange={onChange} />;
      break;
    default:
      control = <span className="meta">This value is set in the YAML.</span>;
  }
  return (
    <Field label={label} htmlFor={id} hint={hint} tip={tip} issues={issues}>
      {control}
    </Field>
  );
}
