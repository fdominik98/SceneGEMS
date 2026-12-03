import type { CSSProperties } from "react";
import { IconButton } from "../../../components/IconButton";
import { DownloadIcon } from "../../../components/icons";
import { describeEdgeCaseGeneration } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { NumberField } from "../../campaigns/wizard/fields";
import { describeResources, type JobTypeResources } from "../cluster/workbenchResources";
import { EntrySeedField } from "../pages/EntrySeedField";
import { PageEntryStatus } from "../pages/PageEntryStatus";
import { useEdgeCaseGenerationPageStore } from "../pages/pageStore";
import { NumberSetting, Setting, StepPanel, StepRow, type StepNotice, type StepStatus } from "../pages/StepPanel";
import { describeWhere, NO_INPUT_STATUS, readyStatus } from "../pages/stepWords";
import { useEdgeCaseGenerationInputStore } from "./edgeCaseGenerationInputStore";
import { useEdgeCaseGenerationStore } from "./edgeCaseGenerationStore";
import { edgeCaseGenerationInputProblem } from "./edgeCaseGenerationModel";
import { ScopeInput } from "./ScopeInput";
import { EDGE_CASE_GENERATION_SCOPE_TITLE, EDGE_CASE_GENERATION_TIMEOUT_TITLE, MAX_FECS_TITLE } from "../controls/settingTips";

interface Props {
  resources: JobTypeResources;
  /** The edge case generation runs or a running one is followed. */
  busy: boolean;
  onGenerate: () => void;
  onStop: () => void;
  /** Shows the specification editor (focuses it). */
  onShowSpecification: () => void;
  /** Every generated FEC's text as a ZIP; resolves once saved. */
  onExport: () => void;
  exporting: boolean;
  /** Puts the selected FEC (or the first) into the scene page's editor and shows it. */
  onNext: () => void;
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.replace(/\n$/, "").split("\n").length;
}

/**
 * The edge case generation page's panel: the specification (edited in the right pane) and the
 * scope, the search's seed and limits, and the FECs found with the way on to the scene page.
 */
export function EdgeCaseGenerationControls({ resources, busy, onGenerate, onStop, onShowSpecification, onExport, exporting, onNext }: Props) {
  const specification = useEdgeCaseGenerationInputStore((s) => s.specification);
  const label = useEdgeCaseGenerationInputStore((s) => s.specificationLabel);
  const scope = useEdgeCaseGenerationInputStore((s) => s.scope);
  const setScope = useEdgeCaseGenerationInputStore((s) => s.setScope);
  const maxFecs = useEdgeCaseGenerationInputStore((s) => s.maxFecs);
  const setMaxFecs = useEdgeCaseGenerationInputStore((s) => s.setMaxFecs);
  const timeoutSeconds = useEdgeCaseGenerationInputStore((s) => s.timeoutSeconds);
  const setTimeoutSeconds = useEdgeCaseGenerationInputStore((s) => s.setTimeoutSeconds);
  const shownEntry = useEdgeCaseGenerationStore((s) => s.campaignId);
  const result = useEdgeCaseGenerationStore((s) => s.result);
  const fecs = useEdgeCaseGenerationStore((s) => s.fecs);
  const running = useEdgeCaseGenerationStore((s) => s.running);
  const selectedFecId = useEdgeCaseGenerationStore((s) => s.selectedFecId);

  const notices: StepNotice[] = resources.blocker !== null ? [{ text: resources.blocker }] : [];
  const inputProblem = edgeCaseGenerationInputProblem(specification, scope);
  const canGenerate = notices.length === 0 && inputProblem === null && !busy;
  const lines = lineCount(specification);
  const shown = shownEntry !== null;
  const status: StepStatus = busy
    ? { label: "Generating", tone: "busy" }
    : shown
      ? fecs.length > 0
        ? { label: `${fecs.length} FEC${fecs.length === 1 ? "" : "s"} found`, tone: result?.stop_reason === "exhausted" ? "ok" : "warn" }
        : { label: "No FEC found", tone: "warn" }
      : lines === 0
        ? NO_INPUT_STATUS
        : inputProblem !== null
          ? { label: "Input incomplete", tone: "idle" }
          : readyStatus("generate");
  // A disabled button says what it waits for: the input first, then what blocks the run elsewhere.
  const disabledReason = inputProblem ?? notices[0]?.text;

  return (
    <StepPanel
      page="edgeCaseGeneration"
      title="Edge Case Generation"
      status={status}
      where={describeWhere(describeResources(resources))}
      notices={notices}
      actions={
        busy ? (
          <button type="button" onClick={onStop}>
            Stop
          </button>
        ) : (
          <button className="primary-btn accent" type="button" disabled={!canGenerate} title={canGenerate ? undefined : disabledReason} onClick={onGenerate}>
            Generate
          </button>
        )
      }
    >
      <StepRow label="Input">
        <span className="step-value" role="status">
          <span className="step-value-name">Specification</span>{" "}
          <span className={`step-value-text${lines > 0 ? "" : " is-empty"}`} title={label ?? undefined}>
            {lines === 0 ? "none written" : `${label ?? "written in the editor"}, ${lines} line${lines === 1 ? "" : "s"}`}
          </span>{" "}
          <button type="button" className="link-btn" onClick={onShowSpecification}>
            Edit in the specification pane
          </button>
        </span>
        <span className="step-setting step-scope" title={EDGE_CASE_GENERATION_SCOPE_TITLE}>
          <label className="step-setting-label has-tip" htmlFor="edge-cases-scope">
            Scope
          </label>
          <ScopeInput id="edge-cases-scope" value={scope} onChange={setScope} disabled={busy} />
        </span>
      </StepRow>

      <StepRow label="Setup">
        <EntrySeedField disabled={busy} />
        <Setting label="Max FECs" title={MAX_FECS_TITLE}>
          <span className="step-number" style={{ "--field-ch": 6 } as CSSProperties}>
            <NumberField integer min={1} value={maxFecs} placeholder="every" ariaLabel="Max FECs" disabled={busy} onChange={(value) => setMaxFecs(value === null ? null : Math.max(1, value))} />
          </span>
        </Setting>
        <NumberSetting
          label="Timeout"
          unit="s"
          integer
          min={1}
          max={86400}
          width={5}
          value={timeoutSeconds}
          disabled={busy}
          title={EDGE_CASE_GENERATION_TIMEOUT_TITLE}
          onChange={setTimeoutSeconds}
        />
      </StepRow>

      <StepRow
        label="Result"
        aside={
          <>
            <IconButton
              label="Export the FECs (ZIP of .problem files)"
              icon={<DownloadIcon />}
              disabled={busy || exporting || fecs.length === 0}
              title={exporting ? "Reading the FECs' texts..." : undefined}
              onClick={onExport}
            />
            <button
              type="button"
              className={fecs.length > 0 && !busy ? "primary-btn accent" : undefined}
              disabled={busy || fecs.length === 0}
              title={fecs.length > 0 ? `Put ${selectedFecId ?? fecs[0].fecId} into the scene page's editor and open it` : "Generate edge cases first"}
              onClick={onNext}
            >
              Next: Scene Generation
            </button>
          </>
        }
      >
        <span className="step-value">
          <span className="step-value-name">FECs</span>{" "}
          <span className={`step-value-text${shown ? "" : " is-empty"}`}>
            {busy ? (running?.message ?? "generating") : shown ? (result !== null ? describeEdgeCaseGeneration(result, fecs.length) : `${fecs.length} found`) : "none yet"}
          </span>
        </span>
        {busy && typeof running?.progress === "number" ? <progress className="fec-progress" max={1} value={running.progress} aria-label="Share of the cap found" /> : null}
        <PageEntryStatus store={useEdgeCaseGenerationPageStore} />
      </StepRow>
    </StepPanel>
  );
}
