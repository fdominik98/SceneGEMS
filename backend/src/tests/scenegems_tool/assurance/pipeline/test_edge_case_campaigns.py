"""Campaigns that start with the edge case generation, on Postgres with a fake fleet: the FECs the edge case generation finds become the campaign's classes."""

from collections import Counter

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict, validate_campaign_config
from scenegems_tool.assurance.campaign.campaign_config import try_seed
from scenegems_tool.assurance.pipeline.pipeline_engine import WorkerNodeAvailability
from scenegems_tool.assurance.pipeline.task_machine import NO_LATER_STEP
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.persistence.schema import (
    ArtifactHolderKind,
    CampaignActualState,
    CampaignClassState,
    CampaignEventKind,
    CampaignKind,
    CampaignOrigin,
    PipelineStage,
    TaskState,
    TaskStep,
    TryOutcome,
)
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID
from scenegems_tool.subsystems.edge_case_generation.edge_cases import edge_case_generation_hash
from tests.scenegems_tool.assurance.pipeline.checks import assert_consistent
from tests.scenegems_tool.assurance.pipeline.fake_executor import DEFAULT_GENERATED_FECS, TaskScript, fec_text

pytestmark = pytest.mark.postgres

GENERATE_EDGE_CASES_STAGE, SCENE, TRAJECTORIES, SIMULATE, MONITOR = (
    PipelineStage.GENERATE_EDGE_CASES,
    PipelineStage.GENERATE_SCENE,
    PipelineStage.GENERATE_TRAJECTORIES,
    PipelineStage.SIMULATE,
    PipelineStage.MONITOR,
)
SPECIFICATION = "class Vessel.\nclass OS extends Vessel.\nclass TS extends Vessel.\ndeclare os.\nOS(os).\n"
SCOPE = "TS = 1..2, StaticObstacle = 0..1"
FULL_CHAIN = ["edge_case_generation", "scene_generation", "trajectory_generation", "simulation"]
GENERATED = ["generated/0.0/00000", "generated/0.0/00001", "generated/0.0/00002"]
EDGE_CASE_GENERATION = (EDGE_CASE_GENERATION_CLASS_ID, "0.0")  # scope 0, replica 0


def edge_case_dict(steps, **section):
    return {
        "format": 3,
        "name": "edge case campaign",
        "steps": list(steps),
        "edge_case_generation": {"specification": SPECIFICATION, "scope": SCOPE, **section},
        "trajectories": {"generator": "straight", "timespan_s": 10},
        "execution": {"runs": [{"monitor": "post_hoc"}]},
        "policy": {"seed": 7},
    }


def _create(harness, config, kind: CampaignKind = CampaignKind.CAMPAIGN, origin=None):
    validated = validate_campaign_config(campaign_config_from_dict(config))
    return harness.stores.campaigns.create_campaign(validated.config.name, validated.config_json, validated.config_hash, validated.classes, kind=kind, origin=origin, desired_state=_running())


def _running():
    from scenegems_tool.persistence.schema import CampaignDesiredState

    return CampaignDesiredState.RUNNING


def _classes(harness, campaign):
    return {record.class_id: record for record in harness.stores.tasks.list_classes(campaign.campaign_id)}


def _tasks(harness, campaign, class_id=None, **filters):
    return harness.stores.tasks.list_tasks(campaign.campaign_id, class_id, **filters)


def _edge_case_generations(harness, campaign):
    return _tasks(harness, campaign, EDGE_CASE_GENERATION_CLASS_ID)


def _stages(harness, *tasks):
    return Counter(pipeline_job.stage for task in tasks for pipeline_job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id))


def _notes(harness, campaign, key):
    return [event.detail[key] for event in harness.stores.campaigns.list_events(campaign.campaign_id) if event.kind == CampaignEventKind.NOTE and key in (event.detail or {})]


def _generated_note(harness, campaign):
    (note,) = _notes(harness, campaign, "generated_fecs")
    return {key: value for key, value in note.items() if key not in ("task_id", "scope_index", "replica_index")}


def test_a_new_edge_case_campaign_has_the_edge_case_generation_class_alone(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    (record,) = _classes(harness, campaign).values()
    assert (record.class_id, record.replicas, record.vessel_count, record.obstacle_count) == (EDGE_CASE_GENERATION_CLASS_ID, 1, 0, 0)
    assert record.content_hash == edge_case_generation_hash(SPECIFICATION, SCOPE)


def test_the_fecs_an_edge_case_generation_finds_run_through_the_rest_of_the_chain(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, edge_case_dict(FULL_CHAIN, quota=2, failure_budget=1, max_fecs=50, timeout_s=120))
    campaign_id = campaign.campaign_id

    # The first tick starts the edge case generation task and nothing else
    harness.settle()
    (edge_case_generation,) = _tasks(harness, campaign)
    assert (edge_case_generation.class_id, edge_case_generation.path, edge_case_generation.scope_index, edge_case_generation.stage, edge_case_generation.seed) == (
        EDGE_CASE_GENERATION_CLASS_ID,
        "0.0",
        0,
        GENERATE_EDGE_CASES_STAGE,
        7,
    )
    (job,) = [harness.job_store.get(pipeline_job.job_id) for pipeline_job in harness.stores.pipeline.pipeline_jobs_of_task(edge_case_generation.task_id)]
    assert job.job_type == JobType.EDGE_CASE_GENERATION
    assert job.payload == {"problem": SPECIFICATION, "scopes": ["TS=1..2", "StaticObstacle=0..1"], "random_seed": 7, "timeout_s": 120.0, "max_models": 50}
    assert job.requirements.components == ["edge_case_generation"]

    assert harness.drive(campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign_id) == {"complete": 1 + 3 * 2 * 3}, "the edge case generation, then per generated FEC two chains of three tasks"
    classes = _classes(harness, campaign)
    assert sorted(classes) == [EDGE_CASE_GENERATION_CLASS_ID, *GENERATED]
    assert all(record.state == CampaignClassState.COMPLETE for record in classes.values())
    assert [(classes[class_id].vessel_count, classes[class_id].obstacle_count, classes[class_id].replicas) for class_id in GENERATED] == [
        (2, 0, 2),
        (2, 0, 2),
        (3, 1, 2),
    ]

    # Every generated FEC is pinned by its functional scenario artifact, which the edge case generation task holds
    documents = harness.executor.artifacts.documents
    assert [documents[classes[class_id].content_hash].decode("utf-8") for class_id in GENERATED] == DEFAULT_GENERATED_FECS
    edge_case_generation = harness.stores.tasks.get_task(edge_case_generation.task_id)
    assert (edge_case_generation.state, edge_case_generation.stage) == (TaskState.COMPLETE, PipelineStage.VERDICT)
    finder = {"task_id": edge_case_generation.task_id, "path": "0.0", "scope_index": 0, "replica_index": 0}
    assert [list(classes[class_id].found_by) for class_id in GENERATED] == [[dict(finder, index=index)] for index in range(3)]
    held = sorted(reference.role for reference in harness.stores.artifacts.references_of(ArtifactHolderKind.TASK, str(edge_case_generation.task_id)))
    assert held == ["functional_scenarios:0", "functional_scenarios:1", "functional_scenarios:2"]
    assert harness.stores.artifacts.references_of(ArtifactHolderKind.JOB, job.job_id) == []

    # The root tasks of a generated FEC start at scene generation from that artifact and name the edge case generation task as their source
    for class_id in GENERATED:
        roots = _tasks(harness, campaign, class_id, parent_id=None)
        assert [root.path for root in roots] == ["0", "1"] and [root.seed for root in roots] == [7, 8]
        for root in roots:
            assert root.step == TaskStep.SCENE_GENERATION and root.input_artifact == classes[class_id].content_hash
            assert root.input_source == {"campaign_id": campaign_id, "task_id": edge_case_generation.task_id, "step": "edge_case_generation"}
            chain = [task for task in _tasks(harness, campaign, class_id) if task.path.split("/")[0] == root.path]
            assert _stages(harness, *chain) == {SCENE: 1, TRAJECTORIES: 1, SIMULATE: 1, MONITOR: 1}
            assert all(task.output_artifact for task in chain if task.step != TaskStep.SIMULATION), "a simulation task's output is its run records"
    assert len(harness.stores.results.list_verdicts(campaign_id, limit=None)) == 6
    assert _generated_note(harness, campaign) == {"fecs": 3, "stop_reason": "exhausted", "complete": True, "outcome": "every FEC within the scope"}

    # The edge case generation's outputs are the FECs it found
    outputs = harness.stores.tasks.list_generated_fecs(campaign_id)
    assert harness.stores.tasks.count_generated_fecs(campaign_id) == 3
    assert [(output.record.class_id, output.record.vessel_count, output.record.obstacle_count, [finder["task_id"] for finder in output.found_by]) for output in outputs] == [
        ("generated/0.0/00000", 2, 0, [edge_case_generation.task_id]),
        ("generated/0.0/00001", 2, 0, [edge_case_generation.task_id]),
        ("generated/0.0/00002", 3, 1, [edge_case_generation.task_id]),
    ]
    first = outputs[0].artifact
    assert (first.sha256, first.size_bytes, first.kind, first.media_type, first.pointer) == (
        classes["generated/0.0/00000"].content_hash,
        len(DEFAULT_GENERATED_FECS[0]),
        "functional_scenario",
        "text/plain; charset=utf-8",
        None,
    )
    assert [output.record.class_id for output in harness.stores.tasks.list_generated_fecs(campaign_id, limit=1, offset=1)] == ["generated/0.0/00001"]


def test_a_campaign_that_only_generates_edge_cases_ends_with_its_fecs_complete_and_no_task_of_them(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(stop_reason="cap_reached")})
    campaign = _create(harness, edge_case_dict(["edge_case_generation"], max_fecs=3), kind=CampaignKind.WORKBENCH, origin=CampaignOrigin.EDGE_CASE_GENERATION)
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 1}
    classes = _classes(harness, campaign)
    assert sorted(classes) == [EDGE_CASE_GENERATION_CLASS_ID, *GENERATED]
    for class_id in GENERATED:
        assert (classes[class_id].state, classes[class_id].state_reason, classes[class_id].finished_at is not None) == (CampaignClassState.COMPLETE, NO_LATER_STEP, True)
    (edge_case_generation,) = _tasks(harness, campaign)
    assert _stages(harness, edge_case_generation) == {GENERATE_EDGE_CASES_STAGE: 1}
    assert harness.stores.tasks.count_generated_fecs(campaign.campaign_id) == 3
    assert _generated_note(harness, campaign) == {"fecs": 3, "stop_reason": "cap_reached", "complete": False, "outcome": "the cap was reached, there may be more"}
    assert harness.stores.results.list_verdicts(campaign.campaign_id, limit=None) == []


def test_an_edge_case_generation_that_finds_no_fec_drops_its_task_and_ends_the_campaign(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(generated_fecs=[], stop_reason="unsatisfiable")})
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"dropped": 1}
    (record,) = _classes(harness, campaign).values()
    assert (record.class_id, record.state) == (EDGE_CASE_GENERATION_CLASS_ID, CampaignClassState.PARTIAL)
    (edge_case_generation,) = _tasks(harness, campaign)
    assert edge_case_generation.reason == "the edge case generation found no FEC (the specification has no model): the partial model is inconsistent"
    assert harness.stores.tasks.list_generated_fecs(campaign.campaign_id) == [] and harness.stores.tasks.count_generated_fecs(campaign.campaign_id) == 0


def test_an_edge_case_generation_that_fails_ends_the_campaign_without_fecs(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(fail=GENERATE_EDGE_CASES_STAGE)})
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1}
    (record,) = _classes(harness, campaign).values()
    assert record.state == CampaignClassState.PARTIAL
    (edge_case_generation,) = _tasks(harness, campaign)
    assert "generate_edge_cases job" in edge_case_generation.reason and "scripted failure" in edge_case_generation.reason


def test_an_edge_case_generation_whose_fecs_were_not_stored_as_artifacts_fails_its_task(make_harness):
    harness = make_harness(references=False)  # a worker node without artifact transport returns the texts inline
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (edge_case_generation,) = _tasks(harness, campaign)
    assert edge_case_generation.state == TaskState.FAILED and "were not stored as artifacts" in edge_case_generation.reason
    assert sorted(_classes(harness, campaign)) == [EDGE_CASE_GENERATION_CLASS_ID]


def test_a_fec_without_a_vessel_fails_the_edge_case_generation_task_and_adds_no_class(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(generated_fecs=[fec_text(0), "// nothing declared\n"])})
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (edge_case_generation,) = _tasks(harness, campaign)
    assert edge_case_generation.state == TaskState.FAILED and "FEC 1 of the edge case generation declares no vessel" in edge_case_generation.reason
    assert sorted(_classes(harness, campaign)) == [EDGE_CASE_GENERATION_CLASS_ID]


def test_a_dropped_task_of_a_generated_fec_is_not_replaced(make_harness):
    scripts = {("generated/0.0/00000", 0): TaskScript(scene_valid=False), ("generated/0.0/00001", 1): TaskScript(scene_valid=False)}
    harness = make_harness(references=True, scripts=scripts)
    campaign = _create(harness, edge_case_dict(["edge_case_generation", "scene_generation"], quota=2, failure_budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 5, "dropped": 2}
    classes = _classes(harness, campaign)
    assert (classes["generated/0.0/00000"].state, classes["generated/0.0/00001"].state, classes["generated/0.0/00002"].state) == (
        CampaignClassState.PARTIAL,
        CampaignClassState.PARTIAL,
        CampaignClassState.COMPLETE,
    )
    assert [(task.path, task.state) for task in _tasks(harness, campaign, "generated/0.0/00000")] == [("0", TaskState.DROPPED), ("1", TaskState.COMPLETE)]


def _format_4(config, budget: int = 2):
    """An edge case config in format 4: the edge case generation's failure budget is its own tries, its one scope under scopes, its quota the edge case generation's replicas."""
    config = dict(config, format=4)
    section = {key: value for key, value in config["edge_case_generation"].items() if key not in ("scope", "quota")}
    section["scopes"] = [config["edge_case_generation"]["scope"]]
    if "quota" in config["edge_case_generation"]:
        section["replicas"] = config["edge_case_generation"]["quota"]
    config["edge_case_generation"] = dict(section, failure_budget=budget)
    return config


def _edge_case_generation_tries(harness, task):
    tries = sorted(harness.stores.pipeline.pipeline_jobs_of_task(task.task_id), key=lambda pipeline_job: pipeline_job.try_index)
    return [(pipeline_job, harness.job_store.get(pipeline_job.job_id)) for pipeline_job in tries]


def test_an_edge_case_generation_whose_time_ran_out_without_a_fec_starts_over_with_the_strided_seed(make_harness):
    script = TaskScript(generated_fecs=[], stop_reason="timeout", tries={1: TaskScript()})
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: script})
    campaign = _create(harness, _format_4(edge_case_dict(["edge_case_generation"])))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert_consistent(harness.stores, campaign.campaign_id)
    (edge_case_generation,) = _edge_case_generations(harness, campaign)
    first, second = _edge_case_generation_tries(harness, edge_case_generation)
    assert [job.payload["random_seed"] for _, job in (first, second)] == [edge_case_generation.seed, try_seed(edge_case_generation.seed, 1)]
    assert (first[0].outcome, second[0].outcome) == (TryOutcome.NO_USABLE_RESULT, TryOutcome.SUCCEEDED)
    assert first[0].outcome_reason == "the edge case generation found no FEC (the time limit ended the edge case generation, there may be more)"
    assert (edge_case_generation.state, edge_case_generation.stage, edge_case_generation.progress["tries"]) == (TaskState.COMPLETE, PipelineStage.VERDICT, {"generate_edge_cases": 1})
    assert sorted(_classes(harness, campaign)) == [EDGE_CASE_GENERATION_CLASS_ID, *GENERATED]


def test_an_exhausted_edge_case_generation_without_a_fec_starts_no_new_try(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(generated_fecs=[], stop_reason="exhausted")})
    campaign = _create(harness, _format_4(edge_case_dict(FULL_CHAIN)))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    (edge_case_generation,) = _tasks(harness, campaign)
    ((pipeline_job, _),) = _edge_case_generation_tries(harness, edge_case_generation)
    assert edge_case_generation.state == TaskState.DROPPED and edge_case_generation.reason == "on try 1 of 3: the edge case generation found no FEC (every FEC within the scope)"
    assert pipeline_job.outcome == TryOutcome.NO_USABLE_RESULT


def test_a_failed_edge_case_generation_starts_over_within_its_own_budget(make_harness):
    harness = make_harness(references=True, scripts={EDGE_CASE_GENERATION: TaskScript(retryable_failures={GENERATE_EDGE_CASES_STAGE: 2})})
    campaign = _create(harness, _format_4(edge_case_dict(["edge_case_generation"]), budget=1))
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"failed": 1}
    (edge_case_generation,) = _tasks(harness, campaign)
    assert edge_case_generation.reason.startswith("on try 2 of 2: generate_edge_cases job ")
    assert [pipeline_job.outcome for pipeline_job, _ in _edge_case_generation_tries(harness, edge_case_generation)] == [TryOutcome.FAILED, TryOutcome.FAILED]
    assert _classes(harness, campaign)[EDGE_CASE_GENERATION_CLASS_ID].state == CampaignClassState.PARTIAL


def test_an_edge_case_campaign_stalls_while_no_worker_node_generates(make_harness):
    harness = make_harness(references=True)
    slots = {job_type: 1 for job_type in JobType if job_type != JobType.EDGE_CASE_GENERATION}
    other = harness.worker_node_store.register(_hello("no-generator", slots))
    harness.worker_nodes = [WorkerNodeAvailability(other)]
    campaign = _create(harness, edge_case_dict(FULL_CHAIN))
    harness.settle()
    harness.clock.advance(31)
    harness.settle()
    stalled = harness.campaign(campaign.campaign_id)
    assert stalled.actual_state == CampaignActualState.STALLED and "edge_case_generation with edge_case_generation" in stalled.state_reason
    harness.worker_nodes = [WorkerNodeAvailability(harness.executor.worker_node)]
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED


def test_a_restarted_engine_carries_on_with_the_generated_fecs(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, edge_case_dict(["edge_case_generation", "scene_generation"]))
    harness.settle()
    assert harness.executor.run() == 1  # the edge case generation
    harness.settle()
    assert len(_tasks(harness, campaign)) == 1 + 3
    engine = harness.replace_engine()
    assert harness.drive(campaign.campaign_id, engine=engine).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4}
    for class_id in GENERATED:
        (task,) = _tasks(harness, campaign, class_id)
        assert task.input_artifact == _classes(harness, campaign)[class_id].content_hash


def _hello(worker_node_id: str, slots):
    from tests.scenegems_tool.assurance.pipeline.fake_executor import EXPECTED
    from tests.scenegems_tool.persistence.stores.builders import make_hello

    return make_hello(worker_node_id, slots=slots, fingerprints=EXPECTED)


# Several scopes and replicas (format 4)


def _two_scopes(**overrides):
    config = _format_4(edge_case_dict(["edge_case_generation", "scene_generation"]), budget=0)
    config["edge_case_generation"].update(scopes=[SCOPE, "TS = 1, StaticObstacle = 0"], replicas=2)
    config.update(overrides)
    return config


def _found(*paths_and_indexes):
    return [f"generated/{path}/{index:05d}" for path, index in paths_and_indexes]


def test_each_scope_and_replica_is_an_edge_case_generation_task_and_each_fec_it_finds_a_class_of_its_own(make_harness):
    duplicate = fec_text(0)
    scripts = {
        (EDGE_CASE_GENERATION_CLASS_ID, "0.0"): TaskScript(generated_fecs=[fec_text(0), fec_text(1)]),
        (EDGE_CASE_GENERATION_CLASS_ID, "0.1"): TaskScript(generated_fecs=[fec_text(2)]),
        (EDGE_CASE_GENERATION_CLASS_ID, "1.0"): TaskScript(generated_fecs=[duplicate]),
        (EDGE_CASE_GENERATION_CLASS_ID, "1.1"): TaskScript(generated_fecs=[]),
    }
    harness = make_harness(references=True, scripts=scripts)
    campaign = _create(harness, _two_scopes(scene_generation={"replicas": 2}))
    harness.settle()
    edge_case_generations = _edge_case_generations(harness, campaign)
    assert [(task.path, task.scope_index, task.replica_index) for task in edge_case_generations] == [("0.0", 0, 0), ("0.1", 0, 1), ("1.0", 1, 0), ("1.1", 1, 1)]
    assert [task.seed for task in edge_case_generations] == [7, 8, 7, 8], "replicas of a scope differ in seed; each scope runs with the same seeds"
    payloads = {task.path: harness.job_store.get(job.job_id).payload for task in edge_case_generations for job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id)}
    assert payloads["0.0"]["scopes"] == ["TS=1..2", "StaticObstacle=0..1"] and payloads["1.0"]["scopes"] == ["TS=1", "StaticObstacle=0"]
    assert len(_tasks(harness, campaign)) == 4, "no generated FEC before an edge case generation task is complete"

    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert_consistent(harness.stores, campaign.campaign_id)
    classes = _classes(harness, campaign)
    found = _found(("0.0", 0), ("0.0", 1), ("0.1", 0), ("1.0", 0))
    assert sorted(classes) == [EDGE_CASE_GENERATION_CLASS_ID, *found], "the FEC scope 1 found again is a FEC of its own"
    assert classes[found[0]].content_hash == classes[found[3]].content_hash
    by_task = {task.path: task.task_id for task in _edge_case_generations(harness, campaign)}
    for class_id in found:
        _, path, index = class_id.split("/")
        (finder,) = classes[class_id].found_by
        assert (finder["path"], finder["task_id"], finder["index"]) == (path, by_task[path], int(index))
        roots = _tasks(harness, campaign, class_id, parent_id=None)
        assert [root.path for root in roots] == ["0", "1"], "each generated FEC starts the scene generation's replicas"
        assert {root.input_source["task_id"] for root in roots} == {by_task[path]}
        assert {root.input_artifact for root in roots} == {classes[class_id].content_hash}
    (closed,) = [event for event in harness.stores.campaigns.list_events(campaign.campaign_id) if event.class_id == EDGE_CASE_GENERATION_CLASS_ID and "fecs" in (event.detail or {})]
    assert closed.detail["fecs"] == 4, "the edge case generation's last event counts the FECs of every edge case generation task"
    assert {note["task_id"]: note["fecs"] for note in _notes(harness, campaign, "generated_fecs")} == {by_task["0.0"]: 2, by_task["0.1"]: 1, by_task["1.0"]: 1} and _notes(
        harness, campaign, "merged"
    ) == []


def test_a_failed_scope_leaves_the_fecs_of_the_others(make_harness):
    scripts = {(EDGE_CASE_GENERATION_CLASS_ID, "1.0"): TaskScript(fail=GENERATE_EDGE_CASES_STAGE), (EDGE_CASE_GENERATION_CLASS_ID, "1.1"): TaskScript(fail=GENERATE_EDGE_CASES_STAGE)}
    harness = make_harness(references=True, scripts=scripts)
    campaign = _create(harness, _two_scopes())
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert_consistent(harness.stores, campaign.campaign_id)
    classes = _classes(harness, campaign)
    assert sorted(classes) == [EDGE_CASE_GENERATION_CLASS_ID, *_found(*((path, index) for path in ("0.0", "0.1") for index in range(3)))], "replicas of scope 0 found the default FECs, each its own"
    assert classes[EDGE_CASE_GENERATION_CLASS_ID].state == CampaignClassState.PARTIAL, "two of its four tasks failed"
    assert [task.state for task in _edge_case_generations(harness, campaign)] == [TaskState.COMPLETE, TaskState.COMPLETE, TaskState.FAILED, TaskState.FAILED]


# The FECs of an edge case generation run while the other edge case generations still do


def _generate_one(harness):
    """One edge case generation job runs and its result is applied, the other edge case generations stay queued; the path of its task (the queue does not say which of them comes first)."""
    assert harness.executor.run(limit=1, job_types=[JobType.EDGE_CASE_GENERATION]) == 1
    harness.settle()
    class_id, path = harness.executor.reports[-1].task
    assert class_id == EDGE_CASE_GENERATION_CLASS_ID
    return path


def _three_of(path):
    """The classes of the three FECs an unscripted edge case generation finds."""
    return _found(*((path, index) for index in range(3)))


def _states(tasks):
    return [(task.path, task.state) for task in tasks]


def test_the_scenes_of_an_edge_case_generation_start_while_the_other_edge_case_generations_still_run(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, _two_scopes())
    harness.settle()
    running = harness.executor.claim_all(job_types=[JobType.EDGE_CASE_GENERATION])
    assert len(running) == 4
    by_path = {harness.stores.tasks.get_task(harness.stores.pipeline.get_by_job_id(lease.job.job_id).task_id).path: lease for lease in running}
    harness.executor.report(by_path["1.0"])  # the edge case generations end in any order
    harness.settle()
    assert _states(_edge_case_generations(harness, campaign)) == [("0.0", TaskState.ACTIVE), ("0.1", TaskState.ACTIVE), ("1.0", TaskState.COMPLETE), ("1.1", TaskState.ACTIVE)]
    classes = _classes(harness, campaign)
    assert sorted(classes) == [EDGE_CASE_GENERATION_CLASS_ID, *_three_of("1.0")], "the id names the edge case generation, not the order it ended in"
    assert classes[EDGE_CASE_GENERATION_CLASS_ID].state == CampaignClassState.OPEN
    scenes = [task for class_id in _three_of("1.0") for task in _tasks(harness, campaign, class_id)]
    assert [(task.stage, task.state) for task in scenes] == [(SCENE, TaskState.ACTIVE)] * 3
    # The scenes finish, and their FECs close, with three edge case generations still running; the campaign goes on
    assert harness.executor.run(job_types=[JobType.SCENE_GENERATION]) == 3
    harness.settle()
    assert [record.state for class_id, record in sorted(_classes(harness, campaign).items()) if class_id != EDGE_CASE_GENERATION_CLASS_ID] == [CampaignClassState.COMPLETE] * 3
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    for path in ("1.1", "0.1", "0.0"):
        harness.executor.report(by_path[path])
        harness.settle()
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4 + 12}


def test_the_scenes_of_an_edge_case_generation_do_not_wait_for_queued_edge_case_generations(make_harness):
    # One edge case generation at a time: the next one sits in the queue, at the edge case generation's cap
    slots = {job_type: 1 if job_type == JobType.EDGE_CASE_GENERATION else 10 for job_type in JobType}
    harness = make_harness(references=True, slots=slots)
    campaign = _create(harness, _two_scopes())
    harness.settle()
    assert _states(_edge_case_generations(harness, campaign)) == [("0.0", TaskState.ACTIVE)]
    _generate_one(harness)
    assert _states(_edge_case_generations(harness, campaign)) == [("0.0", TaskState.COMPLETE), ("0.1", TaskState.ACTIVE)]
    assert len([task for task in _tasks(harness, campaign) if task.step == TaskStep.SCENE_GENERATION]) == 3, "a queued edge case generation holds no scene back"
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4 + 12}


def test_the_edge_case_generations_do_not_wait_for_the_jobs_of_the_fecs_found_so_far(make_harness):
    slots = {job_type: 1 for job_type in JobType}
    harness = make_harness(references=True, slots=slots)
    campaign = _create(harness, _two_scopes(resources={"queue_depth": {"generate_scene": 1}}))
    harness.settle()
    for count in (2, 3, 4):
        _generate_one(harness)  # no scene job runs, so the scene stage stays at its cap
        assert len(_edge_case_generations(harness, campaign)) == count
    assert len([task for task in _tasks(harness, campaign) if task.step == TaskStep.SCENE_GENERATION]) == 1


def test_max_tasks_keeps_room_for_the_edge_case_generations_that_have_not_started(make_harness):
    slots = {job_type: 1 if job_type == JobType.EDGE_CASE_GENERATION else 10 for job_type in JobType}
    harness = make_harness(references=True, slots=slots)
    campaign = _create(harness, _two_scopes(policy={"seed": 7, "stop": {"max_tasks": 6}}))
    harness.settle()
    _generate_one(harness)
    scenes = [task for task in _tasks(harness, campaign) if task.step == TaskStep.SCENE_GENERATION]
    assert len(scenes) == 2, "three FECs wait, but of the six tasks four are the edge case generations'"
    for _ in range(3):
        _generate_one(harness)
    assert _states(_edge_case_generations(harness, campaign)) == [(path, TaskState.COMPLETE) for path in ("0.0", "0.1", "1.0", "1.1")]
    assert len([task for task in _tasks(harness, campaign) if task.is_root]) == 6


def test_the_fecs_of_an_edge_case_generation_that_completed_before_they_joined_at_once_join_at_the_first_tick(make_harness, monkeypatch):
    # An engine of an earlier release completed the edge case generation and waited for the others before it added the FECs
    harness = make_harness(references=True)
    campaign = _create(harness, _two_scopes())
    harness.settle()
    with monkeypatch.context() as earlier:
        earlier.setattr("scenegems_tool.assurance.pipeline.task_machine.TaskMachine.add_generated_fecs", lambda machine, context: 0)
        path = _generate_one(harness)
    assert sorted(_classes(harness, campaign)) == [EDGE_CASE_GENERATION_CLASS_ID]
    engine = harness.replace_engine()
    harness.settle(engine)
    assert sorted(_classes(harness, campaign)) == [EDGE_CASE_GENERATION_CLASS_ID, *_three_of(path)]
    assert harness.drive(campaign.campaign_id, engine=engine).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4 + 12}


def test_a_restart_while_edge_case_adds_no_fec_twice(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, _two_scopes())
    harness.settle()
    _generate_one(harness)
    before = sorted(_classes(harness, campaign))
    engine = harness.replace_engine()
    harness.settle(engine)
    assert sorted(_classes(harness, campaign)) == before and len(before) == 1 + 3
    assert harness.drive(campaign.campaign_id, engine=engine).actual_state == CampaignActualState.COMPLETED
    assert assert_consistent(harness.stores, campaign.campaign_id) == {"complete": 4 + 12}


def test_a_campaign_that_only_generates_edge_cases_lists_its_fecs_as_each_edge_case_generation_completes(make_harness):
    harness = make_harness(references=True)
    campaign = _create(harness, _two_scopes(steps=["edge_case_generation"]))
    harness.settle()
    path = _generate_one(harness)
    records = _classes(harness, campaign)
    assert [(records[class_id].state, records[class_id].state_reason) for class_id in _three_of(path)] == [(CampaignClassState.COMPLETE, NO_LATER_STEP)] * 3
    assert harness.campaign(campaign.campaign_id).actual_state == CampaignActualState.RUNNING
    assert harness.drive(campaign.campaign_id).actual_state == CampaignActualState.COMPLETED
    assert harness.stores.tasks.count_generated_fecs(campaign.campaign_id) == 12
