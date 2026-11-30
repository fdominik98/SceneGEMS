"""The exit campaign's 1050 cases on the fake fleet: the engine finishes them in reasonable time, with exact quotas, as stored (format 1) and in format 4 with tries."""

import time
from pathlib import Path

import pytest

from scenegems_tool.assurance.campaign import campaign_config_from_dict, load_campaign_config, validate_campaign_config
from scenegems_tool.persistence.schema import CampaignActualState, CampaignClassState, PipelineStage
from tests.scenegems_tool.assurance.pipeline.checks import assert_consistent
from tests.scenegems_tool.assurance.pipeline.conftest import create_campaign
from tests.scenegems_tool.assurance.pipeline.fake_executor import CaseScript

pytestmark = [pytest.mark.postgres, pytest.mark.slow]

EXIT_CAMPAIGN = Path(__file__).resolve().parents[1] / "campaign" / "data" / "exit_campaign.yaml"
TIME_LIMIT_S = 1800.0

# Format 4: cases 0, 7 and 14 of every FEC have a scene that is not valid on its first try, case 5 a simulation that fails once
TRIED = {index: CaseScript(scene_valid=False, tries={1: CaseScript()}) for index in (0, 7, 14)}
TRIED[5] = CaseScript(retryable_failures={PipelineStage.SIMULATE: 1})


def _format_4(config: dict) -> dict:
    """The exit campaign in format 4: the same FECs, their quota as the scene generation's replicas, each step with two new tries instead of the FEC budgets."""
    config = dict(config, format=4, steps=["scene_generation", "trajectory_generation", "simulation"])
    (quota,) = {entry["quota"] for entry in config["scope"]}  # every FEC's quota is the first step's replicas
    config["scope"] = [{"fecs": entry["classes"], "patterns": entry["patterns"]} for entry in config["scope"]]
    config["domain"] = {name: value for name, value in config["domain"].items() if name != "scene_generation_timeout_s"}
    config["scene_generation"] = {"failure_budget": 2, "replicas": quota}
    config["trajectories"] = {**config["trajectories"], "failure_budget": 2}
    config["execution"] = {**config["execution"], "failure_budget": 2}
    return config


@pytest.mark.parametrize("config_format", [1, 4])
def test_the_exit_campaign_completes_its_1050_cases(make_harness, config_format):
    config = load_campaign_config(EXIT_CAMPAIGN).to_json()
    scripts = {}
    if config_format == 4:
        config = _format_4(config)
        classes = [spec.class_id for spec in validate_campaign_config(campaign_config_from_dict(config)).classes]
        scripts = {(class_id, index): script for class_id in classes for index, script in TRIED.items()}
    harness = make_harness(references=True, scripts=scripts)
    campaign = create_campaign(harness.stores, config)
    started = time.perf_counter()
    finished = harness.drive(campaign.campaign_id, rounds=5000)
    elapsed = time.perf_counter() - started
    assert finished.actual_state == CampaignActualState.COMPLETED
    states = assert_consistent(harness.stores, campaign.campaign_id)
    classes = harness.stores.cases.list_classes(campaign.campaign_id)
    assert len(classes) == 70 and all(record.state == CampaignClassState.COMPLETE for record in classes)
    assert states["complete"] == 1050 and harness.stores.results.count_verdicts(campaign.campaign_id) == 1050
    if config_format == 4:
        later = sum(1 for case in harness.stores.cases.list_cases(campaign.campaign_id) for job in harness.stores.pipeline.pipeline_jobs_of_case(case.case_id) if job.try_index > 0)
        assert later == 70 * len(TRIED), "each scripted case started one task over once"
    events = sum(report.events_read for report in harness.reports)
    jobs = len(harness.executor.reports)
    print(
        f"\nexit campaign, format {config_format}: {sum(states.values())} cases ({states}), {jobs} jobs, {events} job events in {len(harness.reports)} ticks;"
        f" {elapsed:.1f} s in all, {harness.tick_seconds:.1f} s in engine ticks: {events / harness.tick_seconds:.0f} events/s,"
        f" {jobs / elapsed:.1f} jobs/s end to end"
    )
    assert elapsed < TIME_LIMIT_S
