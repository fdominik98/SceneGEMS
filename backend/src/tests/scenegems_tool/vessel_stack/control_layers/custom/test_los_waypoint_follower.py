"""LosWaypointFollower: the replay route of the custom controller, steered by the path's geometry and paced by its timing."""

import dataclasses
import math

import pytest

from concrete_level.models.actor_state import ActorState
from scenegems_tool.vessel_stack.contracts.clock import StepRequest
from scenegems_tool.vessel_stack.contracts.ports import VesselStateObservation
from scenegems_tool.vessel_stack.control_layers.custom.los_waypoint_follower import (
    CATCH_UP_S,
    LOOKAHEAD_LAGS,
    MAX_DRIFT_CORRECTION,
    MIN_LOOKAHEAD_S,
    LosWaypointFollower,
)
from scenegems_tool.vessel_stack.control_layers.custom.twin_thrust_autopilot import AutopilotGains
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_dynamics import derive_vessel_dynamics
from tests.scenegems_tool.vessel_stack.scenarios import make_vessel

VESSEL = make_vessel(0, True, length=10.0, max_speed=8.0, max_angular_speed=0.5)
GAINS = AutopilotGains.from_dynamics(derive_vessel_dynamics(VESSEL, 0.0, {}), VESSEL, 0.1)
LOOKAHEAD_S = max(MIN_LOOKAHEAD_S, LOOKAHEAD_LAGS * GAINS.heading_lag_s)


def east(count=60, speed=4.0):
    return [ActorState(x=speed * t, y=0.0, speed=speed, heading=0.0) for t in range(count)]


def corner(speed=4.0):
    """40 s east, then 40 s north, one state per second."""
    states = [ActorState(x=speed * t, y=0.0, speed=speed, heading=0.0) for t in range(41)]
    states += [ActorState(x=speed * 40, y=speed * t, speed=speed, heading=math.pi / 2) for t in range(1, 41)]
    return states


def follow(states, vessel=VESSEL, gains=GAINS, **kwargs):
    return LosWaypointFollower(vessel, states, 1.0, gains, **kwargs)


def step(follower, time, x, y, dt=1.0):
    observation = VesselStateObservation(sim_time=time, vessel=VESSEL, own_state=ActorState(x, y, 4.0, 0.0), target_states={})
    return follower.on_step(StepRequest(index=int(time), time=time, target_time=time + dt), observation)


class TestConstruction:
    def test_a_mission_needs_two_waypoints(self):
        with pytest.raises(ValueError, match="at least two reference states"):
            follow(east(1))

    def test_the_time_step_must_be_positive(self):
        with pytest.raises(ValueError, match="reference_time_step must be positive"):
            LosWaypointFollower(VESSEL, east(), 0.0, GAINS)

    def test_participant_id_names_the_vessel(self):
        assert follow(east()).participant_id == "replay/0"

    def test_a_vessel_at_rest_holds_its_heading(self):
        follower = follow([ActorState(5.0, 6.0, 0.0, 1.2)] * 4)
        command = step(follower, 2.0, 5.0, 6.0)
        assert command.heading == pytest.approx(1.2) and command.speed == 0.0


class TestHeading:
    def test_on_the_path_it_steers_the_legs_course(self):
        assert step(follow(east()), 10.0, 40.0, 0.0).heading == 0.0

    def test_left_of_the_path_it_turns_right_and_right_of_it_left(self):
        assert step(follow(east(), integral_factor=None), 10.0, 40.0, 3.0).heading < 0
        assert step(follow(east(), integral_factor=None), 10.0, 40.0, -3.0).heading > 0

    def test_line_of_sight_over_the_lookahead(self):
        command = step(follow(east(speed=4.0), integral_factor=None), 10.0, 40.0, 2.0)
        assert command.heading == pytest.approx(-math.atan2(2.0, LOOKAHEAD_S * 4.0))

    def test_the_lookahead_is_slower_than_the_heading_it_commands(self):
        """Twice the heading lag of travel at the reference's speed: a hull whose heading takes 42 s to follow looks 84 s ahead."""
        sluggish = dataclasses.replace(GAINS, heading_p=1.5 / 42.0)
        assert sluggish.heading_lag_s == pytest.approx(42.0)
        command = step(follow(east(speed=4.0), gains=sluggish, integral_factor=None), 10.0, 40.0, 2.0)
        assert command.heading == pytest.approx(-math.atan2(2.0, 84.0 * 4.0))

    def test_a_hull_that_turns_at_once_still_looks_ahead(self):
        agile = dataclasses.replace(GAINS, heading_p=100.0)
        command = step(follow(east(speed=4.0), gains=agile, integral_factor=None), 10.0, 40.0, 2.0)
        assert command.heading == pytest.approx(-math.atan2(2.0, MIN_LOOKAHEAD_S * 4.0))

    def test_the_corner_is_turned_where_the_path_turns_not_where_the_reference_is_in_time(self):
        """A vessel 100 m behind still follows the eastbound leg, while the reference is already northbound."""
        follower = follow(corner(), integral_factor=None)
        assert follower.path.half_width < 100.0
        assert step(follower, 50.0, 60.0, 0.0).heading == 0.0

    def test_the_position_on_the_path_only_moves_forward(self):
        follower = follow(corner())
        _, beyond = follower.path_position(160.0, 60.0)
        assert beyond == pytest.approx(220.0, abs=1.0)
        _, held = follower.path_position(60.0, 0.0)
        assert held >= beyond - follower.path.spacing, "a point behind does not take it back"

    def test_the_turn_is_led_by_the_heading_error_that_gives_the_paths_turn_rate(self):
        follower = follow(corner(), integral_factor=None)
        (x, y), length = _point_before(follower, 160.0 - 0.3 * follower.path.half_width)
        turn_rate = follower.path.curvature(length) * 4.0
        assert turn_rate > 0.0, "it turns before the reference's corner"
        command = step(follower, 40.0, x, y)
        lead = GAINS.heading_lead(turn_rate, GAINS.yaw_authority(4.0))
        assert GAINS.turn_rate_demand(lead, GAINS.yaw_authority(4.0)) == pytest.approx(turn_rate), "the autopilot demands the path's turn rate"
        assert command.heading == pytest.approx(follower.path.course(length) + lead)

    def test_nothing_of_the_scenario_is_turned_into_before_its_time_0(self):
        """A turn right at scenario time 0 (40 s on the run-up's clock): the vessel arrives there on the initial heading."""
        early, late = follow(corner(), integral_factor=None), follow(corner(), integral_factor=None, run_up_s=40.0)
        before = 160.0 - 2.0 * late.path.spacing
        assert step(early, 39.0, before, 0.0).heading > 0.05
        assert step(late, 39.0, before, 0.0).heading == pytest.approx(0.0, abs=1e-12)

    def test_on_a_straight_leg_the_integral_adds_to_the_error(self):
        follower = follow(east(), integral_factor=2.0)
        step(follower, 9.0, 36.0, 2.0)
        assert follower.cross_track_integral == 0.0, "no time has passed yet"
        command = step(follower, 10.0, 40.0, 2.0)
        integral = follower.cross_track_integral
        assert integral == pytest.approx(2.0 * 1.0 * 4.0 / (2.0 * LOOKAHEAD_S * 4.0))
        assert command.heading == pytest.approx(-math.atan2(2.0 + integral, LOOKAHEAD_S * 4.0))

    def test_the_integral_takes_the_time_between_the_calls(self):
        per_second, per_control_step = follow(east(), integral_factor=2.0), follow(east(), integral_factor=2.0)
        for index in range(11):
            step(per_second, float(index), 4.0 * index, 2.0)
        for index in range(101):
            step(per_control_step, 0.1 * index, 0.4 * index, 2.0, dt=0.1)
        assert per_control_step.cross_track_integral == pytest.approx(per_second.cross_track_integral)

    def test_the_integral_holds_while_the_path_turns(self):
        follower = follow(corner(), integral_factor=2.0)
        for time in (10.0, 11.0):
            step(follower, time, 4.0 * time, 1.0)
        integral = follower.cross_track_integral
        assert integral > 0.0
        step(follower, 40.0, 159.0, 1.0)
        assert follower.cross_track_integral == integral

    def test_the_integral_corrects_a_standing_offset_up_to_the_limit(self):
        follower = follow(east(count=4000))
        headings = [step(follower, float(t), 4.0 * t, 1.0).heading for t in range(1, 3990)]
        assert headings[50] < headings[0] < 0
        assert follower.cross_track_integral == pytest.approx(LOOKAHEAD_S * 4.0 * math.tan(MAX_DRIFT_CORRECTION))


def _point_before(follower, length):
    """The sample of the follower's path before this length: its point and its own length."""
    sample = int((length - follower.path._lengths[0]) / follower.path.spacing)
    return follower.path._points[sample], follower.path._lengths[sample]


class TestSpeed:
    def test_on_time_it_commands_the_reference_speed(self):
        assert step(follow(east()), 10.0, 40.0, 0.0).speed == 4.0

    def test_behind_the_reference_it_catches_up_and_ahead_it_slows_down(self):
        assert step(follow(east(), catch_up_s=10.0), 10.0, 30.0, 0.0).speed == pytest.approx(5.0)
        assert step(follow(east(), catch_up_s=10.0), 10.0, 50.0, 0.0).speed == pytest.approx(3.0)

    def test_by_default_it_catches_up_gently(self):
        assert step(follow(east()), 10.0, 34.0, 0.0).speed == pytest.approx(4.0 + 6.0 / CATCH_UP_S)

    def test_a_large_gap_closes_no_faster_than_the_vessel_can_brake(self):
        """20 m behind at 0.05 m/s^2: sqrt(0.05 * 20) = 1 m/s extra, not the 2 m/s of closing it in catch_up_s."""
        sluggish = make_vessel(0, True, length=10.0, max_speed=8.0, max_angular_speed=0.5, max_acceleration=0.05)
        assert step(follow(east(), vessel=sluggish, catch_up_s=10.0), 10.0, 20.0, 0.0).speed == pytest.approx(5.0)

    def test_speed_stays_within_zero_and_the_vessels_maximum(self):
        assert step(follow(east()), 10.0, -500.0, 0.0).speed == VESSEL.max_speed
        assert step(follow(east()), 10.0, 900.0, 0.0).speed == 0.0

    def test_the_speed_is_the_references_in_the_middle_of_the_step(self):
        speeding = [ActorState(x=0.5 * t * t, y=0.0, speed=float(t), heading=0.0) for t in range(10)]
        follower = follow(speeding)
        assert step(follower, 4.0, follower.reference_arc(4.0), 0.0, dt=0.2).speed == pytest.approx(4.1)

    def test_beyond_the_last_waypoint_the_last_leg_extends(self):
        command = step(follow(east(count=10), catch_up_s=10.0), 30.0, 100.0, 0.0)
        assert command.heading == 0.0
        assert command.speed == 0.0


def test_guide_gives_the_setpoint_of_a_control_step():
    stepped, guided = follow(corner()), follow(corner())
    for index in range(300):
        time, x = 0.1 * index, 0.4 * index - 1.0
        observation = VesselStateObservation(sim_time=time, vessel=VESSEL, own_state=ActorState(x, 0.5, 4.0, 0.0), target_states={})
        request = StepRequest(index=index // 100, time=time, target_time=time + 0.1)
        assert guided.guide(request, observation) == stepped.on_step(request, observation)


def test_start_resets_the_position_and_the_integral():
    follower = follow(corner())
    for time in (45.0, 46.0):
        step(follower, time, 160.0, 4.0 * (time - 40.0))
    step(follower, 60.0, 159.0, 80.0)
    step(follower, 61.0, 159.0, 84.0)
    assert follower.cross_track_integral != 0.0
    follower.start(7)
    assert follower.cross_track_integral == 0.0
    assert follower.path_position(0.0, 0.0)[1] == pytest.approx(0.0, abs=1e-9)


def test_the_same_steps_after_start_give_the_same_commands():
    follower = follow(corner())
    path = [(float(t), 4.0 * min(t, 40) - 1.0, 4.0 * max(t - 40, 0) + 0.5) for t in range(1, 70)]
    first = [step(follower, t, x, y) for t, x, y in path]
    follower.start(0)
    assert [step(follower, t, x, y) for t, x, y in path] == first
