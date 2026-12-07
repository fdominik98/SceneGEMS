import type { ObservableInstance } from "../../../domain/cluster/observableInstances";
import { useObservedInstance } from "../../../domain/cluster/useObservedInstance";
import { PoolStatusPanel } from "./PoolStatusPanel";
import { TopicNotice } from "./StatusParts";
import { ViewerHeader } from "./ViewerHeader";

/**
 * The pool of a subsystem that publishes no preview (edge case generation, monitoring, simulation): what it runs
 * and what waits in it. What a task does shows on its job, under the worker node's leased jobs.
 */
export function PoolViewer({ instance }: { instance: ObservableInstance }) {
  const { state: topic } = useObservedInstance(instance.topic);

  return (
    <div className="instances-viewer">
      <ViewerHeader instance={instance} topic={topic} />
      <TopicNotice topic={topic} noun="instance" />
      <PoolStatusPanel status={topic.data?.poolStatus ?? null} live={topic.status === "live"} />
      <p className="meta">A task's status, log and frames show on its job, under "Leased jobs".</p>
    </div>
  );
}
