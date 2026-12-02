"""SafeDistanceCondition, GiveWayEarlyActionCondition and ReadilyApparentCourseChangeCondition on hand-built monitor states."""

import math
from types import SimpleNamespace

import pytest

from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.give_way_early_action_condition import GiveWayEarlyActionCondition, early_action_start_deadline
from concrete_level.colregs_monitoring.colregs_rules.conditions.readily_apparent_course_change_condition import ReadilyApparentCourseChangeCondition
from concrete_level.colregs_monitoring.colregs_rules.conditions.safe_distance_condition import SafeDistanceCondition
from concrete_level.colregs_monitoring.maneuver import ManeuverType
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.relation import Relation
from scenegems_tool.vessel_stack.calibration.reference_scenarios import make_vessel
from tests.concrete_level.colregs_monitoring.monitor_runs import constants
from utils.math_utils import Direction

A, B = make_vessel(0, True), make_vessel(1, False)
AB = Relation(A, B)
UNKNOWN, FAILED, PASSED = COLREGSRuleResult.UNKNOWN, COLREGSRuleResult.FAILED, COLREGSRuleResult.PASSED
CROSSING, OTHER = COLREGSType.CROSSING_FROM_PORT, COLREGSType.OTHER
OVERTAKING = (COLREGSType.OVERTAKING_TO_PORT, COLREGSType.OVERTAKING_TO_STARBOARD)
LEFT, RIGHT, PERSIST = ManeuverType.COURSE_CHANGE_TO_THE_LEFT, ManeuverType.COURSE_CHANGE_TO_THE_RIGHT, ManeuverType.PERSISTING_COURSE


def colregs_state(**changes):
    state = {
        "actors_violate_safety_domain": False,
        "actors_clearance": {A: 100.0, B: 100.0},
        "min_step_clearance": 100.0,
        "actors_passed_each_other": False,
        "time_spent_in_current_context": 0,
        "actors_left_of_start_state": {A: False},
        "actors_right_of_start_state": {A: False},
        "actors_have_been_in_left_maneuver": {A: False},
        "actors_have_been_in_right_maneuver": {A: False},
        "actors_avoidance_direction": {A: Direction.LEFT},
        "actors_on_collision_course": True,
        "actors_largest_left_alteration": {A: 0.0},
        "actors_largest_right_alteration": {A: 0.0},
        "actors_largest_slow_down": {A: 0.0},
    }
    state.update(changes)
    return SimpleNamespace(**state)


class Scene(dict):
    """The actors' states, and one time to the closest point of approach for every pair."""

    def __init__(self, heading, tcpa):
        super().__init__({A: SimpleNamespace(heading=heading)})
        self.tcpa = tcpa

    def get_tcpa(self, actor1, actor2):
        return self.tcpa


def scene(state=None, maneuver=None, encounter=CROSSING, heading=0.0, tcpa=1000.0):
    """A scene in which A has this heading and began the encounter with B on heading 0."""
    context = SimpleNamespace(situation_type=encounter, actor1=A, actor2=B, start_scene={A: SimpleNamespace(heading=0.0)})
    return SimpleNamespace(scene=Scene(heading, tcpa), situation_context_set={AB: context}, colregs_state_set={AB: state or colregs_state()}, maneuver_state_set={AB: maneuver})


def maneuver(**changes):
    fields = {"is_course_change": True, "readily_apparent_time_passed": False, "type": LEFT, "heading_change": heading_change()}
    fields.update(changes)
    return SimpleNamespace(**fields)


def heading_change(apparent=False, since_start=0.0):
    return SimpleNamespace(is_readily_apparent_since_readily_apparent_time=apparent, heading_diff_since_start=since_start)


class TestSafeDistance:
    condition = SafeDistanceCondition(AB, constants())

    def test_it_judges_the_first_actor_of_the_relation(self):
        assert self.condition.actor is A

    def test_clear_water_is_undecided(self):
        assert self.condition.condition(scene(), scene()) is UNKNOWN

    def test_entering_the_domain_fails(self):
        assert self.condition.condition(scene(), scene(colregs_state(actors_violate_safety_domain=True))) is FAILED

    def test_tunnelling_through_the_domain_inside_one_step_fails(self):
        assert self.condition.condition(scene(), scene(colregs_state(min_step_clearance=-1.0))) is FAILED

    @pytest.mark.parametrize("next_clearance, expected", [(-20.0, UNKNOWN), (-30.0, FAILED), (-40.0, FAILED)])
    def test_when_already_inside_the_clearance_has_to_improve(self, next_clearance, expected):
        inside = colregs_state(actors_violate_safety_domain=True, actors_clearance={A: -30.0, B: -30.0})
        later = colregs_state(actors_violate_safety_domain=True, actors_clearance={A: next_clearance, B: next_clearance}, min_step_clearance=-5.0)
        assert self.condition.condition(scene(inside), scene(later)) is expected

    def test_it_suggests_turning_either_way_for_both_actors_only_when_inside(self):
        assert self.condition.maneuver_suggestions(scene(), 1) == {}
        suggestions = self.condition.maneuver_suggestions(scene(colregs_state(actors_violate_safety_domain=True)), 1)
        assert dict(suggestions) == {A: {LEFT, RIGHT}, B: {LEFT, RIGHT}}
        assert "SafeDistanceCondition" in suggestions.get_info(A)


class TestGiveWayEarlyAction:
    condition = GiveWayEarlyActionCondition(AB, A, constants())
    immediate = constants().IMMEDIATE_HEADING_CHANGE_TIME

    def _in_left_maneuver(self, **changes):
        return colregs_state(actors_left_of_start_state={A: True}, actors_have_been_in_left_maneuver={A: True}, **changes)

    def test_passing_each_other_passes_the_rule(self):
        assert self.condition.condition(scene(), scene(colregs_state(actors_passed_each_other=True))) is PASSED

    def test_there_is_no_obligation_in_the_first_seconds_of_the_encounter(self):
        at_the_limit = colregs_state(time_spent_in_current_context=self.immediate)
        assert self.condition.condition(scene(), scene(at_the_limit)) is UNKNOWN

    def test_after_that_the_actor_has_to_be_in_its_avoidance_maneuver_or_fails(self):
        waiting = colregs_state(time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(waiting)) is FAILED
        turned = self._in_left_maneuver(time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(turned)) is UNKNOWN

    def test_the_maneuver_has_to_be_on_the_demanded_side(self):
        wrong_side = colregs_state(actors_right_of_start_state={A: True}, actors_have_been_in_right_maneuver={A: True}, time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(wrong_side)) is FAILED
        right_demanded = colregs_state(
            actors_avoidance_direction={A: Direction.RIGHT}, actors_right_of_start_state={A: True}, actors_have_been_in_right_maneuver={A: True}, time_spent_in_current_context=self.immediate + 1
        )
        assert self.condition.condition(scene(), scene(right_demanded)) is UNKNOWN

    def _turned_to(self, side, **changes):
        left = side is Direction.LEFT
        return colregs_state(
            actors_left_of_start_state={A: left},
            actors_right_of_start_state={A: not left},
            actors_have_been_in_left_maneuver={A: left},
            actors_have_been_in_right_maneuver={A: not left},
            **changes,
        )

    @pytest.mark.parametrize("encounter", OVERTAKING)
    @pytest.mark.parametrize("side", [Direction.LEFT, Direction.RIGHT])
    @pytest.mark.parametrize("guided_to", [Direction.LEFT, Direction.RIGHT])
    def test_an_overtaking_vessel_may_turn_to_either_side(self, encounter, side, guided_to):
        turned = self._turned_to(side, actors_avoidance_direction={A: guided_to}, time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(turned, encounter=encounter)) is UNKNOWN

    @pytest.mark.parametrize("encounter", OVERTAKING)
    def test_an_overtaking_vessel_has_to_turn(self, encounter):
        waiting = colregs_state(time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(waiting, encounter=encounter)) is FAILED
        set_to_the_other_side = colregs_state(actors_have_been_in_right_maneuver={A: True}, actors_left_of_start_state={A: True}, time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(set_to_the_other_side, encounter=encounter)) is FAILED

    @pytest.mark.parametrize("side", [Direction.LEFT, Direction.RIGHT])
    def test_the_planner_is_guided_to_the_side_of_the_overtaking_until_a_turn_to_either_side_is_made(self, side):
        waiting = colregs_state(time_spent_in_current_context=30)
        assert dict(self.condition.maneuver_suggestions(scene(waiting, encounter=OVERTAKING[0]), 1)) == {A: {LEFT}}
        assert self.condition.maneuver_suggestions(scene(self._turned_to(side), encounter=OVERTAKING[0]), 1) == {}

    def test_a_forward_demand_needs_no_maneuver(self):
        forward = colregs_state(actors_avoidance_direction={A: Direction.FORWARD}, time_spent_in_current_context=self.immediate + 1)
        assert self.condition.condition(scene(), scene(forward)) is UNKNOWN
        assert self.condition.maneuver_suggestions(scene(forward), 1) == {}

    def test_the_action_has_to_start_half_way_through_the_window(self):
        """The time a turn takes to be readily apparent does not shorten the window: it only binds after a manoeuvre."""
        deadline = self.condition.action_start_deadline
        assert deadline == early_action_start_deadline(constants()) == self.immediate // 2 == 30
        assert deadline > max(0, self.immediate - constants().READILY_APPARENT_COURSE_CHANGE_TIME)

    @pytest.mark.parametrize("time_spent", [0, 10, 28])
    def test_before_the_deadline_the_vessel_may_turn_or_hold_its_course(self, time_spent):
        state = colregs_state(time_spent_in_current_context=time_spent)
        assert not self.condition.is_time_to_give_way_early(scene(state), 1)
        assert dict(self.condition.maneuver_suggestions(scene(state), 1)) == {A: {LEFT, PERSIST}}

    @pytest.mark.parametrize("time_spent", [29, 30, 45, 60])
    def test_from_one_step_before_the_deadline_only_the_turn_is_suggested(self, time_spent):
        state = colregs_state(time_spent_in_current_context=time_spent)
        assert self.condition.is_time_to_give_way_early(scene(state), 1)
        assert dict(self.condition.maneuver_suggestions(scene(state), 1)) == {A: {LEFT}}

    def test_a_longer_time_step_brings_the_last_free_step_forward(self):
        """At the 15 s planner step the turn has to start in the step that ends at the deadline."""
        assert dict(self.condition.maneuver_suggestions(scene(colregs_state(time_spent_in_current_context=0)), 15)) == {A: {LEFT, PERSIST}}
        assert dict(self.condition.maneuver_suggestions(scene(colregs_state(time_spent_in_current_context=15)), 15)) == {A: {LEFT}}

    def test_nothing_is_suggested_once_the_actor_is_already_turning_or_the_time_has_run_out(self):
        assert self.condition.maneuver_suggestions(scene(self._in_left_maneuver()), 1) == {}
        too_late = colregs_state(time_spent_in_current_context=self.immediate + 1)
        assert not self.condition.is_time_to_give_way_early(scene(too_late), 1)
        assert self.condition.maneuver_suggestions(scene(too_late), 1) == {}


class TestGiveWaySubstantialAction:
    condition = GiveWayEarlyActionCondition(AB, A, constants())
    due = constants().substantial_action_time + 1
    near, far = constants().substantial_action_tcpa - 1.0, constants().substantial_action_tcpa + 1.0

    def _judged(self, encounter=CROSSING, tcpa=near, time_spent=due, left=0.0, right=0.0, slow_down=0.0, **changes):
        """The result for a vessel that is in its turn to the left, the demanded side, and altered this much at most."""
        state = colregs_state(
            actors_left_of_start_state={A: True},
            actors_have_been_in_left_maneuver={A: True},
            time_spent_in_current_context=time_spent,
            actors_largest_left_alteration={A: math.radians(left)},
            actors_largest_right_alteration={A: math.radians(right)},
            actors_largest_slow_down={A: slow_down},
            **changes,
        )
        return self.condition.condition(scene(), scene(state, encounter=encounter, tcpa=tcpa))

    def test_a_nudge_is_no_substantial_action(self):
        assert self._judged(left=2.0) is FAILED
        assert self._judged(left=14.9) is FAILED

    def test_a_turn_of_fifteen_degrees_to_the_demanded_side_is(self):
        assert self._judged(left=15.1) is UNKNOWN

    def test_a_turn_to_the_other_side_is_not(self):
        assert self._judged(left=2.0, right=40.0) is FAILED

    def test_taking_off_two_fifths_of_the_speed_is(self):
        assert self._judged(left=2.0, slow_down=0.39) is FAILED
        assert self._judged(left=2.0, slow_down=0.4) is UNKNOWN

    def test_it_is_not_due_before_the_first_turn_had_its_time_to_be_readily_apparent(self):
        assert self._judged(left=2.0, time_spent=constants().substantial_action_time) is UNKNOWN

    def test_it_is_not_due_while_the_closest_point_of_approach_is_far_ahead(self):
        assert self._judged(left=2.0, tcpa=self.far) is UNKNOWN

    @pytest.mark.parametrize("encounter", OVERTAKING)
    def test_in_overtaking_a_small_turn_that_ends_the_collision_course_is_enough(self, encounter):
        assert self._judged(encounter, left=3.0) is FAILED
        assert self._judged(encounter, left=3.0, actors_on_collision_course=False) is UNKNOWN
        assert self._judged(left=3.0, actors_on_collision_course=False) is FAILED, "only in overtaking"

    @pytest.mark.parametrize("encounter", OVERTAKING)
    def test_in_overtaking_the_turn_may_be_to_either_side(self, encounter):
        assert self._judged(encounter, right=15.1) is UNKNOWN
        assert self._judged(encounter, left=15.1) is UNKNOWN
        assert self._judged(encounter, left=14.0, right=14.0) is FAILED, "two nudges do not add up"

    def test_a_forward_demand_asks_for_no_action(self):
        assert self._judged(actors_avoidance_direction={A: Direction.FORWARD}) is UNKNOWN


class TestReadilyApparentCourseChange:
    condition = ReadilyApparentCourseChangeCondition(AB, A, constants())

    def test_without_a_course_change_nothing_is_decided(self):
        assert self.condition.condition(scene(), scene(maneuver=maneuver(is_course_change=False))) is UNKNOWN

    def test_a_change_still_inside_the_window_is_undecided(self):
        assert self.condition.condition(scene(), scene(maneuver=maneuver())) is UNKNOWN

    def test_a_change_that_stayed_small_for_the_whole_window_fails(self):
        assert self.condition.condition(scene(), scene(maneuver=maneuver(readily_apparent_time_passed=True))) is FAILED

    def test_it_is_not_judged_while_no_encounter_is_running(self):
        small = scene(maneuver=maneuver(readily_apparent_time_passed=True))
        assert self.condition.condition(scene(encounter=OTHER), small) is UNKNOWN
        assert self.condition.condition(scene(colregs_state(actors_passed_each_other=True)), small) is UNKNOWN

    @pytest.mark.parametrize("heading, since_start, expected", [(12.0, -8.0, UNKNOWN), (12.0, 8.0, FAILED), (-12.0, 8.0, UNKNOWN), (-12.0, -8.0, FAILED), (-6.0, -8.0, FAILED)])
    def test_a_turn_back_towards_the_course_the_encounter_began_with_is_not_judged(self, heading, since_start, expected):
        """In degrees from that course: nearer to it than when the turn began is a return, further off an alteration."""
        turning = maneuver(readily_apparent_time_passed=True, heading_change=heading_change(since_start=math.radians(since_start)))
        assert self.condition.condition(scene(), scene(maneuver=turning, heading=math.radians(heading))) is expected

    def test_a_return_to_the_course_of_an_encounter_that_is_over_is_judged(self):
        turning = maneuver(readily_apparent_time_passed=True, heading_change=heading_change(since_start=math.radians(-8.0)))
        assert self.condition.condition(scene(), scene(colregs_state(actors_passed_each_other=True), turning, heading=math.radians(12.0))) is FAILED

    def test_a_change_that_became_apparent_does_not_fail(self):
        apparent = maneuver(readily_apparent_time_passed=True, heading_change=heading_change(apparent=True))
        assert self.condition.condition(scene(), scene(maneuver=apparent)) is UNKNOWN

    def test_no_suggestion_without_a_course_change(self):
        assert self.condition.maneuver_suggestions(scene(maneuver=maneuver(is_course_change=False)), 1) == {}

    def test_a_change_that_is_not_apparent_yet_has_to_be_kept_up(self):
        suggestions = self.condition.maneuver_suggestions(scene(maneuver=maneuver(type=RIGHT)), 1)
        assert dict(suggestions) == {A: {RIGHT}}

    def test_a_change_that_is_apparent_may_be_followed_by_holding_the_course(self):
        apparent = maneuver(type=RIGHT, heading_change=heading_change(apparent=True))
        suggestions = self.condition.maneuver_suggestions(scene(maneuver=apparent), 1)
        assert dict(suggestions) == {A: {RIGHT, PERSIST}}
        assert "ReadilyApparentCourseChangeCondition" in suggestions.get_info(A)
