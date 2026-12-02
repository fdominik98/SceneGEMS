"""COLREGSRule: the stable id of a rule on the wire, and the descriptions that name the monitor's limits."""

import pytest

from concrete_level.colregs_monitoring.colregs_rules.colregs_rules import (
    GiveWayEarlyActionRule,
    GoAroundCollisionDomainSuggestion,
    NoNewSituationRule,
    PersistingCourseAfterCourseChangeRule,
    ReadilyApparentCourseChangeRule,
    ReadilyApparentCoursePersistenceRule,
    ReadilyApparentSpeedChangeRule,
    SafeDistanceRule,
    StandOnCoursePersistenceRule,
)
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, TARGET, constants


def test_the_id_is_built_from_the_identity_fields():
    assert SafeDistanceRule(Relation(OWN_SHIP, TARGET), constants()).rule_id == "rule:8(d):passing-at-a-safe-distance:0-1:-"
    assert StandOnCoursePersistenceRule(TARGET, constants()).rule_id == "rule:17(a)(i):stand-on-vessel-keeps-course-and-speed:1-1:1"
    assert GoAroundCollisionDomainSuggestion(OWN_SHIP, constants()).rule_id == "suggestion:-:pass-around-the-collision-domain:0-0:0"


def test_the_rule_number_names_the_colregs_paragraph():
    rule = NoNewSituationRule(OWN_SHIP, constants())
    assert rule.rule_number == "8(c)" and rule.name == "Rule 8(c): No New Situation While Manoeuvring"
    assert rule.rule_id == "rule:8(c):no-new-situation-while-manoeuvring:0-0:0"
    assert StandOnCoursePersistenceRule(TARGET, constants()).name == "Rule 17(a)(i): Stand-On Vessel Keeps Course and Speed"


def test_equal_rules_have_equal_ids_and_different_rules_different_ones():
    assert StandOnCoursePersistenceRule(TARGET, constants()).rule_id == StandOnCoursePersistenceRule(TARGET, constants()).rule_id
    assert StandOnCoursePersistenceRule(TARGET, constants()).rule_id != StandOnCoursePersistenceRule(OWN_SHIP, constants()).rule_id


def test_the_id_does_not_depend_on_names():
    renamed = make_vessel(1, True)  # an own ship type, so another name for the same id
    assert renamed.name != TARGET.name
    assert StandOnCoursePersistenceRule(renamed, constants()).rule_id == StandOnCoursePersistenceRule(TARGET, constants()).rule_id


@pytest.mark.parametrize("rule", [PersistingCourseAfterCourseChangeRule, ReadilyApparentCourseChangeRule, ReadilyApparentCoursePersistenceRule, ReadilyApparentSpeedChangeRule])
def test_the_rules_of_8_b_say_when_they_are_judged(rule):
    description = rule(OWN_SHIP, constants()).description
    assert "Judged while an encounter is running" in description
    assert ("back towards the course the encounter began with" in description) is (rule is ReadilyApparentCourseChangeRule)


def test_rule_16_names_its_limits():
    description = GiveWayEarlyActionRule(OWN_SHIP, constants()).description
    assert "within about 60 seconds" in description
    assert "a turn of 15 deg to the required side or 40% of the speed taken off" in description
    assert "before the closest point of approach is 360 seconds away" in description
    assert "An overtaking vessel may turn to either side" in description
