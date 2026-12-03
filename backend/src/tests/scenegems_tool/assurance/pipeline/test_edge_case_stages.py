"""The edge case generation in the stage graph and the payload builder: its stage and job, where tasks start, and the payloads of the edge case generation and of a generated FEC's scene."""

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict
from scenegems_tool.assurance.campaign.campaign_config import CampaignStep
from scenegems_tool.assurance.pipeline.coverage_controller import Backpressure, ClusterCaps
from scenegems_tool.assurance.pipeline.payload_builder import PayloadBuilder, PayloadError
from scenegems_tool.assurance.pipeline.stage_graph import EDGE_CASE_GENERATION_STEP, JOB_STAGES, STAGE_PRIORITY_OFFSET, StageGraph, stage_priority_offsets
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.cluster.worker_node.jobs.job_types import payload_components
from scenegems_tool.persistence.schema import PipelineStage
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID
from tests.scenegems_tool.assurance.pipeline.conftest import CLASS_A, config_dict
from tests.scenegems_tool.assurance.pipeline.fake_executor import EXPECTED

GENERATE_EDGE_CASES_STAGE = PipelineStage.GENERATE_EDGE_CASES
SPECIFICATION = "class OS.\nclass TS.\n"
FEC = {"sha256": "c" * 64, "size_bytes": 120, "kind": "functional_scenario", "media_type": "text/plain; charset=utf-8"}


def edge_case_campaign(*later_steps, **section):
    config = {
        "format": 3,
        "name": "edge cases",
        "steps": ["edge_case_generation", *later_steps],
        "edge_case_generation": {"specification": SPECIFICATION, "scope": "TS = 1..2, StaticObstacle = 0", **section},
        "trajectories": {"generator": "straight", "timespan_s": 10},
        "policy": {"seed": 7},
    }
    return campaign_config_from_dict(config)


def test_the_edge_case_generation_step_runs_the_edge_case_generation_job_at_the_campaigns_priority():
    assert (EDGE_CASE_GENERATION_STEP.name, EDGE_CASE_GENERATION_STEP.job_type) == ("generate_edge_cases", JobType.EDGE_CASE_GENERATION)
    assert EDGE_CASE_GENERATION_STEP.idempotency_key("c1", 3) == "campaign:c1:task:3:generate_edge_cases"
    assert GENERATE_EDGE_CASES_STAGE in JOB_STAGES
    assert STAGE_PRIORITY_OFFSET[GENERATE_EDGE_CASES_STAGE] == 0 and stage_priority_offsets(True, True)[GENERATE_EDGE_CASES_STAGE] == 0
    # the offsets of the other stages are what they were before the edge case generation existed
    assert stage_priority_offsets()[PipelineStage.GENERATE_SCENE] == 0 and stage_priority_offsets()[PipelineStage.CALIBRATE] == 4


def test_the_edge_case_generation_tasks_start_at_the_edge_case_generation_and_the_other_tasks_at_the_next_step():
    graph = StageGraph(edge_case_campaign("scene_generation", "trajectory_generation"))
    assert graph.generates_edge_cases and graph.first_step == CampaignStep.EDGE_CASE_GENERATION
    assert graph.task_steps == (CampaignStep.SCENE_GENERATION, CampaignStep.TRAJECTORY_GENERATION) and graph.first_task_step == CampaignStep.SCENE_GENERATION
    assert graph.first_stage(EDGE_CASE_GENERATION_CLASS_ID) == GENERATE_EDGE_CASES_STAGE
    assert graph.first_stage("generated/0.0/00000") == graph.first_stage() == PipelineStage.GENERATE_SCENE
    assert graph.stage_needs(GENERATE_EDGE_CASES_STAGE) == [(JobType.EDGE_CASE_GENERATION, ("edge_case_generation",))]
    assert graph.runs == ()  # no simulation step


def test_a_campaign_that_only_generates_edge_cases_starts_no_other_task():
    graph = StageGraph(edge_case_campaign())
    assert graph.task_steps == () and graph.first_task_step is None
    assert graph.first_stage(EDGE_CASE_GENERATION_CLASS_ID) == GENERATE_EDGE_CASES_STAGE and graph.first_stage("generated/0.0/00000") is None


def test_a_campaign_that_does_not_generate_edge_cases_is_unchanged():
    graph = StageGraph(campaign_config_from_dict(config_dict()))
    assert not graph.generates_edge_cases and graph.task_steps == graph.steps
    assert graph.first_stage() == graph.first_stage(CLASS_A) == PipelineStage.GENERATE_SCENE
    assert graph.first_stage(EDGE_CASE_GENERATION_CLASS_ID) == PipelineStage.GENERATE_SCENE  # a class of that name means nothing here


def test_one_edge_case_generation_fits_and_the_fecs_found_so_far_do_not_wait_for_it():
    caps = edge_case_campaign("scene_generation").resources.queue_depth
    assert Backpressure(caps, {}, GENERATE_EDGE_CASES_STAGE).room_for_new_tasks() == 1
    assert Backpressure(caps, {GENERATE_EDGE_CASES_STAGE: 1}, GENERATE_EDGE_CASES_STAGE).room_for_new_tasks() == 0
    assert Backpressure(caps, {GENERATE_EDGE_CASES_STAGE: 1}, PipelineStage.GENERATE_SCENE).room_for_new_tasks() == caps.generate_scene


def test_the_edge_case_generation_cap_follows_the_clusters_slots_so_scopes_and_replicas_run_on_several_machines():
    caps = ClusterCaps(edge_case_campaign("scene_generation").resources.queue_depth, {GENERATE_EDGE_CASES_STAGE: 3})
    assert caps.cap(GENERATE_EDGE_CASES_STAGE) == 3
    assert Backpressure(caps, {GENERATE_EDGE_CASES_STAGE: 1}, GENERATE_EDGE_CASES_STAGE).room_for_new_tasks() == 2
    assert Backpressure(ClusterCaps(caps.caps, {}), {}, GENERATE_EDGE_CASES_STAGE).room_for_new_tasks() == 1, "without slots the config's cap of one edge case generation stays"


def test_the_edge_case_generation_payload_is_the_specification_the_scope_entries_the_limits_and_the_seed():
    builder = PayloadBuilder(edge_case_campaign("scene_generation", max_fecs=25, timeout_s=90))
    payload = builder.edge_case_generation(7)
    assert payload == {"problem": SPECIFICATION, "scopes": ["TS=1..2", "StaticObstacle=0"], "random_seed": 7, "timeout_s": 90.0, "max_models": 25}
    assert payload_components(JobType.EDGE_CASE_GENERATION, payload) == ("edge_case_generation",)
    submission = builder.submission(EDGE_CASE_GENERATION_STEP, payload, "campaign:c1:task:1:generate_edge_cases", EXPECTED)
    assert (submission.job_type, submission.priority, submission.requirements.components) == (JobType.EDGE_CASE_GENERATION, 0, ["edge_case_generation"])
    assert list(submission.requirements.fingerprints.values()) == ["fp-edge-case-generation"]


def test_without_a_cap_the_edge_case_generation_payload_names_none():
    assert "max_models" not in PayloadBuilder(edge_case_campaign(max_fecs=None)).edge_case_generation(1)


def test_a_campaign_without_the_section_has_no_edge_case_generation_payload():
    with pytest.raises(PayloadError, match="no edge_case_generation section"):
        PayloadBuilder(campaign_config_from_dict(config_dict())).edge_case_generation(1)


def test_the_scene_of_a_generated_fec_takes_its_functional_scenario_artifact():
    builder = PayloadBuilder(edge_case_campaign("scene_generation"))
    payload = builder.scene_generation("generated/0.0/00003", FEC["sha256"], 9, FEC)
    assert payload["functional_scenario_content"] == FEC and payload["seed"] == 9
    assert payload_components(JobType.SCENE_GENERATION, payload) == ("scene_generation",)
    assert payload["functional_scenario_content"] is not FEC  # the payload has its own copy


@pytest.mark.parametrize("generated_fec", [None, {**FEC, "sha256": "d" * 64}])
def test_a_generated_fec_without_its_pinned_artifact_has_no_scene_payload(generated_fec):
    builder = PayloadBuilder(edge_case_campaign("scene_generation"))
    with pytest.raises(PayloadError, match="generated/0.0/00003 has no functional scenario artifact"):
        builder.scene_generation("generated/0.0/00003", FEC["sha256"], 9, generated_fec)
