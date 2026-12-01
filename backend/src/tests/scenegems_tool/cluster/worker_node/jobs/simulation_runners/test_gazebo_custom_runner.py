"""The gazebo_custom runner of the simulation job: the per-job Gazebo stack and the pod it becomes, without a cluster, and the run against a fake actuator link."""

import os
import re

import pytest

from concrete_level.models.trajectories import Trajectories
from scenegems_tool.cluster.fingerprints.components import images_of
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.cluster.worker_node.job_report import JobFailed
from scenegems_tool.cluster.worker_node.jobs.in_container.run_observation import RunObserver
from scenegems_tool.cluster.worker_node.jobs.job_payload import parse_payload
from scenegems_tool.cluster.worker_node.jobs.job_types import payload_components
from scenegems_tool.cluster.worker_node.jobs.simulation_job import SimulationPayload, execute
from scenegems_tool.cluster.worker_node.jobs.simulation_runners.ardupilot_runner import STACK_NETWORK
from scenegems_tool.cluster.worker_node.jobs.simulation_runners.gazebo_custom_runner import GazeboCustomSimulationPayload, build_job_stack
from scenegems_tool.cluster.worker_node.launchers.per_job.job_container_io import ObservationControl
from scenegems_tool.cluster.worker_node.launchers.per_job.run_pod import RUNNER_SERVICE
from scenegems_tool.vessel_stack.simulation_layers.gazebo import gz_lockstep_runner
from scenegems_tool.vessel_stack.simulation_layers.gazebo.gz_transport_actuator import DEFAULT_PORT
from tests.scenegems_tool.vessel_stack.simulation_layers.gazebo.fake_hull_link import hull_link
from utils.file_system_utils import RUNTIME_ASSETS_FOLDER

WIND = [0.0, 3.0, 0.0]
WAVES = {"amplitude": 0.5, "period": 5.0, "steepness": 0.0, "direction": [1.0, 0.0]}


def custom_payload(head_on_trajectories, **fields):
    return {"runner": "gazebo_custom", "trajectories": head_on_trajectories.to_dict(), **fields}


def first_seconds(trajectories: Trajectories, seconds: int) -> Trajectories:
    """The trajectories up to the scene at ``seconds``: a run simulates to the last scene, so a shorter run needs shorter trajectories."""
    return Trajectories(scene_list=trajectories.scene_list[: seconds // trajectories.time_step + 1], time_step=trajectories.time_step)


def stack_for(worker_node, make_job, head_on_trajectories, job_id="sim-1", **fields):
    payload_data = custom_payload(head_on_trajectories, **fields)
    job = make_job(JobType.SIMULATION, payload_data, job_id=job_id)
    return job, build_job_stack(job, worker_node, GazeboCustomSimulationPayload.model_validate(payload_data))


def test_usv_navigation_runs_in_its_own_image(instances_folder, worker_node, make_job, head_on_trajectories):
    _, stack = stack_for(worker_node, make_job, head_on_trajectories, mode="usv_navigation")
    services = stack.compose["services"]
    own_ship, target = services["os-asv-system"], services["ts1-asv-system"]
    assert "scenegems-usv-navigation" in own_ship["image"] and own_ship["command"][2] == "scenegems_tool.vessel_stack.asv_system.usv_navigation.usv_navigation_server"
    assert "scenegems-simulation-subsystem" in target["image"], "the other vessel replays"


def test_moos_ivp_runs_in_its_own_image(instances_folder, worker_node, make_job, head_on_trajectories):
    _, stack = stack_for(worker_node, make_job, head_on_trajectories, mode="moos_ivp")
    services = stack.compose["services"]
    own_ship, target = services["os-asv-system"], services["ts1-asv-system"]
    assert "scenegems-moos-ivp" in own_ship["image"] and own_ship["command"][2] == "scenegems_tool.vessel_stack.asv_system.moos_ivp.moos_ivp_server"
    assert "scenegems-simulation-subsystem" in target["image"] and "os-controller" in services, "the other vessel replays, and the helm's heading and speed go to the own ship's controller"


def test_moos_ivp_parameters_that_contradict_the_scenes_fail_the_stack_for_good(instances_folder, worker_node, make_job, head_on_trajectories):
    with pytest.raises(JobFailed) as failure:
        stack_for(worker_node, make_job, head_on_trajectories, mode="moos_ivp", moos_ivp={"pwt_outer_dist": 10.0})
    assert not failure.value.retryable and "Simulation payload rejected" in str(failure.value) and "the distances must be ordered" in str(failure.value)


def test_the_run_is_one_pod_of_the_paused_world_a_controller_and_asv_system_per_vessel_and_the_runner(instances_folder, placed_worker_node, make_job, head_on_trajectories):
    """No SITL: Gazebo starts paused with the actuator listening, every vessel has its controller and its replay container, and the runner steps them."""
    job, stack = stack_for(placed_worker_node, make_job, head_on_trajectories)
    scope = placed_worker_node.job_scope(job)
    services = stack.compose["services"]
    vessel_services = {f"{vessel}-{layer}" for vessel in ("os", "ts1") for layer in ("controller", "asv-system")}
    assert set(services) == {"gazebo", RUNNER_SERVICE} | vessel_services
    for name in vessel_services:
        assert services[name]["image"].endswith("scenegems-simulation-subsystem:latest}") and services[name]["networks"] == [STACK_NETWORK]
    assert services["os-controller"]["command"][-3:] == ["scenegems_tool.vessel_stack.control_layers.custom.custom_controller_server", "--port", "12100"]
    assert services["os-asv-system"]["command"][-3:] == ["scenegems_tool.vessel_stack.asv_system.replay.replay_server", "--port", "12000"]
    gazebo = services["gazebo"]
    assert gazebo["image"].endswith("scenegems-gazebo-harmonic:latest}") or "scenegems-gazebo-harmonic" in gazebo["image"]
    assert gazebo["environment"]["GZ_START_PAUSED"] == "1" and gazebo["environment"]["GZ_ACTUATOR_PORT"] == str(DEFAULT_PORT)
    assert "depends_on" not in gazebo
    pod = stack.manifest()
    assert pod["metadata"]["name"] == scope.name
    sidecars = {sidecar["name"]: sidecar for sidecar in pod["spec"]["initContainers"]}
    assert set(sidecars) == set(services) - {RUNNER_SERVICE} and not any("ports" in sidecar for sidecar in sidecars.values())
    assert sidecars["gazebo"]["image"] == "scenegems-gazebo-harmonic:latest" and {"name": "GZ_START_PAUSED", "value": "1"} in sidecars["gazebo"]["env"]
    assert sidecars["gazebo"]["volumeMounts"] == [{"name": "runtime", "mountPath": RUNTIME_ASSETS_FOLDER, "readOnly": True}], "the world and the models from the runtime folder"
    [runner] = pod["spec"]["containers"]
    assert runner["name"] == RUNNER_SERVICE and runner["image"] == "scenegems-simulation-subsystem:latest"
    assert "gazebo" in pod["spec"]["hostAliases"][0]["hostnames"], "the name the runner dials the actuator by"


def test_the_world_and_the_models_go_to_the_job_folder(instances_folder, worker_node, make_job, head_on_trajectories):
    job, stack = stack_for(worker_node, make_job, head_on_trajectories)
    gen_folder = f"{worker_node.job_scope(job).folder}/gen"
    # Each vessel's model has its hull surface next to it (os_hull.stl), which the model refers to by name.
    assert sorted(os.listdir(gen_folder)) == ["ocean_world.sdf", "os_hull.stl", "os_model.sdf", "trajectories.json", "ts1_hull.stl", "ts1_model.sdf"]
    assert stack.compose["services"]["gazebo"]["environment"]["WORLD_SDF"].endswith(f"{gen_folder}/ocean_world.sdf")
    model = open(f"{gen_folder}/os_model.sdf", encoding="utf-8").read()
    assert "ArduPilotPlugin" not in model


def test_the_world_places_the_vessels_at_their_run_ups_start(instances_folder, worker_node, make_job, head_on_trajectories):
    """The vessels float at rest behind their initial states, the own ship west of its start at 0 m, the target east of its start at 3 km."""
    job, _ = stack_for(worker_node, make_job, head_on_trajectories)
    world = open(f"{worker_node.job_scope(job).folder}/gen/ocean_world.sdf", encoding="utf-8").read()
    poses = [tuple(float(value) for value in pose.split()) for pose in re.findall(r"<pose>([^<]+)</pose>", world)]
    own = next(pose for pose in poses if pose[0] < 0.0)
    target = next(pose for pose in poses if pose[0] > 3000.0)
    assert own[1] == 0.0 and target[1] == pytest.approx(0.0, abs=1e-9)
    stored = Trajectories.from_dict(__import__("json").load(open(f"{worker_node.job_scope(job).folder}/gen/trajectories.json", encoding="utf-8")))
    assert stored.initial_scene.vessels[0].id == 0 and stored.scene_list[0][stored.initial_scene.vessels[0]].x == pytest.approx(own[0]), "the stack's trajectories are the run-up's"


def test_the_world_gets_the_payloads_wind(instances_folder, worker_node, make_job, head_on_trajectories):
    job, _ = stack_for(worker_node, make_job, head_on_trajectories, environment={"wind_vector": WIND})
    world = open(f"{worker_node.job_scope(job).folder}/gen/ocean_world.sdf", encoding="utf-8").read()
    assert re.search(r"<wind>\s*<linear_velocity>0\.0 3\.0 0\.0</linear_velocity>", world)


def test_a_calm_world_has_no_wind(instances_folder, worker_node, make_job, head_on_trajectories):
    job, _ = stack_for(worker_node, make_job, head_on_trajectories)
    world = open(f"{worker_node.job_scope(job).folder}/gen/ocean_world.sdf", encoding="utf-8").read()
    assert re.search(r"<wind>\s*<linear_velocity>0\.0 0\.0 0\.0</linear_velocity>", world)


def test_an_unknown_own_ship_fails_for_good(instances_folder, worker_node, make_job, head_on_trajectories):
    with pytest.raises(JobFailed) as failure:
        stack_for(worker_node, make_job, head_on_trajectories, mode="usv_navigation", own_ship_id=9)
    assert not failure.value.retryable and "No vessel with id 9" in str(failure.value)


@pytest.mark.parametrize(
    "fields, components, asv_images",
    [
        ({}, ("asv_system/replay", "control_layer/custom", "simulation_layer/gazebo"), set()),
        ({"mode": "usv_navigation"}, ("asv_system/replay", "asv_system/usv_navigation", "control_layer/custom", "simulation_layer/gazebo"), {"scenegems-usv-navigation:latest"}),
        ({"mode": "moos_ivp"}, ("asv_system/replay", "asv_system/moos_ivp", "control_layer/custom", "simulation_layer/gazebo"), {"scenegems-moos-ivp:latest"}),
    ],
)
def test_a_gazebo_worker_node_without_sitl_runs_it(head_on_trajectories, fields, components, asv_images):
    """The job needs the custom control layer and the Gazebo layer, whose images are Gazebo and the simulation subsystem image (runner, controllers, replay), plus USV Navigation's or MOOS-IvP's own: no SITL."""
    assert payload_components(JobType.SIMULATION, custom_payload(head_on_trajectories, **fields)) == components
    assert images_of(components) == {"scenegems-gazebo-harmonic:latest", "scenegems-simulation-subsystem:latest"} | asv_images


@pytest.mark.parametrize(
    "fields, message",
    [
        ({"own_ship_id": 1}, "own_ship_id applies only to the modes usv_navigation and moos_ivp"),
        ({"moos_ivp": {"avoidance": "cpa"}}, "moos_ivp parameters apply only to mode moos_ivp"),
        ({"mode": "moos_ivp", "moos_ivp": {"avoidance": "evasive"}}, "Input should be 'colregs' or 'cpa'"),
        ({"dt": 0.25}, "whole number of the custom controller's 0.1 s control steps"),
        ({"dt": 0.5, "monitor": "live"}, "whole number of seconds"),
        ({"colregs_constraints_content": "x: 1"}, "applies only to monitor live"),
        ({"environment": {"wind_vector": [1.0, 0.0]}}, "wind_vector"),
    ],
)
def test_the_payload_is_checked(make_job, head_on_trajectories, fields, message):
    with pytest.raises(JobFailed) as failure:
        parse_payload(SimulationPayload, make_job(JobType.SIMULATION, custom_payload(head_on_trajectories, **fields)))
    assert message in str(failure.value) and not failure.value.retryable


@pytest.fixture
def fake_actuator(monkeypatch):
    """GzLockstepLink replaced by a FakeHullLink over the run's vessels; returns the hosts and ports the runner connected to and the links."""
    from scenegems_tool.cluster.worker_node.jobs.simulation_runners import gazebo_custom_runner
    from scenegems_tool.vessel_stack.contracts.vessel_stack_config import EnvironmentConfig

    connected = {"addresses": [], "links": [], "environments": []}
    original_hull_dynamics = gz_lockstep_runner.hull_dynamics

    def recording_hull_dynamics(vessel, environment, preset_id=None):
        connected["environments"].append(environment)
        return original_hull_dynamics(vessel, environment, preset_id)

    original_run_up_of = gazebo_custom_runner.run_up_of

    def recording_run_up_of(trajectories, instance, dt):
        connected["run_up"] = original_run_up_of(trajectories, instance, dt)
        return connected["run_up"]

    def link(host, port):
        connected["addresses"].append((host, port))
        # The world generated from the run-up's trajectories has the vessels at rest at the run-up's start
        fake = hull_link(connected["run_up"].trajectories, EnvironmentConfig.calm())
        connected["links"].append(fake)
        return fake

    monkeypatch.setattr(gz_lockstep_runner, "GzLockstepLink", link)
    monkeypatch.setattr(gz_lockstep_runner, "hull_dynamics", recording_hull_dynamics)
    monkeypatch.setattr(gazebo_custom_runner, "run_up_of", recording_run_up_of)
    return connected


def _quiet(message, progress=None):
    pass


def custom_job(make_job, head_on_trajectories, fake_actuator, **fields):
    payload = custom_payload(first_seconds(head_on_trajectories, 20), **fields)
    fake_actuator["trajectories"] = payload["trajectories"]
    return make_job(JobType.SIMULATION, payload)


def test_the_runner_steps_the_world_on_the_gazebo_service(fake_actuator, make_job, head_on_trajectories):
    result = execute(custom_job(make_job, head_on_trajectories, fake_actuator), _quiet)
    run_up = fake_actuator["run_up"]
    assert fake_actuator["addresses"] == [("gazebo", DEFAULT_PORT)] and fake_actuator["links"][0].closed
    assert run_up.steps > 0 and fake_actuator["links"][0].steps == (run_up.steps + 20) * 10, "the run-up's steps and 20 scenario steps, of ten control steps each"
    assert result["steps"] == 20 and result["late_commands"] == 0
    assert result["run_record"]["run_up"]["steps"] == run_up.steps
    assert all(arrival["position_error_m"] < 1.0 and abs(arrival["speed_error"]) < 0.1 for arrival in result["run_record"]["run_up"]["arrival"].values()), "both hulls reach their initial states"
    assert result["state_digest"] == result["run_record"]["state_digest"]
    assert {"custom_controller_waypoint_follower", "gz_transport_actuator"} <= set(result["run_record"]["specs"])
    assert result["run_record"]["repeatability_tier"] == "bounded"
    assert "monitor" not in result and "trajectories" not in result


def test_the_same_payload_gives_the_same_digest(fake_actuator, make_job, head_on_trajectories):
    job = custom_job(make_job, head_on_trajectories, fake_actuator)
    assert execute(job, _quiet)["state_digest"] == execute(job, _quiet)["state_digest"]


def test_the_hull_dynamics_see_the_payloads_environment(fake_actuator, make_job, head_on_trajectories):
    """The autopilot gains come from the hull the generated world floats, so they take the same wind."""
    result = execute(custom_job(make_job, head_on_trajectories, fake_actuator, environment={"wind_vector": WIND}, seed=5), _quiet)
    # the runner's two hulls and the run-up's two; the fake link builds its own calm hulls too
    assert sum([float(component) for component in environment.wind_vector] == WIND for environment in fake_actuator["environments"]) == 4
    assert result["run_record"]["environment"] == {"wind_vector": WIND, "waves": None, "seed": 5}


def test_waves_reach_the_run(fake_actuator, make_job, head_on_trajectories):
    result = execute(custom_job(make_job, head_on_trajectories, fake_actuator, environment={"waves": WAVES}), _quiet)
    assert result["run_record"]["environment"]["waves"] == WAVES


def test_usv_navigation_steers_the_own_ship(fake_actuator, make_job, head_on_trajectories):
    result = execute(custom_job(make_job, head_on_trajectories, fake_actuator, mode="usv_navigation"), _quiet)
    record = result["run_record"]
    assert "custom_controller_heading_speed_input" in record["specs"] and "custom_controller_waypoint_follower" in record["specs"]
    assert set(record["usv_navigation"]) == {"0"}
    assert sorted(record["participant_seeds"]) == ["replay/1", "usv_navigation/0"]


def test_usv_navigation_takes_the_named_vessel_and_its_parameters(fake_actuator, make_job, head_on_trajectories):
    usv_navigation = {"goal": [0.0, 0.0], "speed": 6.0, "safety_radius": 150.0, "control_horizon": 40.0}
    result = execute(custom_job(make_job, head_on_trajectories, fake_actuator, mode="usv_navigation", own_ship_id=1, usv_navigation=usv_navigation), _quiet)
    parameters = result["run_record"]["usv_navigation"]
    assert set(parameters) == {"1"} and parameters["1"]["goal"] == [0.0, 0.0] and parameters["1"]["v"] == 6.0 and parameters["1"]["Cs"] == 150.0


def test_moos_ivp_steers_the_own_ship_through_its_controller(fake_actuator, make_job, head_on_trajectories):
    """The helm lives only in its container, so the run steps the layers' servers on the loopback interface, with the tests' helm in MOOS-IvP's place."""
    from scenegems_tool.cluster.worker_node.jobs.simulation_runners.gazebo_custom_runner import GazeboCustomSimulationPayload, _instance
    from scenegems_tool.vessel_stack.asv_system.moos_ivp.moos_ivp_server import BASE_TIME, LEAD_IN_S
    from tests.scenegems_tool.vessel_stack.asv_system.moos_ivp.fake_helm import FakeHelm
    from tests.scenegems_tool.vessel_stack.loopback_stack import loopback_hosting

    FakeHelm.started.clear()
    job = custom_job(make_job, head_on_trajectories, fake_actuator, mode="moos_ivp", moos_ivp={"avoidance": "cpa"})
    with loopback_hosting(_instance(GazeboCustomSimulationPayload.model_validate(job.payload))[2]) as hosting:
        result = execute(job, _quiet, hosting=hosting)
    record = result["run_record"]
    assert "moos_ivp_custom_controller_input" in record["specs"] and "custom_controller_waypoint_follower" in record["specs"]
    assert set(record["moos_ivp"]) == {"0"} and record["moos_ivp"]["0"]["avoidance"] == "cpa"
    assert sorted(record["participant_seeds"]) == ["moos_ivp/0", "replay/1"]
    (helm,) = FakeHelm.started
    assert "Behavior = BHV_AvoidCollision" in helm.behaviours
    # Handed over at scenario time 0, at speed at its initial position: one pass a step until it reaches its goal 160 m ahead, then nothing is left to decide
    times = [moos_time for moos_time, _ in helm.passes]
    assert times == [BASE_TIME + LEAD_IN_S + index for index in range(len(times))] and 10 < len(times) < result["steps"] == 20
    first = dict((name, value) for name, value in helm.passes[0][1] if name in ("NAV_X", "NAV_SPEED"))
    assert abs(first["NAV_X"]) < 1.0 and abs(first["NAV_SPEED"] - 8.0) < 0.1
    with pytest.raises(RuntimeError, match="MOOS-IvP runs only in its container"):
        execute(job, _quiet)


def without_wall_clock(result):
    """The result without the pace the run achieved, the only field that reads the wall clock."""
    return {**{key: value for key, value in result.items() if key != "achieved_speedup"}, "run_record": {key: value for key, value in result["run_record"].items() if key != "achieved_speedup"}}


def _observe(job, speed=10.0):
    frames, sleeps = [], []
    now = [0.0]

    def sleep(seconds):
        sleeps.append(seconds)
        now[0] += seconds  # a fake clock: the sleeps move the time only

    class Observation:
        def observer(self, build_frame, dt, **options):
            return RunObserver(lambda: ObservationControl(active=True, speed=speed, revision=1), frames.append, build_frame, dt, sleep=sleep, clock=lambda: now[0], **options)

    return execute(job, _quiet, observation=Observation()), frames, sleeps


def test_an_observed_run_is_paced_and_unchanged(fake_actuator, make_job, head_on_trajectories):
    """The runner steps the world, so the observers' speed paces it; the frames are every step and the result is the unobserved one."""
    job = custom_job(make_job, head_on_trajectories, fake_actuator, include_trajectories=True)
    plain = execute(job, _quiet)
    observed, frames, sleeps = _observe(job)
    assert without_wall_clock(observed) == without_wall_clock(plain)
    assert sleeps, "paced to the observers' speed"
    assert [frame["timestamp"] for frame in frames] == list(range(21))
    assert frames[-1]["scenarioId"] == job.job_id and set(frames[-1]["statesByActorId"]) == {"0", "1"}


def test_the_live_monitor_judges_the_run_and_its_trajectories_hold_the_observed_states(fake_actuator, make_job, head_on_trajectories, post_hoc):
    from concrete_level.models.trajectories import Trajectories

    job = custom_job(make_job, head_on_trajectories, fake_actuator, monitor="live", include_trajectories=True)
    result, frames, _ = _observe(job)
    assert result["monitor"]["scenes"] == 21 and result["monitor"]["stopped_early_at"] is None
    assert frames[0]["ruleResults"] and frames[-1]["ruleResults"]
    run = Trajectories.from_dict(result["trajectories"])
    assert run.time_step == 1 and len(run.scene_list) == 21
    judged = post_hoc(result["trajectories"])
    summary_keys = ("scenes", "monitored_scenes", "time_step", "rules", "failed_rules", "passed")
    assert {key: result["monitor"][key] for key in summary_keys} == {key: judged[key] for key in summary_keys}
