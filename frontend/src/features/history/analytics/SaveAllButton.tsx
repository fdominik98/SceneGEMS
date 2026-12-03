import type { Figure } from "./figureTypes";

/** Saves every figure in one archive; `of` says which they are. */
export function SaveAllButton({ figures, of, busy, onSave }: { figures: readonly Figure[]; of: string; busy: boolean; onSave: () => void }) {
  return (
    <button type="button" className="analytics-save" onClick={onSave} disabled={busy} title={`${of} as SVG, paper SVG, PDF and PNG, in a ZIP archive`}>
      {busy ? "Making the files..." : `Save all ${figures.length} figures`}
    </button>
  );
}
