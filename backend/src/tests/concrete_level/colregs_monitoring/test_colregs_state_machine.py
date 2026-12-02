"""COLREGSStateMachine.get_largest_alterations: how far each actor altered course and speed during its encounter."""

import math
from types import SimpleNamespace

import pytest

from concrete_level.colregs_monitoring.colregs_state_machine import COLREGSStateMachine
from concrete_level.models.actor_state import ActorState
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, SPEED, TARGET, scripted_run

A, B = make_vessel(0, True), make_vessel(1, False)


def largest(heading=0.0, speed=10.0, carried=(0.0, 0.0, 0.0), new=False, start_speed=10.0, start_heading=0.0):
    """(right and left in degrees, share of the speed taken off) of A after a scene with this heading in degrees and speed."""
    start = {A: ActorState(0.0, 0.0, start_speed, math.radians(start_heading)), B: ActorState(0.0, 0.0, 5.0, 0.0)}
    scene = {A: ActorState(0.0, 0.0, speed, math.radians(heading)), B: start[B]}
    state = SimpleNamespace(actors_largest_right_alteration={A: math.radians(carried[0])}, actors_largest_left_alteration={A: math.radians(carried[1])}, actors_largest_slow_down={A: carried[2]})
    result = COLREGSStateMachine.get_largest_alterations(SimpleNamespace(actors=[A, B], start_scene=start), state, scene, new)
    right, left, slow_down = result["actors_largest_right_alteration"], result["actors_largest_left_alteration"], result["actors_largest_slow_down"]
    assert (right[B], left[B], slow_down[B]) == (0.0, 0.0, 0.0)
    return math.degrees(right[A]), math.degrees(left[A]), slow_down[A]


def test_each_side_is_kept_on_its_own():
    assert largest(heading=12.0) == pytest.approx((0.0, 12.0, 0.0))
    assert largest(heading=-12.0) == pytest.approx((12.0, 0.0, 0.0))
    assert largest(heading=-5.0, carried=(3.0, 12.0, 0.0)) == pytest.approx((5.0, 12.0, 0.0))


def test_the_largest_one_stays_after_the_vessel_has_returned():
    assert largest(carried=(20.0, 8.0, 0.5)) == pytest.approx((20.0, 8.0, 0.5))


def test_the_turn_is_measured_across_the_wrap_of_the_heading():
    assert largest(heading=-175.0, start_heading=175.0) == pytest.approx((0.0, 10.0, 0.0))


def test_the_slow_down_is_a_share_of_the_speed_the_encounter_began_with():
    assert largest(speed=6.0) == pytest.approx((0.0, 0.0, 0.4))
    assert largest(speed=12.0) == pytest.approx((0.0, 0.0, 0.0)), "speeding up is none"


def test_a_vessel_at_rest_cannot_slow_down():
    assert largest(speed=0.0, start_speed=0.0) == pytest.approx((0.0, 0.0, 0.0))


def test_a_new_encounter_starts_from_nothing():
    assert largest(heading=2.0, carried=(20.0, 30.0, 0.5), new=True) == pytest.approx((0.0, 2.0, 0.0))


def test_a_run_carries_them_in_the_state_of_the_encounter():
    """A head-on encounter in which the own ship turns 20 degrees to starboard and back."""
    results = scripted_run(
        ActorState(0.0, 0.0, SPEED, 0.0),
        ActorState(6000.0, 0.0, SPEED, math.pi),
        100,
        own_turn=lambda t: -math.radians(1.0) if 10 <= t < 30 else math.radians(1.0) if 60 <= t < 80 else 0.0,
    )
    (relation,) = results[0].colregs_state_set
    first, turned, back = (results[t].colregs_state_set[relation] for t in (0, 50, 99))
    assert first.actors_largest_right_alteration == {}
    for state in (turned, back):
        assert math.degrees(state.actors_largest_right_alteration[OWN_SHIP]) == pytest.approx(20.0)
        assert state.actors_largest_left_alteration[OWN_SHIP] == pytest.approx(0.0, abs=1e-9)
        assert state.actors_largest_right_alteration[TARGET] == pytest.approx(0.0, abs=1e-9)
