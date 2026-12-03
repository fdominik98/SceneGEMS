import { useMemo, useState } from "react";
import { useHistoryStore } from "../historyStore";
import { saveFigures } from "./exportFigure";
import { gridKey, withGrid } from "./figureGrid";
import type { Figure } from "./figureTypes";

/** The figures in the grids that were chosen for them. */
export function useLaidOutFigures(figures: readonly Figure[]): Figure[] {
  const grids = useHistoryStore((state) => state.figureGrids);
  return useMemo(() => figures.map((figure) => withGrid(figure, grids[gridKey(figure)])), [figures, grids]);
}

/** Saves figures in one archive under a name, and says whether it is at it and why it did not. */
export function useSaveFigures(figures: readonly Figure[], name: string): { busy: boolean; error: string | null; saveAll: () => Promise<void> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveAll = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveFigures(figures, name);
    } catch (caught) {
      setError(`The figures were not saved: ${caught instanceof Error ? caught.message : String(caught)}`);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, saveAll };
}
