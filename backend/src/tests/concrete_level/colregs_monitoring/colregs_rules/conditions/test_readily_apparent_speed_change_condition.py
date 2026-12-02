"""Rule 8(b) readily apparent speed change: the 70 s count from the change, and a change that was apparent stays so."""

from types import SimpleNamespace

import pytest

from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.readily_apparent_speed_change_condition import ReadilyApparentSpeedChangeCondition
from concrete_level.colregs_monitoring.maneuver import SpeedChange
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import constants

A, B = make_vessel(0, True), make_vessel(1, False)
AA, AB = Relation(A, A), Relation(A, B)
UNKNOWN, FAILED = COLREGSRuleResult.UNKNOWN, COLREGSRuleResult.FAILED
CONDITION = ReadilyApparentSpeedChangeCondition(AA, A, constants())
WINDOW = constants().READILY_APPARENT_COURSE_CHANGE_TIME


def scene(speed_change=None, encounter=COLREGSType.HEAD_ON, passed=False):
    return SimpleNamespace(
        situation_context_set={AB: SimpleNamespace(situation_type=encounter)},
        colregs_state_set={AB: SimpleNamespace(actors_passed_each_other=passed)},
        maneuver_state_set={AA: SimpleNamespace(speed_change=speed_change)},
    )


def failed_after(diffs, **current):
    """The second after which the rule first fails for a maneuver with these speed changes per second, None when it never does."""
    change = SpeedChange(0.0, 0.0, [], constants(), 1.0)
    for second, diff in enumerate(diffs, start=1):
        change = change.step(diff, 1.0, slide_time_window=second > WINDOW)
        if CONDITION.condition(scene(**current), scene(change)) is FAILED:
            return second
    return None


SMALL = [0.1] * 8  # 0.8 m/s, detected in the sixth second
APPARENT = [0.1] * 12  # 1.2 m/s
HELD = [0.0] * 300


def test_a_change_that_stays_small_fails_once_its_time_is_over():
    assert failed_after(SMALL + HELD) == 5 + WINDOW


def test_a_change_that_is_never_detected_is_no_change():
    assert failed_after([0.04] * 10 + HELD) is None


def test_an_apparent_change_that_is_held_longer_than_the_window_passes():
    assert failed_after(APPARENT + HELD) is None


def test_a_change_late_in_a_maneuver_gets_its_whole_time():
    """The maneuver is older than the window when the change begins; it used to fail in the first step it was detected in."""
    assert failed_after([0.0] * 200 + APPARENT + HELD) is None
    assert failed_after([0.0] * 200 + SMALL + HELD) == 205 + WINDOW


def test_a_change_that_becomes_apparent_only_after_its_time_fails():
    assert failed_after([0.6] + [0.0] * (WINDOW + 10) + [0.6] * 2) == WINDOW


@pytest.mark.parametrize("current", [{"encounter": COLREGSType.OTHER}, {"passed": True}])
def test_it_is_not_judged_while_no_encounter_is_running(current):
    assert failed_after(SMALL + HELD, **current) is None


def test_it_suggests_nothing():
    assert CONDITION.maneuver_suggestions(scene(), 1) == {}
