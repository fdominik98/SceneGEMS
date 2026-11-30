import pytest
import yaml

from scenegems_tool.assurance.campaign import CampaignConfigError, parse_campaign_config, validate_campaign_config
from scenegems_tool.assurance.campaign.campaign_config import DEFAULT_FAILURE_BUDGET, LATEST_FORMAT, CampaignStep
from scenegems_tool.assurance.campaign.campaign_presets import NO_INPUT_REASON, builtin_presets, preset_config

MINIMAL = {"format": 2, "name": "lab", "steps": ["simulation"]}


def test_the_shipped_presets_are_named_ordered_and_distinct():
    presets = builtin_presets()
    assert len(presets) >= 10
    ids = [preset.preset_id for preset in presets]
    assert ids == sorted(ids) and ids[0] == "01_smoke_test"
    names = [preset.name for preset in presets]
    assert len(set(names)) == len(names)
    assert all(preset.description and preset.config["name"] == preset.name for preset in presets)


def test_the_shipped_presets_validate_and_hold_no_input():
    """A preset that starts with the design space exploration or with scene generation is a complete campaign; a later start lacks only the input the operator picks."""
    for preset in builtin_presets():
        assert "input" not in preset.config
        config = parse_campaign_config(yaml.safe_dump(preset.config))
        if config.first_step == CampaignStep.DESIGN_SPACE_EXPLORATION:
            assert [spec.class_id for spec in validate_campaign_config(config).classes] == ["exploration"], preset.preset_id
        elif config.first_step == CampaignStep.SCENE_GENERATION:
            assert validate_campaign_config(config).classes, preset.preset_id
        else:
            with pytest.raises(CampaignConfigError) as refused:
                validate_campaign_config(config)
            assert all(reason.startswith("input.items") for reason in refused.value.reasons), preset.preset_id


def test_the_shipped_presets_cover_every_step_start_and_simulator():
    presets = builtin_presets()
    assert {preset.config["steps"][0] for preset in presets} == {"design_space_exploration", "scene_generation", "simulation"}
    assert {tuple(preset.config["steps"]) for preset in presets} >= {("scene_generation",), ("scene_generation", "trajectory_generation")}
    layers = {run["stack"]["simulation_layer"] for preset in presets for run in preset.config.get("execution", {}).get("runs", [])}
    assert layers == {"kinematic", "ardupilot_sim", "gazebo"}


STEP_SECTIONS = {"design_space_exploration": "design_space_exploration", "scene_generation": "scene_generation", "trajectory_generation": "trajectories", "simulation": "execution"}


def test_the_shipped_presets_give_each_step_they_run_its_tries_and_timeouts():
    """Format 4: a failure budget (the default) for every step a preset runs, the scene timeout in its step, no class budgets."""
    for preset in builtin_presets():
        data = preset.config
        assert data["format"] == LATEST_FORMAT, preset.preset_id
        assert all("failure_budget" not in entry for entry in data.get("scope", [])), preset.preset_id
        assert "scene_generation_timeout_s" not in data.get("domain", {}), preset.preset_id
        config = parse_campaign_config(yaml.safe_dump(data))
        for step in config.steps:
            assert data[STEP_SECTIONS[step.value]]["failure_budget"] == DEFAULT_FAILURE_BUDGET == config.failure_budget_of(step), (preset.preset_id, step)
        if config.runs_step(CampaignStep.SCENE_GENERATION):
            assert data["scene_generation"]["timeout_s"] == config.scene_timeout_s, preset.preset_id
        if config.runs_step(CampaignStep.TRAJECTORY_GENERATION):
            assert "timeout_s" in data["trajectories"], preset.preset_id
        assert config.max_attempts == 1


def test_a_preset_config_is_yaml_text_or_a_mapping():
    data, model = preset_config(yaml.safe_dump(MINIMAL))
    assert data == MINIMAL and model.name == "lab"
    assert preset_config(MINIMAL)[0] == MINIMAL


@pytest.mark.parametrize(
    "config, reason",
    [
        ({**MINIMAL, "input": {"items": []}}, NO_INPUT_REASON),
        ({**MINIMAL, "steps": ["planning"]}, "steps.0"),
        ("name: [", "not valid YAML"),
    ],
)
def test_a_preset_is_a_config_that_loads_without_input(config, reason):
    with pytest.raises(CampaignConfigError) as refused:
        preset_config(config)
    assert any(reason in item for item in refused.value.reasons)


def test_presets_are_the_yaml_files_of_the_folder_in_number_order(tmp_path):
    (tmp_path / "10_later.yaml").write_text(yaml.safe_dump({**MINIMAL, "name": "later"}), encoding="utf-8")
    (tmp_path / "2_first.yaml").write_text(yaml.safe_dump({**MINIMAL, "name": "first", "description": "the first"}), encoding="utf-8")
    (tmp_path / "readme.txt").write_text("not a preset", encoding="utf-8")
    assert [(preset.preset_id, preset.name, preset.description) for preset in builtin_presets(tmp_path)] == [("2_first", "first", "the first"), ("10_later", "later", "")]
    assert builtin_presets(tmp_path / "missing") == ()


# The quota every FEC of a preset had before replicas, now its first step's replicas
FIRST_STEP_REPLICAS = {
    "01_smoke_test": 1,
    "02_two_vessel_encounters": 5,
    "03_three_vessel_encounters": 3,
    "04_four_vessel_encounters": 1,
    "05_usv_navigation_comparison": 3,
    "06_ardupilot_sitl_replay": 2,
    "07_sitl_repeatability": 2,
    "08_gazebo_replay": 1,
    "09_scene_generation_coverage": 1,
    "10_trajectory_planning_check": 2,
    "11_simulate_saved_trajectories": 1,
    "12_usv_navigation_straight_low_tcpa": 1,
    "13_design_space_exploration": 1,
    "14_moos_ivp_comparison": 3,
}


def test_the_shipped_presets_count_their_first_steps_replicas_instead_of_quotas():
    presets = builtin_presets()
    assert {preset.preset_id for preset in presets} == set(FIRST_STEP_REPLICAS)
    for preset in presets:
        data = preset.config
        assert all("quota" not in entry for entry in data.get("scope", [])), preset.preset_id
        config = parse_campaign_config(yaml.safe_dump(data))
        assert config.first_step_replicas == FIRST_STEP_REPLICAS[preset.preset_id], preset.preset_id
        assert all(config.replicas_of(step) == 1 for step in config.steps[1:]), preset.preset_id
        if config.first_step == CampaignStep.SCENE_GENERATION:
            assert data["scene_generation"]["replicas"] == config.first_step_replicas, preset.preset_id
            assert {spec.replicas for spec in validate_campaign_config(config).classes} == {config.first_step_replicas}, preset.preset_id


def test_the_exploration_preset_lists_its_scopes():
    (preset,) = [preset for preset in builtin_presets() if preset.preset_id == "13_design_space_exploration"]
    section = preset.config["design_space_exploration"]
    assert section["scopes"] == ["TS = 2, StaticObstacle = 0"] and section["replicas"] == 1 and not {"scope", "quota"} & set(section)
