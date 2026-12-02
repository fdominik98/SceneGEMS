from typing import Tuple

from concrete_level.colregs_monitoring.colregs_monitor_state import COLREGSMonitorState
from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.rule_condition import AVOIDANCE_DIRECTION_TO_MANEUVER_TYPE, RuleCondition
from concrete_level.colregs_monitoring.colregs_rules.maneuver_suggestions import ManeuverSuggestions
from concrete_level.colregs_monitoring.maneuver import ManeuverType
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredScene
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.relation import Relation
from utils.colregs_approximations import SUBSTANTIAL_SLOW_DOWN, COLREGSConstraints
from utils.math_utils import Direction

# Share of IMMEDIATE_HEADING_CHANGE_TIME after which the first turn has to be under way.
ACTION_START_WINDOW_FRACTION: float = 0.5

OVERTAKING = (COLREGSType.OVERTAKING_TO_PORT, COLREGSType.OVERTAKING_TO_STARBOARD)


def early_action_start_deadline(colregs_constants: COLREGSConstraints) -> int:
    """Seconds into an encounter by which the give-way vessel's first turn has to be under way.

    Rule 16 is failed once IMMEDIATE_HEADING_CHANGE_TIME is over without a manoeuvre, and
    nothing holds the first turn back: the persistence times only bind after a manoeuvre.
    So the vessel may keep its course for a while, but not until the last moment. A turn
    forced only in the last step before the limit left no margin: the planner turned at the
    last possible node, and the same path judged at one second, where the encounter is
    detected a few seconds earlier, reached the limit with the vessel three seconds into
    its turn and not yet displaced, so the rule failed on a path the planner had certified.
    Half the window is that margin. It used to be IMMEDIATE_HEADING_CHANGE_TIME minus
    READILY_APPARENT_COURSE_CHANGE_TIME, which is 0 with the shipped 60 s and 70 s and so
    demanded the turn at once.
    """
    return int(ACTION_START_WINDOW_FRACTION * colregs_constants.IMMEDIATE_HEADING_CHANGE_TIME)


class GiveWayEarlyActionCondition(RuleCondition):
    def __init__(self, relation: Relation, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(relation, actor, colregs_constants)

    def in_left_avoidance_maneuver_condition(self, next_colregs_state: COLREGSMonitorState) -> bool:
        return next_colregs_state.actors_left_of_start_state[self.actor] and next_colregs_state.actors_have_been_in_left_maneuver[self.actor]

    def in_right_avoidance_maneuver_condition(self, next_colregs_state: COLREGSMonitorState) -> bool:
        return next_colregs_state.actors_right_of_start_state[self.actor] and next_colregs_state.actors_have_been_in_right_maneuver[self.actor]

    def accepted_avoidance_directions(self, monitored_scene: MonitoredScene) -> Tuple[Direction, ...]:
        """The sides the action may be to; empty when none is called for.

        Rule 13 has an overtaking vessel keep out of the way and names no side, so either one
        counts there. The side of the encounter stays what the planner is guided to.
        """
        if self.is_overtaking(monitored_scene):
            return Direction.LEFT, Direction.RIGHT
        direction = self.effective_avoidance_direction(monitored_scene)
        return (direction,) if direction in (Direction.LEFT, Direction.RIGHT) else ()

    def is_overtaking(self, monitored_scene: MonitoredScene) -> bool:
        return monitored_scene.situation_context_set[self.relation].situation_type in OVERTAKING

    def in_maneuver_condition(self, monitored_scene: MonitoredScene) -> bool:
        directions = self.accepted_avoidance_directions(monitored_scene)
        colregs_state = monitored_scene.colregs_state_set[self.relation]
        in_left = Direction.LEFT in directions and self.in_left_avoidance_maneuver_condition(colregs_state)
        in_right = Direction.RIGHT in directions and self.in_right_avoidance_maneuver_condition(colregs_state)
        return not directions or in_left or in_right

    def condition(self, current_monitored_scene: MonitoredScene, next_monitored_scene: MonitoredScene) -> COLREGSRuleResult:
        next_colregs_state = next_monitored_scene.colregs_state_set[self.relation]
        if next_colregs_state.actors_passed_each_other:
            return COLREGSRuleResult.PASSED

        if next_colregs_state.time_spent_in_current_context <= self.colregs_constants.IMMEDIATE_HEADING_CHANGE_TIME:
            return COLREGSRuleResult.UNKNOWN

        if not self.in_maneuver_condition(next_monitored_scene):
            return COLREGSRuleResult.FAILED

        if self.substantial_action_is_due(next_monitored_scene) and not self.action_is_substantial(next_monitored_scene):
            return COLREGSRuleResult.FAILED

        return COLREGSRuleResult.UNKNOWN

    def substantial_action_is_due(self, monitored_scene: MonitoredScene) -> bool:
        """Whether the action has to be substantial by this scene, not just under way.

        Due once the first turn has had its window and the time it takes to be readily apparent,
        and the closest point of approach is near. Without this the rule took any detectable turn
        to an accepted side as the action: a vessel that turned 2 degrees and held on passed.
        """
        state = monitored_scene.colregs_state_set[self.relation]
        if state.time_spent_in_current_context <= self.colregs_constants.substantial_action_time:
            return False
        context = monitored_scene.situation_context_set[self.relation]
        return monitored_scene.scene.get_tcpa(context.actor2, context.actor1) < self.colregs_constants.substantial_action_tcpa

    def action_is_substantial(self, monitored_scene: MonitoredScene) -> bool:
        """Whether the actor's largest alteration in this encounter is substantial: of course to an accepted side, or of speed."""
        state = monitored_scene.colregs_state_set[self.relation]
        if state.actors_largest_slow_down.get(self.actor, 0.0) >= SUBSTANTIAL_SLOW_DOWN:
            return True
        # Overtaking closes slowly: a small alteration that takes the pair off the collision course is enough.
        if self.is_overtaking(monitored_scene) and not state.actors_on_collision_course:
            return True
        directions = self.accepted_avoidance_directions(monitored_scene)
        largest = {Direction.LEFT: state.actors_largest_left_alteration, Direction.RIGHT: state.actors_largest_right_alteration}
        return not directions or any(largest[direction].get(self.actor, 0.0) >= self.colregs_constants.substantial_heading_change for direction in directions)

    def maneuver_suggestions(self, current_monitored_scene: MonitoredScene, time_step: int) -> ManeuverSuggestions:
        if self.in_maneuver_condition(current_monitored_scene):
            return ManeuverSuggestions()
        avoidance_direction = self.effective_avoidance_direction(current_monitored_scene)
        suggested_maneuver = AVOIDANCE_DIRECTION_TO_MANEUVER_TYPE[avoidance_direction]
        current_colregs_state = current_monitored_scene.colregs_state_set[self.relation]

        if self.is_time_to_give_way_early(current_monitored_scene, time_step):
            return ManeuverSuggestions({self.actor: {suggested_maneuver}}, {self.actor: f"{self.__class__.__name__} : ({suggested_maneuver})"})
        elif current_colregs_state.time_spent_in_current_context < self.action_start_deadline - time_step:
            return ManeuverSuggestions(
                {self.actor: {suggested_maneuver, ManeuverType.PERSISTING_COURSE}}, {self.actor: f"{self.__class__.__name__} : ({suggested_maneuver}, {ManeuverType.PERSISTING_COURSE})"}
            )
        else:
            return ManeuverSuggestions()

    @property
    def action_start_deadline(self) -> int:
        """Latest moment the alteration has to be under way to count as early action.

        Before it the suggestions offer the turn and holding the course, from one step
        before it only the turn. See ``early_action_start_deadline``.
        """
        return early_action_start_deadline(self.colregs_constants)

    def is_time_to_give_way_early(self, current_monitored_scene: MonitoredScene, time_step: int) -> bool:
        return (
            current_monitored_scene.colregs_state_set[self.relation].time_spent_in_current_context >= self.action_start_deadline - time_step
            and current_monitored_scene.colregs_state_set[self.relation].time_spent_in_current_context <= self.colregs_constants.IMMEDIATE_HEADING_CHANGE_TIME
            and not self.in_maneuver_condition(current_monitored_scene)
        )
