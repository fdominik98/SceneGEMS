import type { CatalogParameter } from "../../../domain/cluster/campaignApi";

/**
 * The words of the wizard's tooltips that are built from data: a catalog description as a sentence, a catalog
 * parameter's bounds and default, the monitor choice after a generation step. Pure, so the fields and the tests
 * read the same text.
 */

/** A catalog description ("time step of the generated trajectories") as a sentence of a tooltip. */
export function sentence(text: string | null | undefined): string {
  const trimmed = (text ?? "").trim();
  if (!trimmed) {
    return "";
  }
  const capital = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** The tooltip of the monitor choice after a generation step. */
export function monitorTip(output: string): string {
  return `Whether the COLREGS monitor judges the ${output} once the step is done. Its monitor result summary (the rules each vessel pair passed or failed) shows in Campaign History and Results; the case goes on either way. It adds monitoring jobs to the campaign.`;
}

/** A catalog parameter's bounds in words ("at least 1, at most 10"). */
export function constraintText(parameter: CatalogParameter): string {
  const parts: string[] = [];
  if (parameter.minimum !== null && parameter.minimum !== undefined) {
    parts.push(`at least ${parameter.minimum}`);
  }
  if (parameter.exclusive_minimum !== null && parameter.exclusive_minimum !== undefined) {
    parts.push(`above ${parameter.exclusive_minimum}`);
  }
  if (parameter.maximum !== null && parameter.maximum !== undefined) {
    parts.push(`at most ${parameter.maximum}`);
  }
  return parts.join(", ");
}

/** A catalog parameter's default as text; undefined when it has none. */
export function defaultText(parameter: CatalogParameter): string | undefined {
  const { default: fallback } = parameter;
  if (fallback === null || fallback === undefined) {
    return undefined;
  }
  if (typeof fallback === "object") {
    return Array.isArray(fallback) ? fallback.join(", ") : undefined;
  }
  return String(fallback);
}

/** The tooltip of a catalog parameter: its description, unit, bounds and what an empty box means. */
export function parameterTip(parameter: CatalogParameter, absentText?: string): string {
  const parts = [sentence(parameter.description)];
  const constraints = constraintText(parameter);
  if (parameter.unit || constraints) {
    parts.push(sentence([parameter.unit ? `In ${parameter.unit}` : "", constraints].filter(Boolean).join(", ")));
  }
  const fallback = defaultText(parameter);
  if (parameter.required) {
    parts.push("Required.");
  } else if (fallback !== undefined) {
    parts.push(`Empty keeps the default, ${fallback}${parameter.unit ? ` ${parameter.unit}` : ""}.`);
  } else {
    parts.push(sentence(`Empty leaves it out${absentText ? `: ${absentText}` : ""}`));
  }
  return parts.filter(Boolean).join(" ");
}
