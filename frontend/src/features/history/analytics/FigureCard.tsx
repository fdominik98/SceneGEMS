import { memo, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { FIGURE_FORMATS, FORMAT_INFO, saveDiagrams, saveFigure, type FigureFormat } from "./exportFigure";
import { pageColor } from "./figureColors";
import { figureDiagrams } from "./figureDiagrams";
import { layoutFigure } from "./figureLayout";
import { hitAt, seriesColor, type FigureScene, type Hit, type Shape } from "./figureScene";
import { pathData } from "./figureSvg";
import { figureTable } from "./figureTable";
import type { Figure } from "./figureTypes";

/** The width a figure is laid out at until its place on the page is measured. */
const FIRST_WIDTH = 480;
const MIN_WIDTH = 260;

function ShapeView({ shape }: { shape: Shape }) {
  if (shape.kind === "text") {
    return (
      <text x={shape.x} y={shape.y} fontSize={shape.size} textAnchor={shape.anchor} style={{ fill: pageColor(shape.color) }} transform={shape.rotated ? `rotate(-90 ${shape.x} ${shape.y})` : undefined}>
        {shape.text}
      </text>
    );
  }
  return (
    <path
      d={pathData(shape.commands)}
      style={{ fill: shape.fill ? pageColor(shape.fill) : "none", fillOpacity: shape.fillOpacity, stroke: shape.stroke ? pageColor(shape.stroke) : "none", strokeWidth: shape.strokeWidth }}
      strokeLinejoin="round"
    />
  );
}

const Shapes = memo(function Shapes({ scene }: { scene: FigureScene }) {
  return (
    <>
      {scene.shapes.map((shape, index) => (
        <ShapeView key={index} shape={shape} />
      ))}
    </>
  );
});

function Tooltip({ hit, figure, width }: { hit: Hit; figure: Figure; width: number }) {
  // The tooltip stays inside the figure: to the left of a mark in its right half
  const left = hit.anchorX > width / 2;
  return (
    <div className="figure-tooltip" role="tooltip" data-side={left ? "left" : "right"} style={{ left: hit.anchorX, top: hit.anchorY }}>
      <p className="figure-tooltip-title">{hit.title}</p>
      <dl>
        {hit.rows.map((row, index) => (
          <div key={index}>
            <dt>
              {row.series !== null && figure.series.length > 1 && <span className="figure-swatch" style={{ background: pageColor(seriesColor(figure.series[row.series])) }} aria-hidden />}
              {row.label}
            </dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function FigureDrawing({ figure }: { figure: Figure }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(FIRST_WIDTH);
  const [hit, setHit] = useState<Hit | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) {
        setWidth(Math.max(MIN_WIDTH, Math.round(entry.contentRect.width)));
      }
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const scene = useMemo(() => layoutFigure(figure, width), [figure, width]);
  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const scale = box.width > 0 ? scene.width / box.width : 1;
    const next = hitAt(scene, (event.clientX - box.left) * scale, (event.clientY - box.top) * scale);
    setHit((current) => (current === next ? current : next));
  };
  // The figure may have changed under a still pointer
  const shown = hit !== null && scene.hits.includes(hit) ? hit : null;
  return (
    <div className="figure-drawing" ref={hostRef}>
      <svg role="img" aria-label={`${figure.title}. ${figure.note}`} viewBox={`0 0 ${scene.width} ${scene.height}`} width={scene.width} height={scene.height} onPointerMove={onMove} onPointerLeave={() => setHit(null)}>
        {shown && <rect className="figure-highlight" x={shown.x} y={shown.y} width={shown.width} height={shown.height} />}
        <Shapes scene={scene} />
      </svg>
      {shown && <Tooltip hit={shown} figure={figure} width={scene.width} />}
    </div>
  );
}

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

/** One figure of the analytics: its title, what it shows, its drawing with the values under the pointer or its numbers as a table, and its files. */
export function FigureCard({ figure }: { figure: Figure }) {
  const [asTable, setAsTable] = useState(false);
  const [busy, setBusy] = useState<FigureFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState(ALL);
  const diagrams = useMemo(() => figureDiagrams(figure), [figure]);
  // A diagram may be gone with the next choice of rules or groups
  const one = diagrams.find((diagram) => diagram.id === choice);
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
            <select value={each ? EACH : (one?.id ?? ALL)} onChange={(event) => setChoice(event.target.value)} aria-label={`Diagrams of ${figure.title}`} title="Which of the diagrams are shown and saved">
              <option value={ALL}>All diagrams in one</option>
              <option value={EACH}>Each diagram as a file</option>
              <optgroup label="One diagram">
                {diagrams.map((diagram, index) => (
                  <option key={diagram.id} value={diagram.id}>
                    {figure.panels[index]?.title ?? `Diagram ${index + 1}`}
                  </option>
                ))}
              </optgroup>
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
      {asTable ? (
        <FigureTableView figure={shown} />
      ) : (
        <div className={one && !one.wide ? "figure-one" : undefined}>
          <FigureDrawing figure={shown} />
        </div>
      )}
    </article>
  );
}
