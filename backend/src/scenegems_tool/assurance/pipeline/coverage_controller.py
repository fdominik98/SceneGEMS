"""Which tasks a FEC starts and completes, and when it closes, so the outcome does not depend on timing.

A FEC (class) plans a tree of tasks (StageGraph.planned): its root tasks (its replicas of its first
step; the exploration class's, one per scope and replica; an item campaign's simulation, one per
replica and run config) and, per task of a step, the next step's replicas. Every task has its own
seed (case_seed for a root, replica_seed for a child), so what a task gives is a function of its
seed and not of when it ran:

- Root tasks start in plan order (plan_root_tasks: round robin over the open classes, each in its
  plan order), at most room per tick under backpressure, and none is replaced: a failed or
  timed-out job starts over as a new try of its task within its step's failure budget (config
  format 4), so a task whose last try fails is lost. A task that succeeds spawns its children in
  the same transaction (the task machine), not here.
- A task whose output, verdict and calibration are through is ready; the controller completes
  every ready task (writes its verdict, applies retention).
- A FEC closes once all its roots have started and no task is active: complete when every planned
  task of every step completed, partial otherwise (a task was lost, and so its subtree was not
  reached). abandoned is left for a FEC the campaign stopped.

Backpressure: a new root task starts only while every stage has fewer queued jobs (and intents)
of the campaign than its cap; how many start is bounded by the cap of the stage new roots start
at. The exploration stands apart, as its tasks are independent of every other: an exploration task
starts under the exploration's cap alone, and the root tasks of the FECs found so far do not wait
for explorations still in the queue. The cap of a stage is the config's or, when that is larger, the slots the campaign's worker
nodes offer for the stage now (ClusterCaps), the exploration's too: a cap below the slots would
start fewer tasks in a tick than the cluster has free slots for, and leave them idle while work is
left, so explorations of several scopes run on several machines at once.
"""

from dataclasses import dataclass, field
from typing import Callable, Dict, List, Mapping, Optional, Sequence, Tuple, Union

from scenegems_tool.assurance.campaign.campaign_config import CampaignStep, QueueDepthCaps
from scenegems_tool.assurance.pipeline.stage_graph import JOB_STAGES, TaskSpec, task_step
from scenegems_tool.persistence.schema import CampaignClassState, PipelineStage, TaskState, TaskStep
from scenegems_tool.persistence.stores import ClassRecord, TaskRecord


def is_ready(task: TaskRecord) -> bool:
    """The active task's output, verdict and calibration are through: the controller may complete it."""
    return task.state == TaskState.ACTIVE and task.stage == PipelineStage.VERDICT


@dataclass(frozen=True)
class FecDecision:
    complete: Tuple[int, ...] = ()  # ready tasks to complete now, in path order
    close: Optional[CampaignClassState] = None  # complete or partial
    reason: Optional[str] = None


StepCounts = Mapping[TaskStep, Mapping[TaskState, int]]


def _count(counts: StepCounts, step: TaskStep, *states: TaskState) -> int:
    return sum(count for state, count in counts.get(step, {}).items() if state in states)


def decide_fec(ready: Sequence[TaskRecord], counts: StepCounts, planned: Mapping[CampaignStep, int], roots_planned: int, roots_started: int) -> FecDecision:
    """The decision for one open FEC from its ready tasks and its tasks' counts per step and state (as they are before the ready ones complete)."""
    to_complete = tuple(task.task_id for task in sorted(ready, key=lambda task: task.path_key))  # a parent before its children
    active = sum(_count(counts, step, TaskState.ACTIVE) for step in counts) - len(to_complete)
    root_step = next(iter(planned), None)  # planned is in chain order: its first step holds the roots
    root_rows = sum(counts.get(task_step(root_step), {}).values()) if root_step is not None else 0
    if roots_started < roots_planned or root_rows < roots_planned or active > 0:
        return FecDecision(to_complete)  # a planned root without its task row yet keeps the FEC open too
    completing: Dict[TaskStep, int] = {}
    for task in ready:
        completing[task.step] = completing.get(task.step, 0) + 1
    total = sum(planned.values())
    parts, complete_tasks = [], 0
    for step, count in planned.items():
        step_of_task = task_step(step)
        complete = _count(counts, step_of_task, TaskState.COMPLETE) + completing.get(step_of_task, 0)
        lost = _count(counts, step_of_task, TaskState.DROPPED, TaskState.FAILED)
        cancelled = _count(counts, step_of_task, TaskState.CANCELLED)
        complete_tasks += complete
        part = f"{step.value.replace('_', ' ')} {complete} of {count}"
        if lost:
            part += f", {lost} lost"
        if cancelled:
            part += f", {cancelled} cancelled"
        not_reached = count - complete - lost - cancelled
        if not_reached > 0:
            part += f", {not_reached} not reached"
        parts.append(part)
    if complete_tasks == total:
        return FecDecision(to_complete, CampaignClassState.COMPLETE, f"all {total} planned tasks complete")
    return FecDecision(to_complete, CampaignClassState.PARTIAL, f"{complete_tasks} of {total} planned tasks complete: {'; '.join(parts)}")


@dataclass(frozen=True)
class ClusterCaps:
    """The config's caps raised to what the cluster runs at once.

    slots are, per stage, the slots of the stage's job type on the worker nodes that may run the
    campaign's jobs now. The cap of a stage is the larger of the two, so the queue of a stage can
    always hold a job for every slot, the exploration's too: its tasks (one per scope and replica)
    are independent and run on several machines at once.
    """

    caps: QueueDepthCaps
    slots: Mapping[PipelineStage, int] = field(default_factory=dict)

    def cap(self, stage: PipelineStage) -> int:
        return max(self.caps.cap(stage), self.slots.get(stage, 0))


@dataclass
class Backpressure:
    """The campaign's queued jobs per stage against the caps: the config's, or those raised to the cluster's slots."""

    caps: Union[QueueDepthCaps, ClusterCaps]
    queued: Dict[PipelineStage, int] = field(default_factory=dict)
    first_stage: PipelineStage = PipelineStage.GENERATE_SCENE  # the stage new root tasks start at

    def full_stages(self) -> List[PipelineStage]:
        """The stages at their cap among those a new root task waits for: the exploration alone for an exploration task, every other stage otherwise."""
        exploring = self.first_stage == PipelineStage.EXPLORE_DESIGN_SPACE
        stages = [stage for stage in JOB_STAGES if (stage == PipelineStage.EXPLORE_DESIGN_SPACE) == exploring]
        return [stage for stage in stages if self.queued.get(stage, 0) >= self.caps.cap(stage)]

    def room_for_new_tasks(self) -> int:
        """New root tasks that fit: each adds a job of the first stage, and no stage it waits for may be at its cap."""
        if self.full_stages():
            return 0
        return self.caps.cap(self.first_stage) - self.queued.get(self.first_stage, 0)


def plan_root_tasks(classes: Sequence[ClassRecord], roots_of: Callable[[ClassRecord], Sequence[TaskSpec]], started: Mapping[str, int], room: int) -> List[Tuple[str, TaskSpec]]:
    """(class id, task) of the root tasks to start: round robin over the open classes in their order, each in its plan order after the roots it started, at most room."""
    pending: Dict[str, List[TaskSpec]] = {}
    for record in classes:
        if record.state == CampaignClassState.OPEN:
            pending[record.class_id] = list(roots_of(record))[started.get(record.class_id, 0) :]
    planned: List[Tuple[str, TaskSpec]] = []
    while len(planned) < room and any(pending.values()):
        for record in classes:
            if len(planned) >= room:
                break
            waiting = pending.get(record.class_id)
            if waiting:
                planned.append((record.class_id, waiting.pop(0)))
    return planned
