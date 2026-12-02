"""TurnablePath: a reference's corners smoothed until the hull can turn along them, and nothing else of it."""

import math

import numpy as np
import pytest

from concrete_level.models.actor_state import ActorState
from scenegems_tool.vessel_stack.control_layers.custom.turnable_path import TurnablePath, _smoothed

SPEED = 10.0
TURN = math.radians(30.0)
SAMPLE_S = 0.5
MAX_TURN_RATE = 0.02  # rad/s
YAW_ACCELERATION = 3e-4  # rad/s^2
CORNER_M = 2000.0


def acceleration(speed: float) -> float:
    del speed
    return YAW_ACCELERATION


def legs(turns, leg_s=200, speed=SPEED, dt=10.0):
    """Straight legs of leg_s with these course changes between them, a state every dt."""
    x, y, heading = 0.0, 0.0, 0.0
    states = []
    for turn in (*turns, None):
        for _ in range(int(leg_s / dt)):
            states.append(ActorState(x, y, speed, heading))
            x, y = x + speed * dt * math.cos(heading), y + speed * dt * math.sin(heading)
        heading += turn or 0.0
    states.append(ActorState(x, y, speed, states[-1].heading))
    return states


def turnable(states, start=0.0, max_turn_rate=MAX_TURN_RATE, yaw_acceleration=acceleration):
    return TurnablePath(states, SAMPLE_S, max_turn_rate, yaw_acceleration, start=start)


def test_a_straight_reference_is_left_exactly_where_it_is():
    path = turnable(legs([]))
    assert path.half_width == 0.0
    for length in (-300.0, 0.0, 1234.5, 2000.0, 2500.0):
        assert path.course(length) == 0.0 and path.curvature(length) == 0.0
    assert path.project(700.0, 3.0)[1:] == pytest.approx((3.0, 700.0))
    assert path.project(700.0, -3.0)[1] == pytest.approx(-3.0)


def test_a_turn_stays_within_the_hulls_turn_rate_and_yaw_acceleration():
    path = turnable(legs([TURN]))
    lengths = np.arange(0.0, 4000.0, 1.0)
    turn_rate = np.array([path.curvature(length) for length in lengths]) * SPEED
    assert 0.0 < turn_rate.max() <= MAX_TURN_RATE
    assert np.abs(np.gradient(turn_rate, 1.0) * SPEED).max() <= YAW_ACCELERATION * 1.001
    assert turn_rate.min() > -1e-9, "it turns one way only"


def test_the_smoothing_is_the_narrowest_the_hull_can_turn_along():
    """The fastest turn under a yaw acceleration a turns up and down again: 30 degrees in 2 sqrt(turn / a) seconds."""
    path = turnable(legs([TURN]))
    assert 2.0 * path.half_width / SPEED == pytest.approx(2.0 * math.sqrt(TURN / YAW_ACCELERATION), rel=0.15)


def test_a_sluggish_hull_gets_a_wider_turn():
    agile, sluggish = turnable(legs([TURN])), turnable(legs([TURN]), yaw_acceleration=lambda speed: YAW_ACCELERATION / 4.0)
    assert sluggish.half_width == pytest.approx(2.0 * agile.half_width, rel=0.2)


def test_the_turn_rate_limit_alone_widens_the_turn_too():
    path = turnable(legs([TURN]), max_turn_rate=0.005, yaw_acceleration=lambda speed: 1.0)
    turn_rate = np.array([path.curvature(length) for length in np.arange(0.0, 4000.0, 1.0)]) * SPEED
    assert 0.004 < turn_rate.max() <= 0.005


def test_the_turn_starts_before_the_corner_and_comes_out_on_the_next_leg():
    path = turnable(legs([TURN]))
    assert path.course(CORNER_M - path.half_width - 20.0) == pytest.approx(0.0, abs=1e-12)
    assert path.course(CORNER_M - 0.5 * path.half_width) > 0.01
    assert path.course(CORNER_M) == pytest.approx(TURN / 2.0, rel=0.02)
    assert path.course(CORNER_M + path.half_width + 20.0) == pytest.approx(TURN)
    sample, cross_track, length = path.project(CORNER_M + 1000.0 * math.cos(TURN), 1000.0 * math.sin(TURN))
    assert abs(cross_track) < 1e-6 and length == pytest.approx(CORNER_M + 1000.0)


def test_positions_are_lengths_of_the_reference():
    """The smoothed turn is shorter than the reference's corner, but a leg beyond it keeps its lengths, so the timing applies."""
    path = turnable(legs([TURN, -TURN]))
    x, y = CORNER_M + 1000.0 * math.cos(TURN), 1000.0 * math.sin(TURN)
    assert path.project(x, y)[2] == pytest.approx(CORNER_M + 1000.0)


def test_the_width_is_that_of_the_fastest_turn():
    """One width for the whole path: the turn at 10 m/s sets it, and the same turn on a leg at 5 m/s is within the limits too."""
    slow = legs([TURN], speed=5.0)
    fast = turnable(legs([TURN]))
    assert turnable(slow).half_width == pytest.approx(fast.half_width / 2.0, rel=0.15), "the same time at half the speed"


class TestStart:
    def test_nothing_is_averaged_across_the_start(self):
        """The corner is right at scenario time 0: up to it the path is the reference's own straight line."""
        path = turnable(legs([TURN]), start=CORNER_M)
        for length in (0.0, 1500.0, CORNER_M - 2.0 * path.spacing):
            assert path.course(length) == 0.0 and path.curvature(length) == 0.0
        assert path.course(CORNER_M + 2.0 * path.spacing) == pytest.approx(TURN, abs=1e-9)

    def test_a_turn_soon_after_the_start_is_smoothed_as_far_as_the_start(self):
        free, clear = turnable(legs([TURN])), turnable(legs([TURN]), start=CORNER_M - 100.0)
        assert free.half_width == clear.half_width > 100.0
        assert free.course(CORNER_M - 100.0) > 0.01
        assert clear.course(CORNER_M - 100.0) == pytest.approx(0.0, abs=1e-12), "the initial heading"
        assert 0.01 < clear.course(CORNER_M - 30.0) < TURN, "but the turn still starts before its corner"

    def test_a_turn_far_behind_the_start_is_the_same_with_and_without_it(self):
        free, clear = turnable(legs([TURN])), turnable(legs([TURN]), start=500.0)
        for length in np.arange(1000.0, 3500.0, 50.0):
            assert clear.course(length) == pytest.approx(free.course(length), abs=1e-12)

    def test_the_run_up_does_not_widen_the_turns(self):
        """A hull has next to no yaw authority while it speeds up from rest; that says nothing about the scenario's turns."""
        speeding = [ActorState(0.05 * t * t, 0.0, 0.1 * t, 0.0) for t in range(0, 101, 10)]
        scenario = [ActorState(state.x + 500.0, state.y, state.speed, state.heading) for state in legs([TURN])]
        authority = lambda speed: YAW_ACCELERATION * min((max(speed, 1.0) / SPEED) ** 2, 1.0)  # noqa: E731
        with_run_up = turnable(speeding[:-1] + scenario, start=500.0, yaw_acceleration=authority)
        assert with_run_up.half_width == pytest.approx(turnable(legs([TURN]), yaw_acceleration=authority).half_width, rel=0.15)


class TestEnds:
    def test_a_reference_that_ends_in_a_turn_does_not_widen_it(self):
        ends_in_a_turn = legs([TURN])[:22]  # the corner is one state before the end
        assert turnable(ends_in_a_turn).half_width == pytest.approx(turnable(legs([TURN])).half_width, rel=0.15)

    def test_beyond_its_ends_the_path_goes_straight_on(self):
        path = turnable(legs([TURN]))
        assert path.course(-100.0) == 0.0 and path.course(9000.0) == pytest.approx(TURN)
        assert path.project(-50.0, 2.0)[1:] == pytest.approx((2.0, -50.0))

    def test_a_vessel_at_rest_stays_on_its_heading(self):
        path = turnable([ActorState(3.0, 4.0, 0.0, 0.7)] * 5)
        assert path.course(0.0) == 0.7 and path.curvature(0.0) == 0.0
        assert path.project(3.0, 4.0)[1:] == pytest.approx((0.0, 0.0))

    def test_a_stop_on_the_way_is_passed(self):
        states = legs([TURN])
        states = states[:5] + [states[5]] * 4 + states[5:]
        path = turnable(states)
        assert path.course(3500.0) == pytest.approx(TURN)

    def test_a_turn_no_hull_could_make_ends_the_search(self):
        path = turnable(legs([TURN]), yaw_acceleration=lambda speed: 1e-9)
        assert path.half_width == pytest.approx(300.0 * SPEED, rel=0.01)


def test_the_projection_moves_forward_past_a_corner_the_vessel_is_outside_of():
    path = turnable(legs([math.pi / 2.0]), start=CORNER_M)  # a sharp corner
    sample, cross_track, length = path.project(CORNER_M + 100.0, -100.0)  # right of the second leg and beyond the first
    assert length == pytest.approx(CORNER_M, abs=2.0 * path.spacing)
    assert cross_track < 0.0
    later, _, farther = path.project(CORNER_M + 60.0, 300.0, sample)
    assert later > sample and farther == pytest.approx(CORNER_M + 300.0, abs=1.0)


def test_smoothing_is_the_triangular_average():
    rng = np.random.default_rng(5)
    points = np.cumsum(rng.normal(size=(60, 2)), axis=0)
    half = 7
    weights = half - np.abs(np.arange(-half + 1, half))
    expected = np.stack([np.convolve(points[:, axis], weights / weights.sum(), mode="valid") for axis in (0, 1)], axis=1)
    assert _smoothed(points, half)[half - 1 : -(half - 1)] == pytest.approx(expected)
    assert _smoothed(points, 0) == pytest.approx(points)
