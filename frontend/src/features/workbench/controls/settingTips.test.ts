import { describe, expect, it } from "vitest";
import { TRAJECTORY_GENERATION_PARAM_DEFAULTS } from "../../../domain/trajectoryGeneration/trajectoryGenerationStore";
import * as tips from "./settingTips";

/** Every text of the module, from plain strings and the maps of texts. */
function allTexts(): [string, string][] {
  const texts: [string, string][] = [];
  for (const [name, value] of Object.entries(tips)) {
    if (typeof value === "string") {
      texts.push([name, value]);
    } else if (Array.isArray(value)) {
      value.forEach((field: { key: string; title: string }) => texts.push([`${name}.${field.key}`, field.title]));
    } else if (value && typeof value === "object") {
      Object.entries(value).forEach(([key, text]) => texts.push([`${name}.${key}`, String(text)]));
    }
  }
  return texts;
}

describe("the explanations of the workbench settings", () => {
  it("explain every setting of the planner's form", () => {
    expect(tips.TRAJECTORY_PARAM_FIELDS.map((field) => field.key).sort()).toEqual(Object.keys(TRAJECTORY_GENERATION_PARAM_DEFAULTS).sort());
    for (const field of tips.TRAJECTORY_PARAM_FIELDS) {
      expect(field.title.length, field.key).toBeGreaterThan(40);
    }
  });

  it("are sentences in the console's style: no em dash, no arrow, ending with a full stop", () => {
    const texts = allTexts();
    expect(texts.length).toBeGreaterThan(25);
    for (const [name, text] of texts) {
      expect(text, name).not.toMatch(/—|->/);
      expect(text.trim(), name).toMatch(/\.$/);
      expect(text, name).not.toMatch(/\ban FEC\b/);
    }
  });

  it("say the unit of a value that has one", () => {
    for (const field of tips.TRAJECTORY_PARAM_FIELDS.filter((entry) => entry.unit === "s" || entry.unit === "m")) {
      expect(field.title, field.key).toMatch(field.unit === "s" ? /seconds/i : /meters/i);
    }
    expect(tips.WIND_TITLES.east).toMatch(/m\/s/);
    expect(tips.WAVE_TITLES.amplitude).toMatch(/meters/);
  });
});
