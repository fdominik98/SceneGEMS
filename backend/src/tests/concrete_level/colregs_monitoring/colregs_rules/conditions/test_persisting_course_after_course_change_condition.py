"""Rule 8(b) course held after the manoeuvre, on hand-built monitor states."""

from types import SimpleNamespace

import pytest

from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.persisting_course_after_course_change_condition import PersistingCourseAfterCourseChangeCondition
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import constants

A, B = make_vessel(0, True), make_vessel(1, False)
AA, AB = Relation(A, A), Relation(A, B)
UNKNOWN, FAILED = COLREGSRuleResult.UNKNOWN, COLREGSRuleResult.FAILED
CONDITION = PersistingCourseAfterCourseChangeCondition(AA, A, constants())


def scene(course_change=True, continues=False, persisting=False, encounter=COLREGSType.CROSSING_FROM_PORT, passed=False, gives_way=False, evaded=False):
    """A scene in which A is in a maneuver; continues: it is the same maneuver as in the scene before."""
    maneuver = SimpleNamespace(is_course_change=course_change, is_persisting_course=persisting, continues=continues, same_maneuver=lambda following: following.continues)
    state = SimpleNamespace(actors_passed_each_other=passed, actors_have_been_in_right_maneuver={A: evaded}, actors_have_been_in_left_maneuver={A: False})
    return SimpleNamespace(
        situation_context_set={AB: SimpleNamespace(situation_type=encounter, is_give_way_actor=lambda actor: gives_way and actor is A)},
        colregs_state_set={AB: state},
        maneuver_state_set={AA: maneuver},
    )


def test_a_course_change_that_goes_over_into_another_one_fails():
    assert CONDITION.condition(scene(), scene()) is FAILED


def test_a_course_change_may_go_on_or_end_in_a_held_course():
    assert CONDITION.condition(scene(), scene(continues=True)) is UNKNOWN
    assert CONDITION.condition(scene(), scene(persisting=True)) is UNKNOWN


def test_without_a_course_change_nothing_is_decided():
    assert CONDITION.condition(scene(course_change=False), scene()) is UNKNOWN


@pytest.mark.parametrize("current", [{"encounter": COLREGSType.OTHER}, {"passed": True}])
def test_it_is_not_judged_while_no_encounter_is_running(current):
    assert CONDITION.condition(scene(**current), scene()) is UNKNOWN


def test_a_give_way_vessel_is_free_after_its_first_evasive_turn():
    assert CONDITION.condition(scene(gives_way=True), scene()) is FAILED
    assert CONDITION.condition(scene(gives_way=True, evaded=True), scene()) is UNKNOWN
    assert CONDITION.condition(scene(evaded=True), scene()) is FAILED, "a stand-on vessel is not"


def test_it_suggests_nothing():
    assert CONDITION.maneuver_suggestions(scene(), 1) == {}
