import type { PoolStatus, PoolTask } from "../../../domain/cluster/liveTopics";
import { poolTaskLabel } from "../../../domain/cluster/observableInstances";
import { StateChip } from "./StatusParts";

function TaskRow({ task, state }: { task: PoolTask; state: "running" | "queued" }) {
  return (
    <li className="instances-task">
      <StateChip state={state} />
      <span className="instances-task-name">{poolTaskLabel(task.name)}</span>
      <code className="instances-id" title={task.task_uuid}>
        {task.task_uuid.slice(0, 8)}
      </code>
    </li>
  );
}

/**
 * What a pool runs and what waits in it: the subsystem's own account of its tasks, which it sends once a second
 * while it is up. `live` says the instance topic is subscribed, so a missing status means none has arrived yet;
 * without a subscription and without a status there is nothing to show.
 */
export function PoolStatusPanel({ status, live }: { status: PoolStatus | null; live: boolean }) {
  if (status === null && !live) {
    return null;
  }
  const busy = status !== null && status.running.length > 0;
  return (
    <section className="instances-card" aria-label="Pool status">
      <header className="instances-card-head">
        <h3>Pool</h3>
        {status && <span className={`instances-chip instances-chip--${busy ? "run" : "ok"}`}>{busy ? "busy" : "idle"}</span>}
      </header>
      {status === null ? (
        <p className="meta" role="status">
          No status yet. A subsystem says what it runs once a second while it is up.
        </p>
      ) : (
        <>
          <dl className="instances-facts">
            <div>
              <dt>Tasks running</dt>
              <dd>
                {status.running.length} of {status.pool_size}
              </dd>
            </div>
            <div>
              <dt>Tasks waiting</dt>
              <dd>{status.queued.length}</dd>
            </div>
          </dl>
          {status.running.length + status.queued.length > 0 && (
            <ul className="instances-task-list" aria-label="Tasks of the pool">
              {status.running.map((task) => (
                <TaskRow key={task.task_uuid} task={task} state="running" />
              ))}
              {status.queued.map((task) => (
                <TaskRow key={task.task_uuid} task={task} state="queued" />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
