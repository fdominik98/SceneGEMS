"""Rule 16 over monitored runs of an overtaking: the vessel that overtakes may turn to either side, but has to turn."""

import math
from functools import lru_cache

import pytest

from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.actor_state import ActorState
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, constants, rule_result, scripted_run
from utils.math_utils import Direction

TURN_AT, TURN_S = 10, 30  # at one degree per second: 30 degrees
STEPS = 320
PORT, STARBOARD = math.radians(1.0), -math.radians(1.0)
TARGET_HEADINGS = [math.radians(2.0), math.radians(-2.0)]


@lru_cache(maxsize=8)
def run(target_heading, turn):
    """The own ship at 8 m/s comes up astern of a target at 4 m/s 2 km ahead and turns at this rate."""
    own, target = ActorState(0.0, 0.0, 8.0, 0.0), ActorState(2000.0, 0.0, 4.0, target_heading)
    return scripted_run(own, target, STEPS, own_turn=lambda t: turn if TURN_AT <= t < TURN_AT + TURN_S else 0.0)


def encounter_of(results):
    """The encounter the run begins with and the side the own ship is guided to in it."""
    ((relation, context),) = results[0].situation_context_set.items()
    return context, results[0].colregs_state_set[relation].actors_avoidance_direction[OWN_SHIP]


def test_the_two_runs_are_overtakings_guided_to_opposite_sides():
    found = [encounter_of(run(heading, 0.0)) for heading in TARGET_HEADINGS]
    assert all(context.situation_type in (COLREGSType.OVERTAKING_TO_PORT, COLREGSType.OVERTAKING_TO_STARBOARD) for context, _ in found)
    assert all(context.is_give_way_actor(OWN_SHIP) for context, _ in found)
    assert {direction for _, direction in found} == {Direction.LEFT, Direction.RIGHT}


@pytest.mark.parametrize("target_heading", TARGET_HEADINGS)
@pytest.mark.parametrize("turn", [PORT, STARBOARD])
def test_a_turn_to_either_side_takes_the_action(target_heading, turn):
    assert all(rule_result(result, "16", OWN_SHIP) is not COLREGSRuleResult.FAILED for result in run(target_heading, turn))


@pytest.mark.parametrize("target_heading", TARGET_HEADINGS)
def test_holding_the_course_fails_after_the_window(target_heading):
    results = run(target_heading, 0.0)
    limit = constants().IMMEDIATE_HEADING_CHANGE_TIME
    assert rule_result(results[limit], "16", OWN_SHIP) is COLREGSRuleResult.UNKNOWN
    assert rule_result(results[limit + 1], "16", OWN_SHIP) is COLREGSRuleResult.FAILED
