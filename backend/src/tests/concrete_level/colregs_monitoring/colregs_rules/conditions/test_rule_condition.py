"""RuleCondition.running_encounters: the encounters a vessel is in that are not finally past and clear."""

from types import SimpleNamespace

from concrete_level.colregs_monitoring.colregs_rules.conditions.readily_apparent_course_persistence_condition import ReadilyApparentCoursePersistenceCondition
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import constants

A, B, C = make_vessel(0, True), make_vessel(1, False), make_vessel(2, False)
AB, AC, BC = Relation(A, B), Relation(A, C), Relation(B, C)
CONDITION = ReadilyApparentCoursePersistenceCondition(Relation(A, A), A, constants())


def running(types, passed=()):
    """The relations whose encounters run for A, given each relation's situation type and the ones that passed (None: no state yet)."""
    contexts = {relation: SimpleNamespace(situation_type=situation_type, relation=relation) for relation, situation_type in types.items()}
    states = {} if passed is None else {relation: SimpleNamespace(actors_passed_each_other=relation in passed) for relation in types}
    scene = SimpleNamespace(situation_context_set=contexts, colregs_state_set=states)
    return [context.relation for context in CONDITION.running_encounters(scene)]


def test_every_kind_of_encounter_counts():
    for situation_type in COLREGSType:
        assert running({AB: situation_type}) == ([] if situation_type is COLREGSType.OTHER else [AB])


def test_an_encounter_that_is_past_and_clear_does_not_count():
    assert running({AB: COLREGSType.HEAD_ON, AC: COLREGSType.CROSSING_FROM_PORT}, passed=(AB,)) == [AC]


def test_the_encounter_of_two_other_vessels_does_not_count():
    assert running({BC: COLREGSType.HEAD_ON}) == []


def test_an_encounter_without_a_state_yet_counts():
    assert running({AB: COLREGSType.HEAD_ON}, passed=None) == [AB]
