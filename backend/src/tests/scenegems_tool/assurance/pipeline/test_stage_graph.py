"""The stage graph: steps, keys, priorities, the tree of tasks a FEC plans, and a task's stage and readiness from its progress, for the full chain and partial campaigns."""

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict
from scenegems_tool.assurance.campaign.campaign_config import DEFAULT_STEPS, CampaignStep
from scenegems_tool.assurance.pipeline.stage_graph import (
    EDGE_CASE_GENERATION_STEP,
    FIRST_STAGE_OF_STEP,
    JOB_STAGES,
    SCENE_MONITOR_STEP,
    SCENE_STEP,
    SEED_FIELDS,
    STAGE_PRIORITY_OFFSET,
    STEP_OF_STAGE,
    TRAJECTORIES_MONITOR_STEP,
    TRAJECTORIES_STEP,
    StageGraph,
    Step,
    TaskProgress,
    TaskSpec,
    campaign_step,
    stage_priority_offsets,
    task_step,
    try_key,
)
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.persistence.schema import PipelineStage, StepKind, TaskStep
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID
from tests.scenegems_tool.assurance.campaign.test_edge_case_config import FORMAT_4_SECTION, edge_case_campaign
from tests.scenegems_tool.assurance.pipeline.conftest import CLASS_A, config_dict, format2_dict, format4_dict

SIMULATE, MONITOR, CALIBRATE = PipelineStage.SIMULATE, PipelineStage.MONITOR, PipelineStage.CALIBRATE
SCENE, TRAJECTORIES, SIMULATION, EDGE_CASE_GENERATION = (
    CampaignStep.SCENE_GENERATION,
    CampaignStep.TRAJECTORY_GENERATION,
    CampaignStep.SIMULATION,
    CampaignStep.EDGE_CASE_GENERATION,
)


def _graph(*runs) -> StageGraph:
    return StageGraph(campaign_config_from_dict(config_dict(runs=list(runs))))


def test_steps_name_their_stage_run_and_repeat():
    step = Step(SIMULATE, 1, 2)
    assert step.name == "simulate:1:2" and step.job_type == JobType.SIMULATION
    assert step.idempotency_key("c1", 42) == "campaign:c1:task:42:simulate:1:2"
    assert SCENE_STEP.idempotency_key("c1", 42) == "campaign:c1:task:42:generate_scene"
    assert EDGE_CASE_GENERATION_STEP.idempotency_key("c1", 3) == "campaign:c1:task:3:generate_edge_cases"
    assert Step(MONITOR, 0).name == "monitor:0" and Step(CALIBRATE, 3).job_type == JobType.CALIBRATION_DEVIATION
    with pytest.raises(ValueError):
        Step(SIMULATE, 0)
    with pytest.raises(ValueError):
        Step(PipelineStage.GENERATE_SCENE, 0)
    with pytest.raises(ValueError):
        Step(PipelineStage.VERDICT)


def test_later_stages_get_higher_priorities():
    priorities = [
        Step.of(stage, run, repeat).priority(10)
        for stage, run, repeat in [(PipelineStage.GENERATE_SCENE, None, None), (PipelineStage.GENERATE_TRAJECTORIES, None, None), (SIMULATE, 0, 0), (MONITOR, 0, None), (CALIBRATE, 0, None)]
    ]
    assert priorities == sorted(priorities) and priorities[0] == 10 and len(set(priorities)) == 5


def test_a_post_hoc_run_needs_a_monitor_job_and_its_verdict():
    graph = _graph({"monitor": "post_hoc"})
    scene = TaskProgress()
    assert graph.stage_of(SCENE, scene) == PipelineStage.GENERATE_SCENE and not graph.ready(SCENE, scene)
    scene.mark(SCENE_STEP, "succeeded")
    assert graph.stage_of(SCENE, scene) == PipelineStage.VERDICT and graph.ready(SCENE, scene), "an unmonitored scene task is ready with its scene"
    trajectories = TaskProgress()
    assert graph.stage_of(TRAJECTORIES, trajectories) == PipelineStage.GENERATE_TRAJECTORIES
    trajectories.mark(TRAJECTORIES_STEP, "succeeded")
    assert graph.ready(TRAJECTORIES, trajectories)
    run = TaskProgress()
    assert graph.simulate_steps(0) == [Step(SIMULATE, 0, 0)]
    assert graph.stage_of(SIMULATION, run, 0) == SIMULATE
    run.mark(Step(SIMULATE, 0, 0), "succeeded")
    assert graph.steps_after_simulation(run, 0, 0) == [Step(MONITOR, 0)]
    assert graph.stage_of(SIMULATION, run, 0) == MONITOR and not graph.ready(SIMULATION, run, 0)
    run.mark(Step(MONITOR, 0), "succeeded")
    assert not graph.ready(SIMULATION, run, 0), "the monitor's job is handled, its verdict not yet pending"
    run.run(0)["verdict"] = {"state": "passed"}
    assert graph.stage_of(SIMULATION, run, 0) == PipelineStage.VERDICT and graph.ready(SIMULATION, run, 0)


def test_a_simulation_task_has_a_run():
    with pytest.raises(ValueError, match="a simulation task has a run"):
        _graph({"monitor": "post_hoc"}).stage_of(SIMULATION, TaskProgress())


@pytest.mark.parametrize("monitor", ["live", "empty"])
def test_live_and_empty_monitors_run_no_monitor_job(monitor):
    graph = _graph({"monitor": monitor})
    progress = TaskProgress({"steps": {"simulate:0:0": "succeeded"}})
    assert graph.steps_after_simulation(progress, 0, 0) == []
    assert not graph.ready(SIMULATION, progress, 0), "ready once the simulation's verdict is pending"
    progress.run(0)["verdict"] = {"state": "unmonitored" if monitor == "empty" else "passed"}  # the engine records it with the simulation
    assert graph.stage_of(SIMULATION, progress, 0) == PipelineStage.VERDICT and graph.ready(SIMULATION, progress, 0)


def test_repeats_simulate_each_and_calibrate_once_all_are_in():
    graph = _graph({"monitor": "empty", "repeats": 3}, {"monitor": "post_hoc"})
    assert graph.simulate_steps(0) == [Step(SIMULATE, 0, 0), Step(SIMULATE, 0, 1), Step(SIMULATE, 0, 2)]
    assert graph.simulate_steps(1) == [Step(SIMULATE, 1, 0)]
    progress = TaskProgress()  # the simulation task of run 0
    progress.mark(Step(SIMULATE, 0, 2), "succeeded")
    assert graph.steps_after_simulation(progress, 0, 2) == [] and graph.stage_of(SIMULATION, progress, 0) == SIMULATE
    progress.mark(Step(SIMULATE, 0, 0), "succeeded")
    progress.mark(Step(SIMULATE, 0, 1), "succeeded")
    assert graph.steps_after_simulation(progress, 0, 1) == [Step(CALIBRATE, 0)]
    progress.run(0)["verdict"] = {"state": "unmonitored"}
    assert graph.stage_of(SIMULATION, progress, 0) == CALIBRATE and not graph.ready(SIMULATION, progress, 0)
    progress.mark(Step(CALIBRATE, 0), "succeeded")
    assert not graph.ready(SIMULATION, progress, 0), "calibrated once the calibration's result is in"
    progress.run(0)["calibrated"] = True
    assert graph.ready(SIMULATION, progress, 0)
    other = TaskProgress()  # the simulation task of run 1 has no repeats and so no calibration
    other.mark(Step(SIMULATE, 1, 0), "succeeded")
    assert graph.steps_after_simulation(other, 1, 0) == [Step(MONITOR, 1)] and graph.stage_of(SIMULATION, other, 1) == MONITOR


def test_progress_round_trips_through_json():
    progress = TaskProgress()
    progress.mark(SCENE_STEP, "succeeded")
    progress.set_run_record(0, 1, 17)
    progress.set_run_record(0, 0, 16)
    again = TaskProgress(progress.to_json())
    assert again.handled(SCENE_STEP) and again.run_record_id(0, 1) == 17 and sorted(again.run_record_ids()) == [16, 17]
    assert again.pending_verdict(0) is None and again.generated_fecs is None


def test_an_edge_case_generation_task_keeps_the_fecs_it_found_in_its_progress():
    progress = TaskProgress()
    assert "generated_fecs" not in progress.to_json(), "a task that generated nothing keeps its progress's shape"
    progress.generated_fecs = [{"sha256": "a" * 64, "vessel_count": 2, "obstacle_count": 0, "index": 0}]
    stored = TaskProgress(progress.to_json())
    assert stored.generated_fecs == progress.generated_fecs and stored.generated_fecs is not progress.generated_fecs
    assert TaskProgress({"generated_fecs": []}).to_json()["generated_fecs"] == [], "an edge case generation that found nothing says so"


# Partial campaigns

STRAIGHT_MONITORED = {"generator": "straight", "timespan_s": 10, "monitor": "post_hoc"}
SCENE_POST_HOC = {"monitor": "post_hoc"}


def _format2(steps, **sections) -> StageGraph:
    return StageGraph(campaign_config_from_dict(format2_dict(steps, **sections)))


def test_a_format_1_graph_runs_the_full_chain_without_generation_monitors():
    graph = _graph({"monitor": "post_hoc"})
    assert graph.steps == DEFAULT_STEPS and graph.task_steps == DEFAULT_STEPS and graph.first_task_step == SCENE
    assert graph.first_stage() == PipelineStage.GENERATE_SCENE and graph.monitored_steps() == []
    assert graph.priority_offsets == STAGE_PRIORITY_OFFSET and len(graph.runs) == 1
    assert [graph.needs_verdict(step) for step in DEFAULT_STEPS] == [False, False, True], "only the simulation tasks get a verdict"
    progress = TaskProgress()
    progress.mark(SCENE_STEP, "succeeded")
    assert graph.stage_of(SCENE, progress) == PipelineStage.VERDICT
    assert set(progress.to_json()) == {"steps", "runs"}  # no verdicts key: an unmonitored task's progress keeps its shape


def test_the_generation_monitors_get_priorities_between_their_neighbours():
    graph = _format2(["scene_generation", "trajectory_generation", "simulation"], scene_generation=SCENE_POST_HOC, trajectories=STRAIGHT_MONITORED)
    chain = [PipelineStage.GENERATE_SCENE, PipelineStage.MONITOR_SCENE, PipelineStage.GENERATE_TRAJECTORIES, PipelineStage.MONITOR_TRAJECTORIES, SIMULATE, MONITOR, CALIBRATE]
    assert [graph.priority_offsets[stage] for stage in chain] == list(range(len(chain)))
    assert SCENE_MONITOR_STEP.priority(10, graph.priority_offsets) == 11 and TRAJECTORIES_MONITOR_STEP.priority(10, graph.priority_offsets) == 13
    assert stage_priority_offsets(scene_monitored=True)[PipelineStage.GENERATE_TRAJECTORIES] == 2
    assert stage_priority_offsets(trajectories_monitored=True)[PipelineStage.MONITOR_TRAJECTORIES] == 2
    with pytest.raises(KeyError):
        SCENE_MONITOR_STEP.priority(10)  # only with its graph's offsets
    assert SCENE_MONITOR_STEP.name == "monitor_scene" and SCENE_MONITOR_STEP.job_type == JobType.MONITORING_POST_HOC
    assert TRAJECTORIES_MONITOR_STEP.idempotency_key("c1", 4) == "campaign:c1:task:4:monitor_trajectories"
    assert [graph.needs_verdict(step) for step in (SCENE, TRAJECTORIES, SIMULATION)] == [True, True, True]


def test_a_monitored_scene_step_is_ready_with_its_scene_and_its_verdict():
    graph = _format2(["scene_generation"], scene_generation=SCENE_POST_HOC)
    assert graph.runs == () and graph.monitored_steps() == [StepKind.SCENE] and graph.is_last(SCENE)
    progress = TaskProgress()
    assert graph.stage_of(SCENE, progress) == PipelineStage.GENERATE_SCENE and not graph.ready(SCENE, progress)
    progress.mark(SCENE_STEP, "succeeded")
    assert graph.stage_of(SCENE, progress) == PipelineStage.MONITOR_SCENE and not graph.ready(SCENE, progress)
    progress.mark(SCENE_MONITOR_STEP, "succeeded")
    assert graph.stage_of(SCENE, progress) == PipelineStage.MONITOR_SCENE, "the monitor's job is handled, its verdict not yet pending"
    progress.set_step_verdict(StepKind.SCENE, {"state": "passed"})
    assert graph.stage_of(SCENE, progress) == PipelineStage.VERDICT and graph.ready(SCENE, progress)
    again = TaskProgress(progress.to_json())
    assert again.step_verdict(StepKind.SCENE) == {"state": "passed"} and again.step_verdict(StepKind.TRAJECTORIES) is None


def test_an_unmonitored_last_step_is_ready_with_its_output():
    graph = _format2(["scene_generation"])
    progress = TaskProgress()
    progress.mark(SCENE_STEP, "succeeded")
    assert graph.monitored_steps() == [] and graph.stage_of(SCENE, progress) == PipelineStage.VERDICT and graph.ready(SCENE, progress)
    graph = _format2(["scene_generation", "trajectory_generation"])
    assert graph.ready(SCENE, progress), "a scene task is ready with its scene; its trajectories are its children's"
    trajectories = TaskProgress()
    assert graph.stage_of(TRAJECTORIES, trajectories) == PipelineStage.GENERATE_TRAJECTORIES and not graph.ready(TRAJECTORIES, trajectories)
    trajectories.mark(TRAJECTORIES_STEP, "succeeded")
    assert graph.ready(TRAJECTORIES, trajectories) and graph.is_last(TRAJECTORIES)


def test_each_generation_task_waits_for_its_own_monitor():
    graph = _format2(["scene_generation", "trajectory_generation"], scene_generation=SCENE_POST_HOC, trajectories=STRAIGHT_MONITORED)
    assert graph.monitored_steps() == [StepKind.SCENE, StepKind.TRAJECTORIES]
    scene = TaskProgress()
    scene.mark(SCENE_STEP, "succeeded")
    assert graph.stage_of(SCENE, scene) == PipelineStage.MONITOR_SCENE and not graph.ready(SCENE, scene)
    trajectories = TaskProgress()  # the child ran beside its parent's monitor
    trajectories.mark(TRAJECTORIES_STEP, "succeeded")
    assert graph.stage_of(TRAJECTORIES, trajectories) == PipelineStage.MONITOR_TRAJECTORIES and not graph.ready(TRAJECTORIES, trajectories)
    scene.mark(SCENE_MONITOR_STEP, "succeeded")
    scene.set_step_verdict(StepKind.SCENE, {"state": "failed"})
    assert graph.ready(SCENE, scene) and not graph.ready(TRAJECTORIES, trajectories), "a parent's verdict does not make its child ready"
    trajectories.mark(TRAJECTORIES_MONITOR_STEP, "succeeded")
    trajectories.set_step_verdict(StepKind.TRAJECTORIES, {"state": "passed"})
    assert graph.stage_of(TRAJECTORIES, trajectories) == PipelineStage.VERDICT and graph.ready(TRAJECTORIES, trajectories)


def test_a_monitor_of_a_step_the_campaign_does_not_run_is_ignored():
    graph = _format2(["trajectory_generation", "simulation"], scene_generation=SCENE_POST_HOC)
    assert not graph.scene_monitored and graph.monitored_steps() == [] and not graph.needs_verdict(SCENE)


def test_later_starts_begin_at_their_first_step():
    graph = _format2(["trajectory_generation"], trajectories=STRAIGHT_MONITORED)
    assert graph.first_stage() == PipelineStage.GENERATE_TRAJECTORIES and graph.runs == () and graph.root_step("item/0") == TRAJECTORIES
    assert graph.stage_of(TRAJECTORIES, TaskProgress()) == PipelineStage.GENERATE_TRAJECTORIES
    graph = _format2(["simulation"], runs=[{"monitor": "post_hoc"}])
    progress = TaskProgress()
    assert graph.first_stage() == SIMULATE and graph.stage_of(SIMULATION, progress, 0) == SIMULATE
    progress.mark(Step(SIMULATE, 0, 0), "recorded")
    assert graph.stage_of(SIMULATION, progress, 0) == MONITOR and not graph.ready(SIMULATION, progress, 0)


# The tree of tasks


def _format4(**sections) -> StageGraph:
    return StageGraph(campaign_config_from_dict(format4_dict(**sections)))


def _edge_case_campaign(steps=("edge_case_generation", "scene_generation"), **section) -> StageGraph:
    return StageGraph(campaign_config_from_dict(edge_case_campaign(steps=steps, format=4, section={**FORMAT_4_SECTION, **section})))


def test_each_step_has_its_first_stage_and_the_task_step_of_its_name():
    assert FIRST_STAGE_OF_STEP == {
        EDGE_CASE_GENERATION: PipelineStage.GENERATE_EDGE_CASES,
        SCENE: PipelineStage.GENERATE_SCENE,
        TRAJECTORIES: PipelineStage.GENERATE_TRAJECTORIES,
        SIMULATION: SIMULATE,
    }
    for step in CampaignStep:
        assert campaign_step(task_step(step)) == step and task_step(step).value == step.value
    assert task_step(SIMULATION) == TaskStep.SIMULATION


def test_a_scene_task_spawns_the_next_steps_replicas_and_the_last_step_none():
    graph = _format4(trajectories={"generator": "straight", "timespan_s": 10, "replicas": 3}, execution={"runs": [{"monitor": "post_hoc"}, {"monitor": "empty"}], "replicas": 2})
    assert graph.root_step(CLASS_A) == SCENE and graph.first_stage(CLASS_A) == PipelineStage.GENERATE_SCENE
    assert [graph.next_step(step) for step in (SCENE, TRAJECTORIES, SIMULATION)] == [TRAJECTORIES, SIMULATION, None]
    assert graph.children(SCENE) == [TaskSpec(TRAJECTORIES, replica) for replica in range(3)]
    assert graph.children(SIMULATION) == []


def test_a_trajectory_task_spawns_a_simulation_task_per_replica_and_run_config():
    graph = _format4(execution={"runs": [{"monitor": "post_hoc"}, {"monitor": "empty"}], "replicas": 2})
    assert graph.children(TRAJECTORIES) == [
        TaskSpec(SIMULATION, 0, run_index=0),
        TaskSpec(SIMULATION, 0, run_index=1),
        TaskSpec(SIMULATION, 1, run_index=0),
        TaskSpec(SIMULATION, 1, run_index=1),
    ]


def test_a_fec_s_roots_are_its_replicas_of_the_first_step_in_plan_order():
    graph = _format4(replicas=3)
    assert graph.roots(CLASS_A, 3) == [TaskSpec(SCENE, 0), TaskSpec(SCENE, 1), TaskSpec(SCENE, 2)]
    assert graph.roots(CLASS_A, 1) == [TaskSpec(SCENE, 0)], "the replicas are the class's, not the config's"


def test_an_item_campaign_that_simulates_first_has_a_root_per_replica_and_run_config():
    graph = _format4(steps=("simulation",), replicas=2, runs=[{"monitor": "post_hoc"}, {"monitor": "empty"}, {"monitor": "live"}])
    assert graph.root_step("item/0") == SIMULATION and graph.first_stage("item/0") == SIMULATE
    assert graph.roots("item/0", 2) == [TaskSpec(SIMULATION, replica, run_index=run) for replica in range(2) for run in range(3)]
    assert graph.planned("item/0", 2) == {SIMULATION: 6}
    assert graph.children(SIMULATION) == []


def test_the_edge_case_generation_has_a_root_per_scope_and_replica():
    graph = _edge_case_campaign(scopes=["A = 1", "A = 2", "B = 1"], replicas=2)
    assert graph.generates_edge_cases and graph.task_steps == (SCENE,) and graph.first_task_step == SCENE
    assert graph.root_step(EDGE_CASE_GENERATION_CLASS_ID) == EDGE_CASE_GENERATION and graph.first_stage(EDGE_CASE_GENERATION_CLASS_ID) == PipelineStage.GENERATE_EDGE_CASES
    assert graph.roots(EDGE_CASE_GENERATION_CLASS_ID, 2) == [TaskSpec(EDGE_CASE_GENERATION, replica, scope_index=scope) for scope in range(3) for replica in range(2)]
    assert graph.planned(EDGE_CASE_GENERATION_CLASS_ID, 2) == {EDGE_CASE_GENERATION: 6}
    assert graph.next_step(EDGE_CASE_GENERATION) is None and graph.children(EDGE_CASE_GENERATION) == [], "the edge case generation's FECs become classes, not children"
    assert not graph.needs_verdict(EDGE_CASE_GENERATION)


def test_a_generated_fec_starts_at_the_step_after_the_edge_case_generation():
    graph = _edge_case_campaign(steps=("edge_case_generation", "scene_generation", "trajectory_generation"))
    assert graph.root_step("generated/00000") == SCENE and graph.roots("generated/00000", 2) == [TaskSpec(SCENE, 0), TaskSpec(SCENE, 1)]
    assert graph.planned("generated/00000", 2) == {SCENE: 2, TRAJECTORIES: 2}


def test_a_campaign_that_only_generates_edge_cases_has_no_tasks_but_the_edge_case_generations():
    graph = _edge_case_campaign(steps=("edge_case_generation",))
    assert graph.first_task_step is None and graph.root_step("generated/00000") is None and graph.first_stage("generated/00000") is None
    assert graph.roots("generated/00000", 1) == [] and graph.planned("generated/00000", 1) == {}
    assert graph.roots(EDGE_CASE_GENERATION_CLASS_ID, 1) == [TaskSpec(EDGE_CASE_GENERATION, 0, scope_index=0)]


def test_a_fec_plans_its_roots_and_per_task_the_next_steps_replicas():
    graph = _format4(
        replicas=2,
        trajectories={"generator": "straight", "timespan_s": 10, "replicas": 3},
        execution={"runs": [{"monitor": "post_hoc"}, {"monitor": "empty"}], "replicas": 4},
    )
    assert graph.planned(CLASS_A, 2) == {SCENE: 2, TRAJECTORIES: 6, SIMULATION: 48}, "2 scenes, 3 trajectory sets each, 4 replicas of 2 runs each"
    assert graph.planned(CLASS_A, 1) == {SCENE: 1, TRAJECTORIES: 3, SIMULATION: 24}
    assert list(graph.planned(CLASS_A, 2)) == [SCENE, TRAJECTORIES, SIMULATION], "in chain order"


def test_a_stored_campaign_plans_one_task_of_each_later_step_per_parent():
    graph = StageGraph(campaign_config_from_dict(config_dict(quota=3, runs=[{"monitor": "post_hoc"}, {"monitor": "empty"}])))
    assert graph.planned(CLASS_A, 3) == {SCENE: 3, TRAJECTORIES: 3, SIMULATION: 6}
    assert graph.children(SCENE) == [TaskSpec(TRAJECTORIES, 0)]


def test_a_stage_of_each_step():
    graph = _graph({"monitor": "post_hoc"})
    assert graph.stage_of(EDGE_CASE_GENERATION, TaskProgress()) == PipelineStage.GENERATE_EDGE_CASES
    generated_fecs = TaskProgress()
    generated_fecs.mark(EDGE_CASE_GENERATION_STEP, "succeeded")
    assert graph.stage_of(EDGE_CASE_GENERATION, generated_fecs) == PipelineStage.VERDICT and graph.ready(EDGE_CASE_GENERATION, generated_fecs)
    assert graph.stage_of(SCENE, TaskProgress()) == PipelineStage.GENERATE_SCENE
    assert graph.stage_of(TRAJECTORIES, TaskProgress()) == PipelineStage.GENERATE_TRAJECTORIES
    assert graph.stage_of(SIMULATION, TaskProgress(), 0) == SIMULATE


# Tries


def test_a_later_try_of_a_task_has_the_task_s_key_with_its_try():
    step = Step(SIMULATE, 1, 2)
    assert step.idempotency_key("c1", 42, 0) == step.idempotency_key("c1", 42) == "campaign:c1:task:42:simulate:1:2", "try 0 keeps the key a job always had"
    assert step.idempotency_key("c1", 42, 3) == "campaign:c1:task:42:simulate:1:2:try:3"
    assert SCENE_STEP.idempotency_key("c1", 42, 1) == "campaign:c1:task:42:generate_scene:try:1"
    with pytest.raises(ValueError):
        step.idempotency_key("c1", 42, -1)


def test_a_try_key_names_the_first_try_s_key():
    first = SCENE_STEP.idempotency_key("c1", 7)
    assert try_key(first, 0) == first and try_key(first, 2) == f"{first}:try:2"
    assert try_key(try_key(first, 2), 3) == f"{first}:try:3", "a later try's key names the same first key"
    assert try_key(try_key(first, 2), 0) == first
    with pytest.raises(ValueError, match="try indexes start at 0"):
        try_key(first, -1)


def test_monitors_and_calibrations_use_the_budget_of_the_step_they_judge():
    assert set(STEP_OF_STAGE) == set(JOB_STAGES), "every stage that runs a job has a step whose budget its tries use"
    assert STEP_OF_STAGE[PipelineStage.MONITOR_SCENE] == SCENE_MONITOR_STEP.campaign_step == SCENE
    assert TRAJECTORIES_MONITOR_STEP.campaign_step == TRAJECTORIES_STEP.campaign_step == TRAJECTORIES
    assert {Step(MONITOR, 0).campaign_step, Step(CALIBRATE, 0).campaign_step, Step(SIMULATE, 0, 0).campaign_step} == {SIMULATION}
    assert EDGE_CASE_GENERATION_STEP.campaign_step == EDGE_CASE_GENERATION


def test_only_the_generation_stages_change_their_seed_on_a_new_try():
    assert SEED_FIELDS == {PipelineStage.GENERATE_EDGE_CASES: "random_seed", PipelineStage.GENERATE_SCENE: "seed", PipelineStage.GENERATE_TRAJECTORIES: "seed"}


def test_a_task_that_starts_over_is_not_handled_and_its_try_is_kept_in_the_progress():
    progress = TaskProgress()
    progress.mark(SCENE_STEP, "succeeded")
    assert "tries" not in progress.to_json(), "the progress of a task without tries keeps its shape"
    progress.start_over(SCENE_STEP, 1)
    assert not progress.handled(SCENE_STEP) and progress.current_try(SCENE_STEP) == 1 and progress.current_try(TRAJECTORIES_STEP) == 0
    stored = TaskProgress(progress.to_json())
    assert stored.to_json()["tries"] == {"generate_scene": 1} and stored.current_try(SCENE_STEP) == 1
    graph = StageGraph(campaign_config_from_dict(config_dict()))
    assert graph.stage_of(SCENE, stored) == PipelineStage.GENERATE_SCENE, "the task is back at the stage of the job that starts over"
