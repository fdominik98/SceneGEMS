import hashlib
import os
import subprocess
import sys
from pathlib import Path

import pytest

from scenegems_tool.assurance.campaign.campaign_config import (
    CHAIN,
    DEFAULT_CALIBRATION_TIMEOUT_S,
    DEFAULT_COLREGS_CONSTANTS_FILE,
    DEFAULT_FAILURE_BUDGET,
    DEFAULT_MONITOR_TIMEOUT_S,
    DEFAULT_OBSTACLE_TYPES_FILE,
    DEFAULT_REPLICAS,
    DEFAULT_STEPS,
    DEFAULT_VESSEL_TYPES_FILE,
    HASHED_EDGE_CASE_GENERATION,
    HASHED_WORKER_NODES_KEY,
    LATEST_FORMAT,
    LEGACY_MAX_ATTEMPTS,
    MAX_EDGE_CASE_GENERATION_SCOPES,
    MAX_FAILURE_BUDGET,
    MAX_REPLICAS,
    MAX_SEED,
    REPLICA_SEED_STRIDE,
    TRY_SEED_STRIDE,
    CampaignConfig,
    CampaignConfigError,
    CampaignStep,
    InputArtifactKind,
    InputConfig,
    QueueDepthCaps,
    RetentionPolicy,
    RunConfig,
    SceneGenerationConfig,
    campaign_config_from_dict,
    case_seed,
    hashed_form,
    load_campaign_config,
    parse_campaign_config,
    replica_seed,
    stack_with_retired_entry,
    try_seed,
    with_domain_defaults,
)
from scenegems_tool.cluster.protocol.jobs import JobSubmission
from scenegems_tool.cluster.worker_node.jobs.simulation_runners.kinematic_runner import KinematicMode
from scenegems_tool.persistence.canonical_json import canonical_json, canonical_json_sha256
from scenegems_tool.persistence.schema import MonitorImplementation, PipelineStage, StepKind, TrajectoryGeneratorImplementation

DATA = Path(__file__).parent / "data"
EXIT_CAMPAIGN = DATA / "exit_campaign.yaml"
MINIMAL = {"name": "lab", "scope": [{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 2}]}


def _with(**sections) -> dict:
    return dict(MINIMAL, **sections)


def _reasons(data) -> str:
    with pytest.raises(CampaignConfigError) as error:
        campaign_config_from_dict(data) if isinstance(data, dict) else parse_campaign_config(data)
    return "\n".join(error.value.reasons)


# Defaults


def test_a_minimal_config_gets_the_defaults():
    config = campaign_config_from_dict(MINIMAL)
    assert config.format == 1 and config.scope[0].failure_budget == 0
    assert config.domain.colregs_constants == DEFAULT_COLREGS_CONSTANTS_FILE.read_text(encoding="utf-8").replace("\r\n", "\n")
    assert "\r" not in config.domain.vessel_types and "MiniUSV" in config.domain.vessel_types
    assert config.domain.obstacle_types == DEFAULT_OBSTACLE_TYPES_FILE.read_text(encoding="utf-8").replace("\r\n", "\n")
    assert (config.domain.scene_generation_timeout_s, config.domain.enforce_low_tcpa) == (60, False)
    assert (config.trajectories.generator, config.trajectories.params, config.trajectories.timeout_s) == (TrajectoryGeneratorImplementation.MONITOR_DRIVEN_RRT, {}, 1800.0)
    (run,) = config.execution.runs
    assert (run.stack.simulation_layer, run.stack.mode, run.monitor, run.repeats, run.seed, run.early_stop) == ("kinematic", KinematicMode.REPLAY, MonitorImplementation.POST_HOC, 1, None, False)
    assert (config.policy.retention, config.policy.keep_frames, config.policy.seed) == (RetentionPolicy.ALL, False, 0)
    assert config.resources.queue_depth.cap(PipelineStage.SIMULATE) == 32 and config.resources.required_labels == {}
    assert config.resources.worker_nodes == ()  # every worker node
    assert DEFAULT_VESSEL_TYPES_FILE.name == "vessel_types.yaml"


def test_the_exit_campaign_sample():
    config = load_campaign_config(EXIT_CAMPAIGN)
    assert config.name == "phase 4 exit campaign"
    (entry,) = config.scope
    assert (entry.patterns, entry.quota, entry.failure_budget) == (("2vessel_*_scenarios", "3vessel_*_scenarios"), 15, 15)
    (run,) = config.execution.runs
    assert (run.name, run.stack.mode, run.monitor, run.repeats) == ("usv_navigation", KinematicMode.USV_NAVIGATION, MonitorImplementation.POST_HOC, 1)
    assert config.policy.seed == 20261025


def test_the_queue_depth_caps_cover_every_job_stage():
    caps = QueueDepthCaps(simulate=4)
    # generate_edge_cases (a campaign generates edge cases once), generate_scene, monitor_scene, generate_trajectories, monitor_trajectories, simulate, monitor, calibrate; the monitors share one cap
    assert [caps.cap(stage) for stage in PipelineStage if stage != PipelineStage.VERDICT] == [1, 16, 32, 16, 32, 4, 32, 8]
    with pytest.raises(ValueError):
        caps.cap(PipelineStage.VERDICT)


def test_the_straight_generator_and_search_parameters():
    straight = campaign_config_from_dict(_with(trajectories={"generator": "straight", "timespan_s": 600}))
    assert (straight.trajectories.generator, straight.trajectories.timespan_s) == (TrajectoryGeneratorImplementation.STRAIGHT, 600.0)
    tuned = campaign_config_from_dict(_with(trajectories={"params": {"maxIterations": 5000, "directionThreshold": 0.5, "includeMonitorResults": False}}))
    assert tuned.trajectories.params == {"maxIterations": 5000, "directionThreshold": 0.5, "includeMonitorResults": False}


def test_a_stored_config_with_the_retired_search_keys_loads_without_them():
    retired = {"goalSampleRate": 50, "bestLeafSampleRate": 90, "maxLeafs": 500}
    config = campaign_config_from_dict(_with(trajectories={"params": {"maxIterations": 5000, **retired}}))
    assert config.trajectories.params == {"maxIterations": 5000}
    assert "goalSampleRate" not in config.to_json()["trajectories"]["params"]
    straight = campaign_config_from_dict(_with(trajectories={"generator": "straight", "timespan_s": 60, "params": retired}))
    assert straight.trajectories.params == {}


def test_live_monitor_with_early_stop_and_usv_navigation_parameters():
    usv_navigation = {"goal": [100.0, 0.0], "speed": 5.0, "safety_radius": 120.0, "control_horizon": 60.0}
    config = campaign_config_from_dict(
        _with(execution={"runs": [{"stack": {"mode": "usv_navigation", "usv_navigation": usv_navigation}, "monitor": "live", "early_stop": True, "seed": 9, "repeats": 3}]})
    )
    (run,) = config.execution.runs
    assert (run.monitor, run.early_stop, run.repeats, run.stack.usv_navigation.safety_radius) == (MonitorImplementation.LIVE, True, 3, 120.0)


def test_an_absent_usv_navigation_horizon_leaves_the_stored_config_unchanged():
    usv_navigation = {"goal": [100.0, 0.0], "speed": 5.0, "safety_radius": 120.0, "control_horizon": 60.0}

    def config_with(parameters):
        return campaign_config_from_dict(_with(execution={"runs": [{"stack": {"mode": "usv_navigation", "usv_navigation": parameters}, "monitor": "post_hoc"}]}))

    def stored_parameters(config):
        return config.to_json()["execution"]["runs"][0]["stack"]["usv_navigation"]

    assert "horizon" not in stored_parameters(config_with(usv_navigation)), "a config written before the horizon existed keeps its JSON and its hash"
    assert stored_parameters(config_with({**usv_navigation, "horizon": 5000.0}))["horizon"] == 5000.0
    assert config_with(usv_navigation).config_hash() != config_with({**usv_navigation, "horizon": 5000.0}).config_hash()


# Rejections


@pytest.mark.parametrize(
    "data, reason",
    [
        (dict(MINIMAL, colour="blue"), "colour: Extra inputs are not permitted"),
        (_with(scope=[{"classes": ["a/b"], "quota": 1, "weight": 2}]), "scope.0.weight: Extra inputs are not permitted"),
        (_with(scope=[]), "a format 1 config needs at least one scope entry"),
        (_with(scope=[{"quota": 1}]), "a scope entry needs fecs (classes before format 3) or patterns"),
        (_with(scope=[{"classes": ["a/b"], "quota": 0}]), "scope.0.quota: Input should be greater than or equal to 1"),
        (_with(scope=[{"classes": ["a/b"], "quota": 1, "failure_budget": -1}]), "scope.0.failure_budget: Value error, a failure budget is a number of cases from 0 up or 'unlimited', not -1"),
        (_with(scope=[{"classes": ["a/b"], "quota": 1, "failure_budget": "forever"}]), "a failure budget is a number of cases from 0 up or 'unlimited', not 'forever'"),
        (_with(scope=[{"classes": ["a/b"], "quota": 1, "failure_budget": 2.5}]), "scope.0.failure_budget: Value error"),
        ({"scope": MINIMAL["scope"]}, "name: Field required"),
        (_with(format=5), "format: Input should be 1, 2, 3 or 4"),
        (_with(trajectories={"generator": "straight"}), "the straight generator needs timespan_s"),
        (_with(trajectories={"generator": "straight", "timespan_s": 60, "params": {"maxIterations": 5}}), "the straight generator takes no search parameters"),
        (_with(trajectories={"timespan_s": 60}), "timespan_s applies to the straight generator only"),
        (_with(trajectories={"params": {"maxIteration": 5}}), "unknown search parameters ['maxIteration']"),
        (_with(trajectories={"params": {"timespan": 60}}), "unknown search parameters ['timespan']"),
        (_with(trajectories={"generator": "astar"}), "trajectories.generator: Input should be 'monitor_driven_rrt' or 'straight'"),
        (_with(execution={"runs": []}), "execution.runs: Tuple should have at least 1 item"),
        (_with(execution={"runs": [{"early_stop": True}]}), "early_stop needs the live monitor"),
        (_with(execution={"runs": [{"monitor": "eventually"}]}), "execution.runs.0.monitor"),
        (_with(execution={"runs": [{"stack": {"simulation_layer": "mars"}}]}), "execution.runs.0.stack: Value error, unknown simulation_layer 'mars'"),
        (
            _with(execution={"runs": [{"stack": {"usv_navigation": {"goal": [1, 2], "speed": 1, "safety_radius": 1, "control_horizon": 1}}}]}),
            "usv_navigation parameters apply only to mode usv_navigation",
        ),
        (_with(execution={"runs": [{"stack": {"mode": "usv_navigation", "usv_navigation": {"goal": [1, 2]}}}]}), "execution.runs.0.stack.usv_navigation.speed: Field required"),
        (_with(execution={"runs": [{"seed": 2**31}]}), "execution.runs.0.seed: Input should be less than or equal to 2147483647"),
        (_with(policy={"seed": -1}), "policy.seed"),
        (_with(policy={"retention": "some"}), "policy.retention: Input should be 'all', 'failures' or 'verdicts_only'"),
        (_with(resources={"queue_depth": {"simulate": 0}}), "resources.queue_depth.simulate"),
        (_with(resources={"worker_nodes": ["worker-node-a", "worker-node-a"]}), "resources.worker_nodes: Value error, worker node ids must be distinct"),
        (_with(resources={"worker_nodes": ["worker-node-a", " "]}), "resources.worker_nodes: Value error, a worker node id must not be empty"),
        (_with(domain={"vessel_types": "- just\n- a list\n"}), "domain.vessel_types: Value error, expected a YAML mapping"),
        (_with(domain={"colregs_constants": "a: [unclosed"}), "domain.colregs_constants: Value error, not valid YAML"),
        (_with(domain={"scene_generation_timeout_s": 0}), "domain.scene_generation_timeout_s"),
    ],
)
def test_invalid_configs_are_rejected_with_the_reason(data, reason):
    assert reason in _reasons(data)


def test_an_unlimited_failure_budget_still_loads_before_format_4():
    config = parse_campaign_config("name: lab\nscope:\n  - patterns: [2vessel_*_scenarios]\n    quota: 3\n    failure_budget: unlimited\n")
    (entry,) = config.scope
    assert entry.failure_budget == "unlimited"
    assert config.to_json()["scope"][0]["failure_budget"] == "unlimited"
    assert campaign_config_from_dict(config.to_json()) == config
    numbered = campaign_config_from_dict(_with(scope=[{"patterns": ["2vessel_*_scenarios"], "quota": 3, "failure_budget": 0}]))
    assert config.config_hash() != numbered.config_hash()
    assert numbered.scope[0].failure_budget == 0 and numbered.to_json()["scope"][0]["failure_budget"] == 0


def test_every_problem_is_reported():
    reasons = _reasons(_with(scope=[{"classes": ["a/b"], "quota": 0}], policy={"seed": -1}, colour="blue"))
    assert "scope.0.quota" in reasons and "policy.seed" in reasons and "colour" in reasons


@pytest.mark.parametrize(
    "text, reason",
    [
        ("name: a\nname: b\nscope: []\n", "found the key 'name' twice"),
        ("- a\n- b\n", "a campaign config is a mapping of its sections"),
        ("name: [unclosed\n", "not valid YAML"),
        ("name: !!python/object:os.system x\n", "not valid YAML"),
    ],
)
def test_yaml_is_loaded_safely_and_strictly(text, reason):
    assert reason in _reasons(text)


# Hash


def test_the_hash_is_the_sha256_of_canonical_json():
    config = campaign_config_from_dict(MINIMAL)
    stored = config.to_json()
    hashed = hashed_form(stored)
    assert config.config_hash() == hashlib.sha256(canonical_json(hashed).encode("utf-8")).hexdigest()
    # the hashed form is the stored JSON with one key under its first name and each run's retired steps null
    assert {key: value for key, value in hashed.items() if key not in ("resources", "execution")} == {key: value for key, value in stored.items() if key not in ("resources", "execution")}
    assert hashed["resources"].pop(HASHED_WORKER_NODES_KEY) == stored["resources"].pop("worker_nodes") and hashed["resources"] == stored["resources"]
    assert [run["stack"] for run in hashed["execution"]["runs"]] == [{**run["stack"], "steps": None} for run in stored["execution"]["runs"]]
    assert all("steps" not in run["stack"] for run in stored["execution"]["runs"])


def test_the_hash_covers_the_edge_case_generation_under_its_first_name():
    """A config stored before the rename keeps its hash: the section, the entry in steps and an item's source are hashed under the old name."""
    assert HASHED_EDGE_CASE_GENERATION == "design_space_exploration"
    data = {
        "steps": ["edge_case_generation", "scene_generation"],
        "edge_case_generation": {"scopes": ["TS = 1"]},
        "input": {"items": [{"name": "a", "source": {"step": "edge_case_generation"}}, {"name": "edge_case_generation", "source": {"file": "edge_case_generation"}}]},
        "name": "edge_case_generation",
    }
    hashed = hashed_form(data)
    assert hashed["steps"] == ["design_space_exploration", "scene_generation"]
    assert hashed["design_space_exploration"] == {"scopes": ["TS = 1"]} and "edge_case_generation" not in hashed
    assert [item["source"] for item in hashed["input"]["items"]] == [{"step": "design_space_exploration"}, {"file": "edge_case_generation"}]
    assert (hashed["name"], hashed["input"]["items"][1]["name"]) == ("edge_case_generation", "edge_case_generation"), "only the names of the step, not a value that reads like it"
    assert data["steps"] == ["edge_case_generation", "scene_generation"] and "edge_case_generation" in data, "the config itself is left as it is"


def test_the_hash_does_not_depend_on_key_order_or_source():
    from_yaml = load_campaign_config(EXIT_CAMPAIGN)
    reordered = {key: value for key, value in reversed(list(from_yaml.to_json().items()))}
    assert campaign_config_from_dict(reordered).config_hash() == from_yaml.config_hash()
    assert campaign_config_from_dict(from_yaml.to_json()) == from_yaml


def test_the_hash_does_not_depend_on_line_endings():
    lf = campaign_config_from_dict(_with(domain={"colregs_constants": "A: 1\nB: 2\n"}))
    crlf = campaign_config_from_dict(_with(domain={"colregs_constants": "A: 1\r\nB: 2\r\n"}))
    assert crlf.domain.colregs_constants == "A: 1\nB: 2\n"
    assert crlf.config_hash() == lf.config_hash()


def test_the_hash_follows_every_value():
    base = campaign_config_from_dict(MINIMAL)
    changed = [
        _with(scope=[{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 3}]),
        _with(policy={"seed": 1}),
        _with(domain={"enforce_low_tcpa": True}),
        _with(execution={"runs": [{"monitor": "empty"}]}),
        _with(description="another"),
    ]
    hashes = {campaign_config_from_dict(data).config_hash() for data in changed}
    assert len(hashes) == len(changed) and base.config_hash() not in hashes


def test_the_hash_is_the_same_in_another_process():
    """No set or dict order of one interpreter leaks into the hash."""
    script = "from scenegems_tool.assurance.campaign import load_campaign_config; import sys; print(load_campaign_config(sys.argv[1]).config_hash())"
    environment = dict(os.environ, PYTHONHASHSEED="12345", PYTHONPATH=str(Path(__file__).resolve().parents[4]))
    other = subprocess.run([sys.executable, "-c", script, str(EXIT_CAMPAIGN)], capture_output=True, text=True, env=environment, check=True).stdout.strip()
    assert other == load_campaign_config(EXIT_CAMPAIGN).config_hash()


# Seeds


def test_case_seeds_count_up_from_the_campaign_seed():
    assert [case_seed(20261025, "3vessel_0obstacle_scenarios/fec5", index) for index in range(3)] == [20261025, 20261026, 20261027]
    assert case_seed(20261025, "2vessel_0obstacle_scenarios/fec1", 0) == 20261025  # every class starts at the campaign seed
    assert case_seed(MAX_SEED, "a/b", 2) == 1  # 31 bits, wrapping around


def test_an_item_counts_from_its_item_number():
    assert [case_seed(100, f"item/{index}", 0) for index in range(3)] == [100, 101, 102]
    assert case_seed(100, "scenario/item/5", 1) == 101  # only an item class id counts its number


def test_seeds_are_deterministic():
    config = load_campaign_config(EXIT_CAMPAIGN)
    assert config.case_seed("2vessel_0obstacle_scenarios/fec1", 3) == case_seed(20261025, "2vessel_0obstacle_scenarios/fec1", 3) == 20261028


def test_a_run_takes_the_case_seed_unless_it_fixes_one():
    assert RunConfig().seed_for(555) == 555
    assert RunConfig(seed=17).seed_for(555) == 17


def test_indexes_start_at_zero():
    with pytest.raises(ValueError):
        case_seed(0, "a/b", -1)


def test_the_model_is_immutable():
    config = campaign_config_from_dict(MINIMAL)
    with pytest.raises(Exception):
        config.name = "other"
    assert isinstance(config, CampaignConfig)


# Format 2: steps, input, step monitors

# A config that leaves its domain out takes the default presets, whose content is hashed: these are the hashes with the
# presets of 2026-12-02 (the vessel types include the three Panamax types and a min speed, and the COLREGS constants take a speed change of
# up to 0.5 m/s as undetectable). Campaigns stored before
# keep their own hashes: the control node stored them with the domain content filled in.
EXIT_CAMPAIGN_HASH = "f34efe23cf892fc1b577d0987ab69ac76d11a1707bab0fde679ed61dca17a5ea"
STORED_MINIMAL = {"name": "lab", "scope": [{"classes": ["2vessel_0obstacle_scenarios/functional_model0"], "quota": 2}]}  # with the FEC id it was stored with
MINIMAL_HASH = "dba6b16af240bf227678714a0ac78fdebb9350e870a4dfa0bf656da2ba206583"
SHA = "ab" * 32
SCENARIO_REF = {"sha256": SHA, "size_bytes": 120, "kind": "functional_scenario", "media_type": "text/plain; charset=utf-8"}
SCENE_ITEM = {"name": "case 12 scene", "ref": {"sha256": SHA, "size_bytes": 900, "kind": "scene"}, "source": {"campaign_id": "c-1", "case_id": 12, "step": "scene_generation"}}


def _format2(**sections) -> dict:
    return dict({"format": 2, "name": "partial"}, **sections)


def test_format_1_hashes_stay_what_they_were():
    """Existing campaigns keep their stored hashes: a format 1 config hashes without the format 2 fields."""
    exit_campaign = load_campaign_config(EXIT_CAMPAIGN)
    assert exit_campaign.config_hash() == EXIT_CAMPAIGN_HASH
    assert campaign_config_from_dict(STORED_MINIMAL).config_hash() == MINIMAL_HASH
    stored = exit_campaign.to_json()
    assert not {"steps", "input", "scene_generation"} & set(stored) and "monitor" not in stored["trajectories"]
    assert campaign_config_from_dict(stored).config_hash() == EXIT_CAMPAIGN_HASH


def test_a_format_1_config_is_the_full_chain():
    config = load_campaign_config(EXIT_CAMPAIGN)
    assert config.format == 1 and config.steps == DEFAULT_STEPS and config.first_step == CampaignStep.SCENE_GENERATION
    assert config.input == InputConfig() and config.scene_generation.monitor == MonitorImplementation.EMPTY and config.trajectories.monitor == MonitorImplementation.EMPTY
    assert all(config.runs_step(step) for step in DEFAULT_STEPS) and not config.runs_step(CampaignStep.EDGE_CASE_GENERATION)  # the chain it always ran


@pytest.mark.parametrize(
    "sections, reason",
    [
        ({"steps": ["scene_generation"]}, "steps need format 2"),
        ({"input": {}}, "input need format 2"),
        ({"scene_generation": {"monitor": "post_hoc"}}, "scene_generation need format 2"),
        ({"trajectories": {"monitor": "empty"}}, "trajectories.monitor need format 2"),
    ],
)
def test_format_1_takes_no_format_2_fields(sections, reason):
    assert reason in _reasons(_with(**sections))


def test_a_format_2_config_with_steps_and_monitors():
    config = campaign_config_from_dict(
        _format2(
            steps=["scene_generation", "trajectory_generation"],
            scope=MINIMAL["scope"],
            scene_generation={"monitor": "post_hoc"},
            trajectories={"generator": "straight", "timespan_s": 600, "monitor": "post_hoc"},
        )
    )
    assert config.steps == (CampaignStep.SCENE_GENERATION, CampaignStep.TRAJECTORY_GENERATION) and not config.runs_step(CampaignStep.SIMULATION)
    assert (config.scene_generation.monitor, config.trajectories.monitor) == (MonitorImplementation.POST_HOC, MonitorImplementation.POST_HOC)
    stored = config.to_json()
    assert stored["steps"] == ["scene_generation", "trajectory_generation"] and stored["trajectories"]["monitor"] == "post_hoc"
    assert campaign_config_from_dict(stored) == config and campaign_config_from_dict(stored).config_hash() == config.config_hash()


def test_format_2_defaults():
    config = campaign_config_from_dict(_format2(scope=MINIMAL["scope"]))
    assert config.steps == DEFAULT_STEPS and config.input == InputConfig() and config.scene_generation == SceneGenerationConfig()
    assert config.config_hash() != campaign_config_from_dict(MINIMAL).config_hash()  # the format and the new fields are hashed


def test_format_3_lists_a_scope_entry_s_fecs_under_fecs():
    entry = {"fecs": ["2vessel_0obstacle_scenarios/fec0"], "patterns": ["3vessel_*"], "quota": 2}
    config = campaign_config_from_dict(_format2(format=3, scope=[entry]))
    assert config.scope[0].fecs == ("2vessel_0obstacle_scenarios/fec0",)
    stored = config.to_json()
    assert stored["format"] == 3 and stored["scope"][0]["fecs"] == ["2vessel_0obstacle_scenarios/fec0"] and "classes" not in stored["scope"][0]
    assert campaign_config_from_dict(stored) == config and campaign_config_from_dict(stored).config_hash() == config.config_hash()
    yaml_text = "format: 3\nname: lab\nscope:\n  - fecs: [2vessel_0obstacle_scenarios/fec0]\n    quota: 1\n"
    assert parse_campaign_config(yaml_text).scope[0].fecs == ("2vessel_0obstacle_scenarios/fec0",)


def test_formats_1_and_2_keep_the_name_classes():
    for config_format in (1, 2):
        config = campaign_config_from_dict(dict(MINIMAL, format=config_format))
        assert config.scope[0].fecs == ("2vessel_0obstacle_scenarios/fec0",)
        stored = config.to_json()
        assert stored["scope"][0]["classes"] == ["2vessel_0obstacle_scenarios/fec0"] and "fecs" not in stored["scope"][0]
        assert campaign_config_from_dict(stored).config_hash() == config.config_hash()


@pytest.mark.parametrize(
    "data, reason",
    [
        (_format2(format=3, scope=[{"classes": ["a/b"], "quota": 1}]), "scope.0: format 3 calls them fecs, not classes"),
        (_format2(scope=[{"fecs": ["a/b"], "quota": 1}, {"fecs": ["a/c"], "quota": 1}]), "scope.0, scope.1: fecs need format 3; formats 1 and 2 call them classes"),
        (_with(scope=[{"fecs": ["a/b"], "quota": 1}]), "fecs need format 3"),
    ],
)
def test_a_scope_entry_takes_the_name_of_its_format(data, reason):
    assert reason in _reasons(data)


def test_the_step_kinds():
    assert [step.step_kind for step in DEFAULT_STEPS] == [StepKind.SCENE, StepKind.TRAJECTORIES, StepKind.SIMULATION]
    assert CHAIN == (CampaignStep.EDGE_CASE_GENERATION, *DEFAULT_STEPS)
    with pytest.raises(ValueError, match="has no verdict step"):  # its outputs are FECs, which no verdict judges
        CampaignStep.EDGE_CASE_GENERATION.step_kind


def test_input_with_scenarios_and_items():
    upload = {"name": "upload", "ref": {"sha256": SHA, "size_bytes": 5, "kind": "scene", "pointer": "/best_scene"}, "source": {"file": "head_on.json"}}
    config = campaign_config_from_dict(_format2(steps=["trajectory_generation"], input={"items": [SCENE_ITEM, upload]}))
    first, second = config.input.items
    assert (first.ref.kind, first.ref.media_type, first.ref.pointer, first.source.case_id, first.source.step) == (InputArtifactKind.SCENE, "application/json", None, 12, CampaignStep.SCENE_GENERATION)
    assert (second.source.file, second.source.campaign_id, second.ref.pointer) == ("head_on.json", None, "/best_scene")
    scenarios = campaign_config_from_dict(_format2(input={"functional_scenarios": [{"name": "my_head_on", "ref": SCENARIO_REF, "quota": 3, "failure_budget": 1}]}))
    (scenario,) = scenarios.input.functional_scenarios
    assert (scenario.name, scenario.quota, scenario.failure_budget, scenario.ref.sha256) == ("my_head_on", 3, 1, SHA)
    unlimited = campaign_config_from_dict(_format2(input={"functional_scenarios": [{"name": "my_head_on", "ref": SCENARIO_REF, "quota": 3, "failure_budget": "unlimited"}]}))
    assert unlimited.input.functional_scenarios[0].failure_budget == "unlimited"


@pytest.mark.parametrize(
    "data, reason",
    [
        (_format2(steps=[]), "a campaign runs at least one step"),
        (_format2(steps=["scene_generation", "simulation"]), "steps must be consecutive and in chain order"),
        (_format2(steps=["trajectory_generation", "scene_generation"]), "steps must be consecutive and in chain order"),
        (_format2(steps=["simulation", "simulation"]), "steps must be consecutive and in chain order"),
        (_format2(steps=["planning"]), "steps.0: Input should be 'edge_case_generation', 'scene_generation', 'trajectory_generation' or 'simulation'"),
        (_format2(scene_generation={"monitor": "live"}), "monitored post_hoc or not at all"),
        (_format2(trajectories={"monitor": "live"}), "monitored post_hoc or not at all"),
        (_format2(input={"functional_scenarios": [{"name": "a/b", "ref": SCENARIO_REF, "quota": 1}]}), "input.functional_scenarios.0.name: String should match pattern"),
        (_format2(input={"functional_scenarios": [{"name": "a", "ref": dict(SCENARIO_REF, kind="scene"), "quota": 1}]}), "has kind functional_scenario, not scene"),
        (
            _format2(input={"functional_scenarios": [{"name": "a", "ref": SCENARIO_REF, "quota": 1}, {"name": "a", "ref": SCENARIO_REF, "quota": 2}]}),
            "functional scenario names must be distinct: ['a']",
        ),
        (_format2(input={"functional_scenarios": [{"name": "a", "ref": SCENARIO_REF, "quota": 0}]}), "input.functional_scenarios.0.quota"),
        (_format2(input={"functional_scenarios": [{"name": "a", "ref": SCENARIO_REF, "quota": 1, "failure_budget": "none"}]}), "input.functional_scenarios.0.failure_budget: Value error"),
        (_format2(input={"items": [dict(SCENE_ITEM, ref={"sha256": "AB" * 32, "size_bytes": 1, "kind": "scene"})]}), "input.items.0.ref.sha256: String should match pattern"),
        (_format2(input={"items": [dict(SCENE_ITEM, ref={"sha256": SHA, "kind": "scene"})]}), "input.items.0.ref.size_bytes: Field required"),
        (_format2(input={"items": [dict(SCENE_ITEM, ref={"sha256": SHA, "size_bytes": 1, "kind": "frames"})]}), "input.items.0.ref.kind"),
        (_format2(input={"items": [dict(SCENE_ITEM, ref={"sha256": SHA, "size_bytes": 1, "kind": "scene", "pointer": "best_scene"})]}), "a JSON pointer starts with '/'"),
        (
            _format2(input={"items": [dict(SCENE_ITEM, source={"campaign_id": "c-1", "step": "scene_generation"})]}),
            "an item's source is {campaign_id, task_id, step} ({campaign_id, case_id, step} before format 4) or {file}",
        ),
        (_format2(input={"items": [dict(SCENE_ITEM, source={"file": "a.json", "case_id": 3})]}), "an item comes from a file or from a campaign's output, not both"),
        (_format2(input={"items": [dict(SCENE_ITEM, source={})]}), "an item's source is {campaign_id, task_id, step} ({campaign_id, case_id, step} before format 4) or {file}"),
        (_format2(input={"items": [dict(SCENE_ITEM, colour="blue")]}), "input.items.0.colour: Extra inputs are not permitted"),
    ],
)
def test_invalid_format_2_configs_are_rejected_with_the_reason(data, reason):
    assert reason in _reasons(data)


CLUSTER_DOMAIN = {"colregs_constants": "SAFE_DISTANCE: 400\n", "vessel_types": "Ferry:\n  max_speed: 12\n", "obstacle_types": "Buoy:\n  radius: 2\n"}


def test_domain_defaults_fill_only_the_contents_a_config_leaves_out():
    config = parse_campaign_config("format: 2\nname: lab\ndomain:\n  vessel_types: 'Tug: {max_speed: 6}'\n  scene_generation_timeout_s: 90\n", CLUSTER_DOMAIN)
    assert config.domain.colregs_constants == CLUSTER_DOMAIN["colregs_constants"]
    assert config.domain.obstacle_types == CLUSTER_DOMAIN["obstacle_types"]
    assert config.domain.vessel_types == "Tug: {max_speed: 6}"  # the config's own content wins
    assert config.domain.scene_generation_timeout_s == 90
    assert parse_campaign_config("format: 2\nname: lab\n", CLUSTER_DOMAIN).domain.vessel_types == CLUSTER_DOMAIN["vessel_types"]


def test_without_domain_defaults_the_default_presets_apply():
    assert parse_campaign_config("format: 2\nname: lab\n").domain.colregs_constants == DEFAULT_COLREGS_CONSTANTS_FILE.read_text(encoding="utf-8").replace("\r\n", "\n")
    assert with_domain_defaults({"name": "lab"}, None) == {"name": "lab"}


def test_a_domain_section_that_is_no_mapping_is_left_for_validation_to_report():
    assert with_domain_defaults({"domain": "colregs"}, CLUSTER_DOMAIN) == {"domain": "colregs"}
    with pytest.raises(CampaignConfigError):
        parse_campaign_config("format: 2\nname: lab\ndomain: colregs\n", CLUSTER_DOMAIN)


def test_the_hash_covers_the_selected_worker_nodes_under_the_name_stored_hashes_were_taken_with():
    chosen = campaign_config_from_dict(dict(STORED_MINIMAL, resources={"worker_nodes": ["lab-1"]}))
    stored = chosen.to_json()
    assert stored["resources"]["worker_nodes"] == ["lab-1"] and "nodes" not in stored["resources"]
    renamed = dict(stored, resources={("nodes" if key == "worker_nodes" else key): value for key, value in stored["resources"].items()})
    renamed["execution"] = {**stored["execution"], "runs": [{**run, "stack": {**run["stack"], "steps": None}} for run in stored["execution"]["runs"]]}
    assert chosen.config_hash() == canonical_json_sha256(renamed) != campaign_config_from_dict(STORED_MINIMAL).config_hash()


# The retired run length: every run simulates to the last scene of its trajectories

RETIRED_STEPS_STACKS = [
    {"simulation_layer": "kinematic", "mode": "replay"},
    {"simulation_layer": "ardupilot_sim", "mode": "replay"},
    {"simulation_layer": "gazebo", "control_layer": "custom", "mode": "replay"},
]


@pytest.mark.parametrize("stack", RETIRED_STEPS_STACKS, ids=["kinematic", "ardupilot", "custom"])
def test_a_stored_stack_with_a_null_steps_loads_without_it(stack):
    config = campaign_config_from_dict(_with(execution={"runs": [{"stack": {**stack, "steps": None}}]}))
    assert "steps" not in type(config.execution.runs[0].stack).model_fields
    assert "steps" not in config.to_json()["execution"]["runs"][0]["stack"]


@pytest.mark.parametrize("stack", RETIRED_STEPS_STACKS, ids=["kinematic", "ardupilot", "custom"])
def test_a_stack_that_asks_for_a_run_length_is_refused(stack):
    reasons = _reasons(_with(execution={"runs": [{"stack": {**stack, "steps": 30}}]}))
    assert "steps is no longer a stack parameter: every run simulates to the last scene of its trajectories" in reasons


def test_the_hashes_cover_the_retired_steps_of_every_stack_but_an_attended_one():
    assert stack_with_retired_entry({"simulation_layer": "kinematic", "mode": "replay"}) == {"simulation_layer": "kinematic", "mode": "replay", "steps": None}
    attended = {"attended": True, "vessels": {}}
    assert stack_with_retired_entry(attended) == attended and "steps" not in stack_with_retired_entry(attended)


# Format 4: each step's tries and timeouts

# The format 4 counterpart of STORED_MINIMAL (its quota is the first step's replicas), with the default presets of 2026-12-02 (see EXIT_CAMPAIGN_HASH)
FORMAT_4_MINIMAL = {"format": 4, "name": "lab", "scope": [{"fecs": ["2vessel_0obstacle_scenarios/fec0"]}], "scene_generation": {"replicas": 2}}
FORMAT_4_HASH = "460ad0f289d1b0f2dde274f7824dd9705d4378c14030da1c635064ccf4fb8e9e"
STEP_FIELDS = {
    "scene_generation": {"replicas": 2, "timeout_s": 90, "failure_budget": 3, "monitor_timeout_s": 120.0},
    "trajectories": {"replicas": 3, "failure_budget": 4, "monitor_timeout_s": 130.0},
    "execution": {"timeout_s": 900.0, "failure_budget": 5, "monitor_timeout_s": 140.0, "calibration_timeout_s": 150.0, "replicas": 4},
}
# A format 3 config with items, one an earlier campaign's output by its case, as the code before replicas hashed it
FORMAT_3_ITEMS = {
    "format": 3,
    "name": "lab",
    "steps": ["trajectory_generation", "simulation"],
    "input": {"items": [SCENE_ITEM, {"name": "upload", "ref": {"sha256": SHA, "size_bytes": 5, "kind": "scene", "pointer": "/best_scene"}, "source": {"file": "head_on.json"}}]},
}
FORMAT_3_ITEMS_HASH = "28acd0040464c4057d432cb0f04382b209dfe3ad8a02ae597cde48161be7c12d"
# A format 3 edge case config, as the code before several scopes hashed it
FORMAT_3_EDGE_CASES = {"format": 3, "name": "lab", "steps": ["edge_case_generation", "scene_generation"], "edge_case_generation": {"scope": "TS = 2, StaticObstacle = 0"}}
FORMAT_3_EDGE_CASES_HASH = "d9476329ea9af994c53a8651cc5c9e25e0f938195cb5aa5de44e08c457ca105f"


def _format4(**sections) -> dict:
    return dict(FORMAT_4_MINIMAL, **sections)


def test_format_4_gives_each_step_the_default_tries_and_timeouts():
    config = campaign_config_from_dict(FORMAT_4_MINIMAL)
    assert config.has_step_tries and LATEST_FORMAT == 4
    assert [config.failure_budget_of(step) for step in CHAIN] == [DEFAULT_FAILURE_BUDGET] * 4
    assert config.max_attempts == 1  # each try is a job of its own
    assert config.scene_timeout_s == 60 and config.run_timeout_s is None  # each stack's own default
    assert [config.monitor_timeout_of(step) for step in DEFAULT_STEPS] == [DEFAULT_MONITOR_TIMEOUT_S] * 3 == [600.0] * 3
    assert config.calibration_timeout_s == DEFAULT_CALIBRATION_TIMEOUT_S == 600.0
    assert config.trajectories.timeout_s == 1800.0
    assert (DEFAULT_FAILURE_BUDGET, MAX_FAILURE_BUDGET) == (2, 20)
    assert [config.replicas_of(step) for step in CHAIN] == [1, 2, 1, 1] and config.first_step_replicas == 2  # the quota of STORED_MINIMAL
    with pytest.raises(ValueError, match="no monitor"):
        config.monitor_timeout_of(CampaignStep.EDGE_CASE_GENERATION)


def test_format_4_takes_each_steps_own_tries_and_timeouts():
    config = campaign_config_from_dict(_format4(**STEP_FIELDS))
    assert [config.failure_budget_of(step) for step in DEFAULT_STEPS] == [3, 4, 5]
    assert (config.scene_timeout_s, config.run_timeout_s, config.calibration_timeout_s) == (90, 900.0, 150.0)
    assert [config.monitor_timeout_of(step) for step in DEFAULT_STEPS] == [120.0, 130.0, 140.0]


def test_format_4_writes_the_step_fields_and_leaves_out_what_they_replace():
    config = campaign_config_from_dict(_format4(**STEP_FIELDS, input={"functional_scenarios": [{"name": "mine", "ref": SCENARIO_REF}]}))
    stored = config.to_json()
    assert stored["format"] == 4 and stored["scope"] == [{"fecs": ["2vessel_0obstacle_scenarios/fec0"], "patterns": []}]
    assert set(stored["input"]["functional_scenarios"][0]) == {"name", "ref"} and "scene_generation_timeout_s" not in stored["domain"]
    assert stored["scene_generation"] == {"monitor": "empty", **STEP_FIELDS["scene_generation"]}
    assert {key: stored["trajectories"][key] for key in STEP_FIELDS["trajectories"]} == STEP_FIELDS["trajectories"]
    assert {key: value for key, value in stored["execution"].items() if key != "runs"} == STEP_FIELDS["execution"]
    assert stored["policy"]["stop"] == {"max_tasks": None, "max_failed_verdicts": None, "max_duration_s": None}
    assert campaign_config_from_dict(stored) == config and campaign_config_from_dict(stored).config_hash() == config.config_hash()


def test_the_format_4_hash_is_pinned():
    """A format 4 config's stored hash stays valid only while its JSON stays the same: changing a default changes this pin."""
    config = campaign_config_from_dict(FORMAT_4_MINIMAL)
    assert config.config_hash() == FORMAT_4_HASH
    assert campaign_config_from_dict(config.to_json()).config_hash() == FORMAT_4_HASH
    older = {"format": 3, "name": "lab", "scope": [{"fecs": ["2vessel_0obstacle_scenarios/fec0"], "quota": 2}]}
    assert campaign_config_from_dict(older).config_hash() != FORMAT_4_HASH


def test_the_hashes_of_format_3_items_and_edge_case_generations_are_pinned():
    """The task_id of an item's source and the edge case generation's scopes, replicas and optional quota leave format 3's JSON as it was."""
    items = campaign_config_from_dict(FORMAT_3_ITEMS)
    assert items.config_hash() == FORMAT_3_ITEMS_HASH and campaign_config_from_dict(items.to_json()).config_hash() == FORMAT_3_ITEMS_HASH
    assert items.to_json()["input"]["items"][0]["source"] == {"campaign_id": "c-1", "case_id": 12, "step": "scene_generation", "file": None}
    edge_case_campaign = campaign_config_from_dict(FORMAT_3_EDGE_CASES)
    assert edge_case_campaign.config_hash() == FORMAT_3_EDGE_CASES_HASH and campaign_config_from_dict(edge_case_campaign.to_json()).config_hash() == FORMAT_3_EDGE_CASES_HASH
    assert edge_case_campaign.edge_case_generation.quota == 1 and set(edge_case_campaign.to_json()["edge_case_generation"]) == {
        "specification",
        "scope",
        "max_fecs",
        "timeout_s",
        "quota",
        "failure_budget",
    }


EDGE_CASE_GENERATION = {"scopes": ["TS = 2, StaticObstacle = 0", "TS = 1..2, StaticObstacle = 1"]}
ITEM_BY_TASK = dict(SCENE_ITEM, source={"campaign_id": "c-1", "task_id": 40, "step": "scene_generation"})


@pytest.mark.parametrize(
    "data, reason",
    [
        (_format4(scope=[{"fecs": ["a/b"], "failure_budget": 2}]), "scope.0.failure_budget: format 4 gives each step its own failure budget"),
        (_format4(scope=[{"fecs": ["a/b"]}, {"fecs": ["a/c"], "failure_budget": "unlimited"}]), "scope.1.failure_budget: format 4 gives each step"),
        (
            _format4(input={"functional_scenarios": [{"name": "mine", "ref": SCENARIO_REF, "failure_budget": 0}]}),
            "input.functional_scenarios.0.failure_budget: format 4 gives each step its own failure budget",
        ),
        (_format4(domain={"scene_generation_timeout_s": 90}), "domain.scene_generation_timeout_s: format 4 names it scene_generation.timeout_s"),
        (_format4(scope=[{"classes": ["a/b"]}]), "scope.0: format 4 calls them fecs, not classes"),
        (
            _format4(scope=[{"fecs": ["a/b"]}, {"fecs": ["a/c"], "quota": 2}], input={"functional_scenarios": [{"name": "mine", "ref": SCENARIO_REF, "quota": 1}]}),
            "scope.1.quota, input.functional_scenarios.0.quota: format 4 has no quota; the replicas of the first step's section set how many tasks each FEC starts",
        ),
        (
            _format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scope": "TS = 2", "quota": 2}),
            "edge_case_generation.quota: format 4 has no quota",
        ),
        (
            _format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scope": "TS = 2"}),
            "edge_case_generation.scope: format 4 lists the edge case generation's scopes under edge_case_generation.scopes",
        ),
        (_format4(steps=["edge_case_generation"], scope=[], edge_case_generation={}), "edge_case_generation.scopes: format 4 takes at least one scope"),
        (_format4(policy={"stop": {"max_cases": 3}}), "policy.stop.max_cases: format 4 names it policy.stop.max_tasks"),
        (_format4(steps=["trajectory_generation"], scope=[], input={"items": [SCENE_ITEM]}), "input.items.0.source.case_id: format 4 names an earlier campaign's output by its task_id"),
    ],
)
def test_format_4_refuses_the_fields_the_step_fields_replace(data, reason):
    assert reason in _reasons(data)


def test_format_4_counts_replicas_per_step_and_tasks_of_the_first_step():
    config = campaign_config_from_dict(_format4(**STEP_FIELDS, policy={"stop": {"max_tasks": 12}}))
    assert [config.replicas_of(step) for step in CHAIN] == [DEFAULT_REPLICAS, 2, 3, 4]  # the edge case generation it does not run has the default
    assert config.first_step_replicas == 2 and config.max_tasks == 12 and config.edge_case_generation_scopes == ()
    trajectories_first = campaign_config_from_dict(_format4(steps=["trajectory_generation", "simulation"], scope=[], trajectories={"replicas": 5}, input={"items": [ITEM_BY_TASK]}))
    assert trajectories_first.first_step_replicas == 5 and trajectories_first.input.items[0].source.task_id == 40
    assert trajectories_first.to_json()["input"]["items"][0]["source"] == {"campaign_id": "c-1", "task_id": 40, "step": "scene_generation", "file": None}
    assert campaign_config_from_dict(FORMAT_4_MINIMAL).max_tasks is None


def test_format_4_generates_several_scopes_each_with_its_replicas():
    config = campaign_config_from_dict(_format4(steps=["edge_case_generation", "scene_generation"], scope=[], edge_case_generation=dict(EDGE_CASE_GENERATION, replicas=3)))
    section = config.edge_case_generation
    assert config.edge_case_generation_scopes == section.scopes_in_order == ("TS = 2, StaticObstacle = 0", "TS = 1..2, StaticObstacle = 1")
    assert (section.scope, section.quota, config.first_step_replicas, config.replicas_of(CampaignStep.SCENE_GENERATION)) == (None, None, 3, 2)
    stored = config.to_json()["edge_case_generation"]
    assert stored["scopes"] == list(config.edge_case_generation_scopes) and stored["replicas"] == 3 and not {"scope", "quota"} & set(stored)
    assert campaign_config_from_dict(config.to_json()) == config
    padded = campaign_config_from_dict(_format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scopes": ["  TS = 2  "]}))
    assert padded.edge_case_generation_scopes == ("TS = 2",)


@pytest.mark.parametrize(
    "scopes, reason",
    [
        (["TS = 2", "TS=2"], "scope 1 is scope 0 again: the scopes of an edge case generation must differ"),
        (["TS = 2, StaticObstacle = 0", "TS = 1", "StaticObstacle = 0, TS = 2"], "scope 2 is scope 0 again"),
        (["TS = 2", "TS = two"], "scope 1: 'TS = two' is not a scope entry"),
        (
            [f"TS = {count}" for count in range(MAX_EDGE_CASE_GENERATION_SCOPES + 1)],
            f"an edge case generation has at most {MAX_EDGE_CASE_GENERATION_SCOPES} scopes, not {MAX_EDGE_CASE_GENERATION_SCOPES + 1}",
        ),
    ],
)
def test_the_scopes_of_an_edge_case_generation_are_valid_and_distinct(scopes, reason):
    assert reason in _reasons(_format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scopes": scopes}))


def test_an_edge_case_generation_takes_up_to_the_most_scopes():
    scopes = [f"TS = {count}" for count in range(MAX_EDGE_CASE_GENERATION_SCOPES)]
    config = campaign_config_from_dict(_format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scopes": scopes}))
    assert len(config.edge_case_generation_scopes) == MAX_EDGE_CASE_GENERATION_SCOPES == 20


@pytest.mark.parametrize("value", [0, MAX_REPLICAS + 1, -1, 2.5, True, "many", None])
@pytest.mark.parametrize("section", ["scene_generation", "trajectories", "execution"])
def test_a_steps_replicas_are_a_number_of_tasks_up_to_the_cap(section, value):
    reason = f"{section}.replicas: Value error, a step's replicas are a number of tasks from 1 to 100, not {value!r}"
    assert reason in _reasons(_format4(**{section: {"replicas": value}}))


def test_a_steps_replicas_take_one_and_the_cap():
    config = campaign_config_from_dict(_format4(scene_generation={"replicas": 1}, trajectories={"replicas": MAX_REPLICAS}))
    assert (config.replicas_of(CampaignStep.SCENE_GENERATION), config.replicas_of(CampaignStep.TRAJECTORY_GENERATION)) == (1, 100)
    assert (MAX_REPLICAS, DEFAULT_REPLICAS) == (100, 1)
    edge_case_campaign = _format4(steps=["edge_case_generation"], scope=[], edge_case_generation={"scopes": ["TS = 1"], "replicas": 0})
    assert "edge_case_generation.replicas: Value error, a step's replicas are a number of tasks from 1 to 100, not 0" in _reasons(edge_case_campaign)


def test_an_item_source_names_its_output_once():
    both = _format4(steps=["trajectory_generation"], scope=[], input={"items": [dict(SCENE_ITEM, source={"campaign_id": "c-1", "case_id": 1, "task_id": 2, "step": "scene_generation"})]})
    assert "an item's output is named by its task_id (format 4) or by its case_id (before format 4), not both" in _reasons(both)
    file_and_task = _format4(steps=["trajectory_generation"], scope=[], input={"items": [dict(SCENE_ITEM, source={"file": "a.json", "task_id": 2})]})
    assert "an item comes from a file or from a campaign's output, not both" in _reasons(file_and_task)


@pytest.mark.parametrize(
    "section, value",
    [("scene_generation", -1), ("trajectories", MAX_FAILURE_BUDGET + 1), ("execution", "unlimited"), ("execution", 2.5), ("scene_generation", True)],
)
def test_a_steps_failure_budget_is_a_number_of_new_tries_up_to_the_cap(section, value):
    reason = f"{section}.failure_budget: Value error, a step's failure budget is a number of new tries from 0 to 20, not {value!r}"
    assert reason in _reasons(_format4(**{section: {"failure_budget": value}}))


def test_a_steps_failure_budget_takes_the_cap_and_none():
    config = campaign_config_from_dict(_format4(scene_generation={"failure_budget": MAX_FAILURE_BUDGET}, execution={"failure_budget": 0}))
    assert (config.failure_budget_of(CampaignStep.SCENE_GENERATION), config.failure_budget_of(CampaignStep.SIMULATION)) == (20, 0)


@pytest.mark.parametrize(
    "data, reason",
    [
        (_with(format=3, scope=[{"fecs": ["a/b"], "quota": 1}], scene_generation={"timeout_s": 90}), "scene_generation.timeout_s need format 4"),
        (
            _with(format=3, scope=[{"fecs": ["a/b"], "quota": 1}], trajectories={"failure_budget": 1, "monitor_timeout_s": 60}),
            "trajectories.failure_budget, trajectories.monitor_timeout_s need format 4",
        ),
        (_format2(execution={"calibration_timeout_s": 60}), "execution.calibration_timeout_s need format 4"),
        (_with(execution={"timeout_s": 60}), "execution.timeout_s need format 4"),
        (_with(scene_generation={"failure_budget": 1}), "scene_generation need format 2"),
        (
            _format2(format=3, scope=[{"fecs": ["a/b"], "quota": 1}], scene_generation={"replicas": 2}, trajectories={"replicas": 2}, execution={"replicas": 2}),
            "scene_generation.replicas, trajectories.replicas, execution.replicas need format 4",
        ),
        (_with(execution={"replicas": 1}), "execution.replicas need format 4"),
        (_with(policy={"stop": {"max_tasks": 3}}), "policy.stop.max_tasks need format 4"),
        (
            _format2(format=3, steps=["edge_case_generation"], edge_case_generation={"scope": "TS = 1", "scopes": ["TS = 2"], "replicas": 2}),
            "edge_case_generation.scopes, edge_case_generation.replicas need format 4",
        ),
        (_format2(format=3, steps=["edge_case_generation"], edge_case_generation={"scopes": ["TS = 2"]}), "edge_case_generation.scope: required before format 4"),
        (_format2(steps=["trajectory_generation"], input={"items": [ITEM_BY_TASK]}), "input.items.0.source.task_id need format 4"),
        (
            _format2(format=3, scope=[{"fecs": ["a/b"]}], input={"functional_scenarios": [{"name": "mine", "ref": SCENARIO_REF}]}),
            "scope.0.quota, input.functional_scenarios.0.quota: a quota is required before format 4",
        ),
        ({"name": "lab", "scope": [{"classes": ["a/b"]}]}, "scope.0.quota: a quota is required before format 4"),
    ],
)
def test_formats_1_to_3_refuse_the_step_fields(data, reason):
    assert reason in _reasons(data)


@pytest.mark.parametrize("config_format", [1, 2, 3])
def test_formats_1_to_3_keep_their_json_their_class_budgets_and_the_job_retries(config_format):
    scope = [{("fecs" if config_format == 3 else "classes"): ["2vessel_0obstacle_scenarios/fec0"], "quota": 2, "failure_budget": 4}]
    config = campaign_config_from_dict({"format": config_format, "name": "lab", "scope": scope, "domain": {"scene_generation_timeout_s": 90}, "policy": {"stop": {"max_cases": 6}}})
    stored = config.to_json()
    assert stored["scope"][0]["failure_budget"] == 4 and stored["scope"][0]["quota"] == 2 and stored["domain"]["scene_generation_timeout_s"] == 90
    assert not {"timeout_s", "failure_budget", "monitor_timeout_s", "replicas"} & set(stored.get("scene_generation", {}))
    assert not {"failure_budget", "monitor_timeout_s", "replicas"} & set(stored["trajectories"])
    assert set(stored["execution"]) == {"runs"}
    assert stored["policy"]["stop"] == {"max_cases": 6, "max_failed_verdicts": None, "max_duration_s": None}
    # a stored campaign reads as a chain: each FEC's quota of first-step tasks, one task of every later step
    assert config.first_step_replicas is None and [config.replicas_of(step) for step in CHAIN] == [DEFAULT_REPLICAS] * 4
    assert config.max_tasks == 6 and config.edge_case_generation_scopes == ()
    assert not config.has_step_tries and config.max_attempts == LEGACY_MAX_ATTEMPTS == JobSubmission.model_fields["max_attempts"].default
    assert [config.failure_budget_of(step) for step in CHAIN] == [0, 0, 0, 0]
    assert (config.scene_timeout_s, config.run_timeout_s, config.calibration_timeout_s) == (90, None, 600.0)
    assert config.monitor_timeout_of(CampaignStep.SIMULATION) == 600.0  # the monitoring job's default


def test_a_try_counts_the_case_seed_up_by_the_stride():
    assert TRY_SEED_STRIDE == 2**20
    assert try_seed(42, 0) == 42 and try_seed(42, 1) == 42 + 2**20 and try_seed(42, 3) == 42 + 3 * 2**20
    assert try_seed(MAX_SEED, 1) == 2**20 - 1  # wrapped to 31 bits
    seeds = {try_seed(case_seed(7, "a/b", case), attempt) for case in range(20) for attempt in range(MAX_FAILURE_BUDGET + 1)}
    assert len(seeds) == 20 * 21  # no two tries of the first cases share a seed
    with pytest.raises(ValueError, match="try indexes start at 0"):
        try_seed(42, -1)


def test_a_replica_counts_its_parents_seed_up_by_the_stride_of_its_step():
    assert REPLICA_SEED_STRIDE == {CampaignStep.TRAJECTORY_GENERATION: 100, CampaignStep.SIMULATION: 10_000}
    assert replica_seed(42, CampaignStep.TRAJECTORY_GENERATION, 0) == 42  # replica 0 keeps its parent's seed, as a stored chain's case seed
    assert replica_seed(42, CampaignStep.TRAJECTORY_GENERATION, 3) == 342 and replica_seed(42, CampaignStep.SIMULATION, 2) == 20_042
    assert replica_seed(MAX_SEED, CampaignStep.SIMULATION, 1) == 9_999  # wrapped to 31 bits
    assert (MAX_REPLICAS - 1) * (1 + REPLICA_SEED_STRIDE[CampaignStep.TRAJECTORY_GENERATION] + REPLICA_SEED_STRIDE[CampaignStep.SIMULATION]) < TRY_SEED_STRIDE


def test_the_replicas_of_a_fec_and_their_tries_never_share_a_seed():
    """Scene replica r (case seed + r), trajectory replica j of it, run replica k of that and try t of any: every seed apart."""
    base = case_seed(7, "a/b", 0)
    seeds = {
        replica_seed(replica_seed(case_seed(7, "a/b", scene), CampaignStep.TRAJECTORY_GENERATION, trajectories), CampaignStep.SIMULATION, run)
        for scene in range(MAX_REPLICAS)
        for trajectories in range(MAX_REPLICAS)
        for run in range(0, MAX_REPLICAS, 9)
    }
    assert len(seeds) == MAX_REPLICAS * MAX_REPLICAS * 12 and max(seeds) - base < TRY_SEED_STRIDE
    assert not seeds & {try_seed(seed, 1) for seed in seeds}


@pytest.mark.parametrize(
    "step, index, reason",
    [
        (CampaignStep.SCENE_GENERATION, 1, "replicas of scene_generation are first-step replicas, whose seeds are case seeds"),
        (CampaignStep.EDGE_CASE_GENERATION, 0, "replicas of edge_case_generation are first-step replicas"),
        (CampaignStep.SIMULATION, MAX_REPLICAS, "replica indexes run from 0 to 99, got 100"),
        (CampaignStep.TRAJECTORY_GENERATION, -1, "replica indexes run from 0 to 99, got -1"),
    ],
)
def test_replica_seeds_need_a_later_step_and_an_index_in_range(step, index, reason):
    with pytest.raises(ValueError, match=reason):
        replica_seed(1, step, index)
