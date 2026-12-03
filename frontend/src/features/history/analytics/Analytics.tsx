import { useMemo, useState, type ReactNode } from "react";
import type { TaskRow } from "../../../domain/cluster/historyApi";
import { describeOperatorError } from "../../../domain/cluster/operatorApi";
import type { CampaignConfig, CampaignDetail, CampaignStep } from "../../../domain/cluster/schemas";
import { plural } from "../../campaigns/campaignFormat";
import { runInfos, stepMonitored } from "../campaignModel";
import { STEP_LABELS, STEP_OUTPUT_NOUNS, VERDICT_STEP_OF } from "../historyModel";
import { useHistoryStore } from "../historyStore";
import { useMachineUse } from "../useHistoryData";
import type { AnalyticsChoice } from "./analyticsChoice";
import { GROUPING_LABELS, GROUPINGS, groupFecs, ruleResults, runFacts, SUBJECT_LABELS, SUBJECTS, type Grouping } from "./analyticsModel";
import { saveFigures } from "./exportFigure";
import { FigureCard } from "./FigureCard";
import { groupingNote } from "./figureParts";
import type { Figure } from "./figureTypes";
import { generationFigures } from "./generationFigures";
import { overviewFigures } from "./overviewFigures";
import { ruleFigures } from "./ruleFigures";
import { simulationFigures } from "./simulationFigures";
import { useAllRunRecords, useAllTasks, useAllVerdicts, useFecEncounters } from "./useAnalyticsData";
import "./analytics.css";

const OVERVIEW = "overview";
const RULES = "rules";

type TasksByStep = ReadonlyMap<CampaignStep, readonly TaskRow[]>;

function Loading({ what }: { what: string }) {
  return (
    <p className="meta" role="status">
      Reading {what}...
    </p>
  );
}

function ReadFailed({ what, error, onRetry }: { what: string; error: unknown; onRetry: () => void }) {
  return (
    <div className="analytics-failed">
      <p className="meta warning">
        {what} did not load: {describeOperatorError(error)}
      </p>
      <button type="button" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

/** The figures under the headings they name, in their order. */
function sectionsOf(figures: readonly Figure[]): { title: string | undefined; figures: Figure[] }[] {
  const sections: { title: string | undefined; figures: Figure[] }[] = [];
  for (const figure of figures) {
    const last = sections.at(-1);
    if (last && last.title === figure.section) {
      last.figures.push(figure);
    } else {
      sections.push({ title: figure.section, figures: [figure] });
    }
  }
  return sections;
}

interface ViewFrameProps {
  /** The choices of the view. */
  controls: ReactNode;
  /** What the figures are made of. */
  summary?: string;
  /** What holds for all figures of the view. */
  note?: string;
  figures: readonly Figure[];
  /** The name of the archive of all figures. */
  name: string;
  /** Says why there is no figure. */
  empty: string;
  /** Shown in place of the figures, while they are being read or could not be. */
  children?: ReactNode;
}

/** A view: one row of its choices, what its figures are made of and the button that saves them all, then the figures. */
function ViewFrame({ controls, summary, note, figures, name, empty, children }: ViewFrameProps) {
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
  return (
    <>
      <div className="analytics-controls">
        {controls}
        {children === undefined && summary && <span className="meta">{summary}</span>}
        {children === undefined && figures.length > 0 && (
          <button type="button" className="analytics-save" onClick={() => void saveAll()} disabled={busy} title="Every figure of this view as SVG, paper SVG, PDF and PNG, in a ZIP archive">
            {busy ? "Making the files..." : `Save all ${figures.length} figures`}
          </button>
        )}
      </div>
      {children === undefined && note && <p className="meta analytics-note">{note}</p>}
      {error && (
        <p className="meta warning" role="alert">
          {error}
        </p>
      )}
      {children ??
        (figures.length === 0 ? (
          <p className="meta">{empty}</p>
        ) : (
          sectionsOf(figures).map((section) => (
            <section key={section.title ?? ""} className="figure-section" aria-label={section.title}>
              {section.title && <h4 className="figure-section-title">{section.title}</h4>}
              <div className="figure-grid">
                {section.figures.map((figure) => (
                  <FigureCard key={figure.id} figure={figure} />
                ))}
              </div>
            </section>
          ))
        ))}
    </>
  );
}

interface ViewProps {
  campaignId: string;
  detail: CampaignDetail;
  steps: readonly CampaignStep[];
  tasks: TasksByStep;
  grouping: Grouping;
  runNames: readonly string[];
  running: boolean;
  controls: ReactNode;
}

function OverviewView({ campaignId, detail, steps, tasks, grouping, runNames, running, controls }: ViewProps) {
  const machineUse = useMachineUse(campaignId, running).data ?? null;
  const figures = useMemo(() => {
    const started = detail.started_at ? Date.parse(detail.started_at) : null;
    const lastEnded = [...tasks.values()].flat().reduce((latest, task) => Math.max(latest, task.finished_at ? Date.parse(task.finished_at) : 0), started ?? 0);
    return overviewFigures({ fecs: detail.fecs, steps, tasks, grouping, startMs: started, endMs: detail.finished_at ? Date.parse(detail.finished_at) : lastEnded, ended: !running, runNames, machineUse });
  }, [detail.fecs, detail.started_at, detail.finished_at, steps, tasks, grouping, running, runNames, machineUse]);
  const count = [...tasks.values()].reduce((sum, list) => sum + list.length, 0);
  return (
    <ViewFrame
      controls={controls}
      summary={`${plural(count, "task")} in ${plural(steps.length, "step")}`}
      note={groupingNote(grouping)}
      figures={figures}
      name={`${detail.name} overview`}
      empty="No task of the campaign ended yet."
    />
  );
}

function GenerationView({ step, detail, tasks, grouping, controls }: ViewProps & { step: CampaignStep }) {
  const list = tasks.get(step);
  const figures = useMemo(() => generationFigures({ step, tasks: list ?? [], grouping }), [step, list, grouping]);
  return (
    <ViewFrame
      controls={controls}
      summary={plural(list?.length ?? 0, "task")}
      note={groupingNote(grouping)}
      figures={figures}
      name={`${detail.name} ${STEP_LABELS[step]}`}
      empty={`No ${STEP_LABELS[step].toLowerCase()} task ended yet.`}
    />
  );
}

function SimulationView({ campaignId, detail, tasks, grouping, runNames, running, controls }: ViewProps) {
  const query = useAllRunRecords(campaignId, true, running);
  const list = tasks.get("simulation");
  const runs = useMemo(() => runFacts(query.data ?? []), [query.data]);
  const figures = useMemo(() => simulationFigures({ tasks: list ?? [], runs, runNames, grouping }), [list, runs, runNames, grouping]);
  return (
    <>
      {query.error && !query.data && <ReadFailed what="The runs" error={query.error} onRetry={() => void query.refetch()} />}
      <ViewFrame controls={controls} summary={plural(runs.length, "run")} note={groupingNote(grouping)} figures={figures} name={`${detail.name} simulation`} empty="No simulation task ended yet.">
        {query.isLoading ? <Loading what="the runs" /> : undefined}
      </ViewFrame>
    </>
  );
}

function RulesView({ campaignId, detail, grouping, runNames, running, controls, step, choice }: ViewProps & { step: CampaignStep; choice: AnalyticsChoice }) {
  const query = useAllVerdicts(campaignId, VERDICT_STEP_OF[step], running);
  const results = useMemo(() => ruleResults(query.data ?? [], choice.subject), [query.data, choice.subject]);
  const figures = useMemo(() => ruleFigures({ step, results, runNames, subject: choice.subject, grouping }), [step, results, runNames, choice.subject, grouping]);
  const failed = results.filter((result) => result.failures.size > 0).length;
  const noun = STEP_OUTPUT_NOUNS[step];
  return (
    <ViewFrame
      controls={controls}
      summary={`${plural(results.length, `monitored ${noun.one}`)}, ${failed} with a failed rule`}
      note={groupingNote(grouping)}
      figures={failed > 0 ? figures : []}
      name={`${detail.name} rules`}
      empty={results.length === 0 ? `No ${noun.one} was monitored yet.` : "No rule failed, so there is nothing to draw."}
    >
      {query.isLoading ? (
        <Loading what="the monitor results" />
      ) : query.error && !query.data ? (
        <ReadFailed what="The monitor results" error={query.error} onRetry={() => void query.refetch()} />
      ) : undefined}
    </ViewFrame>
  );
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <label className="camp-inline-field">
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export interface AnalyticsProps {
  campaignId: string;
  detail: CampaignDetail;
  steps: readonly CampaignStep[];
  config: CampaignConfig | undefined;
  running: boolean;
}

/**
 * The analytics of a campaign: figures over all its tasks, runs and monitor results, in a view of the campaign as a
 * whole, one of each step that plans tasks per FEC and one of the rules. The figures compare groups of FECs (by vessels, encounter type or the own ship's role) and the runs of the config, and each can be saved as SVG, PDF
 * or PNG. Everything is read from the control node when the section is open, each view's own data when the view is.
 */
export function Analytics({ campaignId, detail, steps, config, running }: AnalyticsProps) {
  const choice = useHistoryStore((state) => state.analytics);
  const choose = useHistoryStore((state) => state.setAnalytics);
  const tasks = useAllTasks(campaignId, steps, running);
  const { encounters } = useFecEncounters(campaignId, detail.fecs, tasks.tasks, !tasks.loading);
  const grouping = useMemo(() => groupFecs(detail.fecs, encounters, choice.groupBy), [detail.fecs, encounters, choice.groupBy]);
  const runNames = useMemo(() => runInfos(config).map((run) => run.label), [config]);

  const stepViews = steps.filter((step) => step !== "design_space_exploration");
  const ruleSteps = stepViews.filter((step) => stepMonitored(config, step) !== false);
  const views = [
    { id: OVERVIEW, label: "Overview" },
    ...stepViews.map((step) => ({ id: step as string, label: STEP_LABELS[step] })),
    ...(ruleSteps.length > 0 ? [{ id: RULES, label: "Rules" }] : []),
  ];
  const view = views.some((entry) => entry.id === choice.view) ? choice.view : OVERVIEW;
  const ruleStep = ruleSteps.find((step) => step === choice.ruleStep) ?? ruleSteps.at(-1);
  const controls = (
    <>
      <Choice label="Group FECs by" value={choice.groupBy} options={GROUPINGS.map((value) => ({ value, label: GROUPING_LABELS[value] }))} onChange={(groupBy) => choose({ groupBy })} />
      {view === RULES && ruleStep && (
        <>
          {ruleSteps.length > 1 && <Choice label="Step" value={ruleStep} options={ruleSteps.map((value) => ({ value, label: STEP_LABELS[value] }))} onChange={(value) => choose({ ruleStep: value })} />}
          <Choice label="Rules of" value={choice.subject} options={SUBJECTS.map((value) => ({ value, label: SUBJECT_LABELS[value] }))} onChange={(subject) => choose({ subject })} />
        </>
      )}
    </>
  );
  const props: ViewProps = { campaignId, detail, steps, tasks: tasks.tasks, grouping, runNames, running, controls };
  const viewStep = stepViews.find((step) => step === view);

  return (
    <div className="analytics">
      <div className="history-tabs" role="tablist" aria-label="Views of the analytics">
        {views.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            id={`analytics-tab-${entry.id}`}
            aria-selected={entry.id === view}
            aria-controls="analytics-panel"
            className={`history-tab${entry.id === view ? " history-tab--on" : ""}`}
            onClick={() => choose({ view: entry.id })}
          >
            {entry.label}
          </button>
        ))}
      </div>
      <div id="analytics-panel" className="analytics-panel" role="tabpanel" aria-labelledby={`analytics-tab-${view}`}>
        {tasks.loading ? (
          <Loading what="the tasks" />
        ) : tasks.error ? (
          <ReadFailed what="The tasks" error={tasks.error} onRetry={tasks.refetch} />
        ) : view === RULES && ruleStep ? (
          <RulesView {...props} step={ruleStep} choice={choice} />
        ) : viewStep === "simulation" ? (
          <SimulationView {...props} />
        ) : viewStep ? (
          <GenerationView {...props} step={viewStep} />
        ) : (
          <OverviewView {...props} />
        )}
      </div>
    </div>
  );
}
