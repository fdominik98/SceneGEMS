import { memo, useEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from "react";
import { pageColor } from "./figureColors";
import { pageWidth } from "./figureGrid";
import { layoutFigure } from "./figureLayout";
import { hitAt, seriesColor, type FigureScene, type Hit, type Plot, type Shape } from "./figureScene";
import { pathData } from "./figureSvg";
import { CLICK_SLOP, playHeadAt, plotAt, timeAt, timeSpan, type FigureTimeline } from "./figureTimeline";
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

function Tooltip({ hit, figure, width, scale }: { hit: Hit; figure: Figure; width: number; scale: number }) {
  // The tooltip stays inside the figure: to the left of a mark in its right half
  const left = hit.anchorX > width / 2;
  return (
    <div className="figure-tooltip" role="tooltip" data-side={left ? "left" : "right"} style={{ left: hit.anchorX * scale, top: hit.anchorY * scale }}>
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

/** What has been played is drawn in full, what is ahead of the play head faintly. */
function PlayHeads({ scene, cursor }: { scene: FigureScene; cursor: number }) {
  return (
    <>
      {scene.plots.map((plot, index) => {
        const head = playHeadAt(plot, cursor);
        const { x, y, width, height } = plot.box;
        return (
          head && (
            <g key={index} pointerEvents="none">
              <rect className="figure-ahead" x={head.from} y={y - 3} width={Math.max(0, x + width + 3 - head.from)} height={height + 4} />
              {head.inside && <line className="figure-play-head" x1={head.from} y1={y} x2={head.from} y2={y + height} />}
            </g>
          )
        );
      })}
    </>
  );
}

/** Whole pages scroll over a figure with the wheel; with Ctrl, or a pinch, it zooms its time axis. */
function useWheelZoom(svgRef: RefObject<SVGSVGElement | null>, scene: FigureScene, timeline: FigureTimeline | undefined): void {
  const current = useRef({ scene, timeline });
  useEffect(() => {
    current.current = { scene, timeline };
  });
  const zooms = timeline !== undefined;
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !zooms) {
      return undefined;
    }
    // A native listener: React's is passive and cannot keep the page from zooming
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) {
        return;
      }
      const { scene: drawn, timeline: shown } = current.current;
      const { x, y } = scenePoint(svg, drawn, event);
      const plot = plotAt(drawn, x, y);
      if (plot) {
        event.preventDefault();
        shown?.onZoom(timeAt(plot, x)!, event.deltaY < 0);
      }
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [svgRef, zooms]);
}

/** The point of the drawing under the pointer, whatever size it is shown at. */
function scenePoint(svg: SVGSVGElement, scene: FigureScene, event: { clientX: number; clientY: number }): { x: number; y: number } {
  const box = svg.getBoundingClientRect();
  const scale = box.width > 0 ? scene.width / box.width : 1;
  return { x: (event.clientX - box.left) * scale, y: (event.clientY - box.top) * scale };
}

interface Press {
  pointerId: number;
  plot: Plot;
  startX: number;
  lastX: number;
  moved: boolean;
}

/** A figure as it is drawn on the page, with the values under the pointer; with a timeline also its play head, which a click moves. */
export function FigureDrawing({ figure, timeline }: { figure: Figure; timeline?: FigureTimeline }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const pressRef = useRef<Press | null>(null);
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
  // A grid wider than its place is shown smaller
  const shownScale = Math.min(1, width / scene.width);
  useWheelZoom(svgRef, scene, timeline);
  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const { x, y } = scenePoint(event.currentTarget, scene, event);
    const next = hitAt(scene, x, y);
    setHit((current) => (current === next ? current : next));
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId || (!press.moved && Math.abs(x - press.startX) < CLICK_SLOP)) {
      return;
    }
    if (!press.moved) {
      press.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    timeline?.onPan(timeSpan(press.plot, press.lastX - x));
    press.lastX = x;
  };
  const onDown = (event: PointerEvent<SVGSVGElement>) => {
    const { x, y } = scenePoint(event.currentTarget, scene, event);
    const plot = event.button === 0 ? plotAt(scene, x, y) : null;
    pressRef.current = timeline && plot ? { pointerId: event.pointerId, plot, startX: x, lastX: x, moved: false } : null;
  };
  const onUp = (event: PointerEvent<SVGSVGElement>) => {
    const press = pressRef.current;
    pressRef.current = null;
    if (timeline && press && press.pointerId === event.pointerId && !press.moved) {
      timeline.onSeek(timeAt(press.plot, press.startX)!);
    }
  };
  // The figure may have changed under a still pointer
  const shown = hit !== null && scene.hits.includes(hit) ? hit : null;
  return (
    <div className={timeline ? "figure-drawing figure-drawing--timeline" : "figure-drawing"} ref={hostRef} style={{ maxWidth: pageWidth(figure) }}>
      <svg
        ref={svgRef}
        role="img"
        aria-label={`${figure.title}. ${figure.note}`}
        viewBox={`0 0 ${scene.width} ${scene.height}`}
        width={scene.width}
        height={scene.height}
        onPointerMove={onMove}
        onPointerLeave={() => setHit(null)}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerCancel={() => {
          pressRef.current = null;
        }}
        onDoubleClick={timeline?.onReset}
      >
        {shown && <rect className="figure-highlight" x={shown.x} y={shown.y} width={shown.width} height={shown.height} />}
        <Shapes scene={scene} />
        {timeline && <PlayHeads scene={scene} cursor={timeline.cursor} />}
      </svg>
      {shown && <Tooltip hit={shown} figure={figure} width={scene.width} scale={shownScale} />}
    </div>
  );
}
