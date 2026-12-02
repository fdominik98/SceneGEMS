"""StandOnNoPortTurnCondition (Rule 17(c)): the stand-on vessel of a crossing does not turn to port for the vessel on her port side."""

import math
from functools import lru_cache
from types import SimpleNamespace
from typing import List

from concrete_level.colregs_monitoring.colregs_monitor_runtime import ColregsMonitorRuntime, MonitoringTask
from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.stand_on_no_port_turn_condition import StandOnNoPortTurnCondition
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredSceneWithResults
from concrete_level.colregs_monitoring.situation_context import COLREGSType, SituationContextSet
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, SPEED, TARGET, constants, monitored_run, rule_result, scripted_run

# The target crosses the own ship's bow from starboard: the own ship gives way, the target stands on.
CROSSING = (3600.0, -3600.0)

# A vessel the target overtakes: on the target's course, ahead of it, at half its speed.
THIRD = make_vessel(2, False)
THIRD_GAP = 1500.0
OWN_TARGET, TARGET_THIRD, TARGET_SELF = Relation(OWN_SHIP, TARGET), Relation(TARGET, THIRD), Relation(TARGET, TARGET)
UNKNOWN, FAILED, PASSED = COLREGSRuleResult.UNKNOWN, COLREGSRuleResult.FAILED, COLREGSRuleResult.PASSED


def outcomes(run, rule_number: str):
    return [rule_result(monitored, rule_number, TARGET) for monitored in run]


def test_the_stand_on_vessel_turning_to_port_fails():
    run = monitored_run(CROSSING, 120, turn_at=30, turn_s=30)
    results = outcomes(run, "17(c)")
    assert set(results[1:30]) == {COLREGSRuleResult.UNKNOWN}
    assert results[-1] is COLREGSRuleResult.FAILED


def test_the_stand_on_vessel_turning_to_starboard_breaks_17_a_i_but_not_17_c():
    run = scripted_run(
        ActorState(0.0, 0.0, SPEED, 0.0),
        ActorState(CROSSING[0], CROSSING[1], SPEED, math.pi / 2),
        120,
        target_turn=lambda t: -math.radians(1.0) if 30 <= t < 60 else 0.0,
    )
    assert COLREGSRuleResult.FAILED not in outcomes(run, "17(c)")
    assert outcomes(run, "17(a)(i)")[-1] is COLREGSRuleResult.FAILED


def test_a_released_stand_on_vessel_still_may_not_turn_to_port():
    """The give-way vessel never acts, so the target is released after 60 s (17(a)(ii)) and keeps 17(a)(i); its later turn to port fails 17(c)."""
    run = monitored_run(CROSSING, 150, turn_at=80, turn_s=30)
    assert outcomes(run, "17(a)(i)")[-1] is COLREGSRuleResult.PASSED
    results = outcomes(run, "17(c)")
    assert set(results[1:80]) == {COLREGSRuleResult.UNKNOWN}
    assert results[-1] is COLREGSRuleResult.FAILED


def test_the_rule_is_kept_per_vessel_so_a_failure_names_the_stand_on_vessel():
    """The planner repairs the vessel of a per-vessel rule, so a 17(c) failure steers the target, not the give-way own ship."""
    run = monitored_run(CROSSING, 120, turn_at=30, turn_s=30)
    failed = run[-1].monitor_result_map_set.get_failed_rules()
    (relation,) = [relation for relation, rules in failed.items() if any(rule.rule_number == "17(c)" for rule in rules)]
    assert relation == Relation(TARGET, TARGET)
    assert outcomes(run, "17(c)")[-1] is COLREGSRuleResult.FAILED
    assert {rule_result(monitored, "17(c)", OWN_SHIP) for monitored in run[1:]} == {COLREGSRuleResult.UNKNOWN}


def test_the_stand_on_vessel_holding_on_passes_when_the_crossing_ends():
    """The own ship gives way with 90 degrees to starboard and passes astern; the target holds on, and the pass holds after the crossing."""
    run = scripted_run(
        ActorState(0.0, 0.0, SPEED, 0.0),
        ActorState(CROSSING[0], CROSSING[1], SPEED, math.pi / 2),
        300,
        own_turn=lambda t: -math.radians(1.0) if 5 <= t < 95 else 0.0,
    )
    results = outcomes(run, "17(c)")
    passed = results.index(COLREGSRuleResult.PASSED)
    assert set(results[1:passed]) == {COLREGSRuleResult.UNKNOWN}
    assert set(results[passed:]) == {COLREGSRuleResult.PASSED}
    (before,) = run[passed - 1].situation_context_set.values()
    (after,) = run[passed].situation_context_set.values()
    assert before.situation_type is COLREGSType.CROSSING_FROM_PORT and after.situation_type is COLREGSType.OTHER


def test_a_vessel_that_never_stands_on_in_a_crossing_is_not_judged():
    run = monitored_run((3600.0, -3000.0), 800, turn_at=700, turn_s=45)
    assert set(outcomes(run, "17(c)")[1:]) == {COLREGSRuleResult.UNKNOWN}


@lru_cache(maxsize=1)
def overtaking_stand_on_run(steps: int, turn_at: int, turn_s: int) -> List[MonitoredSceneWithResults]:
    """The CROSSING run with THIRD ahead of the target: the target stands on for the own ship and overtakes THIRD.

    The target turns to port at 1 degree per second for turn_s seconds from turn_at. One result per second.
    """
    own = ActorState(0.0, 0.0, SPEED, 0.0)
    target = ActorState(CROSSING[0], CROSSING[1], SPEED, math.pi / 2)
    third = ActorState(CROSSING[0], CROSSING[1] + THIRD_GAP, SPEED / 2, math.pi / 2)
    runtime = ColregsMonitorRuntime(constants())
    results: List[MonitoredSceneWithResults] = []
    for t in range(steps):
        runtime.add_task(MonitoringTask(scene=ConcreteScene({OWN_SHIP: own, TARGET: target, THIRD: third}), scene_timestamp=t, time_step=1))
        results.extend(runtime.monitor_current_tasks())
        own, third = _advance(own, 0.0), _advance(third, 0.0)
        target = _advance(target, math.radians(1.0) if turn_at <= t < turn_at + turn_s else 0.0)
    return results


def _advance(state: ActorState, turn: float) -> ActorState:
    heading = state.heading + turn
    return ActorState(state.x + state.speed * math.cos(heading), state.y + state.speed * math.sin(heading), state.speed, heading)


def test_a_stand_on_vessel_that_also_gives_way_may_turn_to_port():
    """The target stands on for the own ship and overtakes THIRD; its turn to port is made under Rule 13, not 17(a)(ii)."""
    run = overtaking_stand_on_run(120, turn_at=30, turn_s=30)
    types = {relation: context.situation_type for relation, context in run[0].situation_context_set.items()}
    assert types[OWN_TARGET] is COLREGSType.CROSSING_FROM_PORT and run[0].situation_context_set[OWN_TARGET].is_stand_on_actor(TARGET)
    assert types[TARGET_THIRD] is COLREGSType.OVERTAKING_TO_PORT and run[0].situation_context_set[TARGET_THIRD].is_give_way_actor(TARGET)
    assert any(monitored.maneuver_state_set[TARGET_SELF].is_course_change_to_the_left for monitored in run)
    assert set(outcomes(run, "17(c)")[1:]) == {UNKNOWN}


CONDITION = StandOnNoPortTurnCondition(TARGET_SELF, TARGET, constants())


def two_role_scene(gives_way_elsewhere: bool, turning_to_port: bool = False):
    """A hand-built monitored scene: the target stands on for the own ship in a running crossing from port
    and, when ``gives_way_elsewhere``, gives way to THIRD; ``turning_to_port`` is the target's manoeuvre."""
    crossing = SimpleNamespace(situation_type=COLREGSType.CROSSING_FROM_PORT, is_stand_on_actor=lambda actor: actor == TARGET)
    overtaking = SimpleNamespace(situation_type=COLREGSType.OVERTAKING_TO_PORT if gives_way_elsewhere else COLREGSType.OTHER, is_stand_on_actor=lambda actor: False)
    return SimpleNamespace(
        situation_context_set=SituationContextSet(
            {OWN_TARGET: crossing, TARGET_THIRD: overtaking},
            actors_have_to_give_way={OWN_SHIP: True, TARGET: gives_way_elsewhere, THIRD: False},
            actors_avoidance_directions={},
        ),
        colregs_state_set={OWN_TARGET: SimpleNamespace(actors_passed_each_other=False), TARGET_THIRD: SimpleNamespace(actors_passed_each_other=False)},
        maneuver_state_set={TARGET_SELF: SimpleNamespace(is_course_change_to_the_left=turning_to_port)},
    )


class TestAStandOnVesselThatAlsoGivesWay:
    def test_a_turn_to_port_while_it_gives_way_judges_nothing(self):
        assert CONDITION.condition(two_role_scene(True), two_role_scene(True, turning_to_port=True)) is UNKNOWN

    def test_the_rule_passes_in_the_step_it_starts_to_give_way(self):
        assert CONDITION.condition(two_role_scene(False), two_role_scene(True, turning_to_port=True)) is PASSED

    def test_the_pass_holds_while_it_gives_way_and_ends_when_it_is_bound_again(self):
        assert CONDITION.next_result(PASSED, two_role_scene(True), two_role_scene(True, turning_to_port=True)) is PASSED
        assert CONDITION.next_result(PASSED, two_role_scene(True), two_role_scene(False)) is UNKNOWN

    def test_once_it_no_longer_gives_way_a_turn_to_port_fails_again(self):
        """The overtaking ended while the crossing still runs: the target stands on only, as in the two-vessel runs."""
        assert CONDITION.condition(two_role_scene(True), two_role_scene(False, turning_to_port=True)) is FAILED
