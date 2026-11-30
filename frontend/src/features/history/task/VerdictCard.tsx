import type { TaskVerdict } from "../../../domain/cluster/schemas";
import { ruleOutcomeRows } from "../ruleOutcomes";
import { formatSeconds } from "./taskFormat";

/** A task's monitor result: its state, the monitor, when it first failed, and every rule's outcome per vessel pair. */
export function VerdictCard({ verdict }: { verdict: TaskVerdict }) {
  const rows = ruleOutcomeRows(verdict.rule_outcomes);
  return (
    <article className={`history-verdict-card history-verdict-card--${verdict.state}`}>
      <header>
        <span className={`camp-verdict camp-verdict--${verdict.state}`}>{verdict.state === "unmonitored" ? "not monitored" : verdict.state}</span>
        <span className="meta">{verdict.monitor} monitor</span>
        {verdict.sensitive && (
          <span className="camp-badge camp-badge--warn" title="A repeat of the run may judge it the other way">
            sensitive
          </span>
        )}
        <span className="meta">
          {verdict.first_failure_time_s !== null ? `first failure at ${formatSeconds(verdict.first_failure_time_s)}` : "no failure"}
          {verdict.early_stop_time_s !== null ? `, stopped early at ${formatSeconds(verdict.early_stop_time_s)}` : ""}
          {verdict.margin !== null ? `, margin ${Number(verdict.margin.toFixed(3))}` : ""}
        </span>
      </header>
      {rows.length === 0 ? (
        <p className="meta">{verdict.state === "unmonitored" ? "The task was not monitored." : "The monitor reported no rule outcomes."}</p>
      ) : (
        <div className="camp-table-wrap">
          <table className="camp-table camp-table--dense" aria-label="Rule outcomes">
            <thead>
              <tr>
                <th>Outcome</th>
                <th>Rule</th>
                <th>Vessels</th>
                <th>First failure</th>
                <th>First pass</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={`${row.relation}|${row.rule}`}>
                  <td>
                    <span className={`camp-verdict camp-verdict--${row.outcome === "undecided" ? "none" : row.outcome}`}>{row.outcome}</span>
                  </td>
                  <td>{row.rule}</td>
                  <td className="mono">{row.relation}</td>
                  <td className="mono camp-num">{formatSeconds(row.failedAt)}</td>
                  <td className="mono camp-num">{formatSeconds(row.passedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </article>
  );
}
