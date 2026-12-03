"""The edge case generation in a campaign config: the step, its section, what the config may name beside it, and the classes it starts with."""

import pytest

from scenegems_tool.assurance.campaign import CampaignConfigError, CampaignConfigRejected, parse_campaign_config, validate_campaign_config
from scenegems_tool.assurance.campaign.campaign_config import (
    CHAIN,
    DEFAULT_FAILURE_BUDGET,
    DEFAULT_STEPS,
    MAX_FAILURE_BUDGET,
    CampaignStep,
    QueueDepthCaps,
    campaign_config_from_dict,
)
from scenegems_tool.assurance.campaign.campaign_inputs import edge_case_generation_class_spec, generated_class_id, generated_class_spec, generated_replicas, is_generated_class
from scenegems_tool.persistence.schema import PipelineStage
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID
from scenegems_tool.subsystems.edge_case_generation.edge_cases import edge_case_generation_hash, edge_case_generations_hash

SPECIFICATION = "class A.\nclass B.\n"
SECTION = {"specification": SPECIFICATION, "scope": "A = 1, B = 0..2"}
FORMAT_4_SECTION = {"specification": SPECIFICATION, "scopes": ["A = 1, B = 0..2"]}  # SECTION as format 4 writes it
CATALOG_SCOPE = [{"fecs": ["2vessel_0obstacle_scenarios/fec0"], "quota": 1}]


def edge_case_campaign(steps=("edge_case_generation", "scene_generation"), section=SECTION, **sections):
    return {"format": 3, "name": "edge cases", "steps": list(steps), "edge_case_generation": dict(section), **sections}  # format=4 in sections overrides it


def test_the_edge_case_generation_is_the_first_step_of_the_chain_but_not_of_a_config_that_names_no_steps():
    assert CHAIN[0] == CampaignStep.EDGE_CASE_GENERATION and CHAIN[1:] == DEFAULT_STEPS
    assert campaign_config_from_dict({"name": "old", "scope": [{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 1}]}).steps == DEFAULT_STEPS
    assert campaign_config_from_dict({"format": 3, "name": "new", "scope": CATALOG_SCOPE}).steps == DEFAULT_STEPS


def test_the_section_has_defaults_and_keeps_the_text_with_lf_line_endings():
    config = campaign_config_from_dict(edge_case_campaign(section={"specification": "class A.\r\nclass B.\r\n", "scope": "  A = 1, B = 0..2 "}))
    section = config.edge_case_generation
    assert (section.specification, section.scope) == (SPECIFICATION, "A = 1, B = 0..2")
    assert (section.max_fecs, section.timeout_s, section.quota, section.failure_budget) == (1000, 600.0, 1, 0)
    every = campaign_config_from_dict(edge_case_campaign(section={**SECTION, "max_fecs": None, "failure_budget": "unlimited", "quota": 3, "timeout_s": 30})).edge_case_generation
    assert (every.max_fecs, every.failure_budget, every.quota, every.timeout_s) == (None, "unlimited", 3, 30.0)


@pytest.mark.parametrize(
    "section, reason",
    [
        ({"specification": SPECIFICATION}, "edge_case_generation.scope: required before format 4"),
        ({"specification": " \n", "scope": "A = 1"}, "the specification is empty"),
        ({"specification": SPECIFICATION, "scope": "A"}, "'A' is not a scope entry"),
        ({"specification": SPECIFICATION, "scope": "A = 2..1"}, "the upper bound 1 is below the lower bound 2"),
        ({**SECTION, "max_fecs": 0}, "edge_case_generation.max_fecs"),
        ({**SECTION, "timeout_s": 0}, "edge_case_generation.timeout_s"),
        ({**SECTION, "quota": 0}, "edge_case_generation.quota"),
        ({**SECTION, "failure_budget": -1}, "a failure budget is a number of cases from 0 up or 'unlimited'"),
        ({**SECTION, "seed": 1}, "edge_case_generation.seed: Extra inputs are not permitted"),
    ],
)
def test_a_section_that_cannot_be_generated_is_refused_with_the_reason(section, reason):
    with pytest.raises(CampaignConfigError) as refused:
        campaign_config_from_dict(edge_case_campaign(section=section))
    assert any(reason in found for found in refused.value.reasons), refused.value.reasons


def test_a_section_without_a_specification_generates_the_one_the_control_node_ships():
    from scenegems_tool.subsystems.edge_case_generation.edge_cases import default_specification

    config = campaign_config_from_dict(edge_case_campaign(section={"scope": "TS = 2"}))
    assert config.edge_case_generation.specification == default_specification()
    assert config.to_json()["edge_case_generation"]["specification"] == default_specification()  # pinned by the config hash


def test_the_edge_case_generation_preset_generates_the_default_specification():
    from scenegems_tool.assurance.campaign.campaign_presets import builtin_presets
    from scenegems_tool.subsystems.edge_case_generation.edge_cases import default_specification

    preset = next(preset for preset in builtin_presets() if preset.preset_id == "13_edge_case_generation")
    assert "specification" not in preset.config["edge_case_generation"]
    config = campaign_config_from_dict(preset.config)
    assert config.steps == CHAIN and config.edge_case_generation.specification == default_specification()
    assert config.edge_case_generation.scopes == ("TS = 2, StaticObstacle = 0",) and config.edge_case_generation_scopes == ("TS = 2, StaticObstacle = 0",)
    assert config.edge_case_generation.scope is None and config.first_step_replicas == 1  # one edge case generation, as its quota of 1 was every generated FEC's


def test_the_step_needs_its_section_and_format_2_or_later():
    with pytest.raises(CampaignConfigError, match="steps name edge_case_generation, which needs the edge_case_generation section"):
        campaign_config_from_dict({"format": 3, "name": "edge cases", "steps": ["edge_case_generation"]})
    with pytest.raises(CampaignConfigError, match="need format 2"):
        campaign_config_from_dict({"name": "old", "scope": [{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 1}], "edge_case_generation": SECTION})
    with pytest.raises(CampaignConfigError, match="steps must be consecutive and in chain order"):
        campaign_config_from_dict(edge_case_campaign(steps=("edge_case_generation", "trajectory_generation")))


def test_a_config_without_the_section_keeps_the_json_and_the_hash_it_had():
    config = campaign_config_from_dict({"format": 3, "name": "plain", "scope": CATALOG_SCOPE})
    assert "edge_case_generation" not in config.to_json()
    old = campaign_config_from_dict({"name": "old", "scope": [{"classes": ["2vessel_0obstacle_scenarios/fec0"], "quota": 1}]})
    assert "edge_case_generation" not in old.to_json() and "steps" not in old.to_json()
    # the section is unused but kept when a config that does not generate edge cases carries it
    kept = campaign_config_from_dict({"format": 3, "name": "plain", "scope": CATALOG_SCOPE, "edge_case_generation": SECTION})
    assert kept.to_json()["edge_case_generation"]["scope"] == "A = 1, B = 0..2" and kept.config_hash() != config.config_hash()


def test_an_edge_case_config_writes_its_section_and_reads_back_equal():
    config = campaign_config_from_dict(edge_case_campaign())
    stored = config.to_json()
    assert stored["steps"] == ["edge_case_generation", "scene_generation"]
    assert stored["edge_case_generation"] == {"specification": SPECIFICATION, "scope": "A = 1, B = 0..2", "max_fecs": 1000, "timeout_s": 600.0, "quota": 1, "failure_budget": 0}
    assert campaign_config_from_dict(stored) == config and campaign_config_from_dict(stored).config_hash() == config.config_hash()


def test_yaml_with_a_block_specification_loads():
    config = parse_campaign_config(
        "format: 3\nname: generate\nsteps: [edge_case_generation]\nedge_case_generation:\n  scope: TS = 2, StaticObstacle = 0\n  specification: |\n    class OS.\n    class TS.\n"
    )
    assert config.edge_case_generation.specification == "class OS.\nclass TS.\n"
    assert config.first_step == CampaignStep.EDGE_CASE_GENERATION


def test_an_edge_case_campaign_starts_with_the_edge_case_generation_class_alone():
    validated = validate_campaign_config(campaign_config_from_dict(edge_case_campaign()))
    (spec,) = validated.classes
    assert spec == edge_case_generation_class_spec(validated.config.edge_case_generation)
    assert (spec.class_id, spec.replicas, spec.vessel_count, spec.obstacle_count) == (EDGE_CASE_GENERATION_CLASS_ID, 1, 0, 0)
    assert spec.content_hash == edge_case_generation_hash(SPECIFICATION, "A = 1, B = 0..2")
    assert validated.runs == ()  # no simulation step, so no run is resolved


def test_an_edge_case_campaign_names_no_fecs_and_no_input():
    with pytest.raises(CampaignConfigRejected) as refused:
        validate_campaign_config(campaign_config_from_dict(edge_case_campaign(scope=CATALOG_SCOPE)))
    assert refused.value.reasons == ("scope: a campaign that starts with edge_case_generation takes its FECs from the edge case generation, not from the catalog",)
    scenario = {"name": "mine", "ref": {"sha256": "a" * 64, "size_bytes": 1, "kind": "functional_scenario"}, "quota": 1}
    with pytest.raises(CampaignConfigRejected) as refused:
        validate_campaign_config(campaign_config_from_dict(edge_case_campaign(input={"functional_scenarios": [scenario]})))
    assert "input: a campaign that starts with edge_case_generation takes its FECs from the edge case generation, not functional scenarios or items" in refused.value.reasons


def test_the_runs_of_an_edge_case_campaign_that_simulates_are_resolved_at_creation():
    config = edge_case_campaign(steps=("edge_case_generation", "scene_generation", "trajectory_generation", "simulation"), trajectories={"generator": "straight", "timespan_s": 10})
    assert len(validate_campaign_config(campaign_config_from_dict(config)).runs) == 1


def test_generated_classes_name_their_edge_case_generation_and_take_the_sections_quota_alone_before_format_4():
    config = campaign_config_from_dict(edge_case_campaign(section={**SECTION, "quota": 4, "failure_budget": "unlimited"}))
    assert generated_replicas(config) == 4
    spec = generated_class_spec(1, 2, 12, "b" * 64, 3, 1, generated_replicas(config))
    assert (spec.class_id, spec.content_hash, spec.vessel_count, spec.obstacle_count, spec.replicas) == ("generated/1.2/00012", "b" * 64, 3, 1, 4), "no FEC has a failure budget"
    assert generated_class_id(0, 0, 0) == "generated/0.0/00000" and generated_class_id(19, 99, 123456) == "generated/19.99/123456"
    assert (
        is_generated_class("generated/0.0/00000")
        and is_generated_class("generated/00000")
        and not is_generated_class(EDGE_CASE_GENERATION_CLASS_ID)
        and not is_generated_class("2vessel_0obstacle_scenarios/fec0")
    )


def test_from_format_4_on_the_failure_budget_is_the_edge_case_generations_own_tries():
    config = campaign_config_from_dict(edge_case_campaign(format=4, section=FORMAT_4_SECTION))
    assert config.edge_case_generation.failure_budget == DEFAULT_FAILURE_BUDGET == config.failure_budget_of(CampaignStep.EDGE_CASE_GENERATION)
    assert config.to_json()["edge_case_generation"]["failure_budget"] == DEFAULT_FAILURE_BUDGET  # filled in, so the hash pins it
    assert campaign_config_from_dict(config.to_json()) == config
    own = campaign_config_from_dict(edge_case_campaign(format=4, section={**FORMAT_4_SECTION, "failure_budget": 5}))
    assert own.failure_budget_of(CampaignStep.EDGE_CASE_GENERATION) == 5
    # before format 4 it is every generated FEC's, 0 when left out, and the edge case generation gets no tries of its own
    legacy = campaign_config_from_dict(edge_case_campaign(section={**SECTION, "failure_budget": "unlimited"}))
    assert legacy.edge_case_generation.failure_budget == "unlimited" and legacy.failure_budget_of(CampaignStep.EDGE_CASE_GENERATION) == 0
    assert campaign_config_from_dict(edge_case_campaign()).edge_case_generation.failure_budget == 0


@pytest.mark.parametrize("budget", ["unlimited", MAX_FAILURE_BUDGET + 1])
def test_a_format_4_edge_case_generation_has_a_number_of_tries_as_its_budget(budget):
    with pytest.raises(CampaignConfigError) as refused:
        campaign_config_from_dict(edge_case_campaign(format=4, section={**FORMAT_4_SECTION, "failure_budget": budget}))
    assert any(
        f"edge_case_generation.failure_budget: from format 4 on it is the edge case generation's own; a step's failure budget is a number of new tries from 0 to 20, not {budget!r}" in reason
        for reason in refused.value.reasons
    )


def test_a_format_4_edge_case_generation_is_pinned_by_every_scope_and_its_fecs_take_its_replicas():
    section = {**FORMAT_4_SECTION, "scopes": ["A = 1, B = 0..2", "A = 2"], "replicas": 3}
    validated = validate_campaign_config(campaign_config_from_dict(edge_case_campaign(format=4, section=section)))
    (spec,) = validated.classes
    assert (spec.class_id, spec.replicas) == (EDGE_CASE_GENERATION_CLASS_ID, 3), "the edge case generation starts its replicas per scope"
    assert validated.tasks_planned == {CampaignStep.EDGE_CASE_GENERATION: 6}
    assert spec.content_hash == edge_case_generations_hash(SPECIFICATION, ["A = 1, B = 0..2", "A = 2"]) != edge_case_generation_hash(SPECIFICATION, "A = 1, B = 0..2")
    generated_fecs = generated_class_spec(0, 0, 0, "c" * 64, 2, 0, generated_replicas(validated.config))
    assert generated_fecs.replicas == 1, "a generated FEC starts the replicas of the step after the edge case generation, not the edge case generation's"
    with_scenes = campaign_config_from_dict(edge_case_campaign(format=4, section=section, scene_generation={"replicas": 5}))
    assert generated_replicas(with_scenes) == 5
    # one scope pins the edge case generation as format 3 did, so a stored campaign and its format 4 copy generate the same
    single = validate_campaign_config(campaign_config_from_dict(edge_case_campaign(format=4, section=FORMAT_4_SECTION))).classes[0]
    assert single.content_hash == validate_campaign_config(campaign_config_from_dict(edge_case_campaign())).classes[0].content_hash


def test_a_format_4_edge_case_generation_writes_its_scopes_and_replicas_and_reads_back_equal():
    config = campaign_config_from_dict(edge_case_campaign(format=4, section={**FORMAT_4_SECTION, "replicas": 2}))
    stored = config.to_json()["edge_case_generation"]
    assert stored == {"specification": SPECIFICATION, "scopes": ["A = 1, B = 0..2"], "replicas": 2, "max_fecs": 1000, "timeout_s": 600.0, "failure_budget": DEFAULT_FAILURE_BUDGET}
    assert campaign_config_from_dict(config.to_json()) == config and config.replicas_of(CampaignStep.EDGE_CASE_GENERATION) == 2


def test_a_campaign_generates_once_whatever_the_queue_caps():
    caps = QueueDepthCaps(generate_scene=64)
    assert caps.cap(PipelineStage.GENERATE_EDGE_CASES) == 1 and caps.cap(PipelineStage.GENERATE_SCENE) == 64
    assert "generate_edge_cases" not in caps.model_dump()
