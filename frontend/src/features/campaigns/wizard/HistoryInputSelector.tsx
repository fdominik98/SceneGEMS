import { useState } from "react";
import type { OperatorClient } from "../../../domain/cluster/operatorApi";
import type { CampaignStep } from "../../../domain/cluster/schemas";
import { plural } from "../campaignFormat";
import { DialogLayer } from "./DialogLayer";
import { HistoryPicker, type HistoryPickerProps } from "./HistoryPicker";
import { CAMPAIGN_STEP_LABELS } from "./stepPlan";

export interface HistoryInputSelectorProps extends Omit<HistoryPickerProps, "client"> {
  client: OperatorClient | null;
  /** How many inputs the draft holds now, for the dialog's footer. */
  chosen: number;
  /** What one chosen input is called ("functional scenario", "item"). */
  chosenNoun: string;
}

function sourceWords(steps: readonly CampaignStep[]): string {
  return steps.map((step) => CAMPAIGN_STEP_LABELS[step].toLowerCase()).join(" or ");
}

/**
 * The input selector for outputs of Campaign History: one button on the Input page that opens the picker in a
 * dialog of its own, so the page keeps only what was chosen. It serves every first step after the design space
 * exploration: explored FECs for scene generation, scenes for trajectory generation, trajectories for simulation.
 */
export function HistoryInputSelector({ client, chosen, chosenNoun, ...picker }: HistoryInputSelectorProps) {
  const [open, setOpen] = useState(false);
  const title = `${picker.noun[0].toUpperCase()}${picker.noun.slice(1)} from Campaign History`;
  return (
    <>
      <div>
        <button
          type="button"
          aria-haspopup="dialog"
          disabled={!client}
          title={`Take the ${picker.noun} of an entry that ran ${sourceWords(picker.sourceSteps)}: a campaign or a workbench run`}
          onClick={() => setOpen(true)}
        >
          Choose from Campaign History...
        </button>
      </div>
      {open && (
        <DialogLayer title={title} closeLabel="Close Campaign History" onClose={() => setOpen(false)} className="wiz-catalog--picker">
          <div className="wiz-picker-body">
            <p className="meta">
              The entries of Campaign History that ran {sourceWords(picker.sourceSteps)}. Choose one, then add its {picker.noun} one by one, a page or all of
              them; each becomes one {chosenNoun} of this campaign.
            </p>
            <HistoryPicker client={client} {...picker} />
          </div>
          <footer className="wiz-picker-foot">
            <span className="meta" role="status">
              {plural(chosen, chosenNoun)} chosen for this campaign
            </span>
            <button type="button" className="primary-btn" onClick={() => setOpen(false)}>
              Done
            </button>
          </footer>
        </DialogLayer>
      )}
    </>
  );
}
