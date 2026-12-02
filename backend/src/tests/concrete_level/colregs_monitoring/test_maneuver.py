"""SpeedChange of maneuver.py with the default constants: the band within which a speed change goes unnoticed, and its history within a maneuver."""

import math

import pytest

from concrete_level.colregs_monitoring.maneuver import SpeedChange
from tests.concrete_level.colregs_monitoring.monitor_runs import constants


def speed_change(total: float, steps: int = 10) -> SpeedChange:
    """A speed change of total m/s spread evenly over steps one-second steps."""
    change = SpeedChange(0.0, 0.0, [], constants(), 1.0)
    for _ in range(steps):
        change = change.step(total / steps, 1.0, slide_time_window=False)
    return change


@pytest.mark.parametrize("total, detected", [(0.1, False), (0.45, False), (-0.45, False), (0.6, True), (-0.6, True)])
def test_a_speed_change_of_up_to_half_a_metre_per_second_goes_unnoticed(total, detected):
    assert speed_change(total).speed_change_detected_since_start is detected


def test_the_undetectable_speed_step_is_the_band_spread_over_the_persistence_time():
    assert (constants().UNDETECTABLE_SPEED_CHANGE, constants().UNDETECTABLE_HEADING_PERSISTENCE_TIME) == (0.5, 10)
    assert SpeedChange(0.0, 0.0, [], constants(), 1.0).undetectable_step == pytest.approx(0.05)


def test_the_undetectable_heading_change_stays_at_two_degrees():
    assert constants().UNDETECTABLE_HEADING_CHANGE == pytest.approx(math.radians(2.0))


def sequence(diffs, time_step: float = 1.0, window: int = 70) -> SpeedChange:
    """A maneuver that changes speed by each of diffs in turn; the time window slides once it covers window steps."""
    change = SpeedChange(0.0, 0.0, [], constants(), time_step)
    for index, diff in enumerate(diffs):
        change = change.step(diff, time_step, slide_time_window=index >= window)
    return change


def test_no_time_passes_while_no_change_is_detected():
    change = sequence([0.0] * 100 + [0.04] * 10)
    assert (change.time_since_detected, change.has_been_readily_apparent) == (0.0, False)


def test_the_time_is_counted_from_the_start_of_the_step_the_change_is_detected_in():
    assert sequence([0.0] * 100 + [0.6]).time_since_detected == 1.0
    assert sequence([0.0] * 100 + [0.6] + [0.0] * 9).time_since_detected == 10.0
    assert sequence([0.0] * 10 + [0.6, 0.0], time_step=10.0).time_since_detected == 20.0


def test_the_time_goes_on_when_the_speed_returns_to_what_it_was():
    assert sequence([0.6, -0.6] + [0.0] * 8).time_since_detected == 10.0


def test_a_change_that_was_readily_apparent_stays_so_after_it_left_the_window():
    change = sequence([0.1] * 12 + [0.0] * 200)
    assert not change.is_readily_apparent_since_readily_apparent_time
    assert change.has_been_readily_apparent


def test_a_change_below_the_readily_apparent_one_never_becomes_it():
    assert not sequence([0.1] * 9 + [0.0] * 200).has_been_readily_apparent


def test_a_new_maneuver_starts_its_own_history():
    held = sequence([0.1] * 12 + [0.0] * 50)
    assert held.has_been_readily_apparent
    assert (held.reset().time_since_detected, held.reset().has_been_readily_apparent) == (0.0, False)


def test_the_step_a_new_maneuver_begins_with_counts_for_it():
    change = sequence([0.0] * 50 + [1.2])
    assert (change.reset().time_since_detected, change.reset().has_been_readily_apparent) == (1.0, True)
