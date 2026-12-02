"""The run-up on the real Gazebo image: a generated cruise ship hull sails its run-up and reaches its initial state at its max speed.

The world has the 219.4 m Panamax cruise ship of the shipped vessel types at rest at its run-up's start, as a job's
world generated from the run-up's trajectories has it. This process is the runner (run_gz_lockstep through
GzLockstepLink, as test_custom_control_in_gazebo.py runs it), with the line-of-sight follower on the run-up and the
scenario after it. The scenario is a straight run at the type's max speed, the speed the hull has the least margin
of thrust for (0.026 m/s^2 against its type's 0.06), so a run-up that brings it there brings any slower vessel.

At scenario time 0 the hull has to be at its initial state, and through the scenario it has to hold its speed and
heading well inside what the COLREGS monitor notices (0.5 m/s, 2 degrees).

Needs Docker and the Gazebo image (./build.sh --simulation): pytest -m docker.
"""

import math
import subprocess

import numpy as np
import pytest

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.trajectory_generation.trajectory_builder import TrajectoryBuilder
from logical_level.mapping.vessel_type import VesselTypeMap
from scenegems_tool.vessel_stack.contracts.roles import ControlLayerId
from scenegems_tool.vessel_stack.contracts.vessel_stack_config import EnvironmentConfig
from scenegems_tool.vessel_stack.control_layers.custom.los_waypoint_follower import LosWaypointFollower
from scenegems_tool.vessel_stack.control_layers.custom.twin_thrust_autopilot import AutopilotGains, TwinThrustAutopilot
from scenegems_tool.vessel_stack.run_up import hull_acceleration, with_run_up
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_model_generator import generate_hull_mesh, generate_vessel_model, hull_mesh_filename
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.world_generator import generate_world
from scenegems_tool.vessel_stack.simulation_layers.gazebo.gz_lockstep_runner import CONTROL_DT_S, hull_dynamics, run_gz_lockstep, thruster_constants
from tests.scenegems_tool.vessel_stack.control_layers.custom.test_custom_control_in_gazebo import IMAGE, MOUNT, docker_is_available, gazebo_with_actuator
from tests.scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessels import vessel_of_type
from utils.math_utils import heading_diff

pytestmark = [pytest.mark.docker, pytest.mark.slow]

VESSEL_TYPE, LENGTH = "PanamaxCruiseShip", 219.4
SCENARIO_S = 60
CALM = EnvironmentConfig.calm()
MAX_POSITION_ERROR_M = 0.05 * LENGTH
MAX_SPEED_ERROR = 0.1  # m/s, a fifth of the speed change the monitor notices
MAX_HEADING_ERROR_DEG = 0.5  # a quarter of the heading change the monitor notices


@pytest.fixture(scope="module")
def run(tmp_path_factory):
    if not docker_is_available():
        pytest.skip("Docker is not available")
    if subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True).returncode != 0:
        pytest.skip(f"the Gazebo image {IMAGE} is not built (./build.sh --simulation)")

    vessel_type = VesselTypeMap()[VESSEL_TYPE]
    vessel = vessel_of_type(vessel_type, LENGTH)
    trajectories = TrajectoryBuilder.default_trajectory_from_scene(ConcreteScene({vessel: ActorState(0.0, 0.0, float(vessel.max_speed), 0.0)}), 1, SCENARIO_S)
    dynamics = hull_dynamics(vessel, CALM)
    run_up = with_run_up(trajectories, 1.0, lambda candidate: hull_acceleration(candidate, dynamics))

    folder = tmp_path_factory.mktemp("run_up")
    name = "agent_0"
    (folder / f"{name}_model.sdf").write_text(generate_vessel_model(vessel, name, ControlLayerId.CUSTOM, overrides={}), encoding="utf-8", newline="\n")
    (folder / hull_mesh_filename(name)).write_text(generate_hull_mesh(vessel, name, overrides={}), encoding="utf-8", newline="\n")
    start = run_up.trajectories.initial_scene[vessel]
    world = generate_world(np.array([58.0, 10.0]), [(f"{MOUNT}/{name}_model.sdf", start)], CALM.wind_vector, CALM.wave, 1, headless=True, wave_forces=False, externally_stepped=True)
    (folder / "ocean_world.sdf").write_text(world, encoding="utf-8", newline="\n")
    with gazebo_with_actuator(folder) as link:
        gains = AutopilotGains.from_dynamics(dynamics, vessel, CONTROL_DT_S)
        follower = LosWaypointFollower(vessel, run_up.trajectories.state_list(vessel), run_up.trajectories.time_step, gains, run_up_s=run_up.duration_s)
        autopilot = TwinThrustAutopilot(gains)
        result = run_gz_lockstep(link, {0: name}, {0: follower}, {0: autopilot}, {0: vessel}, {0: thruster_constants(dynamics)}, 1.0, SCENARIO_S, run_seed=1, run_up_steps=run_up.steps)
    states = [step[0] for step in result.states]
    arrival = run_up.record(trajectories.initial_scene, {0: states[0]})["arrival"]["0"]
    print(f"\nRun-up of the {LENGTH:g} m {VESSEL_TYPE} in {IMAGE} (files in {folder}): {run_up.duration_s:g} s from {start.x:.0f} m, arrival {arrival}")
    return trajectories, vessel, states, arrival, result


def test_the_hull_reaches_its_initial_state(run):
    _, _, _, arrival, _ = run
    assert arrival["position_error_m"] < MAX_POSITION_ERROR_M
    assert abs(arrival["speed_error"]) < MAX_SPEED_ERROR
    assert abs(arrival["heading_error_deg"]) < MAX_HEADING_ERROR_DEG


def test_the_hull_holds_its_speed_and_heading_through_the_scenario(run):
    trajectories, vessel, states, _, _ = run
    initial = trajectories.initial_scene[vessel]
    assert max(abs(state.speed - initial.speed) for state in states) < MAX_SPEED_ERROR
    assert max(abs(math.degrees(heading_diff(state.heading, initial.heading))) for state in states) < MAX_HEADING_ERROR_DEG


def test_next_to_no_thrust_command_was_late(run):
    *_, result = run
    assert result.late_commands <= 2
