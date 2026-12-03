"""The views of a campaign as the operator API answers them: what the detail's totals count, the tasks a FEC plans per step and its coverage of them."""

from datetime import datetime, timedelta, timezone

from scenegems_tool.cluster.control_node.api.campaign_views import campaign_detail_view, class_view, config_timeout_s, coverage_of_steps, execution_view, planned_tasks
from scenegems_tool.persistence.schema import CampaignActualState, CampaignClassState, CampaignDesiredState, TaskState, TaskStep
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID, GENERATED_CLASS_PREFIX, CampaignRecord, ClassCoverage, ClassRecord
from scenegems_tool.persistence.stores.job_executions import ExecutionOutcome, JobExecution

AT = datetime(2026, 11, 24, 14, 30, tzinfo=timezone.utc)
CAMPAIGN = CampaignRecord("c1", "moos planner", CampaignDesiredState.RUNNING, CampaignActualState.COMPLETED, None, 1, {}, AT, AT, AT, AT)


def fec(fec_id, state="open", replicas=1, complete=0, dropped=0, in_flight=0, verdicts=None):
    """A FEC as class_view writes it, with the fields the totals read."""
    return {"fec_id": fec_id, "state": state, "replicas": replicas, "complete": complete, "dropped": dropped, "in_flight": in_flight, "verdicts": verdicts or {}}


def test_the_totals_sum_the_fecs_and_their_verdicts_over_every_run():
    classes = [
        fec("2vessel_0obstacle_scenarios/fec0", "complete", replicas=2, complete=2, verdicts={"0": {"passed": 1, "failed": 1}, "1": {"passed": 2}}),
        fec("2vessel_0obstacle_scenarios/fec1", "abandoned", replicas=2, dropped=1),
        fec("2vessel_0obstacle_scenarios/fec2", replicas=3, complete=1, in_flight=2, verdicts={"0": {"failed": 1}}),
        fec("3vessel_0obstacle_scenarios/fec0", "partial", replicas=2, complete=1, dropped=1, verdicts={"0": {"passed": 1}}),
    ]
    view = campaign_detail_view(CAMPAIGN, classes)
    assert view["totals"] == {
        "fecs": 4,
        "fecs_open": 1,
        "fecs_complete": 1,
        "fecs_partial": 1,
        "fecs_abandoned": 1,
        "replicas": 9,
        "complete": 4,
        "dropped": 2,
        "in_flight": 2,
        "verdicts": {"passed": 4, "failed": 2},
    }
    assert view["fecs"] == classes and view["name"] == "moos planner"


def test_the_totals_leave_out_the_class_of_the_edge_case_generation_which_stays_listed():
    # The campaign in which every scenario task failed or dropped: its one complete task was the edge case generation's
    edge_case_generation = fec(EDGE_CASE_GENERATION_CLASS_ID, "complete", replicas=1, complete=1)
    generated_fecs = [fec(f"{GENERATED_CLASS_PREFIX}{index:05d}", "partial", replicas=1, dropped=1) for index in range(28)]
    view = campaign_detail_view(CAMPAIGN, [edge_case_generation, *generated_fecs])
    assert view["totals"] == {
        "fecs": 28,
        "fecs_open": 0,
        "fecs_complete": 0,
        "fecs_partial": 28,
        "fecs_abandoned": 0,
        "replicas": 28,
        "complete": 0,
        "dropped": 28,
        "in_flight": 0,
        "verdicts": {},
    }
    assert [entry["fec_id"] for entry in view["fecs"]][0] == EDGE_CASE_GENERATION_CLASS_ID and len(view["fecs"]) == 29


def test_an_entry_that_is_still_edge_case_has_no_fec_and_no_task_to_count():
    view = campaign_detail_view(CAMPAIGN, [fec(EDGE_CASE_GENERATION_CLASS_ID, replicas=1, in_flight=1)])
    assert (view["totals"]["fecs"], view["totals"]["replicas"], view["totals"]["in_flight"]) == (0, 0, 0)


# The tasks a FEC plans per step and its coverage of them

FORMAT_4 = {
    "format": 4,
    "steps": ["scene_generation", "trajectory_generation", "simulation"],
    "scene_generation": {"replicas": 2},
    "trajectories": {"replicas": 3},
    "execution": {"replicas": 2, "runs": [{"name": "a"}, {"name": "b"}]},
}


def test_a_fec_plans_its_replicas_of_the_first_step_and_per_task_the_next_steps_replicas_per_run():
    assert planned_tasks(FORMAT_4, 2, "2vessel_0obstacle_scenarios/fec0") == {"scene_generation": 2, "trajectory_generation": 6, "simulation": 24}
    # The FEC's own replicas count for the first step, whatever its section says
    assert planned_tasks(FORMAT_4, 5, "2vessel_0obstacle_scenarios/fec0")["scene_generation"] == 5


def test_before_format_4_every_later_step_has_one_replica():
    config = {"format": 1, "trajectories": {"replicas": 3}, "execution": {"runs": [{"name": "a"}, {"name": "b"}]}}  # a format 1 config stores no steps: all three
    assert planned_tasks(config, 4, "2vessel_0obstacle_scenarios/fec0") == {"scene_generation": 4, "trajectory_generation": 4, "simulation": 8}


def test_a_first_simulation_plans_its_replicas_per_run_config_and_a_partial_chain_plans_only_its_steps():
    simulation_only = {"format": 4, "steps": ["simulation"], "execution": {"replicas": 3, "runs": [{"name": "a"}, {"name": "b"}]}}
    assert planned_tasks(simulation_only, 3, "item/0") == {"simulation": 6}
    generation_only = {"format": 4, "steps": ["scene_generation", "trajectory_generation"], "trajectories": {"replicas": 2}}
    assert planned_tasks(generation_only, 1, "2vessel_0obstacle_scenarios/fec0") == {"scene_generation": 1, "trajectory_generation": 2}


def test_the_edge_case_generation_plans_its_replicas_per_scope_and_a_generated_fec_starts_at_the_next_step():
    edge_case_campaign = {"format": 4, "steps": ["edge_case_generation", "scene_generation"], "edge_case_generation": {"scopes": ["TS = 1", "TS = 2", "TS = 3"]}, "scene_generation": {"replicas": 2}}
    assert planned_tasks(edge_case_campaign, 2, EDGE_CASE_GENERATION_CLASS_ID) == {"edge_case_generation": 6}
    assert planned_tasks(edge_case_campaign, 2, f"{GENERATED_CLASS_PREFIX}00000") == {"scene_generation": 2}
    one_scope = {"format": 3, "steps": ["edge_case_generation"], "edge_case_generation": {"scope": "TS = 1"}}
    assert planned_tasks(one_scope, 1, EDGE_CASE_GENERATION_CLASS_ID) == {"edge_case_generation": 1}


def test_the_coverage_of_a_step_counts_lost_in_flight_cancelled_and_not_reached_tasks():
    planned = {"scene_generation": 2, "trajectory_generation": 6, "simulation": 24}
    tasks = {"scene_generation": {"complete": 2}, "trajectory_generation": {"complete": 3, "dropped": 1, "failed": 1, "active": 1}, "simulation": {"complete": 4, "active": 1, "cancelled": 1}}
    assert coverage_of_steps(planned, tasks) == {
        "scene_generation": {"planned": 2, "complete": 2, "lost": 0, "in_flight": 0, "cancelled": 0, "not_reached": 0},
        "trajectory_generation": {"planned": 6, "complete": 3, "lost": 2, "in_flight": 1, "cancelled": 0, "not_reached": 0},
        "simulation": {"planned": 24, "complete": 4, "lost": 0, "in_flight": 1, "cancelled": 1, "not_reached": 18},
    }
    assert coverage_of_steps({"simulation": 2}, {}) == {"simulation": {"planned": 2, "complete": 0, "lost": 0, "in_flight": 0, "cancelled": 0, "not_reached": 2}}


def test_a_fec_view_has_its_replicas_tasks_steps_and_finders():
    found_by = ({"task_id": 4, "path": "0.1", "scope_index": 0, "replica_index": 1, "index": 2},)
    record = ClassRecord("c1", f"{GENERATED_CLASS_PREFIX}00000", "ab" * 32, 2, 0, 2, 1, 0, 1, CampaignClassState.OPEN, None, AT, AT, None, found_by=found_by)
    coverage = ClassCoverage(record.class_id, CampaignClassState.OPEN, 2, 1, 0, 1, {}, tasks={TaskStep.SCENE_GENERATION: {TaskState.COMPLETE: 1, TaskState.ACTIVE: 1}})
    config = {"format": 4, "steps": ["edge_case_generation", "scene_generation"], "scene_generation": {"replicas": 2}}
    view = class_view(record, coverage, config)
    assert (view["replicas"], view["complete"], view["in_flight"]) == (2, 1, 1)
    assert view["tasks"] == {"scene_generation": {"complete": 1, "active": 1}}
    assert view["steps"] == {"scene_generation": {"planned": 2, "complete": 1, "lost": 0, "in_flight": 1, "cancelled": 0, "not_reached": 0}}
    assert view["found_by"] == [found_by[0]]
    bare = class_view(record)  # without coverage and config
    assert (bare["tasks"], bare["steps"], bare["verdicts"]) == ({}, {}, {})
    catalog = class_view(ClassRecord("c1", "2vessel_0obstacle_scenarios/fec0", "cd" * 32, 2, 0, 1, 0, 0, 0, CampaignClassState.OPEN, None, AT, AT, None))
    assert catalog["found_by"] is None


def test_the_time_limit_of_a_step_is_read_from_the_stored_config():
    old = {"domain": {"scene_generation_timeout_s": 60}, "trajectories": {"timeout_s": 1800}, "execution": {"runs": [{}]}}
    assert (config_timeout_s(old, "scene_generation"), config_timeout_s(old, "trajectory_generation"), config_timeout_s(old, "simulation")) == (60, 1800, None)
    new = {"format": 4, "scene_generation": {"timeout_s": 45}, "edge_case_generation": {"timeout_s": 600.0}, "execution": {"timeout_s": 300}}
    assert (config_timeout_s(new, "scene_generation"), config_timeout_s(new, "edge_case_generation"), config_timeout_s(new, "simulation")) == (45, 600.0, 300)
    assert config_timeout_s({}, "scene_generation") is None and config_timeout_s({"format": 4}, "trajectory_generation") is None


def test_an_execution_view_has_the_attempt_its_worker_node_times_and_outcome():
    execution = JobExecution("job-1", 2, "worker-node-a", AT, AT + timedelta(seconds=4), ExecutionOutcome.FAILED, "crashed")
    assert execution_view(execution) == {
        "attempt": 2,
        "worker_node_id": "worker-node-a",
        "started_at": AT.isoformat(),
        "ended_at": (AT + timedelta(seconds=4)).isoformat(),
        "runtime_s": 4.0,
        "outcome": "failed",
        "error": "crashed",
    }
    running = execution_view(JobExecution("job-1", 1, "worker-node-a", AT, None, ExecutionOutcome.RUNNING, None))
    assert (running["ended_at"], running["runtime_s"], running["outcome"]) == (None, None, "running")
