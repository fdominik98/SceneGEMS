"""Which cases a class starts, completes and cuts, so the selected set does not depend on timing.

Cases of a class are numbered 0, 1, 2, ... and started in that order, case k with the seed
campaign seed + k. The outcome of a case (complete, dropped) is a function of its seed, so
the selection below is too:

- A case whose runs all have their verdicts is ready, not complete. Walking the class's cases
  by index, a ready case is completed while fewer than quota cases are complete, and the
  walk stops at the first case still running. Once quota cases are complete the class is
  complete. A complete class has exactly its quota of complete cases, the first quota by
  index that did not drop or fail. Active cases above that point are cancelled, a guard
  only: the start rule below never starts them.
- A class starts quota cases, cases 0 to quota - 1, and replaces none: a failed or timed-out
  task starts over in its case instead, within its step's failure budget (config format 4), so
  a case whose last try fails is lost. Once all its cases have ended with fewer than quota
  complete, the class is partial. abandoned is left for a class the campaign stopped.
- The same holds for an item class (item/<n>, an output of an earlier step or an uploaded
  file, quota 1), for the exploration class of a campaign that explores the design space
  (exploration, quota 1: one case, the exploration) and for the classes it adds (explored/<n>,
  the quota of the config).

Backpressure: a new case starts only while every stage has fewer queued jobs (and intents)
of the campaign than its cap; how many start is bounded by the cap of the stage new cases
start at (the first step cases run, or the exploration for the exploration case). The cap of
a stage is the config's or, when that is larger, the slots the campaign's worker nodes offer
for the stage now (ClusterCaps): a cap below the slots would start fewer cases in a tick than
the cluster has free slots for, and leave them idle while work is left.
"""

from dataclasses import dataclass, field
from typing import Dict, List, Mapping, Optional, Sequence, Tuple, Union

from scenegems_tool.assurance.campaign.campaign_config import QueueDepthCaps
from scenegems_tool.assurance.pipeline.stage_graph import JOB_STAGES
from scenegems_tool.persistence.schema import CampaignClassState, CaseState, PipelineStage
from scenegems_tool.persistence.stores import CaseRecord, ClassRecord


def is_ready(case: CaseRecord) -> bool:
    """Every run of the active case has its verdict pending: the controller may complete it."""
    return case.state == CaseState.ACTIVE and case.stage == PipelineStage.VERDICT


@dataclass(frozen=True)
class ClassDecision:
    complete: Tuple[int, ...] = ()  # ready cases to complete now, in index order
    cancel: Tuple[int, ...] = ()  # active cases to cancel: above the quota
    close: Optional[CampaignClassState] = None  # complete or partial
    reason: Optional[str] = None


def decide_class(cases: Sequence[CaseRecord], quota: int) -> ClassDecision:
    """The decision for one open class, from all its cases (any order)."""
    ordered = sorted(cases, key=lambda case: case.case_index)
    complete = sum(1 for case in ordered if case.state == CaseState.COMPLETE)
    to_complete: List[int] = []
    boundary: Optional[int] = None  # index of the case that brought the class to its quota
    count = 0
    for case in ordered:
        if case.state == CaseState.COMPLETE:
            count += 1
        elif case.state.is_final:
            continue
        elif is_ready(case) and count < quota:
            to_complete.append(case.case_id)
            count += 1
        else:
            break
        if count >= quota:
            boundary = case.case_index
            break
    if boundary is not None:
        cut = tuple(case.case_id for case in ordered if case.case_index > boundary and case.state == CaseState.ACTIVE)
        return ClassDecision(tuple(to_complete), cut, CampaignClassState.COMPLETE, f"{quota} complete cases up to index {boundary}")
    ended = all(case.state.is_final or case.case_id in to_complete for case in ordered)
    if len(ordered) >= quota and ended:
        complete += len(to_complete)
        lost = sum(1 for case in ordered if case.state in (CaseState.DROPPED, CaseState.FAILED))
        return ClassDecision(tuple(to_complete), (), CampaignClassState.PARTIAL, f"{complete} of {quota} cases complete, {lost} dropped or failed")
    return ClassDecision(tuple(to_complete))


def startable(record: ClassRecord, started: int) -> int:
    """How many more cases the open class may start now: its quota of cases in all, started of them started already."""
    if record.state != CampaignClassState.OPEN:
        return 0
    return max(0, record.quota - started)


@dataclass(frozen=True)
class ClusterCaps:
    """The config's caps raised to what the cluster runs at once.

    slots are, per stage, the slots of the stage's job type on the worker nodes that may run the
    campaign's jobs now. The cap of a stage is the larger of the two, so the queue of a stage can
    always hold a job for every slot. The exploration keeps its cap of one: a campaign explores once.
    """

    caps: QueueDepthCaps
    slots: Mapping[PipelineStage, int] = field(default_factory=dict)

    def cap(self, stage: PipelineStage) -> int:
        configured = self.caps.cap(stage)
        if stage == PipelineStage.EXPLORE_DESIGN_SPACE:
            return configured
        return max(configured, self.slots.get(stage, 0))


@dataclass
class Backpressure:
    """The campaign's queued jobs per stage against the caps: the config's, or those raised to the cluster's slots."""

    caps: Union[QueueDepthCaps, ClusterCaps]
    queued: Dict[PipelineStage, int] = field(default_factory=dict)
    first_stage: PipelineStage = PipelineStage.GENERATE_SCENE  # the stage new cases start at

    def full_stages(self) -> List[PipelineStage]:
        return [stage for stage in JOB_STAGES if self.queued.get(stage, 0) >= self.caps.cap(stage)]

    def room_for_new_cases(self) -> int:
        """New cases that fit: each adds a job of the first stage, and no stage may be at its cap."""
        if self.full_stages():
            return 0
        return self.caps.cap(self.first_stage) - self.queued.get(self.first_stage, 0)


def plan_new_cases(classes: Sequence[ClassRecord], next_indexes: Mapping[str, int], room: int) -> List[Tuple[str, int]]:
    """(class id, case index) of the cases to start: round robin over the classes in their order, each in index order, at most room."""
    indexes = {record.class_id: next_indexes.get(record.class_id, 0) for record in classes}
    budgets = {record.class_id: startable(record, indexes[record.class_id]) for record in classes}
    planned: List[Tuple[str, int]] = []
    while len(planned) < room and any(budgets.values()):
        for record in classes:
            if len(planned) >= room:
                break
            if budgets[record.class_id] > 0:
                planned.append((record.class_id, indexes[record.class_id]))
                indexes[record.class_id] += 1
                budgets[record.class_id] -= 1
    return planned
