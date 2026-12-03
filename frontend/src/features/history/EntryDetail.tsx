import { useEffect, useState } from "react";
import { describeOperatorError } from "../../domain/cluster/operatorApi";
import { isEdgeCaseGenerationFec } from "../../domain/edgeCases/edgeCaseGenerationResult";
import type { CampaignDetail as CampaignDetailView, CampaignStep } from "../../domain/cluster/schemas";
import { formatDateTime, plural, runDuration } from "../campaigns/campaignFormat";
import { baseSeed, campaignProgress, isFinalState, NOT_STARTED_HINT, runInfos, stepMonitored, stepTotalDetail, stepTotals } from "./campaignModel";
import { EmptyState, ProgressBar, StateBadge, Tile, ToneBadge } from "./campaignParts";
import { Analytics } from "./analytics/Analytics";
import { ConfigPanel, type ConfigVersion } from "./ConfigPanel";
import { ResourceUsage } from "./ResourceUsage";
import { ControlsBar } from "./ControlsBar";
import { CoverageTable } from "./CoverageTable";
import { DeleteEntry } from "./DeleteEntry";
import { EntrySection } from "./EntrySection";
import { EventsFeed } from "./EventsFeed";
import { GeneratedFecOutputs } from "./GeneratedFecOutputs";
import { ExportDialog } from "./ExportDialog";
import { FailureReasons } from "./FailureReasons";
import { entryKind, entrySteps, initialStep, KIND_LABELS, originLabel, STEP_LABELS, stepsRangeLabel } from "./historyModel";
import { MadeFrom } from "./historyParts";
import { StepOutputs } from "./StepOutputs";
import { useCampaignConfig, useCampaignEvents, useCampaignFeed, useStartBlocker } from "./useCampaignFeed";
import { useKnownEntryNames } from "./useHistoryData";
import { useLoadIntoWizard } from "./useLoadIntoWizard";

function useNow(intervalMs: number, ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) {
      return undefined;
    }
    // The clock may have stood still since the entry was shown: catch up at once, then tick
    const first = setTimeout(() => setNow(Date.now()), 0);
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [intervalMs, ticking]);
  return now;
}

/** How long the entry ran; it counts up each second while the entry runs, and only this text renders again. */
export function RunDuration({ startedAt, finishedAt, prefix = "" }: { startedAt: string | null; finishedAt: string | null; prefix?: string }) {
  const now = useNow(1_000, startedAt !== null && finishedAt === null);
  return (
    <>
      {prefix}
      {runDuration(startedAt, finishedAt, now)}
    </>
  );
}

function Totals({ detail, steps }: { detail: CampaignDetailView; steps: readonly CampaignStep[] }) {
  const { totals } = detail;
  const verdicts = totals.verdicts;
  const failed = verdicts.failed ?? 0;
  const perStep = stepTotals(detail.fecs, steps, isFinalState(detail.actual_state));
  // A control node before campaign tasks counts cases against the FECs' quotas
  const progress = campaignProgress(totals);
  const partial = totals.fecs_partial ?? 0;
  return (
    <div className="stat-tiles camp-tiles">
      {perStep === null ? (
        <div className="stat-tile camp-tile-wide">
          <span className="stat-tile-label">Complete</span>
          <span className="stat-tile-value">
            {progress.complete} <span className="camp-tile-of">of {progress.quota}</span>
          </span>
          <ProgressBar fraction={progress.fraction} tone={detail.actual_state === "completed" ? "ok" : "info"} />
          <span className="stat-tile-detail">
            {progress.inFlight} in flight
            {progress.dropped > 0 ? `, ${progress.dropped} dropped or failed` : ""}
          </span>
        </div>
      ) : (
        perStep.map((total) => (
          <div key={total.step} className="stat-tile" aria-label={`${STEP_LABELS[total.step]} tasks`}>
            <span className="stat-tile-label">{STEP_LABELS[total.step]}</span>
            <span className="stat-tile-value">
              {total.complete} <span className="camp-tile-of">of {total.planned}</span>
            </span>
            <ProgressBar compact fraction={total.planned > 0 ? Math.min(1, total.complete / total.planned) : 0} tone={total.lost > 0 ? "warn" : total.complete >= total.planned && total.planned > 0 ? "ok" : "info"} />
            <span className="stat-tile-detail" title={total.waiting + total.not_reached > 0 ? NOT_STARTED_HINT : undefined}>
              {stepTotalDetail(total)}
            </span>
          </div>
        ))
      )}
      <Tile
        label="FECs"
        value={totals.fecs}
        detail={`${totals.fecs_complete} complete, ${partial} partial, ${totals.fecs_abandoned} abandoned${totals.fecs_open > 0 ? `, ${totals.fecs_open} open` : ""}`}
        tone={totals.fecs_abandoned > 0 ? "bad" : partial > 0 ? "warn" : undefined}
      />
      <Tile
        label="Monitor results"
        value={Object.values(verdicts).reduce((sum, count) => sum + count, 0)}
        detail={`${verdicts.passed ?? 0} passed, ${failed} failed${(verdicts.unmonitored ?? 0) > 0 ? `, ${verdicts.unmonitored} not monitored` : ""}`}
        tone={failed > 0 ? "warn" : undefined}
      />
    </div>
  );
}

function StepTabs({ steps, step, onSelect }: { steps: readonly CampaignStep[]; step: CampaignStep; onSelect: (step: CampaignStep) => void }) {
  return (
    <div className="history-tabs" role="tablist" aria-label="Executed steps">
      {steps.map((entry) => (
        <button
          key={entry}
          type="button"
          role="tab"
          id={`history-tab-${entry}`}
          aria-selected={entry === step}
          aria-controls="history-step-panel"
          className={`history-tab${entry === step ? " history-tab--on" : ""}`}
          onClick={() => onSelect(entry)}
        >
          {STEP_LABELS[entry]}
        </button>
      ))}
    </div>
  );
}

export interface EntryDetailProps {
  campaignId: string;
  /** The step tab to show; null opens the last executed step. */
  step: CampaignStep | null;
  onStep: (step: CampaignStep) => void;
  onBack: () => void;
  onOpenEntry: (campaignId: string) => void;
  /** Shows one task of the entry. */
  onOpenTask: (taskId: number) => void;
}

/**
 * One entry of Campaign History. Always on the page: its name and state with the export and the controls that
 * apply to a campaign now, the tasks per step and the FECs. The rest are sections of one kind (`EntrySection`),
 * each opened and closed by its row: the tasks of each executed step (open at first), why tasks did not complete,
 * for a campaign the analytics and the coverage per FEC, then the machine use, the activity log and the config
 * with who made the entry, its input, seed, id and times. The numbers follow `campaign:<id>`.
 */
export function EntryDetail({ campaignId, step: rememberedStep, onStep, onBack, onOpenEntry, onOpenTask }: EntryDetailProps) {
  const [exporting, setExporting] = useState(false);
  const feed = useCampaignFeed(campaignId);
  const events = useCampaignEvents(campaignId, feed.lastEventId, feed.pushedEvents, feed.source === "poll");
  const config = useCampaignConfig(campaignId);
  const { detail } = feed;
  const startBlocker = useStartBlocker(config.data);
  const knownNames = useKnownEntryNames();
  const wizard = useLoadIntoWizard();

  const back = (
    <button type="button" className="camp-back" onClick={onBack}>
      Back to the history
    </button>
  );

  if (feed.loading) {
    return (
      <div className="camp-detail">
        {back}
        <p className="meta" role="status">Loading the entry...</p>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="camp-detail">
        {back}
        <EmptyState title="The entry did not load" tone="error">
          <p className="meta">{feed.error ? describeOperatorError(feed.error) : `No entry ${campaignId} on this control node. It may have been deleted.`}</p>
          <div>
            <button type="button" onClick={feed.refetch}>
              Try again
            </button>
          </div>
        </EmptyState>
      </div>
    );
  }

  const kind = entryKind(detail);
  const steps = entrySteps(detail);
  const step = initialStep(steps, rememberedStep);
  const runs = runInfos(config.data);
  const names = runs.map((run) => run.label);
  const seed = baseSeed(config.data);
  const isCampaign = kind === "campaign";
  const final = isFinalState(detail.actual_state);
  const madeFrom = detail.made_from ?? [];
  // The edge case generation counts as an entry of its own among the FECs; its tasks are in its tile and its step
  const fecs = detail.fecs.filter((fec) => !isEdgeCaseGenerationFec(fec.fec_id));
  // A campaign's config can start a new campaign in the wizard; a workbench run is run again on its workbench page
  const stored = config.data;
  const currentConfig = stored?.versions.find((version) => version.version === stored.current_version);
  const loadVersion = (version: ConfigVersion) => wizard.load(version.config, { name: detail.name, version: version.version });
  const loadBlocker = wizard.blocker ?? (currentConfig ? null : config.isLoading ? "Reading the config" : "The config did not load");
  const configHint = stored ? `version ${stored.current_version} of ${stored.versions.length}, read-only` : config.isLoading ? "loading" : "not loaded";

  return (
    <div className="camp-detail">
      <div className="camp-detail-head panel">
        <div className="camp-detail-title">
          {back}
          <h3>{detail.name}</h3>
          <ToneBadge tone={isCampaign ? "info" : "idle"}>{KIND_LABELS[kind]}</ToneBadge>
          <StateBadge state={detail.actual_state} desired={detail.desired_state} />
          {!final && (
            <span
              className={`camp-badge camp-badge--${feed.source === "live" ? "ok" : "warn"}`}
              title={feed.source === "live" ? "Coverage and events arrive over the live channel." : "The live channel is not delivering; the page polls the control node every 4 s."}
            >
              {feed.source === "live" ? "live" : feed.liveStatus === "error" ? "polling, live channel refused" : "polling"}
            </span>
          )}
          <div className="camp-head-actions">
            <button type="button" className="primary-btn accent" onClick={() => setExporting(true)} title="Download the entry as a ZIP archive: its config, tables of its tasks, tries and monitor results, and its outputs on request">
              Export...
            </button>
            {isCampaign && (
              <button
                type="button"
                disabled={loadBlocker !== null}
                title={loadBlocker ?? "Start a new campaign from this config in the Campaigns section: run it again, or adjust it first"}
                onClick={() => currentConfig && loadVersion(currentConfig)}
              >
                Load the config
              </button>
            )}
            {final && <DeleteEntry entry={detail} onDeleted={onBack} />}
          </div>
        </div>
        <p className="history-entry-line">
          {stepsRangeLabel(steps)}, <RunDuration startedAt={detail.started_at} finishedAt={detail.finished_at} prefix={final ? "ran for " : "running for "} />
          {madeFrom.length > 0 && (
            <>
              , made from <MadeFrom ids={madeFrom} names={knownNames} onOpen={onOpenEntry} />
            </>
          )}
        </p>
        {detail.state_reason && (
          <p className={`camp-state-reason camp-state-reason--${detail.actual_state}`} role="status">
            <strong>{detail.actual_state === "stalled" ? "Why it is stalled." : "State reason."}</strong> {detail.state_reason}
          </p>
        )}
        {exporting && <ExportDialog campaignId={campaignId} name={detail.name} running={!final} onClose={() => setExporting(false)} />}
        {isCampaign && <ControlsBar campaign={detail} onChanged={feed.applySummary} startBlocker={startBlocker} />}
      </div>
      {feed.error && <p className="meta warning">The numbers may be stale: {describeOperatorError(feed.error)}</p>}
      <Totals detail={detail} steps={steps} />
      <EntrySection name="steps" title="Tasks per step" hint={steps.map((entry) => STEP_LABELS[entry].toLowerCase()).join(", ")} defaultOpen>
        <div className="history-steps">
          <StepTabs steps={steps} step={step} onSelect={onStep} />
          <div id="history-step-panel" role="tabpanel" aria-labelledby={`history-tab-${step}`}>
            {step === "edge_case_generation" ? (
              <GeneratedFecOutputs key={step} campaignId={campaignId} fecs={detail.fecs} running={!final} onOpenTask={onOpenTask} />
            ) : (
              <StepOutputs key={step} campaignId={campaignId} step={step} running={!final} monitored={stepMonitored(config.data, step)} runs={runs} onOpenEntry={onOpenEntry} onOpenTask={onOpenTask} />
            )}
          </div>
        </div>
      </EntrySection>
      {detail.totals.dropped > 0 && (
        <EntrySection name="failures" title="Why tasks did not complete" hint={`${plural(detail.totals.dropped, "task")} dropped or failed, by reason`}>
          <FailureReasons campaignId={campaignId} running={!final} onOpenTask={onOpenTask} />
        </EntrySection>
      )}
      {isCampaign && (
        <EntrySection name="analytics" title="Analytics" hint="figures per step and rule, as SVG, PDF and PNG">
          <Analytics campaignId={campaignId} detail={detail} steps={steps} config={stored} running={!final} />
        </EntrySection>
      )}
      {isCampaign && fecs.length > 0 && (
        <EntrySection name="coverage" title="Coverage per FEC" hint={plural(fecs.length, "FEC")}>
          <CoverageTable classes={fecs} runNames={names} steps={steps.filter((entry) => entry !== "edge_case_generation")} ended={final} />
        </EntrySection>
      )}
      <EntrySection name="machine-use" title="Machine use" hint="CPU, memory, disk and slots of the worker nodes over the run, as figures">
        <ResourceUsage campaignId={campaignId} name={detail.name} running={!final} />
      </EntrySection>
      <EntrySection name="events" title="Activity log" hint={`${plural(events.length, "event")}${final ? "" : feed.source === "live" ? ", live" : ", polled"}`}>
        <EventsFeed events={events} />
      </EntrySection>
      <EntrySection name="config" title="Config and entry details" hint={configHint}>
        <dl className="camp-facts">
          <div>
            <dt>Made by</dt>
            <dd>{originLabel(detail.origin)}</dd>
          </div>
          <div>
            <dt>Input</dt>
            <dd>
              {detail.input && detail.input.item_count > 0
                ? `${plural(detail.input.item_count, "item")} for ${STEP_LABELS[detail.input.first_step].toLowerCase()}`
                : steps[0] === "edge_case_generation"
                  ? "the FECs of the edge case generation"
                  : steps[0] === "scene_generation"
                    ? "catalog FECs or scenarios"
                    : "not reported"}
            </dd>
          </div>
          <div title="Every task takes its seed from this one, its FEC and its path; a new try derives its own from the task's">
            <dt>Base seed</dt>
            <dd className="mono">{seed ?? (config.isLoading ? "loading" : "not reported")}</dd>
          </div>
          <div>
            <dt>Entry id</dt>
            <dd>
              <code>{detail.campaign_id}</code>
            </dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{formatDateTime(detail.created_at)}</dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{formatDateTime(detail.started_at)}</dd>
          </div>
          <div>
            <dt>Finished</dt>
            <dd>{detail.finished_at ? formatDateTime(detail.finished_at) : "not finished"}</dd>
          </div>
          {steps.includes("simulation") && (
            <div>
              <dt>Runs</dt>
              <dd>{names.length > 0 ? names.join(", ") : plural(1, "run")}</dd>
            </div>
          )}
        </dl>
        <ConfigPanel config={config.data} error={config.error} loading={config.isLoading} onLoad={isCampaign ? loadVersion : undefined} loadBlocker={wizard.blocker} />
      </EntrySection>
    </div>
  );
}
