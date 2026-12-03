/**
 * State this browser kept under the names the edge case generation had before 2026-12 (design space
 * exploration), carried over to the names the stores read. `main.tsx` imports this module first, so it runs
 * before any store reads its state. Running it again changes nothing.
 */

type StateStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Json = unknown;

/** Keys that are named anew, with what they hold. */
export const RENAMED_KEYS: Readonly<Record<string, string>> = {
  "scenegems:design-space-exploration": "scenegems:edge-case-generation",
  "scenegems:design-space-specification-view": "scenegems:edge-cases-specification-view",
  "scenegems:design-space-fec-view": "scenegems:edge-cases-fec-view",
  "scenegems:workbench-page:designSpaceExploration": "scenegems:workbench-page:edgeCaseGeneration",
};

const WIZARD_KEY = "scenegems:campaign-wizard";

/** Keys whose state names the step, its page or a FEC it found. */
export const KEYS_WITH_RENAMED_IDS: readonly string[] = [
  "scenegems:ui",
  "scenegems:history-view",
  "scenegems:capabilities-view",
  "scenegems:capabilities-positions",
  "scenegems:workbench-page:edgeCaseGeneration",
  "scenegems:workbench-page:sceneGeneration",
  "scenegems:workbench-page:trajectoryGeneration",
  "scenegems:workbench-page:simulation",
  WIZARD_KEY,
];

const RENAMED_IDS: Readonly<Record<string, string>> = {
  design_space_exploration: "edge_case_generation",
  designSpaceExploration: "edgeCaseGeneration",
};

function isRecord(value: Json): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An id as it is named now: the step, its page, a FEC it found, or an id with one of them as a part (`<entry>:<step>`, `<part>/<card>`). Any other text stays. */
export function renamedId(text: string): string {
  if (text.includes(" ")) {
    return text; // prose, which may say the old name
  }
  return text
    .replace(/(^|:)explored\/(?=\d)/g, "$1generated/")
    .split(/([:/])/)
    .map((part) => (Object.hasOwn(RENAMED_IDS, part) ? RENAMED_IDS[part] : part))
    .join("");
}

/** The value with every id in it as it is named now, keys included. */
export function withRenamedIds(value: Json): Json {
  if (typeof value === "string") {
    return renamedId(value);
  }
  if (Array.isArray(value)) {
    return value.map(withRenamedIds);
  }
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [renamedId(key), withRenamedIds(entry)]));
  }
  return value;
}

const WIZARD_PAGE = { before: "exploration", now: "edgeCaseGeneration" };

/** A stored wizard with its page and the section of its draft as they are named now (both were `exploration`). */
export function withRenamedWizardPage(stored: Json): Json {
  if (!isRecord(stored) || !isRecord(stored.state)) {
    return stored;
  }
  const pageOf = (page: Json) => (page === WIZARD_PAGE.before ? WIZARD_PAGE.now : page);
  const state: Record<string, Json> = { ...stored.state };
  if ("step" in state) {
    state.step = pageOf(state.step);
  }
  if (Array.isArray(state.visited)) {
    state.visited = state.visited.map(pageOf);
  }
  if (isRecord(state.draft) && WIZARD_PAGE.before in state.draft) {
    const { [WIZARD_PAGE.before]: section, ...draft } = state.draft;
    state.draft = { [WIZARD_PAGE.now]: section, ...draft };
  }
  return { ...stored, state };
}

function rewrite(storage: StateStorage, key: string, change: (value: Json) => Json): void {
  const raw = storage.getItem(key);
  if (raw === null) {
    return;
  }
  let value: Json;
  try {
    value = JSON.parse(raw) as Json;
  } catch {
    return; // not JSON: the store that reads it falls back to its default
  }
  const text = JSON.stringify(change(value));
  if (text !== JSON.stringify(value)) {
    storage.setItem(key, text);
  }
}

/** Carries what `storage` holds under the former names over to the present ones. */
export function carryOverRenamedState(storage: StateStorage): void {
  for (const [before, now] of Object.entries(RENAMED_KEYS)) {
    const raw = storage.getItem(before);
    if (raw === null) {
      continue;
    }
    if (storage.getItem(now) === null) {
      storage.setItem(now, raw);
    }
    storage.removeItem(before);
  }
  for (const key of KEYS_WITH_RENAMED_IDS) {
    rewrite(storage, key, (value) => withRenamedIds(key === WIZARD_KEY ? withRenamedWizardPage(value) : value));
  }
}

try {
  if (typeof window !== "undefined") {
    carryOverRenamedState(window.localStorage);
  }
} catch {
  // No storage, or a full one: the stores start from their defaults
}
