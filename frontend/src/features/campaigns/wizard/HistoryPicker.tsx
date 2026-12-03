import { keepPreviousData, useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { listHistory, pathLabel } from "../../../domain/cluster/historyApi";
import { describeOperatorError, type OperatorClient } from "../../../domain/cluster/operatorApi";
import { IMPLIED_STEPS, type CampaignRow, type CampaignStep } from "../../../domain/cluster/schemas";
import { generatedFecLabel } from "../../../domain/edgeCases/edgeCaseGenerationResult";
import { formatDateTime, plural } from "../campaignFormat";
import { listPickable, type PickableOutput } from "./historyOutputs";
import { outputProblem } from "./inputItems";
import { CAMPAIGN_STEP_LABELS } from "./stepPlan";

/** Entries read per page of Campaign History; "Show older entries" reads the next page. */
export const ENTRY_PAGE = 100;
/** The name search reads the list once typing pauses, as the other searches of the console do. */
const SEARCH_DEBOUNCE_MS = 300;
const OUTPUTS_PER_PAGE = 25;
/** "Add every output" reads pages of this size and stops at the cap, so a huge entry does not freeze the wizard. */
const BULK_PAGE = 200;
export const BULK_CAP = 1000;

/** What an entry's outputs of a step are called in the count of the entry list. */
const COUNT_NOUNS: Record<CampaignStep, [string, string]> = {
  edge_case_generation: ["FEC", "FECs"],
  scene_generation: ["scene", "scenes"],
  trajectory_generation: ["planned", "planned"],
  simulation: ["recorded", "recorded"],
};

export interface HistoryPickerProps {
  client: OperatorClient | null;
  /** The steps of Campaign History whose outputs fit the campaign's first step. */
  sourceSteps: readonly CampaignStep[];
  /** The artifact kinds the first step takes. */
  kinds: readonly string[];
  /** What the picked outputs are called in the interface ("FECs", "scenes", "trajectories"). */
  noun: string;
  /** Whether the draft already holds this output. */
  isAdded: (entry: CampaignRow, step: CampaignStep, output: PickableOutput) => boolean;
  /** Adds the usable outputs the draft does not hold yet and says how many it added. */
  onPick: (entry: CampaignRow, step: CampaignStep, outputs: readonly PickableOutput[]) => number;
}

function stepsOfRow(row: CampaignRow): readonly CampaignStep[] {
  // A row of a control node without Phase 6 has no steps: it ran the whole chain
  return row.steps ?? IMPLIED_STEPS;
}

/** The steps of an entry whose outputs fit, in chain order. */
function sourceStepsOfEntry(row: CampaignRow, sourceSteps: readonly CampaignStep[]): CampaignStep[] {
  return stepsOfRow(row).filter((step) => sourceSteps.includes(step));
}

function flagsOf(output: PickableOutput): string {
  const flags: string[] = [];
  if (output.valid === true) {
    flags.push("valid");
  }
  if (output.complete === false) {
    flags.push("incomplete");
  }
  return flags.join(", ");
}

/** The outputs an entry has of each fitting step (one row read per step for its total), and whether it has any. */
function useOutputCounts(client: OperatorClient, row: CampaignRow, steps: readonly CampaignStep[]) {
  const counts = useQueries({
    queries: steps.map((step) => ({
      queryKey: ["wizard-output-count", client.baseUrl, row.campaign_id, step],
      queryFn: ({ signal }: { signal: AbortSignal }) => listPickable(client, row.campaign_id, step, { limit: 1, offset: 0 }, signal).then((page) => page.total ?? page.items.length),
      staleTime: 30_000,
    })),
  });
  const known = counts.every((count) => count.data !== undefined);
  const none = known && counts.every((count) => count.data === 0);
  const text = counts.some((count) => count.isError)
    ? "not read"
    : !known
      ? "..."
      : none
        ? "none yet"
        : steps.map((step, index) => `${counts[index].data} ${COUNT_NOUNS[step][counts[index].data === 1 ? 0 : 1]}`).join(", ");
  return { text, none };
}

function EntryRow({ client, row, steps, onChoose }: { client: OperatorClient; row: CampaignRow; steps: readonly CampaignStep[]; onChoose: (row: CampaignRow) => void }) {
  const counts = useOutputCounts(client, row, steps);
  return (
    <tr className={counts.none ? "wiz-history-row--empty" : undefined}>
      <td title={row.campaign_id}>{row.name}</td>
      <td>{row.kind === "workbench" ? "Workbench" : "Campaign"}</td>
      <td>{row.actual_state}</td>
      <td>{formatDateTime(row.created_at)}</td>
      <td title={steps.map((step) => CAMPAIGN_STEP_LABELS[step]).join(", ")}>{counts.text}</td>
      <td>
        <button type="button" aria-label={`Choose ${row.name}`} disabled={counts.none} title={counts.none ? "This entry has no outputs to start from yet." : undefined} onClick={() => onChoose(row)}>
          Choose
        </button>
      </td>
    </tr>
  );
}

function EntryList({ client, sourceSteps, noun, onChoose }: { client: OperatorClient; sourceSteps: readonly CampaignStep[]; noun: string; onChoose: (row: CampaignRow) => void }) {
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setName(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);
  const query = useInfiniteQuery({
    queryKey: ["wizard-history", client.baseUrl, name],
    queryFn: ({ pageParam, signal }) => listHistory(client, { q: name || undefined, limit: ENTRY_PAGE, offset: pageParam }, signal),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const read = pages.reduce((total, page) => total + page.items.length, 0);
      return last.items.length > 0 && last.total !== null && read < last.total ? read : undefined;
    },
    placeholderData: keepPreviousData,
  });
  const read = query.data?.pages.flatMap((page) => page.items) ?? [];
  const rows = read.filter((row) => sourceStepsOfEntry(row, sourceSteps).length > 0);
  const stepNames = sourceSteps.map((step) => CAMPAIGN_STEP_LABELS[step].toLowerCase()).join(" or ");
  return (
    <div className="wiz-history">
      <div className="wiz-class-bar">
        <input type="search" placeholder="Find an entry by name" aria-label="Find an entry by name" value={search} onChange={(event) => setSearch(event.target.value)} />
        {query.data && (
          <span className="meta" role="status">
            Entries that ran {stepNames}: {rows.length} of the {read.length} {query.hasNextPage ? "newest" : name ? "with this name" : "in Campaign History"}.
          </span>
        )}
      </div>
      {query.isLoading && <p className="meta" role="status">Loading Campaign History...</p>}
      {query.error && (
        <div className="wiz-error" role="alert">
          <p>Campaign History did not load: {describeOperatorError(query.error)}</p>
          <button type="button" onClick={() => void query.refetch()}>
            Try again
          </button>
        </div>
      )}
      {query.data && rows.length === 0 && !query.hasNextPage && (
        <p className="meta">No entry has {noun} to start from{name ? " with this name" : ""}. Run a workbench page or a campaign first, or upload a file.</p>
      )}
      {rows.length > 0 && (
        <div className="camp-table-wrap wiz-history-scroll">
          <table className="camp-table camp-table--dense">
            <thead>
              <tr>
                <th>Entry</th>
                <th>Kind</th>
                <th>State</th>
                <th>Created</th>
                <th>Outputs</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <EntryRow key={row.campaign_id} client={client} row={row} steps={sourceStepsOfEntry(row, sourceSteps)} onChoose={onChoose} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {query.hasNextPage && (
        <div>
          <button type="button" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            {query.isFetchingNextPage ? "Reading older entries..." : "Show older entries"}
          </button>
        </div>
      )}
    </div>
  );
}

function OutputList({
  client,
  entry,
  step,
  kinds,
  noun,
  isAdded,
  onPick,
}: {
  client: OperatorClient;
  entry: CampaignRow;
  step: CampaignStep;
  kinds: readonly string[];
  noun: string;
  isAdded: HistoryPickerProps["isAdded"];
  onPick: HistoryPickerProps["onPick"];
}) {
  const [page, setPage] = useState(0);
  const [bulk, setBulk] = useState<{ busy: boolean; message: string | null }>({ busy: false, message: null });
  const query = useQuery({
    queryKey: ["wizard-outputs", client.baseUrl, entry.campaign_id, step, page],
    queryFn: ({ signal }) => listPickable(client, entry.campaign_id, step, { limit: OUTPUTS_PER_PAGE, offset: page * OUTPUTS_PER_PAGE }, signal),
    placeholderData: keepPreviousData,
  });
  const total = query.data?.total ?? 0;
  const rows = query.data?.items ?? [];
  const pages = Math.max(1, Math.ceil(total / OUTPUTS_PER_PAGE));
  const generated = step === "edge_case_generation";

  const addPage = () => {
    const added = onPick(entry, step, rows);
    setBulk({ busy: false, message: added === 0 ? "Nothing new on this page." : `Added ${plural(added, "output")} of this page.` });
  };

  const addEvery = async () => {
    setBulk({ busy: true, message: null });
    try {
      const all: PickableOutput[] = [];
      let offset = 0;
      let available = total;
      while (offset < available && all.length < BULK_CAP) {
        const result = await listPickable(client, entry.campaign_id, step, { limit: BULK_PAGE, offset });
        available = result.total ?? available;
        all.push(...result.items);
        if (result.items.length === 0) {
          break;
        }
        offset += result.items.length;
      }
      const added = onPick(entry, step, all.slice(0, BULK_CAP));
      const skipped = Math.max(0, available - BULK_CAP);
      setBulk({
        busy: false,
        message: `Added ${plural(added, "output")}${skipped > 0 ? `; the first ${BULK_CAP} were read, ${plural(skipped, "more output")} not added` : ""}.`,
      });
    } catch (error) {
      setBulk({ busy: false, message: `The outputs did not load: ${describeOperatorError(error)}` });
    }
  };

  return (
    <div className="wiz-history">
      {query.isLoading && <p className="meta" role="status">Loading the outputs...</p>}
      {query.error && (
        <div className="wiz-error" role="alert">
          <p>The outputs did not load: {describeOperatorError(query.error)}</p>
          <button type="button" onClick={() => void query.refetch()}>
            Try again
          </button>
        </div>
      )}
      {query.data && (
        <>
          <div className="wiz-class-bar">
            <span className="meta">
              {plural(total, "output")} in {CAMPAIGN_STEP_LABELS[step].toLowerCase()}
            </span>
            <button type="button" disabled={bulk.busy || rows.length === 0} onClick={addPage}>
              Add the {rows.length} shown
            </button>
            <button type="button" disabled={bulk.busy || total === 0} onClick={() => void addEvery()}>
              {bulk.busy ? "Adding..." : `Add every output (${total})`}
            </button>
          </div>
          {bulk.message && (
            <p className="wiz-hint" role="status">
              {bulk.message}
            </p>
          )}
          {rows.length === 0 ? (
            <p className="meta">This step has no {noun} yet.</p>
          ) : (
            <div className="camp-table-wrap wiz-history-scroll">
              <table className="camp-table camp-table--dense">
                <thead>
                  {generated ? (
                    <tr>
                      <th>FEC</th>
                      <th>Vessels</th>
                      <th>Obstacles</th>
                      <th />
                    </tr>
                  ) : (
                    <tr>
                      <th>Task</th>
                      <th>FEC</th>
                      <th>State</th>
                      <th>Output</th>
                      <th>Monitor</th>
                      <th />
                    </tr>
                  )}
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const problem = outputProblem(row, kinds);
                    const added = isAdded(entry, step, row);
                    const task = row.path === null ? "" : pathLabel(row.path, row.step);
                    const what = generated ? generatedFecLabel(row.fec_id) : `task ${task} of ${row.fec_id}`;
                    const button = (
                      <button type="button" disabled={problem !== null || added} aria-label={`${added ? "Added" : "Add"} ${what}`} title={problem ?? undefined} onClick={() => onPick(entry, step, [row])}>
                        {added ? "Added" : "Add"}
                      </button>
                    );
                    if (generated) {
                      return (
                        <tr key={row.fec_id}>
                          <td title={row.fec_id}>{generatedFecLabel(row.fec_id)}</td>
                          <td className="camp-num">{row.vessel_count ?? "?"}</td>
                          <td className="camp-num">{row.obstacle_count ?? "?"}</td>
                          <td>{button}</td>
                        </tr>
                      );
                    }
                    return (
                      <tr key={row.task_id ?? row.fec_id}>
                        <td className="camp-num" title={`Task ${row.task_id} of the entry`}>
                          {task}
                        </td>
                        <td title={row.fec_id}>{row.fec_id}</td>
                        <td>{row.state}</td>
                        <td>{problem ?? (flagsOf(row) || "available")}</td>
                        <td>{row.verdict ? row.verdict.state : "none"}</td>
                        <td>{button}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {pages > 1 && (
            <div className="wiz-class-bar">
              <button type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>
                Previous page
              </button>
              <span className="meta">
                Page {page + 1} of {pages}
              </span>
              <button type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>
                Next page
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Picks outputs of an earlier step from Campaign History: the entries that ran a fitting step (with how many outputs
 * each has), then a step of the chosen entry, then all or chosen outputs. `HistoryInputSelector` shows it in a dialog.
 */
export function HistoryPicker({ client, sourceSteps, kinds, noun, isAdded, onPick }: HistoryPickerProps) {
  const [entry, setEntry] = useState<CampaignRow | null>(null);
  const [chosenStep, setChosenStep] = useState<CampaignStep | null>(null);
  if (!client) {
    return <p className="meta">Select a cluster to browse Campaign History.</p>;
  }
  if (!entry) {
    return (
      <EntryList
        client={client}
        sourceSteps={sourceSteps}
        noun={noun}
        onChoose={(row) => {
          setEntry(row);
          setChosenStep(null);
        }}
      />
    );
  }
  const available = sourceStepsOfEntry(entry, sourceSteps);
  const step = chosenStep && available.includes(chosenStep) ? chosenStep : available[0];
  return (
    <div className="wiz-history">
      <div className="wiz-class-bar">
        <strong title={entry.campaign_id}>{entry.name}</strong>
        <button type="button" onClick={() => setEntry(null)}>
          Choose another entry
        </button>
      </div>
      {available.length > 1 && (
        <div className="ce-tabs" role="group" aria-label="Step of the entry">
          {available.map((candidate) => (
            <button key={candidate} type="button" className={`ce-tab${candidate === step ? " active" : ""}`} aria-pressed={candidate === step} onClick={() => setChosenStep(candidate)}>
              {CAMPAIGN_STEP_LABELS[candidate]}
            </button>
          ))}
        </div>
      )}
      <OutputList key={`${entry.campaign_id}-${step}`} client={client} entry={entry} step={step} kinds={kinds} noun={noun} isAdded={isAdded} onPick={onPick} />
    </div>
  );
}
