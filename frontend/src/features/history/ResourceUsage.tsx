import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { MachineUse, WorkerNodeUse } from "../../domain/cluster/historyApi";
import { jobTypeLabel } from "../../domain/cluster/jobTypeLabels";
import { describeOperatorError } from "../../domain/cluster/operatorApi";
import { encounterPlaybackReducer, initialPlaybackState, type PlaybackRange } from "../encounter/encounterPlayback";
import { clampTimeWindow, zoomTimeWindow, type TimeWindow } from "../workbench/metrics/metricChartViewport";
import { formatClock } from "../workbench/scene/encounterGeometry";
import { FigureCard } from "./analytics/FigureCard";
import type { FigureTimeline } from "./analytics/figureTimeline";
import { machineFigures, runUnit } from "./analytics/machineFigures";
import { SaveAllButton } from "./analytics/SaveAllButton";
import { useLaidOutFigures, useSaveFigures } from "./analytics/useFigures";
import {
  defaultSpeed,
  emptyReason,
  isMissingRoute,
  jobTypesOf,
  MEASURE_ORDER,
  MEASURES,
  orderedWorkerNodes,
  RESOURCE_SPEEDS,
  runLengthS,
  sampleCells,
  sampleHolding,
  type MachineMeasure,
} from "./resourceModel";
import { useMachineUse } from "./useHistoryData";
import "./analytics/analytics.css";

const ZOOM_IN_FACTOR = 0.8;

/**
 * The machine use over an entry's run: a figure of the chosen measure (CPU, load, memory, disk,
 * slots in use or this entry's own jobs, the last two per job type or all added up) with a diagram
 * per worker node, all on one time axis with one play head, and a table of every value at the play
 * head. Play replays the run at the chosen speed; while the entry runs the panel follows its newest
 * samples. The figures are saved like those of the analytics.
 */
export function ResourceUsage({ campaignId, name, running }: { campaignId: string; name: string; running: boolean }) {
  const query = useMachineUse(campaignId, running);
  if (query.isLoading) {
    return (
      <p className="meta" role="status">
        Reading the machine use...
      </p>
    );
  }
  if (!query.data) {
    const error = query.error;
    return (
      <p className="meta warning">
        {isMissingRoute(error) ? "This control node does not record machine use: it runs an older release." : `The machine use did not load: ${error ? describeOperatorError(error) : "no answer"}`}
      </p>
    );
  }
  const reason = emptyReason(query.data);
  if (reason !== null) {
    return <p className="meta">{reason}</p>;
  }
  return <MachineReplay use={query.data} name={name} stale={query.error !== null} />;
}

function useRunPlayback(lengthS: number, live: boolean) {
  const range: PlaybackRange = useMemo(() => ({ start: 0, end: lengthS, live }), [lengthS, live]);
  // A finished run opens at its end, the whole run in view; a running one follows its newest samples
  const [state, dispatch] = useReducer(encounterPlaybackReducer, range, (initial) => ({
    ...initialPlaybackState(initial, initial.live ? undefined : initial.end),
    speed: defaultSpeed(initial.end),
  }));
  useEffect(() => {
    dispatch({ type: "range", ...range });
  }, [range]);
  const rangeRef = useRef(range);
  useEffect(() => {
    rangeRef.current = range;
  }, [range]);
  useEffect(() => {
    if (!state.playing) {
      return;
    }
    let last: number | null = null;
    let handle = 0;
    const loop = (now: number) => {
      if (last !== null) {
        dispatch({ type: "tick", seconds: (now - last) / 1000, ...rangeRef.current });
      }
      last = now;
      handle = requestAnimationFrame(loop);
    };
    handle = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(handle);
  }, [state.playing]);
  const actions = useMemo(
    () => ({
      togglePlay: () => dispatch({ type: "togglePlay", ...rangeRef.current }),
      seek: (t: number) => dispatch({ type: "seek", t, ...rangeRef.current }),
      setSpeed: (speed: number) => dispatch({ type: "speed", speed }),
      followLive: () => dispatch({ type: "followLive", ...rangeRef.current }),
    }),
    []
  );
  return { state, actions };
}

/** The stretch of the run the figures show, the whole run unless it is zoomed into. */
function useRunWindow(lengthS: number) {
  const base = useMemo<TimeWindow>(() => ({ start: 0, end: lengthS }), [lengthS]);
  const [zoom, setZoom] = useState<TimeWindow | null>(null);
  const view = useMemo(() => (zoom ? clampTimeWindow(zoom, base) : base), [zoom, base]);
  const isWhole = (window: TimeWindow) => window.start <= base.start && window.end >= base.end;
  return {
    view,
    zoomed: zoom !== null,
    zoomAround: (t: number, zoomIn: boolean) => {
      const next = zoomTimeWindow(view, base, t, zoomIn ? ZOOM_IN_FACTOR : 1 / ZOOM_IN_FACTOR);
      setZoom(isWhole(next) ? null : next);
    },
    // Several moves of a drag may come before the next drawing
    pan: (by: number) => setZoom((current) => current && clampTimeWindow({ start: current.start + by, end: current.end + by }, base)),
    reset: () => setZoom(null),
  };
}

function MachineReplay({ use, name, stale }: { use: MachineUse; name: string; stale: boolean }) {
  const lengthS = runLengthS(use);
  const bucketS = use.bucket_s ?? 5;
  const { state, actions } = useRunPlayback(lengthS, use.live);
  const [measure, setMeasure] = useState<MachineMeasure>("cpu");
  const [jobType, setJobType] = useState<string | null>(null);
  const jobTypes = useMemo(() => jobTypesOf(use), [use]);
  const nodes = useMemo(() => orderedWorkerNodes(use), [use]);
  const info = MEASURES[measure];
  const shownJobType = jobType !== null && jobTypes.includes(jobType) ? jobType : null;
  const cursor = state.cursor;
  const { view, zoomed, zoomAround, pan, reset } = useRunWindow(lengthS);
  const figures = useMemo(() => machineFigures(use, shownJobType, view), [use, shownJobType, view]);
  const laidOut = useLaidOutFigures(useMemo(() => figures.flatMap(({ figure }) => figure ?? []), [figures]));
  const { busy, error, saveAll } = useSaveFigures(laidOut, `${name} machine use`);
  const shown = figures.find((entry) => entry.measure === measure)!;
  const figure = laidOut.find((entry) => entry.id === shown.figure?.id);
  const unitS = runUnit(lengthS).seconds;
  const timeline: FigureTimeline = {
    cursor: cursor / unitS,
    onSeek: (time) => actions.seek(time * unitS),
    onZoom: (around, zoomIn) => zoomAround(around * unitS, zoomIn),
    onPan: (by) => pan(by * unitS),
    onReset: reset,
  };

  return (
    <div className="machine-use">
      {stale && <p className="meta warning">The machine use may be stale: the control node did not answer the last read.</p>}
      <div className="machine-use-controls" role="group" aria-label="Replay of the machine use">
        <button type="button" onClick={actions.togglePlay} disabled={lengthS <= 0}>
          {state.playing ? "Pause" : "Play"}
        </button>
        <label className="machine-use-field">
          <span className="meta">Speed</span>
          <select aria-label="Speed" value={state.speed} onChange={(event) => actions.setSpeed(Number(event.target.value))}>
            {RESOURCE_SPEEDS.map((choice) => (
              <option key={choice.speed} value={choice.speed}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        <input
          className="machine-use-scrubber"
          type="range"
          aria-label="Play head"
          min={0}
          max={Math.max(lengthS, 0)}
          step="any"
          value={Math.min(cursor, lengthS)}
          aria-valuetext={`${formatClock(cursor)} of ${formatClock(lengthS)}`}
          onChange={(event) => actions.seek(Number(event.target.value))}
        />
        <span className="meta machine-use-clock">
          {formatClock(cursor)} of {formatClock(lengthS)}
        </span>
        {use.live &&
          (state.following ? (
            <span className="meta">following the run</span>
          ) : (
            <button type="button" className="link-btn" onClick={actions.followLive}>
              Follow the run
            </button>
          ))}
      </div>
      <div className="machine-use-controls">
        <label className="machine-use-field">
          <span className="meta">Measure</span>
          <select aria-label="Measure" value={measure} onChange={(event) => setMeasure(event.target.value as MachineMeasure)}>
            {MEASURE_ORDER.map((id) => (
              <option key={id} value={id}>
                {MEASURES[id].label}
              </option>
            ))}
          </select>
        </label>
        {info.perJobType && (
          <label className="machine-use-field">
            <span className="meta">Job type</span>
            <select aria-label="Job type" value={shownJobType ?? ""} onChange={(event) => setJobType(event.target.value === "" ? null : event.target.value)}>
              <option value="">All job types</option>
              {jobTypes.map((type) => (
                <option key={type} value={type}>
                  {jobTypeLabel(type)}
                </option>
              ))}
            </select>
          </label>
        )}
        <span className="meta">One bucket is {formatClock(bucketS)}: CPU and load are its means, memory and slots its peaks, disk its lowest.</span>
        {zoomed && (
          <button type="button" className="link-btn" onClick={reset}>
            Show the whole run
          </button>
        )}
        {laidOut.length > 0 && <SaveAllButton figures={laidOut} of="Every measure over the time that is shown" busy={busy} onSave={() => void saveAll()} />}
      </div>
      {error && (
        <p className="meta warning" role="alert">
          {error}
        </p>
      )}
      <PlayHeadTable nodes={nodes} cursor={cursor} bucketS={bucketS} />
      {figure && <FigureCard figure={figure} timeline={timeline} />}
      {shown.missing.map((node) => (
        <p key={node.name} className="meta machine-use-note">
          {node.name}: {node.reason}.
        </p>
      ))}
    </div>
  );
}

function PlayHeadTable({ nodes, cursor, bucketS }: { nodes: readonly WorkerNodeUse[]; cursor: number; bucketS: number }) {
  return (
    <div className="camp-table-wrap">
      <table className="camp-table camp-table--dense machine-use-table">
        <caption className="meta">At {formatClock(cursor)} into the run</caption>
        <thead>
          <tr>
            <th scope="col">Worker node</th>
            <th scope="col">CPU</th>
            <th scope="col">Load</th>
            <th scope="col">Memory</th>
            <th scope="col">Disk free</th>
            <th scope="col">Slots in use</th>
            <th scope="col">This entry's jobs</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => {
            const cells = sampleCells(node, sampleHolding(node.samples, cursor, bucketS));
            return (
              <tr key={node.worker_node_id} className={node.campaign_executions > 0 ? undefined : "machine-use-row--idle"}>
                <th scope="row">
                  <span className="camp-class-name">{node.name}</span>
                  <span className="camp-class-folder">{node.machine ?? node.worker_node_id}</span>
                </th>
                <td>{cells.cpu}</td>
                <td>{cells.load}</td>
                <td>{cells.memory}</td>
                <td>{cells.disk}</td>
                <td>
                  <Lines lines={cells.slots} />
                </td>
                <td>{node.campaign_executions > 0 ? <Lines lines={cells.entryJobs} /> : "ran none"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Lines({ lines }: { lines: readonly string[] }) {
  return (
    <>
      {lines.map((line) => (
        <span key={line} className="machine-use-line">
          {line}
        </span>
      ))}
    </>
  );
}
