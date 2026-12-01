"""Configuration of the MOOS-IvP helm of one vessel and how SceneGEMS derives it from a scenario.

The parameters are what the helm's two behaviours are written from (moos_ivp_server.py): the
waypoint behaviour that takes the vessel to its goal, and the collision avoidance behaviour the
helm spawns once per contact.
"""

import math
from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional, Sequence, Tuple

import numpy as np

from concrete_level.colregs_monitoring.situation_context_state_machine import SituationContextStateMachine
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteActor, ConcreteVessel
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.relation import Relation
from utils.colregs_approximations import COLREGSConstraints, vis_distance, vis_distance_with_obstacle
from utils.safety_domains import SafetyDomain

AVOIDANCE_COLREGS = "colregs"  # BHV_AvdColregsV22: the give-way and stand-on modes of rules 13 to 17
AVOIDANCE_CPA = "cpa"  # BHV_AvoidCollision: keeps the closest point of approach, with no rule
AVOIDANCE_BEHAVIOURS = (AVOIDANCE_COLREGS, AVOIDANCE_CPA)

# Parameter lines SceneGEMS gives each avoidance behaviour. pts_port_turns_ok = false keeps V22's give-way
# objective (Rule 16) from choosing a turn to port, which the monitor fails a give-way vessel for.
DEFAULT_BEHAVIOUR_OPTIONS: Dict[str, Tuple[Tuple[str, str], ...]] = {
    AVOIDANCE_COLREGS: (("pts_port_turns_ok", "false"),),
    AVOIDANCE_CPA: (),
}
# A closest point of approach this many safety radii beyond the one with no utility is as good as any: the behaviour asks for no more room.
FULL_UTILITY_MARGIN_RADII = 1.0
# The avoidance behaviour of a contact ends once the contact is this many times its outer distance away.
COMPLETED_DISTANCE_FACTOR = 1.1
# The goal counts as reached within this many vessel lengths, and never within less than the vessel sails in two steps.
CAPTURE_RADIUS_LENGTHS = 2.0
# The farthest edge of a safety domain is searched for over this many directions from the domain's centre.
DOMAIN_REACH_DIRECTIONS = 720


@dataclass(frozen=True)
class ContactCpaDistances:
    """The closest point of approach distances of the avoidance behaviour of one contact."""

    contact_id: int
    encounter: str  # the monitor's encounter of the pair at the start (COLREGSType name), which the distances are taken from
    min_util_cpa_dist: float  # [m]
    max_util_cpa_dist: float  # [m]

    def __post_init__(self) -> None:
        if not 0 <= self.min_util_cpa_dist <= self.max_util_cpa_dist:
            raise ValueError(f"contact {self.contact_id}: min_util_cpa_dist must not exceed max_util_cpa_dist")

    def as_dict(self) -> Dict[str, Any]:
        return {"encounter": self.encounter, "min_util_cpa_dist": self.min_util_cpa_dist, "max_util_cpa_dist": self.max_util_cpa_dist}


def domain_reach(domain: SafetyDomain, position: np.ndarray) -> float:
    """The largest distance from position (the domain's vessel) to the edge of the domain."""
    return max(float(np.linalg.norm(domain.intersection_of_line_from_center(2.0 * math.pi * k / DOMAIN_REACH_DIRECTIONS) - position)) for k in range(DOMAIN_REACH_DIRECTIONS))


def contact_cpa_distances(scene: ConcreteScene, vessel: ConcreteVessel, contact: ConcreteActor) -> ContactCpaDistances:
    """The distances of a contact, from the safety domains the COLREGS monitor gives the pair in its encounter at the start of the scene.

    The monitor counts a violation when either vessel is inside the other's domain, so a closest
    point of approach beyond the farthest edge of both domains, each measured from its own
    vessel, cannot violate them in any direction. That is min_util_cpa_dist, never less than the
    larger safety radius, since the pair is judged by the default circles again once the encounter
    is over. max_util_cpa_dist is a safety radius more.
    """
    relation = Relation.canonical(vessel, contact)
    context = SituationContextStateMachine.create_initial(scene, relation.actor1, relation.actor2, 0, COLREGSConstraints.default_general_maritime())
    state1, state2 = scene[context.actor1], scene[context.actor2]
    domain1, domain2 = context.safety_domains_for_states(state1, state2)
    radius = max(float(vessel.safety_radius), float(contact.safety_radius))
    minimum = max(domain_reach(domain1, state1.p), domain_reach(domain2, state2.p), radius)
    return ContactCpaDistances(contact.id, context.situation_type.name, minimum, minimum + FULL_UTILITY_MARGIN_RADII * radius)


@dataclass(frozen=True)
class MoosIvpParameters:
    """The helm configuration of one vessel. Use from_reference for the SceneGEMS defaults."""

    goal: Tuple[float, float]  # the waypoint [m, local frame]
    speed: float  # transit speed of the waypoint behaviour [m/s]
    max_speed: float  # upper end of the speed the helm may decide [m/s]
    min_util_cpa_dist: float  # [m] a closest point of approach at this distance or less has no utility: the helm avoids it
    max_util_cpa_dist: float  # [m] a closest point of approach at this distance or more has full utility
    pwt_outer_dist: float  # [m] the avoidance behaviour has no say beyond this range to its contact
    pwt_inner_dist: float  # [m] and its full priority weight within this range
    completed_dist: float  # [m] a contact is given an avoidance behaviour within this range, and the behaviour ends beyond 1.1 times it
    capture_radius: float  # [m] the goal is reached within this distance
    avoidance: str = AVOIDANCE_COLREGS
    # Further parameter lines of the avoidance behaviour (pwt_grade, giveway_bow_dist, ...); upstream defaults when absent.
    behaviour_options: Tuple[Tuple[str, str], ...] = ()
    # The two CPA distances of single contacts, in place of min_util_cpa_dist and max_util_cpa_dist for them.
    contact_cpa_dists: Tuple[ContactCpaDistances, ...] = ()

    def __post_init__(self) -> None:
        if self.avoidance not in AVOIDANCE_BEHAVIOURS:
            raise ValueError(f"avoidance must be one of {', '.join(AVOIDANCE_BEHAVIOURS)}, not {self.avoidance!r}")
        if not 0 < self.speed <= self.max_speed:
            raise ValueError(f"speed must be positive and at most max_speed {self.max_speed}, not {self.speed}")
        if not 0 <= self.min_util_cpa_dist <= self.max_util_cpa_dist:
            raise ValueError("min_util_cpa_dist must not exceed max_util_cpa_dist")
        if not 0 < self.pwt_inner_dist <= self.pwt_outer_dist <= self.completed_dist:
            raise ValueError("the distances must be ordered: pwt_inner_dist <= pwt_outer_dist <= completed_dist")
        if self.capture_radius <= 0:
            raise ValueError("capture_radius must be positive")

    @classmethod
    def from_reference(cls, vessel: ConcreteVessel, reference_states: Sequence[ActorState], initial_scene: ConcreteScene, dt: float) -> "MoosIvpParameters":
        """SceneGEMS defaults for a vessel with a generated trajectory.

        They follow the requirement set for USV Navigation: the horizon is the visibility
        distance, the safety radius is the vessels' safety domain, and neither domain may be
        entered. The domains are the COLREGS monitor's, so the helm keeps clear of what the
        monitor judges by.

        - goal: the end of the generated trajectory.
        - speed: the reference speed at t = 0 (the mean reference speed when that is zero),
          capped at the vessel's max speed. max_speed is the vessel's.
        - contact_cpa_dists: for every other actor of the initial scene, the distances from the
          domains of the pair's encounter at the start (contact_cpa_distances): head-on, crossing,
          overtaking or none.
        - min_util_cpa_dist and max_util_cpa_dist: the largest of those; for a vessel alone, its
          safety radius and a safety radius more.
        - pwt_outer_dist: the largest visibility distance between the vessel and another actor,
          seen from neither one's stern, as USV Navigation's horizon; never less than twice
          max_util_cpa_dist, so the behaviour has room to act, which is also its value for a
          vessel alone.
        - pwt_inner_dist: half of pwt_outer_dist, never less than max_util_cpa_dist.
        - completed_dist: 1.1 times pwt_outer_dist.
        - capture_radius: two vessel lengths, never less than the distance of two steps at speed.
        - avoidance: the COLREGS behaviour, with DEFAULT_BEHAVIOUR_OPTIONS and upstream's other
          parameters.
        """
        if not reference_states:
            raise ValueError(f"Vessel {vessel.id} has an empty reference trajectory")
        speed = float(reference_states[0].speed)
        if speed <= 0:
            speed = float(np.mean([state.speed for state in reference_states]))
        speed = min(speed, float(vessel.max_speed))
        if speed <= 0:
            raise ValueError(f"Vessel {vessel.id} has no positive reference speed, which MOOS-IvP's waypoint behaviour needs")
        end = reference_states[-1]
        others = [actor for actor in initial_scene.actors if actor.id != vessel.id]
        contacts = tuple(contact_cpa_distances(initial_scene, vessel, actor) for actor in sorted(others, key=lambda actor: actor.id))
        min_utility = max((contact.min_util_cpa_dist for contact in contacts), default=float(vessel.safety_radius))
        max_utility = max((contact.max_util_cpa_dist for contact in contacts), default=(1.0 + FULL_UTILITY_MARGIN_RADII) * float(vessel.safety_radius))
        visibility = max(((vis_distance if actor.is_vessel else vis_distance_with_obstacle)(False, vessel.length, False, actor.length) for actor in others), default=0.0)
        outer = max(float(visibility), 2.0 * max_utility)
        return cls(
            goal=(float(end.x), float(end.y)),
            speed=speed,
            max_speed=float(vessel.max_speed),
            min_util_cpa_dist=min_utility,
            max_util_cpa_dist=max_utility,
            pwt_outer_dist=outer,
            pwt_inner_dist=max(max_utility, 0.5 * outer),
            completed_dist=COMPLETED_DISTANCE_FACTOR * outer,
            capture_radius=max(CAPTURE_RADIUS_LENGTHS * float(vessel.length), 2.0 * speed * dt),
            behaviour_options=DEFAULT_BEHAVIOUR_OPTIONS[AVOIDANCE_COLREGS],
            contact_cpa_dists=contacts,
        )

    def as_dict(self) -> Dict[str, Any]:
        """The parameters as the run record and the helm's start config hold them."""
        return {
            "goal": list(self.goal),
            "speed": self.speed,
            "max_speed": self.max_speed,
            "avoidance": self.avoidance,
            "min_util_cpa_dist": self.min_util_cpa_dist,
            "max_util_cpa_dist": self.max_util_cpa_dist,
            "pwt_outer_dist": self.pwt_outer_dist,
            "pwt_inner_dist": self.pwt_inner_dist,
            "completed_dist": self.completed_dist,
            "capture_radius": self.capture_radius,
            "behaviour_options": [list(option) for option in self.behaviour_options],
            "contact_cpa_dists": {str(contact.contact_id): contact.as_dict() for contact in self.contact_cpa_dists},
        }


def parameters_for(vessel: ConcreteVessel, trajectories: Any, dt: float, given: Optional[Mapping[int, MoosIvpParameters]] = None) -> MoosIvpParameters:
    """The parameters of a vessel's run: the ones the caller gave for it, else the SceneGEMS defaults from its generated trajectory."""
    chosen = (given or {}).get(vessel.id)
    return chosen or MoosIvpParameters.from_reference(vessel, trajectories.state_list(vessel), trajectories.initial_scene, dt)
