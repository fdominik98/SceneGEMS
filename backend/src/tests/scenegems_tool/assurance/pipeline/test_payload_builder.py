"""Payloads from the config, the case's input and earlier results, inline and with references, checked by their job type's models."""

import hashlib
import json

import pytest

from scenegems_tool.assurance.campaign import ClassCatalog, campaign_config_from_dict
from scenegems_tool.assurance.pipeline.payload_builder import (
    PayloadBuilder,
    PayloadError,
    required_fingerprints,
    scenario_content_of,
    stack_key,
    trajectories_of_trajectory_result,
    validate_payload,
)
from scenegems_tool.assurance.pipeline.stage_graph import SCENE_MONITOR_STEP, SCENE_STEP, TRAJECTORIES_MONITOR_STEP, TRAJECTORIES_STEP, Step
from scenegems_tool.cluster.fingerprints.components import SCENE_GENERATION_IMAGE, SIMULATION_IMAGE
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.persistence.schema import PipelineStage
from tests.scenegems_tool.assurance.pipeline.conftest import CLASS_A, config_dict, format2_dict
from tests.scenegems_tool.assurance.pipeline.fake_executor import EXPECTED
from tests.scenegems_tool.cluster.payloads import trajectories_data
from utils.image_names import image_repository

REFERENCE = {"sha256": "ab" * 32, "size_bytes": 2048, "kind": "trajectory_data", "media_type": "application/json", "pointer": None}


def _builder(**overrides) -> PayloadBuilder:
    return PayloadBuilder(campaign_config_from_dict(config_dict(**overrides)))


def test_the_scene_payload_carries_the_class_the_domain_and_the_case_seed():
    builder = _builder()
    content_hash = ClassCatalog.default().get(CLASS_A).content_hash
    payload = builder.scene_generation(CLASS_A, content_hash, 1234)
    assert payload["seed"] == 1234 and payload["timeout_s"] == 60 and payload["enforce_low_tcpa"] is False
    assert payload["functional_scenario_content"] == ClassCatalog.default().get(CLASS_A).read_content()
    assert payload["colregs_constraints_content"] == builder.config.domain.colregs_constants
    validate_payload(JobType.SCENE_GENERATION, payload)
    with pytest.raises(PayloadError, match="has changed in the catalog"):
        builder.scene_generation(CLASS_A, "0" * 64, 1234)


def test_the_trajectory_payload_takes_the_scene_inline_as_text_or_as_its_reference():
    builder = _builder()
    inline = builder.trajectory_generation(5, {"valid": True, "evaluation_data": {"best_scene": {"b": 1, "a": 2}}})
    assert json.loads(inline["scenario_content"]) == {"best_scene": {"b": 1, "a": 2}}
    assert inline["params"] == {"generator": "straight", "timespan": 10.0} and inline["seed"] == 5 and inline["timeout_s"] == 1800.0  # the case seed
    referenced = builder.trajectory_generation(5, {"valid": True, "evaluation_data": dict(REFERENCE, kind="scene")})
    assert referenced["scenario_content"]["sha256"] == REFERENCE["sha256"]
    for payload in (inline, referenced):
        validate_payload(JobType.TRAJECTORY_GENERATION, payload)
    with pytest.raises(PayloadError, match="no evaluation_data"):
        scenario_content_of({"valid": True})


def test_the_search_generator_sends_its_parameters():
    builder = _builder(trajectories={"generator": "monitor_driven_rrt", "params": {"maxIterations": 50}, "timeout_s": 60})
    payload = builder.trajectory_generation(5, {"evaluation_data": {}})
    assert payload["params"] == {"generator": "monitor_driven_rrt", "maxIterations": 50} and payload["timeout_s"] == 60.0
    validate_payload(JobType.TRAJECTORY_GENERATION, payload)


def test_the_simulation_takes_the_trajectories_inline_or_through_a_pointer():
    builder = _builder(runs=[{"monitor": "live", "early_stop": True, "stack": {"mode": "usv_navigation", "dt": 1.0}}])
    inline = builder.simulation(5, 0, {"trajectory_data": {"trajectories": trajectories_data()}})
    assert inline["trajectories"] == trajectories_data()
    assert (inline["mode"], inline["monitor"], inline["early_stop"], inline["dt"]) == ("usv_navigation", "live", True, 1.0)
    assert inline["seed"] == 5  # the case seed
    assert inline["colregs_constraints_content"] == builder.config.domain.colregs_constants
    referenced = builder.simulation(5, 0, {"trajectory_data": REFERENCE})
    assert referenced["trajectories"] == dict(REFERENCE, pointer="/trajectories")
    for payload in (inline, referenced):
        validate_payload(JobType.SIMULATION, payload)
    assert trajectories_of_trajectory_result({"trajectory_data": dict(REFERENCE, pointer="/result")})["pointer"] == "/result/trajectories"


def test_a_run_without_the_live_monitor_runs_none():
    payload = _builder(runs=[{"monitor": "empty"}]).simulation(5, 0, {"trajectory_data": {"trajectories": trajectories_data()}})
    assert "monitor" not in payload and "early_stop" not in payload


def test_monitoring_and_calibration_take_the_state_logs():
    builder = _builder(policy={"keep_frames": True})
    log = dict(REFERENCE, kind="trajectories")
    monitoring = builder.post_hoc_monitoring("case#0#run0", {"trajectories": log})
    assert monitoring["trajectories"] == log and monitoring["include_frames"] is True and monitoring["scenario_id"] == "case#0#run0"
    validate_payload(JobType.MONITORING_POST_HOC, monitoring)
    calibration = builder.calibration("case#0", {"mode": "replay"}, [{"trajectories": log}, {"trajectories": trajectories_data()}])
    assert calibration["trajectories"][0] == log and calibration["reference"] == "case#0"
    validate_payload(JobType.CALIBRATION_DEVIATION, calibration)


def test_a_submission_requires_the_pinned_fingerprints_of_its_images_and_the_labels():
    builder = _builder(resources={"required_labels": {"site": "lab"}, "priority": 5})
    payload = builder.scene_generation(CLASS_A, ClassCatalog.default().get(CLASS_A).content_hash, 3)
    submission = builder.submission(SCENE_STEP, payload, "key", EXPECTED)
    assert submission.requirements.fingerprints == {image_repository(SCENE_GENERATION_IMAGE): EXPECTED[SCENE_GENERATION_IMAGE]}
    assert submission.requirements.labels == {"site": "lab"} and submission.priority == 5 and submission.idempotency_key == "key"
    assert submission.allowed_worker_nodes == []  # any worker node
    assert submission.requirements.components == ["scene_generation"]
    assert required_fingerprints(["calibration"], EXPECTED) == {image_repository(SIMULATION_IMAGE): "fp-execution"}
    with pytest.raises(PayloadError, match="invalid simulation payload"):
        builder.submission(Step(PipelineStage.SIMULATE, 0, 0), {"trajectories": {"scene_list": []}}, "key", EXPECTED)


def test_a_pin_from_before_release_tags_holds_for_a_release_s_images():
    pinned = {f"{image_repository(SCENE_GENERATION_IMAGE)}:latest": "pinned-under-latest"}
    assert required_fingerprints(["scene_generation"], pinned) == {image_repository(SCENE_GENERATION_IMAGE): "pinned-under-latest"}


def test_a_submission_names_the_campaigns_selected_worker_nodes():
    builder = _builder(resources={"worker_nodes": ["lab-1", "lab-3"]})
    payload = builder.scene_generation(CLASS_A, ClassCatalog.default().get(CLASS_A).content_hash, 3)
    submission = builder.submission(SCENE_STEP, payload, "key", EXPECTED)
    assert submission.allowed_worker_nodes == ["lab-1", "lab-3"] and submission.requirements.labels == {}


def test_every_step_of_a_case_runs_with_the_case_seed_unless_a_run_fixes_its_own():
    builder = _builder(runs=[{"monitor": "post_hoc"}, {"monitor": "post_hoc", "seed": 17}])
    scene = builder.scene_generation(CLASS_A, ClassCatalog.default().get(CLASS_A).content_hash, 42)
    trajectories = builder.trajectory_generation(42, {"valid": True, "evaluation_data": {"best_scene": {}}})
    runs = [builder.simulation(42, run_index, {"trajectory_data": {"trajectories": trajectories_data()}}) for run_index in (0, 1)]
    assert [scene["seed"], trajectories["seed"], runs[0]["seed"], runs[1]["seed"]] == [42, 42, 42, 17]


# Partial campaigns

SCENARIO_REF = {"sha256": "12" * 32, "size_bytes": 40, "kind": "functional_scenario", "media_type": "text/plain; charset=utf-8", "pointer": None}
SCENE_REF = {"sha256": "34" * 32, "size_bytes": 900, "kind": "scene", "media_type": "application/json", "pointer": None}
FILE = {"file": "upload.json"}


def _format2_builder(steps, **sections) -> PayloadBuilder:
    return PayloadBuilder(campaign_config_from_dict(format2_dict(steps, **sections)))


def _item(ref, name="item") -> dict:
    return {"name": name, "ref": ref, "source": FILE}


def test_a_scenario_given_as_content_goes_out_as_its_reference():
    builder = _format2_builder(["scene_generation"], input={"functional_scenarios": [{"name": "mine", "ref": SCENARIO_REF, "quota": 1}]})
    payload = builder.scene_generation("scenario/mine", SCENARIO_REF["sha256"], 9)
    assert payload["functional_scenario_content"] == SCENARIO_REF and payload["seed"] == 9
    validate_payload(JobType.SCENE_GENERATION, payload)  # a reference is checked for its shape only
    with pytest.raises(PayloadError, match="pinned"):
        builder.scene_generation("scenario/mine", "0" * 64, 9)
    catalog = builder.scene_generation(CLASS_A, ClassCatalog.default().get(CLASS_A).content_hash, 9)
    assert isinstance(catalog["functional_scenario_content"], str)  # catalog classes keep their inline text


def test_a_scene_item_feeds_trajectory_generation():
    builder = _format2_builder(["trajectory_generation", "simulation"], input={"items": [_item(SCENE_REF)]})
    item = builder.config.input.items[0]
    payload = builder.trajectory_generation_of_item(5, item)
    assert payload["scenario_content"] == SCENE_REF and payload["seed"] == 5
    validate_payload(JobType.TRAJECTORY_GENERATION, payload)
    with pytest.raises(PayloadError, match="not trajectories"):
        builder.simulation_of_item(5, 0, item)
    with pytest.raises(PayloadError, match="is an item"):
        builder.scene_generation("item/0", SCENE_REF["sha256"], 5)


@pytest.mark.parametrize(
    "kind, pointer, sent",
    [("trajectory_data", None, "/trajectories"), ("trajectory_data", "/trajectories", "/trajectories"), ("trajectories", None, None), ("trajectories", "/runs/0", "/runs/0")],
)
def test_a_trajectories_item_feeds_the_simulation(kind, pointer, sent):
    ref = dict(REFERENCE, kind=kind, pointer=pointer)
    builder = _format2_builder(["simulation"], input={"items": [_item(ref)]})
    item = builder.config.input.items[0]
    payload = builder.simulation_of_item(5, 0, item)
    assert payload["trajectories"] == dict(ref, pointer=sent) and payload["seed"] == 5
    validate_payload(JobType.SIMULATION, payload)
    with pytest.raises(PayloadError, match="not a scene"):
        builder.trajectory_generation_of_item(5, item)


@pytest.mark.parametrize("keep_frames", [True, False])
def test_the_scene_and_trajectory_monitors_judge_the_generated_outputs(keep_frames):
    builder = _format2_builder(["scene_generation", "trajectory_generation"], policy={"keep_frames": keep_frames})
    inline = builder.scene_monitoring("c#0#scene", {"evaluation_data": {"best_scene": {"_data": []}}})
    assert inline["scene"] == {"best_scene": {"_data": []}} and "trajectories" not in inline
    referenced = builder.scene_monitoring("c#0#scene", {"evaluation_data": SCENE_REF})
    assert referenced["scene"] == SCENE_REF and referenced["scenario_id"] == "c#0#scene"
    planned = builder.trajectory_monitoring("c#0#trajectories", {"trajectory_data": REFERENCE})
    assert planned["trajectories"] == dict(REFERENCE, pointer="/trajectories") and "scene" not in planned
    for payload in (inline, referenced, planned):
        assert payload["include_frames"] is keep_frames and payload["colregs_constraints_content"] == builder.config.domain.colregs_constants
        validate_payload(JobType.MONITORING_POST_HOC, payload)
    with pytest.raises(PayloadError, match="no evaluation_data"):
        builder.scene_monitoring("c#0#scene", {"valid": False})


def test_monitor_submissions_take_their_graphs_priorities():
    builder = _format2_builder(
        ["scene_generation", "trajectory_generation", "simulation"],
        scene_generation={"monitor": "post_hoc"},
        trajectories={"generator": "straight", "timespan_s": 10, "monitor": "post_hoc"},
        resources={"priority": 10},
    )
    scene = builder.submission(SCENE_MONITOR_STEP, builder.scene_monitoring("c", {"evaluation_data": SCENE_REF}), "k1", EXPECTED)
    planned = builder.submission(TRAJECTORIES_MONITOR_STEP, builder.trajectory_monitoring("c", {"trajectory_data": REFERENCE}), "k2", EXPECTED)
    simulate = builder.submission(Step(PipelineStage.SIMULATE, 0, 0), builder.simulation(1, 0, {"trajectory_data": REFERENCE}), "k3", EXPECTED)
    assert (scene.priority, planned.priority, simulate.priority) == (11, 13, 14)
    assert scene.job_type == JobType.MONITORING_POST_HOC and set(scene.requirements.fingerprints) == set(required_fingerprints(["monitoring"], EXPECTED))


@pytest.mark.parametrize(
    "stack",
    [
        {"simulation_layer": "kinematic", "mode": "replay", "dt": 1.0},
        {"simulation_layer": "ardupilot_sim", "mode": "replay", "dt": 1.0},
        {"simulation_layer": "gazebo", "control_layer": "custom", "mode": "replay"},
    ],
    ids=["kinematic", "ardupilot", "custom"],
)
def test_a_simulation_payload_names_no_run_length(stack):
    payload = _builder(runs=[{"stack": stack, "monitor": "post_hoc"}]).simulation(5, 0, {"trajectory_data": {"trajectories": trajectories_data()}})
    assert "steps" not in payload


RUN_STACKS = [
    {"simulation_layer": "kinematic", "mode": "replay"},
    {"simulation_layer": "ardupilot_sim", "mode": "replay"},
    {"simulation_layer": "gazebo", "control_layer": "custom", "mode": "replay"},
]


@pytest.mark.parametrize("stack", RUN_STACKS, ids=["kinematic", "ardupilot", "custom"])
def test_the_stack_key_keeps_the_null_steps_the_stored_calibrations_were_keyed_with(stack):
    config = campaign_config_from_dict(config_dict(runs=[{"stack": stack, "monitor": "post_hoc"}]))
    key = stack_key(config, 0)
    assert key["steps"] is None
    assert key == {**config.execution.runs[0].stack.model_dump(mode="json"), "steps": None}


# Format 4: each step's timeouts in its payloads

DOMAIN = {"colregs_constants": "a: 1\n", "vessel_types": "b: 2\n", "obstacle_types": "c: 3\n"}
LOG = dict(REFERENCE, kind="trajectories")


def _chain_config(config_format: int, **sections) -> dict:
    """Every step of the chain over a functional scenario given as content, with small domain contents, monitored after every step."""
    scenario = {"name": "mine", "ref": SCENARIO_REF}
    if config_format < 4:
        scenario.update(quota=1, failure_budget=1)  # format 4 has the first step's replicas (1) instead
    config = {
        "format": config_format,
        "name": "pinned",
        "steps": ["scene_generation", "trajectory_generation", "simulation"],
        "input": {"functional_scenarios": [scenario]},
        "domain": dict(DOMAIN, scene_generation_timeout_s=90) if config_format < 4 else dict(DOMAIN),
        "scene_generation": {"monitor": "post_hoc"},
        "trajectories": {"generator": "straight", "timespan_s": 10, "timeout_s": 120, "monitor": "post_hoc"},
        "execution": {"runs": [dict(stack=stack, monitor="post_hoc", repeats=2 if index == 0 else 1) for index, stack in enumerate(RUN_STACKS)]},
    }
    for section, fields in sections.items():
        config[section] = {**config.get(section, {}), **fields}
    return config


def _every_payload(builder: PayloadBuilder) -> dict:
    return {
        "scene": builder.scene_generation("scenario/mine", SCENARIO_REF["sha256"], 3),
        "scene_monitor": builder.scene_monitoring("c#0#scene", {"evaluation_data": SCENE_REF}),
        "trajectories": builder.trajectory_generation(3, {"evaluation_data": SCENE_REF}),
        "trajectories_monitor": builder.trajectory_monitoring("c#0#trajectories", {"trajectory_data": REFERENCE}),
        "runs": [builder.simulation(3, run_index, {"trajectory_data": REFERENCE}) for run_index in range(len(RUN_STACKS))],
        "monitor": builder.post_hoc_monitoring("c#0#run0", {"trajectories": LOG}),
        "calibration": builder.calibration("c#0", {"mode": "replay"}, [{"trajectories": LOG}, {"trajectories": LOG}]),
    }


# The sha256 of the JSON (in the builder's key order) of every payload of _chain_config(3), as the builder made them before format 4
FORMAT_3_PAYLOADS_SHA = "02ab937bf48833b2793fc2e546ea53b20f1033aa4f923f2f3a71a3b1e286bbcd"


def test_a_format_3_campaign_s_payloads_stay_byte_for_byte_what_they_were():
    payloads = _every_payload(PayloadBuilder(campaign_config_from_dict(_chain_config(3))))
    assert hashlib.sha256(json.dumps(payloads).encode("utf-8")).hexdigest() == FORMAT_3_PAYLOADS_SHA
    assert payloads["scene"]["timeout_s"] == 90  # the domain's scene timeout
    for payload in (payloads["scene_monitor"], payloads["trajectories_monitor"], payloads["monitor"], payloads["calibration"], *payloads["runs"]):
        assert "timeout_s" not in payload  # the job's default


def test_format_4_payloads_carry_each_steps_timeouts():
    config = _chain_config(
        4,
        scene_generation={"timeout_s": 45, "monitor_timeout_s": 61},
        trajectories={"monitor_timeout_s": 62},
        execution={"timeout_s": 700, "monitor_timeout_s": 63, "calibration_timeout_s": 64},
    )
    payloads = _every_payload(PayloadBuilder(campaign_config_from_dict(config)))
    assert payloads["scene"]["timeout_s"] == 45 and payloads["trajectories"]["timeout_s"] == 120.0
    assert [payloads[name]["timeout_s"] for name in ("scene_monitor", "trajectories_monitor", "monitor")] == [61.0, 62.0, 63.0]
    assert [run["timeout_s"] for run in payloads["runs"]] == [700.0] * 3 and payloads["calibration"]["timeout_s"] == 64.0
    assert [run["seed"] for run in payloads["runs"]] == [3] * 3  # the builder takes the seed it is given; a try's seed is the engine's
    validate_payload(JobType.SCENE_GENERATION, payloads["scene"])
    validate_payload(JobType.TRAJECTORY_GENERATION, payloads["trajectories"])
    for name in ("scene_monitor", "trajectories_monitor", "monitor"):
        validate_payload(JobType.MONITORING_POST_HOC, payloads[name])
    for run in payloads["runs"]:
        validate_payload(JobType.SIMULATION, run)
    validate_payload(JobType.CALIBRATION_DEVIATION, payloads["calibration"])


def test_a_format_4_run_without_a_timeout_takes_its_stacks_default():
    payloads = _every_payload(PayloadBuilder(campaign_config_from_dict(_chain_config(4))))
    assert all("timeout_s" not in run for run in payloads["runs"])
    assert payloads["scene"]["timeout_s"] == 60  # scene_generation.timeout_s's default
    assert [payloads[name]["timeout_s"] for name in ("scene_monitor", "trajectories_monitor", "monitor", "calibration")] == [600.0] * 4


def test_an_attended_run_keeps_its_own_timeouts_in_format_4():
    from tests.scenegems_tool.assurance.campaign.test_attended_stack_config import attended, setup

    stack = attended(setup(), timeout_s=300.0)
    config = campaign_config_from_dict({"format": 4, "name": "lab", "scope": [{"fecs": [CLASS_A]}], "execution": {"runs": [{"stack": stack}], "timeout_s": 900}})
    payload = PayloadBuilder(config).simulation(5, 0, {"trajectory_data": {"trajectories": trajectories_data()}})
    assert payload["runner"] == "attended" and payload["timeout_s"] == 300.0
    unset = campaign_config_from_dict({"format": 4, "name": "lab", "scope": [{"fecs": [CLASS_A]}], "execution": {"runs": [{"stack": attended(setup())}], "timeout_s": 900}})
    assert "timeout_s" not in PayloadBuilder(unset).simulation(5, 0, {"trajectory_data": {"trajectories": trajectories_data()}})  # the runner's default


def _job_of(submission):
    """The previous try's job as the job store keeps it, as far as a new try reads it."""
    from types import SimpleNamespace

    return SimpleNamespace(
        job_type=submission.job_type, payload=dict(submission.payload), requirements=submission.requirements, priority=submission.priority, allowed_worker_nodes=tuple(submission.allowed_worker_nodes)
    )


def test_a_job_has_one_attempt_from_format_4_on_and_three_before():
    for config_format, attempts in ((3, 3), (4, 1)):
        builder = PayloadBuilder(campaign_config_from_dict(_chain_config(config_format)))
        submission = builder.submission(SCENE_STEP, builder.scene_generation("scenario/mine", SCENARIO_REF["sha256"], 3), "key", EXPECTED)
        assert submission.max_attempts == attempts, config_format


def test_a_new_try_of_a_generation_task_gets_the_strided_seed_and_keeps_the_rest():
    from scenegems_tool.assurance.campaign.campaign_config import TRY_SEED_STRIDE, try_seed

    builder = PayloadBuilder(campaign_config_from_dict(_chain_config(4, resources={"worker_nodes": ["lab-1"], "required_labels": {"site": "lab"}, "priority": 4})))
    first = builder.submission(SCENE_STEP, builder.scene_generation("scenario/mine", SCENARIO_REF["sha256"], 3), "campaign:c:case:1:generate_scene", EXPECTED)
    retried = builder.retry_submission(SCENE_STEP, _job_of(first), 1, 3, "campaign:c:case:1:generate_scene:try:1")
    assert retried.payload["seed"] == try_seed(3, 1) == 3 + TRY_SEED_STRIDE
    assert {**retried.payload, "seed": 3} == first.payload, "only the seed changes"
    assert (retried.requirements, retried.priority, retried.allowed_worker_nodes, retried.max_attempts) == (first.requirements, first.priority, ["lab-1"], 1)
    assert retried.idempotency_key == "campaign:c:case:1:generate_scene:try:1"
    trajectories = builder.submission(TRAJECTORIES_STEP, builder.trajectory_generation(3, {"evaluation_data": SCENE_REF}), "k", EXPECTED)
    assert builder.retry_submission(TRAJECTORIES_STEP, _job_of(trajectories), 2, 3, "k:try:2").payload["seed"] == try_seed(3, 2)


def test_a_new_try_of_the_edge_case_generation_gets_the_strided_seed_in_its_own_field():
    from scenegems_tool.assurance.campaign.campaign_config import try_seed
    from scenegems_tool.assurance.pipeline.stage_graph import EDGE_CASE_GENERATION_STEP
    from tests.scenegems_tool.assurance.campaign.test_edge_case_config import FORMAT_4_SECTION, edge_case_campaign

    builder = PayloadBuilder(campaign_config_from_dict(edge_case_campaign(section=FORMAT_4_SECTION, format=4)))
    first = builder.submission(EDGE_CASE_GENERATION_STEP, builder.edge_case_generation(9), "k", EXPECTED)
    retried = builder.retry_submission(EDGE_CASE_GENERATION_STEP, _job_of(first), 1, 9, "k:try:1")
    assert retried.payload["random_seed"] == try_seed(9, 1) and "seed" not in retried.payload
    assert {**retried.payload, "random_seed": 9} == first.payload


def test_a_new_try_of_a_run_a_monitor_or_a_calibration_keeps_its_payload_and_its_seed():
    builder = PayloadBuilder(campaign_config_from_dict(_chain_config(4)))
    payloads = _every_payload(builder)
    tasks = [
        (Step(PipelineStage.SIMULATE, 0, 0), payloads["runs"][0]),
        (Step(PipelineStage.MONITOR, 0), payloads["monitor"]),
        (Step(PipelineStage.CALIBRATE, 0), payloads["calibration"]),
        (SCENE_MONITOR_STEP, payloads["scene_monitor"]),
        (TRAJECTORIES_MONITOR_STEP, payloads["trajectories_monitor"]),
    ]
    for step, payload in tasks:
        first = builder.submission(step, payload, "k", EXPECTED)
        retried = builder.retry_submission(step, _job_of(first), 1, 3, "k:try:1")
        assert retried.payload == first.payload and retried.requirements == first.requirements, step.name
    with pytest.raises(PayloadError, match="is a simulation job"):
        builder.retry_submission(SCENE_STEP, _job_of(builder.submission(tasks[0][0], tasks[0][1], "k", EXPECTED)), 1, 3, "k:try:1")
    with pytest.raises(ValueError):
        builder.retry_submission(SCENE_STEP, _job_of(builder.submission(tasks[0][0], tasks[0][1], "k", EXPECTED)), 0, 3, "k")


def test_a_format_4_edge_case_generation_payload_generates_the_scope_it_is_given():
    from tests.scenegems_tool.assurance.campaign.test_edge_case_config import FORMAT_4_SECTION, SPECIFICATION, edge_case_campaign

    section = {**FORMAT_4_SECTION, "scopes": ["A = 1, B = 0..2", "A = 2"]}
    builder = PayloadBuilder(campaign_config_from_dict(edge_case_campaign(section=section, format=4)))
    assert builder.edge_case_generation(9) == {"problem": SPECIFICATION, "scopes": ["A=1", "B=0..2"], "random_seed": 9, "timeout_s": 600.0, "max_models": 1000}
    assert builder.edge_case_generation(9, scope_index=0) == builder.edge_case_generation(9)
    assert builder.edge_case_generation(4, scope_index=1)["scopes"] == ["A=2"]
    with pytest.raises(PayloadError, match="the edge case generation has 2 scopes, no scope 2"):
        builder.edge_case_generation(4, scope_index=2)
    # a stored campaign's one scope is scope 0
    assert PayloadBuilder(campaign_config_from_dict(edge_case_campaign())).edge_case_generation(9) == builder.edge_case_generation(9)
