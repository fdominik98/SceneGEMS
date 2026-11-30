import { useState } from "react";
import { DialogLayer } from "../../components/DialogLayer";
import { describeOperatorError } from "../../domain/cluster/operatorApi";
import { useOperatorClient } from "../campaigns/useCampaignData";
import { exportOutputsText } from "./historyModel";
import { useExportSize } from "./useHistoryData";

export interface ExportDialogProps {
  campaignId: string;
  name: string;
  /** The entry still runs: the export holds what exists now. */
  running: boolean;
  onClose: () => void;
}

/**
 * Exports an entry as a ZIP archive: its config, a summary and the tables of its FECs, tasks, tries,
 * run records, monitor results and events, and on request every output. The browser downloads the
 * archive itself, so a large one streams to disk and never sits in the page's memory.
 */
export function ExportDialog({ campaignId, name, running, onClose }: ExportDialogProps) {
  const client = useOperatorClient();
  const size = useExportSize(campaignId, true);
  const [outputs, setOutputs] = useState(false);
  const available = size.data !== undefined && size.data.outputs_available && size.data.outputs > 0;
  const href = client ? client.url(`/cluster/campaigns/${encodeURIComponent(campaignId)}/export`, outputs && available ? { outputs: true } : undefined) : undefined;
  return (
    <DialogLayer title={`Export ${name}`} onClose={onClose}>
      <p className="meta">A ZIP archive with the config, a summary and one table each of the FECs, tasks, tries, run records, monitor results, rule outcomes and events.</p>
      {running && <p className="meta warning">The entry still runs: the archive holds what exists now.</p>}
      <label className="history-export-check">
        <input type="checkbox" checked={outputs && available} disabled={!available} onChange={(event) => setOutputs(event.target.checked)} /> With the outputs
        <span className="meta">
          {size.isLoading ? "counting them..." : size.error ? `their size is not known: ${describeOperatorError(size.error)}` : exportOutputsText(size.data)}
        </span>
      </label>
      <div className="dialog-actions">
        {href ? (
          <a className="primary-btn accent" href={href} download onClick={onClose}>
            Download
          </a>
        ) : null}
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </DialogLayer>
  );
}
