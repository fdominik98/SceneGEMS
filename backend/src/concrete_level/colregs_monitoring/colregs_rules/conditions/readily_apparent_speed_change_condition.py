from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResult
from concrete_level.colregs_monitoring.colregs_rules.conditions.rule_condition import RuleCondition
from concrete_level.colregs_monitoring.colregs_rules.maneuver_suggestions import ManeuverSuggestions
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredScene
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.relation import Relation
from utils.colregs_approximations import COLREGSConstraints


class ReadilyApparentSpeedChangeCondition(RuleCondition):
    def __init__(self, relation: Relation, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(relation, actor, colregs_constants)

    def condition(self, current_monitored_scene: MonitoredScene, next_monitored_scene: MonitoredScene) -> COLREGSRuleResult:
        if not self.running_encounters(current_monitored_scene):
            return COLREGSRuleResult.UNKNOWN
        next_maneuver_state = next_monitored_scene.maneuver_state_set[self.relation]
        # The change has its time to become readily apparent from when it is first detected, and
        # once it was it stays so: held longer than the window, the window no longer shows it.
        speed_change = next_maneuver_state.speed_change
        if speed_change.time_since_detected >= self.colregs_constants.READILY_APPARENT_COURSE_CHANGE_TIME and not speed_change.has_been_readily_apparent:
            return COLREGSRuleResult.FAILED
        return COLREGSRuleResult.UNKNOWN

    def maneuver_suggestions(self, current_monitored_scene: MonitoredScene, time_step: int) -> ManeuverSuggestions:
        return ManeuverSuggestions()
