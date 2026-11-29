import math
import random
import weakref
from dataclasses import dataclass
from itertools import product
from typing import Dict, List, Optional, Set, Tuple

import numpy as np

from concrete_level.colregs_monitoring.colregs_monitor import COLREGSMonitor
from concrete_level.colregs_monitoring.colregs_monitor_state import COLREGSMonitorStateSet
from concrete_level.colregs_monitoring.colregs_rules.colregs_rule_results import COLREGSRuleResultMapSet
from concrete_level.colregs_monitoring.colregs_rules.maneuver_suggestions import ManeuverSuggestions
from concrete_level.colregs_monitoring.maneuver import (
    READILY_APPARENT_PLANNING_MARGIN,
    ManeuverStateSet,
    get_suggested_range_of_heading_change_for_persisting_course,
)
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredSceneWithResults, MonitoredTrajectory
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.relation import Relation
from concrete_level.models.trajectories import Trajectories
from concrete_level.trajectory_generation.maneuvering_domain import CorridorShape, ManeuveringDomain
from concrete_level.trajectory_generation.scene_builder import SceneBuilder
from concrete_level.trajectory_generation.trajectory_builder import TrajectoryBuilder
from utils.colregs_approximations import COLREGSConstraints
from utils.global_constants import EPSILON, MAX_DISTANCE
from utils.interval import Interval
from utils.math_utils import distance, heading_diff, rotate_heading


class SceneNode:
    def __init__(self, monitored_scene_with_results: MonitoredSceneWithResults):
        self.monitored_scene_with_results = monitored_scene_with_results
        self.id = -1
        self.parent: Optional[int] = None
        self.children: Set[int] = set()
        # Set when steering produced no successor at all: the node is a sampling dead
        # end, not a COLREGS failure, so it stays on the tree (it may still be the best
        # path found) but is skipped when picking nodes to expand.
        self.is_dead_end = False
        self.heading_steps: Dict[ConcreteActor, float] = {}
        self.path_cost: float = 0.0
        self.window_depth: int = 0
        # Per-actor end point, as a distance along the actor's ORIGINAL course measured
        # from its start state. Inherited from the parent and only ever raised.
        self.goal_distances: Dict[ConcreteActor, float] = {}
        # Actors that have been in a COLREGS situation anywhere on the path so far.
        self.encountered: Set[ConcreteActor] = set()
        # Per actor, the direction of its last turn larger than the undetectable band on the path
        # so far: 1 to port, -1 to starboard, missing before its first one (record_turn_signs).
        self.turn_signs: Dict[ConcreteActor, int] = {}
        self._record_encounters()

    def _record_encounters(self) -> None:
        for situation_context, _colregs_state in self.monitored_scene_with_results.colregs_states_with_context:
            if situation_context.situation_type is COLREGSType.OTHER:
                continue
            self.encountered.update(situation_context.actors)

    def inherit_running_extremes(self, parent: "SceneNode") -> None:
        self.encountered = set(parent.encountered)
        self._record_encounters()

    @property
    def scene(self) -> ConcreteScene:
        return self.monitored_scene_with_results.scene

    @property
    def colregs_state_set(self) -> COLREGSMonitorStateSet:
        return self.monitored_scene_with_results.colregs_state_set

    @property
    def monitor_result_map_set(self) -> COLREGSRuleResultMapSet:
        return self.monitored_scene_with_results.monitor_result_map_set

    @property
    def maneuver_state_set(self) -> ManeuverStateSet:
        return self.monitored_scene_with_results.maneuver_state_set

    @property
    def maneuver_suggestions(self) -> ManeuverSuggestions:
        return self.monitored_scene_with_results.maneuver_suggestions

    def add_child(self, child: "SceneNode"):
        self.children.add(child.id)
        child.parent = self.id

    def remove_child(self, child: "SceneNode"):
        self.children.discard(child.id)
        child.parent = None

    @property
    def is_root(self) -> bool:
        return self.parent is None


@dataclass
class WindowRepairSpec:
    seed_nodes: List["SceneNode"]
    start: int
    end: int
    free_actors: Set[ConcreteActor]
    rejoin_scene: ConcreteScene
    rejoin_tolerance: float

    @property
    def length(self) -> int:
        return self.end - self.start

    def locked_state(self, depth: int, actor: ConcreteActor) -> ActorState:
        index = min(self.start + depth + 1, self.end)
        return self.seed_nodes[index].scene[actor]

    def locked_heading_change(self, depth: int, actor: ConcreteActor) -> float:
        index = min(self.start + depth + 1, self.end)
        return self.seed_nodes[index].heading_steps.get(actor, 0.0)

    def tolerance(self, actor: ConcreteActor, time_step: float) -> float:
        """How close to the seed's track ``actor`` has to come to rejoin it.

        The rejoin tolerance the planner is given, or REJOIN_STEP_FRACTION of the way the vessel
        makes in one step when that is more. The heading changes the search samples put two
        children of a node tens of meters apart after one step, so a fixed meter was met by
        no window search and the rejoin cost, scaled by it, outweighed every other cost.
        """
        way = abs(self.rejoin_scene[actor].speed) * time_step
        return max(self.rejoin_tolerance, REJOIN_STEP_FRACTION * way)

    def track_miss(self, actor: ConcreteActor, state: ActorState) -> Tuple[float, float]:
        """How far ``state`` is from the seed's track of ``actor`` around the window's end, and its heading error there.

        The track runs from REJOIN_MAX_LAG_FRACTION of the window's steps before ``end`` (at least
        one) to one step past it, so a vessel that a detour has left behind the seed's point at
        ``end`` is measured against the stretch it is on. The heading error is against the
        seed's heading on the closest segment.
        """
        lag = max(1, int(round(REJOIN_MAX_LAG_FRACTION * self.length)))
        first = max(self.start, self.end - lag)
        last = min(len(self.seed_nodes) - 1, self.end + 1)
        if last <= first:
            target = self.seed_nodes[last].scene[actor]
            return distance(state.p, target.p), abs(heading_diff(target.heading, state.heading))
        miss, heading = math.inf, state.heading
        for index in range(first, last):
            begin = self.seed_nodes[index].scene[actor]
            end = self.seed_nodes[index + 1].scene[actor]
            segment_miss = _distance_to_segment(state.p, begin.p, end.p)
            if segment_miss < miss:
                miss, heading = segment_miss, end.heading
        return miss, abs(heading_diff(heading, state.heading))


# A free vessel rejoins the seed within this fraction of the way it makes in one step, or within
# the rejoin tolerance the planner is given when that is larger (WindowRepairSpec.tolerance).
REJOIN_STEP_FRACTION: float = 0.25
# How far behind the seed's point at the window's end a free vessel may rejoin the seed's track,
# as a fraction of the window's steps (WindowRepairSpec.track_miss).
REJOIN_MAX_LAG_FRACTION: float = 0.5


def _distance_to_segment(point: np.ndarray, start: np.ndarray, end: np.ndarray) -> float:
    span = end - start
    length2 = float(np.dot(span, span))
    if length2 <= EPSILON * EPSILON:
        return distance(point, start)
    t = min(1.0, max(0.0, float(np.dot(point - start, span)) / length2))
    return distance(point, start + t * span)


class TrajectoryObjective:
    SETTLE_STEPS: int = 3
    TRACK_TOLERANCE_FRACTION: float = 1.0
    LINE_MAGNET_WEIGHT: float = 6.0
    GOAL_WEIGHT: float = 1.0
    # Cost of a heading change, per maximum turn of a step: a hold beats a wiggle of a few degrees.
    TURN_WEIGHT: float = 1.0
    # Added for a turn larger than the undetectable band that goes the other way from the last one.
    REVERSAL_WEIGHT: float = 2.0

    def __init__(self, actor: ConcreteActor, root: SceneNode, time_step: int, verbose: bool = False, corridor_shape: Optional[CorridorShape] = None):
        self.actor = actor
        # The shape the seed chose for the corridor of this ship, so the costs pull onto the corridor the seed follows.
        self.corridor_shape = corridor_shape
        self.relation = Relation(actor, actor)
        self.time_step = time_step
        self.start_state = root.scene[self.actor]
        self.verbose = verbose
        self.forward = np.array([np.cos(self.start_state.heading), np.sin(self.start_state.heading)])
        self.across = np.array([-np.sin(self.start_state.heading), np.cos(self.start_state.heading)])
        self._domain_cache: Dict[int, Tuple[weakref.ReferenceType, Optional[ManeuveringDomain]]] = {}
        self.start_goal_distance = self.estimate_goal_distance(root)
        self.goal_position = self.start_state.p + self.forward * self.start_goal_distance

    def along_track(self, state: ActorState) -> float:
        return float(np.dot(state.p - self.start_state.p, self.forward))

    def cross_track(self, state: ActorState) -> float:
        """Signed offset from the original track, positive to port of it."""
        return float(np.dot(state.p - self.start_state.p, self.across))

    def estimate_goal_distance(self, node: SceneNode) -> float:
        """Past the far end of the ship's corridor by SETTLE_STEPS steps, however far that is.

        It used to be capped at the distance the ship makes in the hour the planner looked ahead,
        which put the goal short of the corridor's end on a slow overtaking: the plan then ends
        once every give-way ship is back on its original track, so the goal does too.
        """
        settle = self.SETTLE_STEPS * node.scene[self.actor].speed * self.time_step
        far = self._furthest_far_along(node)
        goal_distance = max(far + settle, settle)
        return float(min(goal_distance, MAX_DISTANCE))

    def goal_distance(self, node: SceneNode) -> float:
        return node.goal_distances.get(self.actor, self.start_goal_distance)

    def goal_position_at(self, node: SceneNode) -> np.ndarray:
        return self.start_state.p + self.forward * self.goal_distance(node)

    def updated_goal_distance(self, parent: SceneNode, node: SceneNode) -> float:
        inherited = self.goal_distance(parent)
        if self.is_past_encounter(node):
            return inherited
        return max(inherited, self.estimate_goal_distance(node))

    def maneuvering_domains_for(self, node: SceneNode) -> List[ManeuveringDomain]:
        along = self.along_track(node.scene[self.actor])
        domain = self._union_domain(node)
        if domain is None or along > domain.far_along:
            return []
        return [domain]

    def step_cost(self, parent: SceneNode, node: SceneNode) -> float:
        return self.magnet_cost(node) + self.turn_cost(parent, node)

    def magnet_cost(self, node: SceneNode) -> float:
        scale = max(self.actor.safety_radius, EPSILON)
        point = node.scene[self.actor].p
        domains = self.maneuvering_domains_for(node)
        if domains:
            return sum(domain.magnet_cost(point, scale) for domain in domains)
        return self.LINE_MAGNET_WEIGHT * min(abs(self.cross_track(node.scene[self.actor])), ManeuveringDomain.FAR_CAP_FRACTION * scale) / scale

    def turn_cost(self, parent: SceneNode, node: SceneNode) -> float:
        """What the heading change from ``parent`` to ``node`` costs.

        TURN_WEIGHT per maximum turn of a step for any change, and REVERSAL_WEIGHT more for a
        turn larger than the undetectable band that goes the other way from the vessel's last
        such turn, also with steps on a held course between them. Without it the window search
        chose freely between holding and a wiggle of a few degrees, and between one turn and
        a turn out and straight back, which left hooks and R8(b) failures in the plan.
        """
        change = node.heading_steps.get(self.actor, 0.0)
        max_turn = self.actor.get_max_heading_step(self.time_step)
        if max_turn <= EPSILON or abs(change) <= EPSILON:
            return 0.0
        cost = self.TURN_WEIGHT * abs(change) / max_turn
        colregs_constants = node.maneuver_state_set[self.relation].colregs_constants
        if abs(change) <= significant_turn_threshold(self.actor, self.time_step, colregs_constants):
            return cost
        previous = parent.turn_signs.get(self.actor, 0)
        if previous and previous != _turn_sign(change):
            cost += self.REVERSAL_WEIGHT
        return cost

    def leaf_cost(self, node: SceneNode) -> float:
        state = node.scene[self.actor]
        reachable = max(state.speed * self.time_step, EPSILON)
        along_to_goal = max(self.goal_distance(node) - self.along_track(state), 0.0)
        return self.GOAL_WEIGHT * along_to_goal / reachable

    def calculate_cost(self, node: SceneNode) -> float:
        return node.path_cost + self.leaf_cost(node)

    def reached_goal(self, node: SceneNode) -> bool:
        state = node.scene[self.actor]
        reach = max(self.actor.distance_made(state, (state.heading, state.speed), self.time_step), EPSILON)
        if distance(state.p, self.goal_position_at(node)) <= reach:
            return True
        if not self.is_past_encounter(node):
            return False
        if self.along_track(state) < self._furthest_far_along(node):
            return False
        tolerance = self.TRACK_TOLERANCE_FRACTION * max(self.actor.safety_radius, EPSILON)
        if abs(self.cross_track(state)) > tolerance:
            return False
        colregs_constants = node.maneuver_state_set[self.relation].colregs_constants
        return abs(heading_diff(state.heading, self.start_state.heading)) <= colregs_constants.UNDETECTABLE_HEADING_CHANGE

    def is_past_encounter(self, node: SceneNode) -> bool:
        return self.actor in node.encountered and self.is_resolved(node)

    def is_resolved(self, node: SceneNode) -> bool:
        for situation_context, colregs_state in node.monitored_scene_with_results.colregs_states_with_context:
            if self.actor not in situation_context.actors:
                continue
            if situation_context.situation_type is COLREGSType.OTHER:
                continue
            if not colregs_state.actors_passed_each_other:
                return False
        return True

    def _furthest_far_along(self, node: SceneNode) -> float:
        domain = self._union_domain(node)
        return 0.0 if domain is None else domain.far_along

    def _union_domain(self, node: SceneNode) -> Optional[ManeuveringDomain]:
        context_set = node.monitored_scene_with_results.situation_context_set
        key = id(context_set)
        entry = self._domain_cache.get(key)
        # id() is unique only while the object lives. The context sets of pruned nodes are
        # freed during a search and a new set can get the same address, so an entry counts
        # only for the set it was computed for.
        if entry is None or entry[0]() is not context_set:
            entry = (weakref.ref(context_set), ManeuveringDomain.for_give_way_ship(self.actor, list(context_set.values()), self.corridor_shape))
            self._domain_cache[key] = entry
        return entry[1]


class TrajectoryObjectiveSet(Dict[ConcreteActor, TrajectoryObjective]):
    SAMPLES_PER_INTERVAL: int = 3
    MAX_CHILDREN_PER_EXPANSION: int = 12
    REJOIN_WEIGHT: float = 8.0
    REMAINING_STEP_WEIGHT: float = 0.25

    def __init__(
        self,
        root: SceneNode,
        time_step: int,
        verbose: bool = False,
        samples_per_interval: Optional[int] = None,
        max_children_per_expansion: Optional[int] = None,
        corridor_shapes: Optional[Dict[ConcreteActor, CorridorShape]] = None,
    ):
        shapes = corridor_shapes or {}
        super().__init__({actor: TrajectoryObjective(actor, root, time_step, verbose, shapes.get(actor)) for actor in root.scene.vessels})
        for actor, trajectory_objective in self.items():
            root.goal_distances[actor] = trajectory_objective.start_goal_distance
        self.time_step = time_step
        self.samples_per_interval = self.SAMPLES_PER_INTERVAL if samples_per_interval is None else samples_per_interval
        self.max_children_per_expansion = self.MAX_CHILDREN_PER_EXPANSION if max_children_per_expansion is None else max_children_per_expansion
        self.window_spec: Optional[WindowRepairSpec] = None

    def calculate_step_cost(self, parent: SceneNode, node: SceneNode) -> float:
        return sum(objective.step_cost(parent, node) for actor, objective in self.items() if self._is_costed(actor))

    def calculate_cost(self, node: SceneNode) -> float:
        leaf = sum(objective.leaf_cost(node) for actor, objective in self.items() if self._is_costed(actor))
        return node.path_cost + leaf + self._window_search_cost(node)

    def _is_costed(self, actor: ConcreteActor) -> bool:
        spec = self.window_spec
        return spec is None or actor in spec.free_actors

    def _window_search_cost(self, node: SceneNode) -> float:
        spec = self.window_spec
        if spec is None:
            return 0.0
        remaining = max(spec.length - node.window_depth, 0)
        cost = self.REMAINING_STEP_WEIGHT * remaining
        if node.window_depth >= spec.length:
            cost += self._rejoin_cost(node, spec)
        return cost

    def _rejoin_cost(self, node: SceneNode, spec: WindowRepairSpec) -> float:
        """REJOIN_WEIGHT times the worst miss of the seed's track, in each vessel's own tolerance, plus the heading errors there."""
        worst = 0.0
        heading_err = 0.0
        for actor in spec.free_actors:
            miss, heading_error = spec.track_miss(actor, node.scene[actor])
            worst = max(worst, miss / max(spec.tolerance(actor, self.time_step), EPSILON))
            heading_err += heading_error
        return self.REJOIN_WEIGHT * (worst + heading_err)

    def is_resolved(self, node: SceneNode) -> bool:
        return all(trajectory_objective.is_resolved(node) for trajectory_objective in self.values())

    def reached_goal(self, node: SceneNode) -> bool:
        return all(trajectory_objective.reached_goal(node) for trajectory_objective in self.values())

    def update_path_state(self, parent: SceneNode, node: SceneNode) -> None:
        for actor, trajectory_objective in self.items():
            node.goal_distances[actor] = trajectory_objective.updated_goal_distance(parent, node)

    def get_suggested_headings(self, node: SceneNode) -> List[Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]]:
        actors = self._sampled_actors()
        if not actors:
            return [({}, {})]
        suggested_headings: Dict[ConcreteActor, List[float]] = {}
        heading_changes: Dict[ConcreteActor, List[float]] = {}
        for actor in actors:
            sampled = self._sample_actor_headings(actor, node)
            if sampled is None:
                return []
            heading_changes[actor], suggested_headings[actor] = sampled
        return self.combine_headings(suggested_headings, heading_changes, self.max_children_per_expansion)

    def _sampled_actors(self) -> List[ConcreteActor]:
        actors = list(self.keys())
        spec = self.window_spec
        if spec is None:
            return actors
        return [actor for actor in actors if actor in spec.free_actors]

    def _sample_actor_headings(self, actor: ConcreteActor, node: SceneNode) -> Optional[Tuple[List[float], List[float]]]:
        trajectory_objective = self[actor]
        state = node.scene[actor]
        heading_ranges = self._heading_interval_for(actor, node, trajectory_objective)
        if heading_ranges.empty:
            if trajectory_objective.verbose:
                print(f"WARNING: No kinematic heading range for {actor.name}")
            return None
        colregs_constants = node.maneuver_state_set[Relation(actor, actor)].colregs_constants
        extras = self._heading_extras(node, trajectory_objective, colregs_constants)
        sampled = sample_kinematic_heading_changes(heading_ranges, extras, self.samples_per_interval)
        headings = [rotate_heading(state.heading, change) for change in sampled]
        return sampled, headings

    def _heading_extras(self, node: SceneNode, trajectory_objective: TrajectoryObjective, colregs_constants: COLREGSConstraints) -> List[float]:
        extras = [
            colregs_constants.READILY_APPARENT_HEADING_CHANGE,
            -colregs_constants.READILY_APPARENT_HEADING_CHANGE,
            0.0,
        ]
        for domain in trajectory_objective.maneuvering_domains_for(node):
            extras.append(domain.hold_heading_change)
            extras.append(domain.inbound_heading_change)
        return extras

    def _heading_interval_for(self, actor: ConcreteActor, node: SceneNode, trajectory_objective: TrajectoryObjective) -> Interval:
        """Kinematic step, minus heading changes the COLREGS monitor would reject.

        Give-way vessels may steer any way after the first evasive, so reverse is no
        longer dropped from their action set. Stand-on vessels, and the first give-way
        turn, are still clipped to the monitor's suggested types.
        """
        colregs_constants = node.maneuver_state_set[Relation(actor, actor)].colregs_constants
        heading_ranges = kinematic_heading_change_interval(actor, trajectory_objective.time_step, colregs_constants)
        if heading_ranges.empty or actor not in node.maneuver_suggestions:
            return heading_ranges
        suggested = node.maneuver_suggestions.get_suggested_range_of_heading_change(actor, trajectory_objective.time_step, colregs_constants)
        restricted = heading_ranges & suggested
        if not restricted.empty:
            return Interval(restricted)
        persist_only = heading_ranges & suggested_persist_interval(actor, trajectory_objective.time_step, colregs_constants)
        if persist_only.empty:
            return heading_ranges
        return Interval(persist_only)

    @staticmethod
    def combine_headings(
        headings: Dict[ConcreteActor, List[float]],
        heading_changes: Dict[ConcreteActor, List[float]],
        max_combinations: Optional[int] = None,
    ) -> List[Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]]:
        if not headings:
            return []
        actors = list(headings.keys())
        lists = [list(zip(headings[a], heading_changes[a])) for a in actors]
        if max_combinations is None:
            return [_heading_combo(actors, combo) for combo in product(*lists)]
        return _sampled_heading_combos(actors, lists, max_combinations)


def suggested_persist_interval(actor: ConcreteActor, time_step: float, colregs_constants: COLREGSConstraints) -> Interval:
    return get_suggested_range_of_heading_change_for_persisting_course(actor.get_max_heading_step(time_step), time_step, colregs_constants)


def _heading_combo(actors: List[ConcreteActor], combo: Tuple) -> Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]:
    entry = {actor: heading for actor, (heading, _) in zip(actors, combo)}
    changes = {actor: change for actor, (_, change) in zip(actors, combo)}
    return entry, changes


def _combo_key(changes: Dict[ConcreteActor, float], actors: List[ConcreteActor]) -> Tuple[float, ...]:
    return tuple(changes[actor] for actor in actors)


def _persist_combo(actors: List[ConcreteActor], lists: List[List[Tuple[float, float]]]) -> Optional[Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]]:
    picked = []
    for pairs in lists:
        best = min(pairs, key=lambda pair: abs(pair[1]))
        if abs(best[1]) > 0.1:
            return None
        picked.append(best)
    return _heading_combo(actors, tuple(picked))


def _sampled_heading_combos(
    actors: List[ConcreteActor],
    lists: List[List[Tuple[float, float]]],
    max_combinations: int,
) -> List[Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]]:
    """Always try persist (hold the current heading), then random legal products."""
    result: List[Tuple[Dict[ConcreteActor, float], Dict[ConcreteActor, float]]] = []
    seen = set()
    persist = _persist_combo(actors, lists)
    if persist is not None:
        result.append(persist)
        seen.add(_combo_key(persist[1], actors))
    attempts = 0
    limit = max(max_combinations * 8, max_combinations)
    while len(result) < max_combinations and attempts < limit:
        attempts += 1
        combo = tuple(random.choice(pairs) for pairs in lists)
        entry = _heading_combo(actors, combo)
        key = _combo_key(entry[1], actors)
        if key in seen:
            continue
        seen.add(key)
        result.append(entry)
    return result


def significant_turn_threshold(actor: ConcreteActor, time_step: float, colregs_constants: COLREGSConstraints) -> float:
    """The largest heading change of one step that still holds the course: the undetectable band, at most a full turn."""
    return min(
        colregs_constants.undetectable_heading_change(time_step),
        colregs_constants.UNDETECTABLE_HEADING_CHANGE,
        actor.get_max_heading_step(time_step),
    )


def _turn_sign(change: float) -> int:
    return 1 if change > 0 else -1


def record_turn_signs(node: SceneNode, parent: SceneNode, time_step: float, colregs_constants: COLREGSConstraints) -> None:
    """Carry the parent's last turn directions over to ``node`` and note its own turns beyond the undetectable band."""
    signs = dict(parent.turn_signs)
    for actor, change in node.heading_steps.items():
        if abs(change) > significant_turn_threshold(actor, time_step, colregs_constants):
            signs[actor] = _turn_sign(change)
    node.turn_signs = signs


def kinematic_heading_change_interval(actor: ConcreteActor, time_step: float, colregs_constants: COLREGSConstraints) -> Interval:
    """Full kinematic turn, minus the Rule 8 dead zone between persisting and readily apparent."""
    max_heading_step = actor.get_max_heading_step(time_step)
    if max_heading_step <= 0:
        return Interval()
    persist = max(significant_turn_threshold(actor, time_step, colregs_constants) - EPSILON, 0.0)
    readily_apparent = colregs_constants.readily_apparent_heading_change(time_step) * READILY_APPARENT_PLANNING_MARGIN + EPSILON
    parts: List[Interval] = []
    if persist > 0:
        parts.append(Interval.closed(-persist, persist))
    if readily_apparent <= max_heading_step:
        parts.append(Interval.closed(readily_apparent, max_heading_step))
        parts.append(Interval.closed(-max_heading_step, -readily_apparent))
    if not parts:
        return Interval()
    return Interval(*parts)


def sample_kinematic_heading_changes(heading_ranges: Interval, extras: List[float], k: int) -> List[float]:
    """Endpoints of every band, plus hold-course and readily apparent angles when they fit."""
    samples: List[float] = []
    for sub in heading_ranges._intervals:
        samples.extend(_sample_subinterval(sub.lower, sub.upper, extras, k))
    return samples


def _sample_subinterval(low: float, high: float, extras: List[float], k: int) -> List[float]:
    if k <= 1 or high - low <= 0:
        return [random.uniform(low, high)]
    chosen = [low, high]
    for extra in extras:
        if len(chosen) >= k:
            break
        if _is_fresh_interior(extra, low, high, chosen):
            chosen.append(extra)
    mid = (low + high) / 2.0
    if len(chosen) < k and _is_fresh_interior(mid, low, high, chosen):
        chosen.append(mid)
    while len(chosen) < k:
        chosen.append(random.uniform(low, high))
    return chosen


def _is_fresh_interior(value: float, low: float, high: float, chosen: List[float]) -> bool:
    if value <= low + EPSILON or value >= high - EPSILON:
        return False
    return all(abs(value - existing) > EPSILON for existing in chosen)


class TrajectoryTreeBuilder:
    def __init__(self, root_scene: ConcreteScene, time_step: int, monitor_set: COLREGSMonitor, root_node: Optional[SceneNode] = None):
        del root_scene
        self._next_node_id = 0
        self.node_list: Dict[int, SceneNode] = {}
        if root_node is None:
            self.root = SceneNode(monitored_scene_with_results=monitor_set.initial_monitored_scene_with_results)
        else:
            self.root = root_node
        self.add_node(None, self.root)
        self.time_step = time_step
        self.monitor = monitor_set

    def add_node(self, parent: Optional[SceneNode], node: SceneNode):
        new_node_id = self._next_node_id
        self._next_node_id += 1
        self.node_list[new_node_id] = node
        node.id = new_node_id
        if parent is not None:
            parent.add_child(node)

    @property
    def leaves(self) -> List[SceneNode]:
        return [node for node in self.nodes if len(node.children) == 0]

    @property
    def nodes(self) -> List[SceneNode]:
        return list(self.node_list.values())

    @property
    def expandable_leaves(self) -> List[SceneNode]:
        return [node for node in self.leaves if not node.is_dead_end]

    @property
    def expandable_nodes(self) -> List[SceneNode]:
        return [node for node in self.nodes if not node.is_dead_end]

    def __len__(self):
        return len(self.node_list)

    def node(self, id: int) -> SceneNode:
        return self.node_list[id]

    def parent(self, node: SceneNode) -> SceneNode:
        if node.parent is None:
            raise ValueError("Node is root")
        return self.node_list[node.parent]

    def get_path(self, node: SceneNode) -> List[SceneNode]:
        path = []
        node_to_add = node
        while not node_to_add.is_root:
            path.append(node_to_add)
            node_to_add = self.parent(node_to_add)
        path.append(node_to_add)
        path.reverse()
        return path

    def get_path_trajectories(self, node: SceneNode) -> Tuple[Trajectories, List[SceneNode]]:
        node_path = self.get_path(node)
        builder = TrajectoryBuilder(scene_list=[node.scene for node in node_path], time_step=self.time_step)
        return builder.build(), node_path

    def get_monitored_trajectory(self, node: SceneNode) -> MonitoredTrajectory:
        node_path = self.get_path(node)
        monitored_trajectory = MonitoredTrajectory(time_step=self.time_step)
        for node in node_path:
            monitored_trajectory.add_scene(node.monitored_scene_with_results)
        return monitored_trajectory

    def remove_branch(self, node: SceneNode) -> None:
        if node.is_root:
            return

        self.parent(node).remove_child(node)
        list_of_children = self.get_all_children_recursively(node) + [node]
        for child in list_of_children:
            self.node_list.pop(child.id, None)

    def get_all_children_recursively(self, node: SceneNode) -> List[SceneNode]:
        children = []
        for child in node.children:
            children.append(self.node(child))
            children.extend(self.get_all_children_recursively(self.node(child)))
        return children

    def remove_branch_until_parent_with_multiple_children(self, node: SceneNode) -> None:
        iter_node = node
        branch_to_remove = None
        while not iter_node.is_root:
            parent = self.parent(iter_node)
            if len(parent.children) > 1:
                branch_to_remove = iter_node
                break
            iter_node = parent

        if branch_to_remove is not None:
            self.remove_branch(branch_to_remove)

    def steer_actors(self, parent: SceneNode, trajectory_objective_set: TrajectoryObjectiveSet) -> List[SceneNode]:
        suggested_headings = trajectory_objective_set.get_suggested_headings(parent)
        if not suggested_headings:
            suggested_headings = [({}, {})]
        return [self._steer_one(parent, trajectory_objective_set, headings, heading_changes) for headings, heading_changes in suggested_headings]

    def _steer_one(
        self,
        parent: SceneNode,
        trajectory_objective_set: TrajectoryObjectiveSet,
        headings: Dict[ConcreteActor, float],
        heading_changes: Dict[ConcreteActor, float],
    ) -> SceneNode:
        spec = trajectory_objective_set.window_spec
        next_scene = SceneBuilder(parent.scene)
        changes = dict(heading_changes)
        for actor in parent.scene.vessels:
            change, next_state = self._next_actor_motion(parent, actor, headings, spec)
            next_scene.set_state(actor, next_state)
            changes[actor] = change
        monitored = self.monitor.step(parent.monitored_scene_with_results, next_scene.build(), self.time_step)
        next_node = SceneNode(monitored_scene_with_results=monitored)
        next_node.heading_steps = changes
        next_node.window_depth = parent.window_depth + 1
        if spec is not None and next_node.window_depth >= spec.length:
            next_node.is_dead_end = True
        next_node.inherit_running_extremes(parent)
        record_turn_signs(next_node, parent, self.time_step, self.monitor.colregs_constants)
        trajectory_objective_set.update_path_state(parent, next_node)
        next_node.path_cost = parent.path_cost + trajectory_objective_set.calculate_step_cost(parent, next_node)
        return next_node

    def _next_actor_motion(
        self,
        parent: SceneNode,
        actor: ConcreteActor,
        headings: Dict[ConcreteActor, float],
        spec: Optional[WindowRepairSpec],
    ) -> Tuple[float, ActorState]:
        if spec is not None and actor not in spec.free_actors:
            return spec.locked_heading_change(parent.window_depth, actor), spec.locked_state(parent.window_depth, actor)
        actor_state = parent.scene[actor]
        heading = headings[actor]
        next_state = actor.simulate(actor_state, (heading, actor_state.speed), self.time_step)
        return heading_diff(heading, actor_state.heading), next_state

    def get_best_nodes(self, trajectory_objective: TrajectoryObjective, k: int) -> List[SceneNode]:
        nodes = self.nodes
        nodes.sort(key=lambda node: trajectory_objective.calculate_cost(node))
        return nodes[:k]

    def get_best_node(self, trajectory_objective: TrajectoryObjective) -> SceneNode:
        return self.get_best_nodes(trajectory_objective, 1)[0]

    def prune_worst_leaves_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> None:
        for node in self.get_worst_leafs_global(trajectory_objective_set, k):
            self.remove_branch(node)

    def get_worst_leafs(self, trajectory_objective: TrajectoryObjective, k: int) -> List[SceneNode]:
        nodes = self.leaves
        nodes.sort(key=lambda node: trajectory_objective.calculate_cost(node), reverse=True)
        return nodes[:k]

    def get_best_leafs_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> List[SceneNode]:
        nodes = self.leaves
        nodes.sort(key=lambda node: trajectory_objective_set.calculate_cost(node))
        return nodes[:k]

    def get_best_leaf_global(self, trajectory_objective_set: TrajectoryObjectiveSet) -> SceneNode:
        return self.get_best_leafs_global(trajectory_objective_set, 1)[0]

    def get_worst_leafs_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> List[SceneNode]:
        nodes = self.leaves
        nodes.sort(key=lambda node: trajectory_objective_set.calculate_cost(node), reverse=True)
        return nodes[:k]

    def get_best_nodes_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> List[SceneNode]:
        nodes = self.nodes
        nodes.sort(key=lambda node: trajectory_objective_set.calculate_cost(node))
        return nodes[:k]

    def get_best_expandable_leafs_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> List[SceneNode]:
        nodes = self.expandable_leaves
        nodes.sort(key=lambda node: trajectory_objective_set.calculate_cost(node))
        return nodes[:k]

    def get_best_expandable_nodes_global(self, trajectory_objective_set: TrajectoryObjectiveSet, k: int) -> List[SceneNode]:
        nodes = self.expandable_nodes
        nodes.sort(key=lambda node: trajectory_objective_set.calculate_cost(node))
        return nodes[:k]
