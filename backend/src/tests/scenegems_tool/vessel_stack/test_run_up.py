"""The run-up before scenario time 0 (vessel_stack/run_up.py): the scenes in front of the trajectories, the speed-up profiles and the handover to an ASV system."""

import dataclasses
import math
from typing import List, Tuple

import pytest

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.trajectory_generation.trajectory_builder import TrajectoryBuilder
from scenegems_tool.vessel_stack.asv_system.replay.replay_follower import ReplayFollower
from scenegems_tool.vessel_stack.contracts.clock import LockstepClock, StepAck, StepRequest
from scenegems_tool.vessel_stack.contracts.ports import HeadingSpeedCommand, VesselStateObservation
from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId
from scenegems_tool.vessel_stack.contracts.vessel_stack_config import EnvironmentConfig
from scenegems_tool.vessel_stack.run_up import (
    RUN_UP_ACCELERATION_SHARE,
    RUN_UP_HOLD_S,
    RunUpHandover,
    handed_over,
    hull_acceleration,
    reference_trajectories,
    run_up_duration_of,
    run_up_steps_of,
    speed_up,
    type_acceleration,
    with_run_up,
)
from scenegems_tool.vessel_stack.simulation_layers.gazebo.gz_lockstep_runner import hull_dynamics
from tests.scenegems_tool.vessel_stack.scenarios import SPEED, encounter_trajectories, make_vessel

# The encounters' vessels speed up at 0.8 of their 0.4 m/s^2 to 8 m/s: 25 s over 100 m, then 30 s over 240 m.
SPEED_UP_S = SPEED / (RUN_UP_ACCELERATION_SHARE * 0.4)
RUN_UP_S = SPEED_UP_S + RUN_UP_HOLD_S
RUN_UP_M = SPEED**2 / (2 * RUN_UP_ACCELERATION_SHARE * 0.4) + SPEED * RUN_UP_HOLD_S


def behind(state: ActorState, distance: float) -> Tuple[float, float]:
    return state.x - distance * math.cos(state.heading), state.y - distance * math.sin(state.heading)


class TestScenes:
    def test_every_vessel_starts_at_rest_behind_its_initial_state_and_reaches_it_with_the_others(self):
        trajectories = encounter_trajectories("head_on", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        assert run_up.duration_s == pytest.approx(RUN_UP_S) and run_up.steps == 55
        scenes = run_up.trajectories.scene_list
        assert len(scenes) == 55 + len(trajectories.scene_list) and scenes[55:] == trajectories.scene_list, "scenario time 0 is the generated initial scene"
        for vessel in trajectories.initial_scene.vessels:
            initial, start = trajectories.initial_scene[vessel], scenes[0][vessel]
            assert (start.x, start.y) == pytest.approx(behind(initial, RUN_UP_M))
            assert (start.speed, start.heading) == (0.0, initial.heading)
            last = scenes[54][vessel]
            assert (last.x, last.y) == pytest.approx(behind(initial, SPEED)) and last.speed == pytest.approx(SPEED), "a step before, at speed"

    def test_the_vessels_speed_up_and_then_hold_their_speed(self):
        trajectories = encounter_trajectories("head_on", 60)
        scenes = with_run_up(trajectories, 1.0, type_acceleration).trajectories.scene_list
        own = trajectories.initial_scene.vessels[0]
        speeds = [scene[own].speed for scene in scenes[:56]]
        assert all(later >= earlier for earlier, later in zip(speeds, speeds[1:])), "never slower"
        assert speeds[10] == pytest.approx(RUN_UP_ACCELERATION_SHARE * 0.4 * 10.0, abs=0.04), "0.8 of 0.4 m/s^2 for 10 s"
        hold = scenes[25][own]
        assert (hold.x, hold.y) == pytest.approx(behind(trajectories.initial_scene[own], SPEED * RUN_UP_HOLD_S)) and hold.speed == pytest.approx(SPEED)

    def test_a_vessel_with_a_shorter_run_up_waits_at_rest_at_its_start(self):
        """The overtaken vessel at 3 m/s needs 9.4 s and 30 s; it waits out the own ship's longer run-up at rest."""
        trajectories = encounter_trajectories("overtaking", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        target = trajectories.initial_scene.vessels[1]
        own_run, target_run = run_up.speed_ups[0], run_up.speed_ups[1]
        assert run_up.duration_s == pytest.approx(own_run.duration_s) and target_run.duration_s == pytest.approx(3.0 / 0.32 + RUN_UP_HOLD_S)
        start = behind(trajectories.initial_scene[target], target_run.distance)
        waiting = run_up.duration_s - target_run.duration_s
        for scene in run_up.trajectories.scene_list[: int(waiting) + 1]:
            assert (scene[target].x, scene[target].y) == pytest.approx(start) and scene[target].speed == 0.0
        assert run_up.trajectories.scene_list[int(waiting) + 1][target].speed > 0.0

    def test_vessels_at_rest_and_obstacles_stay_where_the_scene_has_them(self):
        own, resting = make_vessel(0, True), make_vessel(1, False)
        obstacle = ConcreteActor.from_dict({"id": 2, "type": "SmallIsland", "length": 30.0, "safety_radius": 30.0, "is_vessel": False})
        scene = ConcreteScene({own: ActorState(0.0, 0.0, SPEED, 0.0), resting: ActorState(500.0, 500.0, 0.0, 1.0), obstacle: ActorState(800.0, -300.0, 0.0, 0.0)})
        trajectories = TrajectoryBuilder.default_trajectory_from_scene(scene, 1, 30)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        assert set(run_up.speed_ups) == {0}
        assert all(scene[resting] == trajectories.initial_scene[resting] and scene[obstacle] == trajectories.initial_scene[obstacle] for scene in run_up.trajectories.scene_list)

    def test_a_scene_at_rest_has_no_run_up(self):
        scene = ConcreteScene({make_vessel(0, True): ActorState(0.0, 0.0, 0.0, 0.0)})
        trajectories = TrajectoryBuilder.default_trajectory_from_scene(scene, 1, 10)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        assert (run_up.steps, run_up.duration_s, run_up.trajectories) == (0, 0.0, trajectories)

    @pytest.mark.parametrize("dt, quantum", [(1.0, 15.0), (0.4, 30.0), (2.0, 30.0)])
    def test_the_run_up_is_a_whole_number_of_steps_and_of_the_trajectories_scenes(self, dt, quantum):
        """Scenario time 0 must be a step of the run and a scene of the trajectories (sampled every 15 s here)."""
        trajectories = TrajectoryBuilder.default_trajectory_from_scene(encounter_trajectories("head_on", 1).initial_scene, 15, 300)
        run_up = with_run_up(trajectories, dt, type_acceleration)
        assert run_up.duration_s >= RUN_UP_S and run_up.duration_s % quantum == pytest.approx(0.0) and run_up.duration_s - RUN_UP_S < quantum
        assert run_up.steps * dt == pytest.approx(run_up.duration_s)
        assert len(run_up.trajectories.scene_list) - len(trajectories.scene_list) == round(run_up.duration_s / 15)


class TestSpeedUp:
    def test_a_hull_speeds_up_as_far_as_its_thrust_outweighs_its_drag(self):
        """A large hull falls short of its type's acceleration, and the more so the faster it goes: the drag takes more and more of the thrust."""
        vessel = dataclasses.replace(make_vessel(0, True, length=266.0), _max_speed=12.86, _max_acceleration=0.06, _steering_type="rudder")
        limit = hull_acceleration(vessel, hull_dynamics(vessel, EnvironmentConfig.calm()))
        assert 0.0 < limit(12.0) < limit(6.0) < limit(0.0) <= 0.06
        small = make_vessel(1, False)
        assert hull_acceleration(small, hull_dynamics(small, EnvironmentConfig.calm()))(0.0) == pytest.approx(small.max_acceleration), "capped at the type's"
        assert speed_up(vessel, 12.0, limit).speed_up_s > speed_up(vessel, 12.0, type_acceleration(vessel)).speed_up_s

    def test_the_profile_covers_the_distance_of_its_speeds(self):
        vessel = make_vessel(0, True)
        run = speed_up(vessel, SPEED, type_acceleration(vessel))
        assert run.speed_up_s == pytest.approx(SPEED_UP_S) and run.distance == pytest.approx(RUN_UP_M)
        assert run.at(-1.0) == (0.0, 0.0) and run.at(run.duration_s) == (pytest.approx(run.distance), SPEED)

    def test_a_vessel_that_cannot_reach_its_initial_speed_is_refused(self):
        vessel = make_vessel(3, False)
        with pytest.raises(ValueError, match="vessel 3 cannot speed up to its initial speed 8.000 m/s: it reaches 4.000 m/s at most"):
            speed_up(vessel, SPEED, lambda speed: max(0.0, 0.4 * (1.0 - speed / 4.0)))


class Recording:
    """A participant that records what it is asked and answers with its own speed."""

    def __init__(self, participant_id: str, speed: float):
        self.participant_id = participant_id
        self.speed = speed
        self.seeds: List[int] = []
        self.requests: List[Tuple[StepRequest, float]] = []

    def start(self, seed: int) -> None:
        self.seeds.append(seed)

    def on_step(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        self.requests.append((request, observation.sim_time))
        return HeadingSpeedCommand(heading=0.0, speed=self.speed)

    def report(self):
        return {"from": self.participant_id}


class TestHandover:
    def test_the_follower_steers_the_run_up_and_the_asv_system_the_scenario_from_its_time_0(self):
        follower, asv_system = Recording("replay/0", 1.0), Recording("usv_navigation/0", 2.0)
        handover = RunUpHandover(follower, asv_system, 3, 0.5)
        handover.start(9)
        clock = LockstepClock(0.5, [handover.participant_id])
        vessel = make_vessel(0, True)
        speeds = []
        for _ in range(6):
            request = clock.request()
            observation = VesselStateObservation(sim_time=request.time, vessel=vessel, own_state=ActorState(0.0, 0.0, 0.0, 0.0), target_states={})
            speeds.append(handover.on_step(request, observation).speed)
            clock.advance([StepAck(handover.participant_id, request.index)])
        assert speeds == [1.0, 1.0, 1.0, 2.0, 2.0, 2.0]
        assert [(request.index, request.time) for request, _ in follower.requests] == [(0, 0.0), (1, 0.5), (2, 1.0)]
        assert [(request.index, request.time, request.target_time, sim_time) for request, sim_time in asv_system.requests] == [(0, 0.0, 0.5, 0.0), (1, 0.5, 1.0, 0.5), (2, 1.0, 1.5, 1.0)]
        assert handover.participant_id == "usv_navigation/0" and follower.seeds == asv_system.seeds == [9]
        assert handover.report() == {"from": "usv_navigation/0"}

    def test_the_run_ups_follower_guides_its_control_steps_and_the_asv_systems_command_holds(self):
        class Guiding(Recording):
            def guide(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
                return HeadingSpeedCommand(heading=0.5, speed=request.time)

        vessel = make_vessel(0, True)
        observation = VesselStateObservation(sim_time=0.0, vessel=vessel, own_state=ActorState(0.0, 0.0, 0.0, 0.0), target_states={})
        handover = RunUpHandover(Guiding("replay/0", 1.0), Guiding("usv_navigation/0", 2.0), 3, 0.5)
        assert handover.guide(StepRequest(2, 1.1, 1.2), observation) == HeadingSpeedCommand(heading=0.5, speed=1.1)
        assert handover.guide(StepRequest(3, 1.6, 1.7), observation) is None
        without = RunUpHandover(Recording("replay/0", 1.0), Guiding("usv_navigation/0", 2.0), 3, 0.5)
        assert without.guide(StepRequest(2, 1.1, 1.2), observation) is None, "a follower that commands scenario steps"


class TestRecord:
    def test_the_record_says_how_far_each_vessel_arrived_from_its_initial_state(self):
        trajectories = encounter_trajectories("head_on", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        own, target = trajectories.initial_scene.vessels
        arrived = {0: ActorState(3.0, 4.0, SPEED - 0.25, math.radians(2.0)), 1: trajectories.initial_scene[target]}
        record = run_up.record(trajectories.initial_scene, arrived)
        assert (record["duration_s"], record["steps"]) == (pytest.approx(RUN_UP_S), 55)
        assert record["arrival"]["0"] == {"position_error_m": pytest.approx(5.0), "speed_error": pytest.approx(-0.25), "heading_error_deg": pytest.approx(2.0)}
        assert record["arrival"]["1"] == {"position_error_m": 0.0, "speed_error": 0.0, "heading_error_deg": 0.0}


class TestRunnersHelpers:
    def test_the_run_up_must_be_made_for_the_runs_step(self):
        trajectories = encounter_trajectories("head_on", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        assert (run_up_steps_of(None, 0.5), run_up_steps_of(run_up, 1.0)) == (0, 55)
        with pytest.raises(ValueError, match="the run-up was made for a step of 1.0 s, the run steps 0.5 s"):
            run_up_steps_of(run_up, 0.5)

    def test_a_replay_follows_the_run_up_and_an_asv_system_gets_the_scenario(self):
        trajectories = encounter_trajectories("head_on", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        assert reference_trajectories(trajectories, run_up, AsvSystemId.REPLAY) is run_up.trajectories
        assert reference_trajectories(trajectories, run_up, AsvSystemId.MOOS_IVP) is trajectories
        assert reference_trajectories(trajectories, None, AsvSystemId.REPLAY) is trajectories
        assert run_up_duration_of(run_up, AsvSystemId.REPLAY) == pytest.approx(RUN_UP_S), "scenario time 0 on the replay's clock"
        assert run_up_duration_of(run_up, AsvSystemId.MOOS_IVP) == run_up_duration_of(None, AsvSystemId.REPLAY) == 0.0

    def test_only_an_asv_system_behind_a_run_up_is_handed_over(self):
        trajectories = encounter_trajectories("head_on", 60)
        run_up = with_run_up(trajectories, 1.0, type_acceleration)
        vessel = trajectories.initial_scene.vessels[0]
        participant = Recording("moos_ivp/0", 2.0)
        handover = handed_over(participant, vessel, AsvSystemId.MOOS_IVP, run_up, ReplayFollower)
        assert isinstance(handover, RunUpHandover) and handover.asv_system is participant and handover.run_up_steps == 55
        assert handover.follower.reference_state(0.0) == run_up.trajectories.initial_scene[vessel], "the follower's reference is the run-up"
        assert handed_over(participant, vessel, AsvSystemId.REPLAY, run_up, ReplayFollower) is participant
        assert handed_over(participant, vessel, AsvSystemId.MOOS_IVP, None, ReplayFollower) is participant
