"""Assignments: the values of the actor variables, filled in their order from an individual of the solver."""

import pytest

from logical_level.constraint_satisfaction.assignments import Assignments
from logical_level.constraint_satisfaction.evaluation_cache import EvaluationCache
from logical_level.mapping.static_obstacle import StaticObstacleType
from logical_level.mapping.vessel_type import VesselType
from logical_level.models.actor_variable import OSVariable, StaticObstacleVariable, TSVariable
from logical_level.models.values import ObstacleValues, VesselValues

VESSEL = VesselType(name="Free", min_length=20.0, max_length=100.0, min_beam=5.0, max_beam=20.0, max_speed=10.0, max_angular_speed=0.05, max_acceleration=0.2)
OWN_SHIP, TARGET_SHIP = OSVariable(0, VESSEL), TSVariable(1, VESSEL)
ROCK = StaticObstacleVariable(2, StaticObstacleType(name="Rock", min_radius=10.0, max_radius=50.0))


def test_an_individual_fills_the_variables_in_their_order_five_values_a_vessel_and_three_an_obstacle():
    assignments = Assignments([OWN_SHIP, ROCK, TARGET_SHIP])
    individual = [0.0, 1.0, 0.5, 30.0, 4.0, 100.0, 200.0, 25.0, 300.0, 400.0, 1.5, 60.0, 8.0]
    assert assignments.update_from_individual(individual) is assignments
    assert assignments == {
        OWN_SHIP: VesselValues(_x=0.0, _y=1.0, _h=0.5, _l=30.0, _sp=4.0),
        ROCK: ObstacleValues(_x=100.0, _y=200.0, _r=25.0),
        TARGET_SHIP: VesselValues(_x=300.0, _y=400.0, _h=1.5, _l=60.0, _sp=8.0),
    }
    assert (assignments[TARGET_SHIP].x, assignments[TARGET_SHIP].sp, assignments[ROCK].h) == (300.0, 8.0, 0.0)


def test_an_individual_of_another_length_is_refused():
    with pytest.raises(Exception, match="variable number"):
        Assignments([OWN_SHIP]).update_from_individual([0.0, 1.0, 0.5, 30.0])
    assert Assignments().update_from_individual([]) == {}


def test_the_default_variables_are_not_shared_between_instances():
    first = Assignments()
    first.actor_variables.append(OWN_SHIP)
    assert Assignments().actor_variables == []
    variables = [OWN_SHIP]
    assert Assignments(variables).actor_variables is variables, "the list given is the one kept"


def test_an_evaluation_cache_without_assignments_has_its_own_empty_ones():
    first = EvaluationCache()
    first.assignments[OWN_SHIP] = VesselValues(_x=0.0, _y=0.0, _h=0.0, _l=30.0, _sp=4.0)
    assert EvaluationCache().assignments == {}
    assignments = Assignments([OWN_SHIP])
    assert EvaluationCache(assignments).assignments is assignments
