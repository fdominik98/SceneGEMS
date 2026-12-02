from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.rule_condition import RuleCondition
from concrete_level.colregs_monitoring.colregs_rules.maneuver_suggestions import ManeuverSuggestions
from concrete_level.colregs_monitoring.maneuver import ManeuverType
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredScene
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.relation import Relation
from utils.colregs_approximations import COLREGSConstraints
from utils.math_utils import heading_diff


class ReadilyApparentCourseChangeCondition(RuleCondition):
    def __init__(self, relation: Relation, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(relation, actor, colregs_constants)

    def condition(self, current_monitored_scene: MonitoredScene, next_monitored_scene: MonitoredScene) -> COLREGSRuleResult:
        if not self.running_encounters(current_monitored_scene):
            return COLREGSRuleResult.UNKNOWN
        next_maneuver_state = next_monitored_scene.maneuver_state_set[self.relation]
        if not next_maneuver_state.is_course_change or self.returns_to_start_course(next_monitored_scene):
            return COLREGSRuleResult.UNKNOWN

        # Rule 8: a course change made to avoid collision must be large enough to be
        # readily apparent. Once the readily apparent window has elapsed the accumulated
        # heading change over that window must exceed the threshold, so the failure case
        # is the change NOT being readily apparent (mirrors ReadilyApparentSpeedChangeCondition).
        if next_maneuver_state.readily_apparent_time_passed and not next_maneuver_state.heading_change.is_readily_apparent_since_readily_apparent_time:
            return COLREGSRuleResult.FAILED

        return COLREGSRuleResult.UNKNOWN

    def returns_to_start_course(self, monitored_scene: MonitoredScene) -> bool:
        """Whether the course change brings the vessel back towards the course it had when a running encounter began."""
        heading = monitored_scene.scene[self.actor].heading
        heading_before = heading - monitored_scene.maneuver_state_set[self.relation].heading_change.heading_diff_since_start
        for context in self.running_encounters(monitored_scene):
            start_heading = context.start_scene[self.actor].heading
            if abs(heading_diff(heading, start_heading)) < abs(heading_diff(heading_before, start_heading)):
                return True
        return False

    def maneuver_suggestions(self, current_monitored_scene: MonitoredScene, time_step: int) -> ManeuverSuggestions:
        current_maneuver_state = current_monitored_scene.maneuver_state_set[self.relation]
        if not current_maneuver_state.is_course_change:
            return ManeuverSuggestions()

        if not current_maneuver_state.heading_change.is_readily_apparent_since_readily_apparent_time:
            return ManeuverSuggestions({self.actor: {current_maneuver_state.type}}, {self.actor: f"{self.__class__.__name__} : ({current_maneuver_state.type})"})
        return ManeuverSuggestions(
            {self.actor: {current_maneuver_state.type, ManeuverType.PERSISTING_COURSE}}, {self.actor: f"{self.__class__.__name__} : ({current_maneuver_state.type}, {ManeuverType.PERSISTING_COURSE})"}
        )
