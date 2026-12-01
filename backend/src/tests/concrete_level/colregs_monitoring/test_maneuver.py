"""SpeedChange of maneuver.py with the default constants: the band within which a speed change goes unnoticed."""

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
