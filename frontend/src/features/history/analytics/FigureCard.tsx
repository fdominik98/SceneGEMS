import { useMemo, useState } from "react";
import { useHistoryStore } from "../historyStore";
import { FIGURE_FORMATS, FORMAT_INFO, saveDiagrams, saveFigure, type FigureFormat } from "./exportFigure";
import { figureDiagrams } from "./figureDiagrams";
import { FigureDrawing } from "./FigureDrawing";
import { gridChoices, gridKey } from "./figureGrid";
import { figureTable } from "./figureTable";
import type { FigureTimeline } from "./figureTimeline";
import type { Figure } from "./figureTypes";

function FigureTableView({ figure }: { figure: Figure }) {
  const table = useMemo(() => figureTable(figure), [figure]);
  return (
    <div className="camp-table-wrap figure-table">
      <table className="camp-table camp-table--dense" aria-label={`The numbers of ${figure.title}`}>
        <thead>
          <tr>
            {table.columns.map((column, index) => (
              <th key={index} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, at) => (
                <td key={at}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What is shown and saved of a figure of several diagrams, beside one of them by its id. */
const ALL = "";
const EACH = "each";

/**
 * One figure: its title, what it shows, its drawing with the values under the pointer or its numbers as a table, and its
 * files. A figure of several diagrams offers which of them are shown and saved, and the grid they are in. With a timeline
 * the drawing has a play head.
 */
export function FigureCard({ figure, timeline }: { figure: Figure; timeline?: FigureTimeline }) {
  const [asTable, setAsTable] = useState(false);
  const [busy, setBusy] = useState<FigureFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState(ALL);
  const diagrams = useMemo(() => figureDiagrams(figure), [figure]);
  const setGrid = useHistoryStore((state) => state.setFigureGrid);
  // A diagram is known by what its figure's id does not say, so it stays with another measure; it may be gone with the next choice of rules or groups
  const keyOf = (diagram: Figure) => diagram.id.slice(figure.id.length);
  const one = diagrams.find((diagram) => keyOf(diagram) === choice);
  const each = choice === EACH && diagrams.length > 0;
  const shown = one ?? figure;

  const save = async (format: FigureFormat) => {
    setBusy(format);
    setError(null);
    try {
      await (each ? saveDiagrams(figure, diagrams, format) : saveFigure(shown, format));
    } catch (caught) {
      setError(`The figure was not saved: ${caught instanceof Error ? caught.message : String(caught)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className={`figure-card${figure.wide ? " figure-card--wide" : ""}`} aria-label={figure.title}>
      <header className="figure-head">
        <h5>{figure.title}</h5>
        <div className="figure-actions">
          {diagrams.length > 0 && (
            <select value={each ? EACH : one ? keyOf(one) : ALL} onChange={(event) => setChoice(event.target.value)} aria-label={`Diagrams of ${figure.title}`} title="Which of the diagrams are shown and saved">
              <option value={ALL}>All diagrams in one</option>
              <option value={EACH}>Each diagram as a file</option>
              <optgroup label="One diagram">
                {diagrams.map((diagram, index) => (
                  <option key={diagram.id} value={keyOf(diagram)}>
                    {figure.panels[index]?.title ?? `Diagram ${index + 1}`}
                  </option>
                ))}
              </optgroup>
            </select>
          )}
          {diagrams.length > 0 && !one && (
            <select
              value={figure.grid ?? ""}
              onChange={(event) => setGrid(gridKey(figure), event.target.value === "" ? null : Number(event.target.value))}
              aria-label={`Grid of ${figure.title}`}
              title="How the diagrams are laid out, on the page and in the files"
            >
              <option value="">Automatic grid</option>
              {gridChoices(figure).map(({ columns, label }) => (
                <option key={columns} value={columns}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <button type="button" aria-pressed={asTable} onClick={() => setAsTable((value) => !value)}>
            Table
          </button>
          {FIGURE_FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              disabled={busy !== null}
              onClick={() => void save(format)}
              aria-label={each ? `Save each diagram of ${figure.title} as ${FORMAT_INFO[format].label}` : `Save ${shown.title} as ${FORMAT_INFO[format].label}`}
              title={`${each ? `Save each of the ${diagrams.length} diagrams as ${FORMAT_INFO[format].label}, in a ZIP archive` : `Save as ${FORMAT_INFO[format].label}`}. ${FORMAT_INFO[format].tip}`}
            >
              {busy === format ? `${FORMAT_INFO[format].label}...` : FORMAT_INFO[format].label}
            </button>
          ))}
        </div>
      </header>
      <p className="meta figure-note">{figure.note}</p>
      {error && (
        <p className="meta warning" role="alert">
          {error}
        </p>
      )}
      {asTable ? <FigureTableView figure={shown} /> : <FigureDrawing figure={shown} timeline={timeline} />}
    </article>
  );
}
