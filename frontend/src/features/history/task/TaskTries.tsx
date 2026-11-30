import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { describeOperatorError, type OperatorClient } from "../../../domain/cluster/operatorApi";
import type { TaskJob } from "../../../domain/cluster/schemas";
import { formatDateTime, plural } from "../../campaigns/campaignFormat";
import { useOperatorClient } from "../../campaigns/useCampaignData";
import { ToneBadge } from "../campaignParts";
import { runtimeText, STAGE_LABELS } from "../historyModel";
import { formatTime } from "./taskFormat";
import { tryLines } from "./taskModel";

function JobLog({ client, jobId }: { client: OperatorClient; jobId: string }) {
  const query = useQuery({ queryKey: ["history", client.baseUrl, "job", jobId], queryFn: ({ signal }) => client.getJob(jobId, signal) });
  if (query.isPending) {
    return <p className="meta">Loading the log...</p>;
  }
  if (query.isError) {
    return <p className="meta warning">{describeOperatorError(query.error)}</p>;
  }
  const lines = query.data.log_lines;
  if (lines.length === 0) {
    return <p className="meta">The control node holds no log lines for this job. It keeps the last 200 lines in memory only, so a restart of the control node clears them.</p>;
  }
  return (
    <>
      <p className="meta">The last {plural(lines.length, "line")} the control node kept.</p>
      <pre className="history-job-log" tabIndex={0}>
        {lines.map((line) => `${formatTime(line.timestamp).slice(11)} ${line.stream}${line.source ? ` ${line.source}` : ""}  ${line.text}`).join("\n")}
      </pre>
    </>
  );
}

/** The tries of a task, one line each: stage, try, start, runtime, outcome, worker node, seed and time limit, with the job's log on demand. */
export function TaskTries({ jobs }: { jobs: readonly TaskJob[] }) {
  const client = useOperatorClient();
  const [logOf, setLogOf] = useState<string | null>(null);
  const lines = tryLines(jobs);
  if (lines.length === 0) {
    return <p className="meta">No job has been submitted for this task yet.</p>;
  }
  return (
    <div className="camp-table-wrap">
      <table className="camp-table camp-table--dense" aria-label="Tries of the task">
        <thead>
          <tr>
            <th>Stage</th>
            <th>Try</th>
            <th>Started</th>
            <th>Runtime</th>
            <th>Outcome</th>
            <th>Worker node</th>
            <th>Seed</th>
            <th>Time limit</th>
            <th>
              <span className="sr-only">Log</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => {
            const open = line.jobId !== null && logOf === line.jobId;
            return (
              <Fragment key={line.key}>
                <tr>
                  <td>{STAGE_LABELS[line.stage]}</td>
                  <td className="camp-num" title={line.executions > 1 ? `Worker nodes took the job up ${line.executions} times` : undefined}>
                    {line.tryNumber}
                  </td>
                  <td className="mono">{line.startedAt ? formatDateTime(line.startedAt) : ""}</td>
                  <td className="camp-num">{runtimeText(line.runtimeS)}</td>
                  <td>
                    <ToneBadge tone={line.tone}>{line.outcome.replace(/_/g, " ")}</ToneBadge>
                    {line.reason && <span className="camp-reason">{line.reason}</span>}
                  </td>
                  <td>{line.workerNode ?? ""}</td>
                  <td className="mono camp-num">{line.seed ?? ""}</td>
                  <td className="camp-num">{line.timeoutS === null ? "" : runtimeText(line.timeoutS)}</td>
                  <td className="history-cell-actions">
                    {line.jobId !== null && client !== null && (
                      <button type="button" aria-expanded={open} onClick={() => setLogOf(open ? null : line.jobId)}>
                        {open ? "Hide log" : "Log"}
                      </button>
                    )}
                  </td>
                </tr>
                {open && line.jobId !== null && client !== null && (
                  <tr>
                    <td colSpan={9}>
                      <JobLog client={client} jobId={line.jobId} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
