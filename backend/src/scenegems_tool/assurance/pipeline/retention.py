"""Retention: which artifact references a task keeps once its verdict exists, and a trajectory task once its subtree has ended.

    all             (the default) every reference stays
    failures        the generated trajectories, the state logs and the monitors' frames stay
                    only for failed verdicts: a passed or unmonitored simulation task loses its
                    runs' state logs (and frames), a scene or trajectory task whose verdict did not
                    fail loses its monitor's frames, and a trajectory task loses its generated
                    trajectories once its subtree has ended without a failed verdict (its own, its
                    ancestors' or its descendants')
    verdicts_only   every simulation task loses its runs' state logs, every scene and trajectory
                    task its monitor's frames, and a trajectory task its trajectories once its
                    subtree has ended

A task applies the policy to its own outputs when it completes (apply_on_completion). Its
trajectories are its children's input, so a trajectory task's are released only once no
descendant is active any more and the task itself is complete (apply_on_subtree), and kept when
a descendant was lost (dropped or failed): a lost task keeps what it was given, as every task that
ends without a verdict keeps everything. The scene stays in every policy, and so do the
trajectories of a campaign whose last step is trajectory generation, since they are its output.
Frames exist only when the campaign keeps them (policy.keep_frames) and follow what they judged.
A cancelled task under failures and verdicts_only keeps nothing of its runs, its trajectories
and its monitor's frames: its outputs were never judged. Only references are removed here; the
artifact sweep deletes the files nothing references any more. Run records and tasks keep the
hashes they recorded.
"""

from typing import Iterable, List, Optional

from sqlalchemy.orm import Session

from scenegems_tool.assurance.campaign.campaign_config import RetentionPolicy
from scenegems_tool.assurance.pipeline.verdicts import RUN_LOG_ROLES, STEP_FRAME_ROLES, TRAJECTORY_ROLES
from scenegems_tool.persistence.schema import ArtifactHolderKind, StepKind, VerdictState
from scenegems_tool.persistence.stores import AssuranceStores

TASK_FRAME_ROLES = tuple(STEP_FRAME_ROLES.values())  # the frames of a scene or trajectory task's monitor


def _remove(stores: AssuranceStores, session: Session, task_id: int, run_record_ids: Iterable[int], task_roles: Iterable[str]) -> List[str]:
    removed: List[str] = []
    for run_record_id in run_record_ids:
        removed += stores.artifacts.remove_references_of(ArtifactHolderKind.RUN, str(run_record_id), RUN_LOG_ROLES, session=session)
    task_roles = tuple(task_roles)
    if task_roles:
        removed += stores.artifacts.remove_references_of(ArtifactHolderKind.TASK, str(task_id), task_roles, session=session)
    return sorted(set(removed))


def apply_on_completion(
    stores: AssuranceStores,
    session: Session,
    policy: RetentionPolicy,
    task_id: int,
    verdict_state: Optional[VerdictState],
    run_record_ids: Iterable[int] = (),
    step: Optional[StepKind] = None,
) -> List[str]:
    """Applies the policy to a task whose verdict was just written (verdict_state None: its step is not monitored); returns the hashes whose references it removed.

    run_record_ids are a simulation task's run records (of every repeat), step the verdict step of a
    scene or trajectory task, whose monitor's frames it holds.
    """
    if policy == RetentionPolicy.ALL or (verdict_state == VerdictState.FAILED and policy == RetentionPolicy.FAILURES):
        return []
    frames = (STEP_FRAME_ROLES[step],) if step in STEP_FRAME_ROLES else ()
    return _remove(stores, session, task_id, run_record_ids, frames)


def apply_on_subtree(stores: AssuranceStores, session: Session, policy: RetentionPolicy, task_id: int, failed_verdict: bool, lost_descendant: bool, keep_trajectories: bool = False) -> List[str]:
    """A complete trajectory task whose descendants have all ended: its trajectories go unless the policy keeps them.

    failed_verdict: a verdict of the task, of an ancestor or of a descendant failed; lost_descendant: a
    descendant ended dropped or failed. keep_trajectories keeps them in every policy (the output of a
    campaign whose last step is trajectory generation).
    """
    if policy == RetentionPolicy.ALL or keep_trajectories or lost_descendant:
        return []
    if policy == RetentionPolicy.FAILURES and failed_verdict:
        return []
    return _remove(stores, session, task_id, (), TRAJECTORY_ROLES)


def apply_on_cancel(stores: AssuranceStores, session: Session, policy: RetentionPolicy, task_id: int, run_record_ids: Iterable[int]) -> List[str]:
    """A cancelled task under failures or verdicts_only keeps nothing of its runs, its generated trajectories and its monitor's frames."""
    if policy == RetentionPolicy.ALL:
        return []
    return _remove(stores, session, task_id, run_record_ids, TRAJECTORY_ROLES + TASK_FRAME_ROLES)
