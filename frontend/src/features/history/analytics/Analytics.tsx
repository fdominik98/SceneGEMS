import { useId, useMemo, type ReactNode } from "react";
import { taskLabel, type TaskRow } from "../../../domain/cluster/historyApi";
import { describeOperatorError } from "../../../domain/cluster/operatorApi";
import type { CampaignConfig, CampaignDetail, CampaignStep, RunRecord } from "../../../domain/cluster/schemas";
import { generatedFecLabel } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { plural } from "../../campaigns/campaignFormat";
import { runInfos, stepMonitored } from "../campaignModel";
import { STEP_LABELS, STEP_OUTPUT_NOUNS, VERDICT_STEP_OF } from "../historyModel";
import { useHistoryStore } from "../historyStore";
import { useMachineUse } from "../useHistoryData";
import type { AnalyticsChoice } from "./analyticsChoice";
import { GROUPING_LABELS, GROUPINGS, groupFecs, ruleChoices, ruleResults, runFacts, SCENARIO_LABELS, SCENARIO_SCOPES, SUBJECT_LABELS, SUBJECTS, type Grouping, type ScenarioScope } from "./analyticsModel";
import { FigureCard } from "./FigureCard";
import { groupingNote, runsShown } from "./figureParts";
import { inSections, STEP_SECTIONS } from "./figureSections";
import type { Figure } from "./figureTypes";
import { generationFigures } from "./generationFigures";
import { overviewFigures } from "./overviewFigures";
import { RuleChoiceMenu } from "./RuleChoiceMenu";
import { countedResults, ruleFigures, shortRuleName } from "./ruleFigures";
import { SaveAllButton } from "./SaveAllButton";
import { simulationFigures } from "./simulationFigures";
import { PLANNED_TRACKS, SIMULATED_TRACKS, trackFigures } from "./trackFigures";
import { useAllRunRecords, useAllTasks, useAllVerdicts, useFecEncounters, useSceneVessels, useVesselTracks, type TrackSource } from "./useAnalyticsData";
import { PLANNED, SCENES, SIMULATED, vesselFigures } from "./vesselFigures";
import { firstOfEachScene } from "./vesselTracks";
import { useLaidOutFigures, useSaveFigures } from "./useFigures";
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

/** The links to the sections of a view, each with how many figures it has. */
function SectionLinks({ sections, idOf }: { sections: readonly { title: string | undefined; figures: readonly Figure[] }[]; idOf: (index: number) => string }) {
  return (
    <nav className="analytics-sections" aria-label="Sections of the view">
      {sections.map((section, index) => (
        <button
          key={section.title ?? ""}
          type="button"
          className="analytics-section-link"
          aria-label={`${section.title ?? "Other"}: ${plural(section.figures.length, "figure", "figures")}`}
          onClick={() => document.getElementById(idOf(index))?.scrollIntoView({ behavior: "smooth", block: "start" })}>
          {section.title ?? "Other"}
          <span className="analytics-section-count">{section.figures.length}</span>
        </button>
      ))}
    </nav>
  );
}

/** A view: one row of its choices, what its figures are made of and the button that saves them all, links to its sections, then the figures under them. */
function ViewFrame({ controls, summary, note, figures, name, empty, children }: ViewFrameProps) {
  const laidOut = useLaidOutFigures(figures);
  const { busy, error, saveAll } = useSaveFigures(laidOut, name);
  const sections = useMemo(() => sectionsOf(laidOut), [laidOut]);
  const prefix = useId();
  const idOf = (index: number) => `${prefix}-section-${index}`;
  return (
    <>
      <div className="analytics-controls">
        {controls}
        {children === undefined && summary && <span className="meta">{summary}</span>}
        {children === undefined && figures.length > 0 && <SaveAllButton figures={laidOut} of="Every figure of this view" busy={busy} onSave={() => void saveAll()} />}
      </div>
      {children === undefined && note && <p className="meta analytics-note">{note}</p>}
      {error && (
        <p className="meta warning" role="alert">
          {error}
        </p>
      )}
      {children === undefined && sections.length > 1 && <SectionLinks sections={sections} idOf={idOf} />}
      {children ??
        (figures.length === 0 ? (
          <p className="meta">{empty}</p>
        ) : (
          sections.map((section, index) => (
            <section key={section.title ?? ""} id={idOf(index)} className="figure-section" aria-label={section.title}>
              {section.title && (
                <div className="figure-section-head">
                  <h4 className="figure-section-title">{section.title}</h4>
                  <span className="meta">{section.figures.length === 1 ? "1 figure" : `${section.figures.length} figures`}</span>
                </div>
              )}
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

/** What a view says of the outputs whose vessels it draws: how many it reads or read, and of how many. */
function vesselsSummary({ loading, picked, total, read, failed }: { loading: boolean; picked: number; total: number; read: number; failed: number }, noun: { one: string; many: string }): string {
  if (loading) {
    return `reading the vessels of ${plural(picked, noun.one, noun.many)}...`;
  }
  if (read === 0) {
    return `the vessels of ${plural(failed, noun.one, noun.many)} could not be read`;
  }
  const of = read === total ? plural(read, noun.one, noun.many) : `${read} of ${plural(total, noun.one, noun.many)}${picked < total ? ", evenly picked" : ""}`;
  return `vessels of ${of}${failed > 0 ? ` (${failed} could not be read)` : ""}`;
}

const NO_SOURCES: TrackSource[] = [];

/** The planned trajectories of the complete trajectory generation tasks, whose vessels the view draws. */
function plannedSources(tasks: readonly TaskRow[]): TrackSource[] {
  return tasks.flatMap((task) =>
    task.state === "complete" && task.output_artifact !== null ? [{ id: `task:${task.task_id}`, sha: task.output_artifact, fecId: task.fec_id, sceneId: String(task.task_id), label: taskLabel(task), runIndex: 0 }] : []
  );
}

/** The state logs of the runs, whose vessels the view draws; the runs of one plan start from one scene. */
function simulatedSources(runs: readonly RunRecord[], runNames: readonly string[]): TrackSource[] {
  return runs.flatMap((run) => {
    const sha = run.artifacts.state_log;
    if (!sha) {
      return [];
    }
    const name = runNames[run.run_index] ?? `run ${run.run_index + 1}`;
    const label = `${generatedFecLabel(run.fec_id)}, ${name}${run.repeat_index > 0 ? `, repeat ${run.repeat_index + 1}` : ""}`;
    return [{ id: `run:${run.run_record_id}`, sha, fecId: run.fec_id, sceneId: run.artifacts.trajectories ?? `run:${run.run_record_id}`, label, runIndex: run.run_index }];
  });
}

const PLANNED_RUN = [{ index: 0, name: "Planned" }];

function GenerationView({ campaignId, step, detail, tasks, grouping, running, controls }: ViewProps & { step: CampaignStep }) {
  const list = tasks.get(step);
  const scenes = step === "scene_generation";
  const planned = step === "trajectory_generation";
  const vessels = useSceneVessels(campaignId, list ?? [], scenes, running);
  const sources = useMemo(() => (planned ? plannedSources(list ?? []) : NO_SOURCES), [planned, list]);
  const tracks = useVesselTracks(campaignId, sources, planned, running);
  const figures = useMemo(() => {
    const ofTasks = generationFigures({ step, tasks: list ?? [], grouping });
    const ofScenes = scenes ? vesselFigures({ vessels: vessels.data?.vessels ?? [], grouping, of: SCENES }) : [];
    const read = tracks.data?.tracks ?? [];
    const ofPlans = planned ? [...vesselFigures({ vessels: read.map((track) => track.start), grouping, of: PLANNED }), ...trackFigures({ tracks: read, grouping, of: PLANNED_TRACKS, runs: PLANNED_RUN })] : [];
    return inSections([...ofTasks, ...ofScenes, ...ofPlans], STEP_SECTIONS);
  }, [step, list, grouping, scenes, vessels.data, planned, tracks.data]);
  const read = scenes && vessels.total > 0 ? vesselsSummary({ ...vessels, read: vessels.data?.read ?? 0, failed: vessels.data?.failed ?? 0 }, SCENES.noun) : planned && tracks.total > 0 ? vesselsSummary({ ...tracks, read: tracks.data?.read ?? 0, failed: tracks.data?.failed ?? 0 }, PLANNED.noun) : null;
  const summary = [plural(list?.length ?? 0, "task"), read].filter(Boolean).join(", ");
  return (
    <ViewFrame
      controls={controls}
      summary={summary}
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
  const sources = useMemo(() => simulatedSources(query.data ?? [], runNames), [query.data, runNames]);
  const tracks = useVesselTracks(campaignId, sources, true, running);
  const figures = useMemo(() => {
    const read = tracks.data?.tracks ?? [];
    const shown = runsShown(runNames, read.map((track) => track.runIndex));
    return inSections(
      [
        ...simulationFigures({ tasks: list ?? [], runs, runNames, grouping }),
        // A scene several runs simulated starts once
        ...vesselFigures({ vessels: firstOfEachScene(read).map((track) => track.start), grouping, of: SIMULATED }),
        ...trackFigures({ tracks: read, grouping, of: SIMULATED_TRACKS, runs: shown }),
      ],
      STEP_SECTIONS
    );
  }, [list, runs, runNames, grouping, tracks.data]);
  const read = tracks.total > 0 ? vesselsSummary({ ...tracks, read: tracks.data?.read ?? 0, failed: tracks.data?.failed ?? 0 }, { one: "run", many: "runs" }) : null;
  return (
    <>
      {query.error && !query.data && <ReadFailed what="The runs" error={query.error} onRetry={() => void query.refetch()} />}
      <ViewFrame
        controls={controls}
        summary={[plural(runs.length, "run"), read].filter(Boolean).join(", ")}
        note={groupingNote(grouping)}
        figures={figures}
        name={`${detail.name} simulation`}
        empty="No simulation task ended yet."
      >
        {query.isLoading ? <Loading what="the runs" /> : undefined}
      </ViewFrame>
    </>
  );
}

/** The scope of the monitor results the rules view counts: valid scenarios only says nothing of the target ships' own rules. */
function scenarioScope(choice: AnalyticsChoice): ScenarioScope {
  return choice.subject === "target_ships" ? "all" : choice.scenarios;
}

function RulesView({ campaignId, detail, grouping, runNames, running, controls, step, choice }: ViewProps & { step: CampaignStep; choice: AnalyticsChoice }) {
  const choose = useHistoryStore((state) => state.setAnalytics);
  const query = useAllVerdicts(campaignId, VERDICT_STEP_OF[step], running);
  const scenarios = scenarioScope(choice);
  const { subject, leftOutRules } = choice;
  // The rules to choose from are those any vessel failed; their counts are of the subject, with every rule counted
  const ofSubject = useMemo(() => ruleResults(query.data ?? [], subject), [query.data, subject]);
  const rules = useMemo(() => ruleChoices(subject === "all" ? ofSubject : ruleResults(query.data ?? [], "all"), ofSubject), [query.data, subject, ofSubject]);
  const leftOut = useMemo(() => rules.map((rule) => rule.name).filter((name) => leftOutRules.includes(name)), [rules, leftOutRules]);
  const results = useMemo(() => (leftOut.length === 0 ? ofSubject : ruleResults(query.data ?? [], subject, new Set(leftOut))), [query.data, subject, ofSubject, leftOut]);
  const figures = useMemo(() => ruleFigures({ step, results, runNames, subject, scenarios, grouping, leftOut }), [step, results, runNames, subject, scenarios, grouping, leftOut]);
  const counted = countedResults(results, scenarios);
  const failed = counted.filter((result) => result.failures.size > 0).length;
  const noun = STEP_OUTPUT_NOUNS[step];
  const validOnly = scenarios === "valid";
  const summary = validOnly
    ? `${plural(results.length, `monitored ${noun.one}`)}, ${counted.length} valid, ${failed} of them with a failed rule`
    : `${plural(results.length, `monitored ${noun.one}`)}, ${failed} with a failed rule`;
  const validNote = validOnly ? `Only the valid ${noun.many} count: those in which no target ship failed a rule. A rule of an encounter of the own ship counts for the own ship.` : "";
  const leftOutNote = leftOut.length > 0 ? `Left out of every figure and count: ${leftOut.map(shortRuleName).join("; ")}.` : "";
  return (
    <ViewFrame
      controls={
        <>
          {controls}
          {rules.length > 0 && <RuleChoiceMenu rules={rules} leftOut={leftOutRules} noun={noun.one} onChange={(next) => choose({ leftOutRules: next })} />}
        </>
      }
      summary={summary}
      note={[leftOutNote, validNote, groupingNote(grouping)].filter(Boolean).join(" ")}
      figures={failed > 0 ? figures : []}
      name={`${detail.name} rules`}
      empty={
        results.length === 0
          ? `No ${noun.one} was monitored yet.`
          : rules.length > 0 && leftOut.length === rules.length
            ? "Every rule is left out: tick some under Rules."
            : validOnly && counted.length === 0
              ? `No ${noun.one} is valid: a target ship failed a rule in every one.`
              : validOnly
                ? "No rule failed in a valid scenario, so there is nothing to draw."
                : "No rule failed, so there is nothing to draw."
      }
    >
      {query.isLoading ? (
        <Loading what="the monitor results" />
      ) : query.error && !query.data ? (
        <ReadFailed what="The monitor results" error={query.error} onRetry={() => void query.refetch()} />
      ) : undefined}
    </ViewFrame>
  );
}

function Choice<T extends string>({ label, title, value, options, onChange }: { label: string; title?: string; value: T; options: readonly { value: T; label: string }[]; onChange: (value: T) => void }) {
  return (
    <label className="camp-inline-field" title={title}>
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

  const stepViews = steps.filter((step) => step !== "edge_case_generation");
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
          {choice.subject !== "target_ships" && (
            <Choice
              label="Scenarios"
              title="Valid only: count only the monitor results in which no target ship failed a rule"
              value={choice.scenarios}
              options={SCENARIO_SCOPES.map((value) => ({ value, label: SCENARIO_LABELS[value] }))}
              onChange={(scenarios) => choose({ scenarios })}
            />
          )}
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
