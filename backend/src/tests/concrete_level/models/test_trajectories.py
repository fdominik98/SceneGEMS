"""Trajectories: how many steps a run takes to reach the last scene."""

import pytest

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.trajectories import Trajectories
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP


def trajectories(scenes: int, time_step: int) -> Trajectories:
    return Trajectories(time_step=time_step, scene_list=[ConcreteScene({OWN_SHIP: ActorState(8.0 * time_step * index, 0.0, 8.0, 0.0)}) for index in range(scenes)])


def test_a_step_that_divides_the_timespan_ends_on_the_last_scene():
    assert trajectories(146, 15).timespan == 2175
    assert trajectories(146, 15).steps_to_last_scene(15) == 145
    assert trajectories(146, 15).steps_to_last_scene(1) == 2175


def test_a_step_that_does_not_divide_the_timespan_reaches_past_the_last_scene():
    # Rounding to the nearest step ended at 2172 s, short of the last scene at 2175 s.
    steps = trajectories(146, 15).steps_to_last_scene(6)
    assert steps == 363 and steps * 6 >= 2175 > (steps - 1) * 6


def test_a_whole_number_of_steps_in_floating_point_is_that_many_steps():
    assert trajectories(146, 15).steps_to_last_scene(0.1) == 21750


def test_a_single_scene_takes_no_step():
    assert trajectories(1, 15).steps_to_last_scene(1) == 0


@pytest.mark.parametrize("dt", [0, -1])
def test_a_step_must_be_positive(dt):
    with pytest.raises(ValueError):
        trajectories(2, 15).steps_to_last_scene(dt)
