"""Retention: which references a task and its runs lose once its verdict exists, a trajectory task once its subtree has ended, or a task when it is cancelled."""

from types import SimpleNamespace

from scenegems_tool.assurance.campaign.campaign_config import RetentionPolicy
from scenegems_tool.assurance.pipeline import retention
from scenegems_tool.persistence.schema import ArtifactHolderKind, StepKind, VerdictState

PASSED, FAILED, UNMONITORED = VerdictState.PASSED, VerdictState.FAILED, VerdictState.UNMONITORED
TASK, RUN = ArtifactHolderKind.TASK, ArtifactHolderKind.RUN


class _Artifacts:
    """Records what retention removes, holder by holder."""

    def __init__(self):
        self.removed = {}

    def remove_references_of(self, holder_kind, holder_id, roles=None, *, session=None):
        self.removed.setdefault((holder_kind, holder_id), set()).update(roles)
        return [f"{holder_id}:{role}" for role in roles]


def _stores():
    return SimpleNamespace(artifacts=_Artifacts())


def _on_completion(policy, verdict_state, run_record_ids=(), step=None):
    stores = _stores()
    retention.apply_on_completion(stores, None, policy, 7, verdict_state, run_record_ids, step)
    return stores.artifacts.removed


def _on_subtree(policy, failed_verdict=False, lost_descendant=False, keep_trajectories=False):
    stores = _stores()
    retention.apply_on_subtree(stores, None, policy, 7, failed_verdict, lost_descendant, keep_trajectories)
    return stores.artifacts.removed


def test_everything_stays_under_all():
    assert _on_completion(RetentionPolicy.ALL, PASSED, [10]) == {}
    assert _on_completion(RetentionPolicy.ALL, PASSED, step=StepKind.SCENE) == {}
    assert _on_subtree(RetentionPolicy.ALL) == {}


def test_verdicts_only_drops_the_logs_and_the_monitors_frames_of_a_completed_task_even_when_it_failed():
    assert _on_completion(RetentionPolicy.VERDICTS_ONLY, FAILED, [10, 11]) == {(RUN, "10"): {"state_log", "frames"}, (RUN, "11"): {"state_log", "frames"}}
    assert _on_completion(RetentionPolicy.VERDICTS_ONLY, FAILED, step=StepKind.SCENE) == {(TASK, "7"): {"scene_frames"}}
    assert _on_completion(RetentionPolicy.VERDICTS_ONLY, PASSED, step=StepKind.TRAJECTORIES) == {(TASK, "7"): {"trajectory_frames"}}


def test_failures_keeps_what_a_failed_verdict_judged():
    assert _on_completion(RetentionPolicy.FAILURES, FAILED, [10]) == {}
    assert _on_completion(RetentionPolicy.FAILURES, FAILED, step=StepKind.SCENE) == {}


def test_failures_drops_what_a_passed_or_unmonitored_verdict_judged():
    assert _on_completion(RetentionPolicy.FAILURES, PASSED, [10]) == {(RUN, "10"): {"state_log", "frames"}}
    assert _on_completion(RetentionPolicy.FAILURES, UNMONITORED, [11]) == {(RUN, "11"): {"state_log", "frames"}}
    assert _on_completion(RetentionPolicy.FAILURES, PASSED, step=StepKind.TRAJECTORIES) == {(TASK, "7"): {"trajectory_frames"}}


def test_a_task_of_an_unmonitored_step_keeps_its_own_outputs_beyond_the_runs_logs():
    assert _on_completion(RetentionPolicy.FAILURES, None) == {}
    assert _on_completion(RetentionPolicy.VERDICTS_ONLY, None, [10]) == {(RUN, "10"): {"state_log", "frames"}}


def test_the_trajectories_go_once_the_subtree_ended_without_a_failure():
    assert _on_subtree(RetentionPolicy.FAILURES) == {(TASK, "7"): {"trajectory_data"}}
    assert _on_subtree(RetentionPolicy.VERDICTS_ONLY, failed_verdict=True) == {(TASK, "7"): {"trajectory_data"}}


def test_a_failed_verdict_in_the_subtree_keeps_the_trajectories_under_failures():
    assert _on_subtree(RetentionPolicy.FAILURES, failed_verdict=True) == {}


def test_a_lost_descendant_keeps_the_trajectories_it_was_given():
    assert _on_subtree(RetentionPolicy.FAILURES, lost_descendant=True) == {}
    assert _on_subtree(RetentionPolicy.VERDICTS_ONLY, lost_descendant=True) == {}


def test_the_trajectories_of_a_trajectory_campaign_stay_as_its_output():
    assert _on_subtree(RetentionPolicy.FAILURES, keep_trajectories=True) == {}
    assert _on_subtree(RetentionPolicy.VERDICTS_ONLY, keep_trajectories=True) == {}


def test_a_cancelled_task_keeps_nothing_judged_later():
    stores = _stores()
    retention.apply_on_cancel(stores, None, RetentionPolicy.FAILURES, 7, [12])
    assert stores.artifacts.removed == {(RUN, "12"): {"state_log", "frames"}, (TASK, "7"): {"trajectory_data", "scene_frames", "trajectory_frames"}}
    assert retention.apply_on_cancel(_stores(), None, RetentionPolicy.ALL, 7, [12]) == []
