"""Actor variables: the bounds of a vessel's variables follow its vessel type, the speed's lower bound included."""

import pytest

from logical_level.mapping.instance_initializer import DeterministicInitializer, RandomInstanceInitializer
from logical_level.mapping.static_obstacle import StaticObstacleType
from logical_level.mapping.vessel_type import VesselType
from logical_level.models.actor_variable import OSVariable, StaticObstacleVariable, TSVariable
from utils.general_utils import set_seed
from utils.global_constants import EPSILON

LIMITS = {"min_length": 20.0, "max_length": 100.0, "min_beam": 5.0, "max_beam": 20.0, "max_speed": 10.0, "max_angular_speed": 0.05, "max_acceleration": 0.2}
FREE = VesselType(name="Free", **LIMITS)
LIMITED = VesselType(name="Limited", min_speed=2.0, **LIMITS)
SPEED = 4  # the speed's place among a vessel's variables: x, y, heading, length, speed


@pytest.mark.parametrize("variable_type", [OSVariable, TSVariable])
class TestSpeedBounds:
    def test_the_lower_bound_is_the_min_speed_of_the_vessel_type(self, variable_type):
        variable = variable_type(1, LIMITED)
        assert variable.min_speed == variable.lower_bounds[SPEED] == 2.0

    def test_without_a_min_speed_the_lower_bound_is_just_above_zero(self, variable_type):
        variable = variable_type(1, FREE)
        assert variable.min_speed == variable.lower_bounds[SPEED] == EPSILON

    def test_the_upper_bound_is_the_max_speed_of_the_vessel_type(self, variable_type):
        variable = variable_type(1, LIMITED)
        assert variable.max_speed == variable.upper_bounds[SPEED] == pytest.approx(10.0)

    def test_every_lower_bound_lies_below_its_upper_bound(self, variable_type):
        for vessel_type in (FREE, LIMITED):
            variable = variable_type(1, vessel_type)
            assert len(variable) == 5
            assert all(low < high for low, high in zip(variable.lower_bounds, variable.upper_bounds))


def test_an_initial_population_stays_within_the_speed_bounds():
    set_seed(3)
    own, target = OSVariable(0, LIMITED), TSVariable(1, FREE)
    population = RandomInstanceInitializer([own, target]).get_population(200)
    own_speeds = [individual[SPEED] for individual in population]
    target_speeds = [individual[len(own) + SPEED] for individual in population]
    assert 2.0 <= min(own_speeds) < 2.5 and max(own_speeds) <= own.max_speed
    assert min(target_speeds) < 1.0  # the free vessel has no such limit
    assert DeterministicInitializer([own]).get_population(1)[0][SPEED] == pytest.approx(6.0)


def test_a_static_obstacle_stands_still():
    obstacle = StaticObstacleVariable(2, StaticObstacleType(name="Rock", min_radius=10.0, max_radius=50.0))
    assert (obstacle.min_speed, obstacle.max_speed) == (-EPSILON, EPSILON)
    assert len(obstacle) == 3
