import re
from abc import ABC
from dataclasses import dataclass, field
from math import degrees

from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.relation import Relation
from utils.colregs_approximations import SUBSTANTIAL_SLOW_DOWN, COLREGSConstraints

# Kinds of monitored item.
RULE_KIND = "rule"  # a normative COLREGS rule: a violation is a compliance failure
SUGGESTION_KIND = "suggestion"  # advisory guidance: not a formal rule, never counts as a failure


@dataclass(frozen=True, repr=False)
class COLREGSRule(ABC):
    """A single monitored COLREGS rule or advisory suggestion.

    The display text is assembled from structured parts so every rule is
    labelled consistently:

    - ``rule_number`` : the COLREGS rule number with the paragraph the rule checks, in
      the notation of the COLREGS text ("8(b)", "16", "17(a)(i)"), or "" for a
      suggestion that is not tied to a numbered rule. Several rules may share one
      paragraph; the title tells them apart.
    - ``title`` : a short human-readable name in title case.
    - ``kind`` : ``RULE_KIND`` or ``SUGGESTION_KIND``.
    - ``subject_actor_id`` / ``subject_actor_name`` : the vessel the rule
      constrains. ``subject_actor_id`` is ``-1`` when the rule applies to the
      encounter as a whole rather than to one vessel.

    ``description`` is excluded from equality and hashing: it embeds
    configuration values (times, angles), so keeping it out of identity means a
    rule stays the same rule when the config changes.
    """

    relation: Relation
    rule_number: str
    title: str
    description: str = field(compare=False)
    kind: str = RULE_KIND
    subject_actor_id: int = -1
    subject_actor_name: str = field(default="", compare=False)

    @property
    def name(self) -> str:
        if self.kind == SUGGESTION_KIND:
            return f"Suggestion: {self.title}"
        return f"Rule {self.rule_number}: {self.title}"

    @property
    def rule_id(self) -> str:
        """Stable id of the rule on the wire, built from its identity fields only.

        ``kind:number:title-slug:actor1-actor2:subject``, with ``-`` for an empty rule
        number and for an encounter-scoped rule's subject, e.g.
        ``rule:8(d):passing-at-a-safe-distance:1-2:-`` or
        ``rule:17(a)(i):stand-on-vessel-keeps-course-and-speed:2-2:2``. Actor ids, not names, so
        renaming a vessel keeps the id; no hashing, so it is the same in every process.
        """
        slug = re.sub(r"[^a-z0-9]+", "-", self.title.lower()).strip("-")
        number = self.rule_number or "-"
        subject = str(self.subject_actor_id) if self.subject_actor_id >= 0 else "-"
        return f"{self.kind}:{number}:{slug}:{self.relation.actor1.id}-{self.relation.actor2.id}:{subject}"

    @property
    def scope(self) -> str:
        """Human label for what the rule constrains: one vessel or the encounter."""
        if self.subject_actor_name:
            return self.subject_actor_name
        return str(self.relation)

    def __str__(self) -> str:
        return f"{self.name} ({self.scope})"

    def __repr__(self) -> str:
        return str(self)


class GoAroundCollisionDomainSuggestion(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "",
            "Pass Around the Collision Domain",
            "Suggestion: alter course enough to pass around the other vessel's collision domain instead of steering through it.",
            SUGGESTION_KIND,
            actor.id,
            actor.name,
        )


class OverturningSuggestion(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "",
            "Avoid Turning Across the Other Vessel",
            "Suggestion: avoid a course change that turns across the other vessel's path; steer behind or well clear of it instead.",
            SUGGESTION_KIND,
            actor.id,
            actor.name,
        )


class PersistingCourseAfterCourseChangeRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(b)",
            "Course Held After the Manoeuvre",
            "Once an avoidance course change is complete, the vessel should keep the changed heading and not drift back toward its original course. "
            "A give-way vessel may steer any way after its first evasive manoeuvre. Judged while an encounter is running.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class ReadilyApparentCourseChangeRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(b)",
            "Readily Apparent Course Change",
            f"If a course change is used to avoid collision, it should be at least {degrees(colregs_constants.READILY_APPARENT_HEADING_CHANGE):.0f} deg "
            f"within {colregs_constants.READILY_APPARENT_COURSE_CHANGE_TIME} seconds so that it is readily apparent to the other vessel. "
            "Judged while an encounter is running; a turn back towards the course the encounter began with is not judged.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class ReadilyApparentCoursePersistenceRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(b)",
            "Course Change Persistence",
            f"After a readily apparent course change, the new heading should be held for at least {colregs_constants.HEADING_PERSISTENCE_TIME} seconds. "
            "A give-way vessel may steer any way after its first evasive manoeuvre. Judged while an encounter is running.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class ReadilyApparentSpeedChangeRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(b)",
            "Readily Apparent Speed Change",
            f"If a speed change is used to avoid collision, it should be at least {colregs_constants.READILY_APPARENT_SPEED_CHANGE} m/s "
            f"within {colregs_constants.READILY_APPARENT_COURSE_CHANGE_TIME} seconds so that it is readily apparent to the other vessel. Judged while an encounter is running.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class NoNewSituationRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(c)",
            "No New Situation While Manoeuvring",
            "An alteration of course made to avoid collision must not result in another close-quarters situation: "
            "the vessel fails when a new COLREGS situation begins for it after it has altered course in an encounter that is still running.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class SafeDistanceRule(COLREGSRule):
    def __init__(self, relation: Relation, colregs_constants: COLREGSConstraints):
        super().__init__(
            relation,
            "8(d)",
            "Passing at a Safe Distance",
            "Action taken to avoid collision should result in the vessels passing at a safe distance, checked until the other vessel is finally past and clear.",
            RULE_KIND,
        )


class GiveWayEarlyActionRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "16",
            "Give-Way Vessel Takes Early and Substantial Action",
            "A vessel directed to keep out of the way of another should, so far as possible, take early and substantial action "
            f"(within about {colregs_constants.IMMEDIATE_HEADING_CHANGE_TIME} seconds) to keep well clear. The action is substantial with a turn of "
            f"{degrees(colregs_constants.substantial_heading_change):.0f} deg to the required side or {SUBSTANTIAL_SLOW_DOWN:.0%} of the speed taken off, before the closest point of approach "
            f"is {colregs_constants.substantial_action_tcpa:.0f} seconds away. An overtaking vessel may turn to either side, and a smaller turn that ends the collision course is enough.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class StandOnCoursePersistenceRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "17(a)(i)",
            "Stand-On Vessel Keeps Course and Speed",
            "The stand-on vessel should keep her course and speed while the give-way vessel is expected to act, "
            "changing only when it is clear the give-way vessel is not taking appropriate action or collision cannot be avoided by her action alone.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class HeadOnPortToPortRule(COLREGSRule):
    def __init__(self, relation: Relation, colregs_constants: COLREGSConstraints):
        super().__init__(
            relation,
            "14(a)",
            "Head-On Vessels Pass Port to Port",
            "When two power-driven vessels meet on reciprocal or nearly reciprocal courses, each alters course to starboard so that each passes on the port side of the other. "
            "Judged at the closest point of approach: the vessels fail when they pass starboard to starboard.",
            RULE_KIND,
        )


class GiveWayPassesAsternRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "15",
            "Give-Way Vessel Does Not Cross Ahead",
            "In a crossing situation the vessel that has the other on her own starboard side keeps out of the way and, if the circumstances of the case admit, avoids crossing ahead of the other vessel. "
            "It fails when it crosses the stand-on vessel's heading line ahead of her.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class StandOnNoPortTurnRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "17(c)",
            "Stand-On Vessel Does Not Turn to Port",
            "A stand-on vessel in a crossing situation that acts to avoid collision under Rule 17(a)(ii) does not, if the circumstances of the case admit, alter course to port for a vessel on her own port side. "
            "A course change to port fails while the vessel stands on in a crossing from port and gives way in no other encounter. The encounter ends when a safety domain is violated, so the rule does not judge the action Rule 17(b) asks for.",
            RULE_KIND,
            actor.id,
            actor.name,
        )


class HoldAvoidanceCourseRule(COLREGSRule):
    def __init__(self, actor: ConcreteActor, colregs_constants: COLREGSConstraints):
        super().__init__(
            Relation(actor, actor),
            "8(a)",
            "Give-Way Steering After First Evasive",
            "The give-way vessel's first alteration of course must keep out of the way. After that first evasive manoeuvre it may steer any way, including back toward its original course.",
            RULE_KIND,
            actor.id,
            actor.name,
        )
