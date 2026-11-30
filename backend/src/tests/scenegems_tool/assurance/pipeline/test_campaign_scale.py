"""The exit campaign on the fake fleet: the engine finishes it in reasonable time with every planned task, as stored (format 1: 1050 chains of three tasks)
and in format 4 with 2 scene, 2 trajectory and 2 simulation replicas per FEC and tries."""

import time
from pathlib import Path

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict, load_campaign_config, validate_campaign_config
from scenegems_tool.persistence.schema import CampaignActualState, CampaignClassState, PipelineStage, TaskStep
from tests.scenegems_tool.assurance.pipeline.checks import assert_consistent
from tests.scenegems_tool.assurance.pipeline.conftest import create_campaign
from tests.scenegems_tool.assurance.pipeline.fake_executor import TaskScript

pytestmark = [pytest.mark.postgres, pytest.mark.slow]

EXIT_CAMPAIGN = Path(__file__).resolve().parents[1] / "campaign" / "data" / "exit_campaign.yaml"
TIME_LIMIT_S = 1800.0
FECS = 70

# Format 4, per FEC: scene task 0 has a scene that is not valid on its first try; the first simulation task under scene 1 fails once
TRIED = {"0": TaskScript(scene_valid=False, tries={1: TaskScript()}), "1/0/0.0": TaskScript(retryable_failures={PipelineStage.SIMULATE: 1})}
REPLICAS = 2  # per step


def _format_4(config: dict) -> dict:
    """The exit campaign in format 4: the same FECs, each step with two replicas and two new tries instead of the FEC quota and budgets."""
    config = dict(config, format=4, steps=["scene_generation", "trajectory_generation", "simulation"])
    config["scope"] = [{"fecs": entry["classes"], "patterns": entry["patterns"]} for entry in config["scope"]]
    config["domain"] = {name: value for name, value in config["domain"].items() if name != "scene_generation_timeout_s"}
    config["scene_generation"] = {"failure_budget": 2, "replicas": REPLICAS}
    config["trajectories"] = {**config["trajectories"], "failure_budget": 2, "replicas": REPLICAS}
    config["execution"] = {**config["execution"], "failure_budget": 2, "replicas": REPLICAS}
    return config


@pytest.mark.parametrize("config_format", [1, 4])
def test_the_exit_campaign_completes_every_planned_task(make_harness, config_format):
    config = load_campaign_config(EXIT_CAMPAIGN).to_json()
    scripts = {}
    planned = {TaskStep.SCENE_GENERATION: 1050, TaskStep.TRAJECTORY_GENERATION: 1050, TaskStep.SIMULATION: 1050}  # 70 FECs, 15 chains each
    if config_format == 4:
        config = _format_4(config)
        classes = [spec.class_id for spec in validate_campaign_config(campaign_config_from_dict(config)).classes]
        scripts = {(class_id, path): script for class_id in classes for path, script in TRIED.items()}
        planned = {TaskStep.SCENE_GENERATION: FECS * 2, TaskStep.TRAJECTORY_GENERATION: FECS * 4, TaskStep.SIMULATION: FECS * 8}
    harness = make_harness(references=True, scripts=scripts)
    campaign = create_campaign(harness.stores, config)
    started = time.perf_counter()
    finished = harness.drive(campaign.campaign_id, rounds=5000)
    elapsed = time.perf_counter() - started
    assert finished.actual_state == CampaignActualState.COMPLETED
    states = assert_consistent(harness.stores, campaign.campaign_id)
    classes = harness.stores.tasks.list_classes(campaign.campaign_id)
    assert len(classes) == FECS and all(record.state == CampaignClassState.COMPLETE for record in classes)
    assert states == {"complete": sum(planned.values())}
    for step, count in planned.items():
        assert harness.stores.tasks.count_tasks(campaign.campaign_id, steps=[step]) == count, step
    assert harness.stores.results.count_verdicts(campaign.campaign_id) == planned[TaskStep.SIMULATION]
    if config_format == 4:
        later = sum(
            1 for task in harness.stores.tasks.list_tasks(campaign.campaign_id) for job in harness.stores.pipeline.pipeline_jobs_of_task(task.task_id) if job.try_index > 0
        )
        assert later == FECS * len(TRIED), "each scripted task started over once"
    events = sum(report.events_read for report in harness.reports)
    jobs = len(harness.executor.reports)
    print(
        f"\nexit campaign, format {config_format}: {sum(states.values())} tasks ({states}), {jobs} jobs, {events} job events in {len(harness.reports)} ticks;"
        f" {elapsed:.1f} s in all, {harness.tick_seconds:.1f} s in engine ticks: {events / harness.tick_seconds:.0f} events/s,"
        f" {jobs / elapsed:.1f} jobs/s end to end"
    )
    assert elapsed < TIME_LIMIT_S
