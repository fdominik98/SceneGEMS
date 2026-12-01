from typing import Callable, Dict, List, NamedTuple, Optional, Sequence, Set, Tuple

import numpy as np

from concrete_level.colregs_monitoring.colregs_monitor import COLREGSMonitor
from concrete_level.colregs_monitoring.colregs_rules.colregs_rules import COLREGSRule
from concrete_level.colregs_monitoring.colregs_rules.conditions.stand_on_course_persistence_condition import StandOnCoursePersistenceCondition
from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredSceneWithResults
from concrete_level.colregs_monitoring.situation_context import COLREGSType, SituationContext
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteActor
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.relation import Relation
from concrete_level.trajectory_generation.maneuvering_domain import CorridorShape, ManeuveringDomain
from concrete_level.trajectory_generation.scene_builder import SceneBuilder
from concrete_level.trajectory_generation.trajectory_tree_builder import SceneNode, WindowRepairSpec, kinematic_heading_change_interval, record_turn_signs
from utils.colregs_approximations import COLREGSConstraints
from utils.global_constants import EPSILON
from utils.math_utils import calculate_heading, heading_diff, rotate_heading

PHASE_BEFORE = "before"
PHASE_OUTBOUND = "outbound"
PHASE_PARALLEL = "parallel"
PHASE_INBOUND = "inbound"
PHASE_AFTER = "after"
PHASE_ORDER = (PHASE_OUTBOUND, PHASE_PARALLEL, PHASE_INBOUND, PHASE_AFTER)
PHASE_PAD_STEPS = 1
SEED_SETTLE_STEPS = 3
MAX_WINDOW_STEPS = 8
# A seed whose give-way ships are not all back on their tracks after this many times the time each
# needs to go round its corridor at its own speed cannot get back (a ship held on its course, one
# that stands still): it ends there. A net for those seeds, not a length the planner aims for.
SEED_RETURN_TIME_FACTOR = 3.0

CorridorShapes = Dict[ConcreteActor, CorridorShape]
# The shapes a give-way ship's corridor may take: every outbound angle with every width
# factor. An angle of 0 keeps the slant the corridor has (the readily apparent change).
CORRIDOR_OUTBOUND_ANGLES_DEG = (0.0, 45.0, 60.0, 80.0)
CORRIDOR_WIDTH_FACTORS = (1.0, 1.5, 2.0, 3.0, 4.0, 6.0)
# A shape is taken when, at the first failure onset where its seed differs from the seed in use,
# that onset comes at least this many steps later, or not at all (`onsets_improve`).
SEARCH_MIN_GAIN_STEPS = 4
SEARCH_MAX_ROUNDS = 12
SEARCH_MAX_BUILDS = 200


class LatchedGiveWayStore:
    """First give-way context per relation, kept after the pair reverts to OTHER."""

    def __init__(self, shapes: Optional[CorridorShapes] = None) -> None:
        self._shapes: CorridorShapes = dict(shapes or {})
        self._contexts: Dict[ConcreteActor, Dict[Relation, SituationContext]] = {}
        self._cached_domains: Optional[Dict[ConcreteActor, ManeuveringDomain]] = None

    def update(self, monitored: MonitoredSceneWithResults) -> None:
        for relation, context in monitored.situation_context_set.items():
            if context.situation_type is COLREGSType.OTHER:
                continue
            for actor in context.actors:
                if not context.is_give_way_actor(actor):
                    continue
                per_actor = self._contexts.setdefault(actor, {})
                if relation not in per_actor:
                    per_actor[relation] = context
                    self._cached_domains = None

    def domains(self) -> Dict[ConcreteActor, ManeuveringDomain]:
        if self._cached_domains is None:
            self._cached_domains = self._compute_domains()
        return self._cached_domains

    def return_deadline(self) -> float:
        """The time by which every give-way ship with a corridor should be back on its original track.

        Per ship, SEED_RETURN_TIME_FACTOR times the time it needs at its own speed to go round its
        corridor (out to the outer offset, along it to D, and back), counted from the encounter the
        corridor starts at, which is also where the corridor's along axis starts. The latest of
        them. A ship that stands still gets no time: it cannot go round anything.
        """
        deadline = 0.0
        for actor, domain in self.domains().items():
            first = min(self._contexts[actor].values(), key=lambda context: context.start_timestamp)
            speed = first.start_scene[actor].speed
            if speed <= EPSILON:
                deadline = max(deadline, float(first.start_timestamp))
                continue
            path = max(domain.along_d, domain.along_c, 0.0) + 2.0 * abs(domain.outer_across)
            deadline = max(deadline, first.start_timestamp + SEED_RETURN_TIME_FACTOR * path / speed)
        return deadline

    def _compute_domains(self) -> Dict[ConcreteActor, ManeuveringDomain]:
        domains: Dict[ConcreteActor, ManeuveringDomain] = {}
        for actor, by_relation in self._contexts.items():
            domain = ManeuveringDomain.for_give_way_ship(actor, list(by_relation.values()), self._shapes.get(actor))
            if domain is not None:
                domains[actor] = domain
        return domains


def latched_domains_from_nodes(nodes: Sequence[SceneNode], shapes: Optional[CorridorShapes] = None) -> Dict[ConcreteActor, ManeuveringDomain]:
    store = LatchedGiveWayStore(shapes)
    for node in nodes:
        store.update(node.monitored_scene_with_results)
    return store.domains()


def phase_of_pose(domain: Optional[ManeuveringDomain], along: float, across: float) -> str:
    if domain is None or along < domain.t0 - EPSILON:
        return PHASE_BEFORE
    if along < domain.along_c - EPSILON and not domain.near_outer(across):
        return PHASE_OUTBOUND
    if along < domain.along_c - EPSILON:
        return PHASE_PARALLEL
    if not domain.near_track(across):
        return PHASE_INBOUND
    return PHASE_AFTER


def phase_of_actor(actor: ConcreteActor, node: SceneNode, domain: Optional[ManeuveringDomain]) -> str:
    if domain is None:
        return PHASE_BEFORE
    along, across = domain.local(node.scene[actor].p)
    return phase_of_pose(domain, along, across)


def next_phase(phase: str) -> str:
    if phase == PHASE_BEFORE:
        return PHASE_OUTBOUND
    if phase not in PHASE_ORDER:
        return PHASE_AFTER
    index = PHASE_ORDER.index(phase)
    return PHASE_ORDER[min(index + 1, len(PHASE_ORDER) - 1)]


def seed_desired_heading(state: ActorState, domain: Optional[ManeuveringDomain], original_heading: float) -> float:
    if domain is None:
        return original_heading
    along, across = domain.local(state.p)
    phase = phase_of_pose(domain, along, across)
    if phase == PHASE_OUTBOUND:
        return float(calculate_heading(domain.vertex_b - domain.vertex_a))
    if phase == PHASE_INBOUND:
        return float(calculate_heading(domain.vertex_d - domain.vertex_c))
    return original_heading


def clipped_heading(actor: ConcreteActor, state: ActorState, desired: float, time_step: int, colregs_constants: COLREGSConstraints) -> float:
    delta = heading_diff(desired, state.heading)
    max_step = actor.get_max_heading_step(time_step)
    delta = float(np.clip(delta, -max_step, max_step))
    legal = kinematic_heading_change_interval(actor, time_step, colregs_constants)
    if legal.empty:
        return state.heading
    return rotate_heading(state.heading, legal.crop(delta))


def stand_on_bound_actors(monitored: MonitoredSceneWithResults, colregs_constants: COLREGSConstraints) -> Set[ConcreteActor]:
    """Vessels that Rule 17 holds on their course at this scene.

    A corridor only knows the encounters its ship gives way in. A ship that stands on in
    another one as well (overtaken while it gives way head-on) is bound again as soon as
    its own give-way encounters are over, and a turn onto the next corridor leg then fails
    Rule 17. The monitor's own condition decides, so the seed and the monitor agree.
    """
    scene = monitored.monitored_scene
    return {actor for actor in scene.scene.vessels if StandOnCoursePersistenceCondition(Relation(actor, actor), actor, colregs_constants).is_bound(scene)}


def follow_step(
    scene: ConcreteScene,
    domains: Dict[ConcreteActor, ManeuveringDomain],
    original_headings: Dict[ConcreteActor, float],
    time_step: int,
    colregs_constants: COLREGSConstraints,
    held_actors: Optional[Set[ConcreteActor]] = None,
) -> Tuple[ConcreteScene, Dict[ConcreteActor, float]]:
    """One seed step: every vessel steers for its corridor, ``held_actors`` keep the heading they have."""
    builder = SceneBuilder(scene)
    changes: Dict[ConcreteActor, float] = {}
    for actor in scene.vessels:
        state = scene[actor]
        if held_actors and actor in held_actors:
            heading = state.heading
        else:
            desired = seed_desired_heading(state, domains.get(actor), original_headings[actor])
            heading = clipped_heading(actor, state, desired, time_step, colregs_constants)
        changes[actor] = heading_diff(heading, state.heading)
        builder.set_state(actor, actor.simulate(state, (heading, state.speed), time_step))
    return builder.build(), changes


def build_seed_nodes(
    monitor: COLREGSMonitor,
    time_step: int,
    horizon: float,
    should_stop: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[List[SceneNode]], None]] = None,
    shapes: Optional[CorridorShapes] = None,
    stop_when: Optional[Callable[[List[SceneNode]], bool]] = None,
) -> List[SceneNode]:
    """The seed: every give-way ship follows its corridor, shaped by ``shapes`` where given.

    It ends once every give-way ship is back on its original track, or at ``horizon`` when no
    ship has had to give way by then (``seed_goes_on``).

    ``stop_when`` is asked after every step, with the nodes so far, and ends the seed early
    when it says so: the corridor search passes a `TrialJudge`, which stops a trial as soon as
    it is known whether it beats the seed in use.
    """
    root = SceneNode(monitored_scene_with_results=monitor.initial_monitored_scene_with_results)
    root.heading_steps = {actor: 0.0 for actor in root.scene.vessels}
    original_headings = original_headings_from_root(root)
    nodes = [root]
    latched = LatchedGiveWayStore(shapes)
    current = root
    while seed_goes_on(nodes, latched, horizon):
        if should_stop is not None and should_stop():
            break
        current = _append_seed_step(nodes, current, monitor, original_headings, time_step, latched)
        if on_progress is not None:
            on_progress(nodes)
        if stop_when is not None and stop_when(nodes):
            break
    return nodes


def seed_goes_on(nodes: Sequence[SceneNode], latched: LatchedGiveWayStore, horizon: float) -> bool:
    """Whether the seed takes another step.

    Once a ship has had to give way, the seed goes on until every give-way ship is back on its
    original track (``seed_maneuver_finished``), however long that takes: a slow overtaking runs
    for hours before the overtaking ship is past and back, and a plan cut at a fixed time leaves
    the manoeuvre unfinished. Only a seed that cannot get back ends early, at the latched ships'
    ``return_deadline``. ``horizon`` bounds a seed in which no ship has had to give way yet, since
    nothing else would end it.
    """
    timestamp = nodes[-1].monitored_scene_with_results.timestamp
    if not latched.domains():
        return timestamp < horizon
    if seed_maneuver_finished(nodes, latched):
        return False
    return timestamp < latched.return_deadline()


def seed_reached_its_end(nodes: Sequence[SceneNode], shapes: Optional[CorridorShapes], horizon: float) -> bool:
    """Whether the path ends where the seed rules end it: every give-way ship back on its original
    track, or ``horizon`` reached when no ship had to give way.

    False for a path that a stop cut short (a deadline, a cancel, the iteration limit), and for one
    that ended at the ships' ``return_deadline`` without them back on their tracks: neither is a
    complete plan, whatever the monitor says of the scenes it has. The latched encounters are
    replayed over the whole path, as ``extend_seed_nodes`` does before it goes on.
    """
    latched = LatchedGiveWayStore(shapes)
    for node in nodes:
        latched.update(node.monitored_scene_with_results)
    if not latched.domains():
        return nodes[-1].monitored_scene_with_results.timestamp >= horizon
    return seed_maneuver_finished(nodes, latched)


def corridor_shape_ladder(readily_apparent_angle: float) -> List[CorridorShape]:
    """Every shape a corridor may take, the one that loses the least progress first."""
    shapes = [CorridorShape(float(np.radians(angle)), factor) for angle in CORRIDOR_OUTBOUND_ANGLES_DEG for factor in CORRIDOR_WIDTH_FACTORS]
    return sorted(shapes, key=lambda shape: (shape.lost_progress(readily_apparent_angle), shape.width_factor))


def search_seed_corridors(
    monitor: COLREGSMonitor,
    time_step: int,
    horizon: float,
    should_stop: Optional[Callable[[], bool]] = None,
    on_progress: Optional[Callable[[List[SceneNode]], None]] = None,
) -> Tuple[List[SceneNode], CorridorShapes]:
    """The seed, with the corridors reshaped until the monitor passes it or no shape helps.

    The first seed has every corridor as its frozen domains size it, and is reported step
    by step through ``on_progress``. While the seed fails, the ships named by its failures
    try the other shapes of the ladder, mildest first, and the first shape whose seed beats
    the one in use is kept: at the first failure onset where the two differ, the trial's
    comes `SEARCH_MIN_GAIN_STEPS` later or not at all (`onsets_improve`). A failure that
    every shape keeps, at the same step, therefore no longer hides the failures after it: a
    Rule 8(c) from the first turn, which every shape makes at the same place, used to stop
    the search, while a wider corridor removed every later failure. The monitor judges
    every trial, so a shape is taken for what it does to the whole scene: the manoeuvres of
    the other vessels, the vessels the ship has no encounter with, and every rule. Trials
    end as soon as their comparison is decided (`TrialJudge`) and report nothing; a trial
    that is taken is built again in full when it was cut short. There are no random numbers.

    Returns the seed and the shapes it was built with (ships on the default shape are left
    out). A seed that still fails is returned whole, for the window repair.
    """
    shapes: CorridorShapes = {}
    nodes = build_seed_nodes(monitor, time_step, horizon, should_stop=should_stop, on_progress=on_progress)
    ladder = corridor_shape_ladder(monitor.colregs_constants.READILY_APPARENT_HEADING_CHANGE)
    builds = 0
    for _ in range(SEARCH_MAX_ROUNDS):
        onsets = failure_onsets(nodes)
        if not onsets or (should_stop is not None and should_stop()):
            break
        spent, improved = _first_improving_shape(nodes, onsets, shapes, ladder, monitor, time_step, horizon, should_stop, SEARCH_MAX_BUILDS - builds)
        builds += spent
        if improved is None:
            break
        actor, shape, nodes, cut_short = improved
        shapes[actor] = shape
        if cut_short:
            # The next round compares against this seed's every failure, and the window repair needs it whole.
            nodes = build_seed_nodes(monitor, time_step, horizon, should_stop=should_stop, shapes=shapes)
    return nodes, {actor: shape for actor, shape in shapes.items() if shape != CorridorShape()}


def _first_improving_shape(
    nodes: List[SceneNode],
    onsets: Sequence["FailureOnset"],
    shapes: CorridorShapes,
    ladder: Sequence[CorridorShape],
    monitor: COLREGSMonitor,
    time_step: int,
    horizon: float,
    should_stop: Optional[Callable[[], bool]],
    build_budget: int,
) -> Tuple[int, Optional[Tuple[ConcreteActor, CorridorShape, List[SceneNode], bool]]]:
    """The seed builds spent, and the first ship and shape whose seed beats ``nodes`` (None when none does).

    The trial comes with whether its judge cut it short.
    """
    builds = 0
    for actor in _reshapable_actors(nodes, onsets, shapes):
        current = shapes.get(actor, CorridorShape())
        for shape in ladder:
            if shape == current:
                continue
            if builds >= build_budget or (should_stop is not None and should_stop()):
                return builds, None
            judge = TrialJudge(onsets, SEARCH_MIN_GAIN_STEPS)
            trial = build_seed_nodes(monitor, time_step, horizon, should_stop=should_stop, shapes={**shapes, actor: shape}, stop_when=judge)
            builds += 1
            if onsets_improve(onsets, failure_onsets(trial), SEARCH_MIN_GAIN_STEPS):
                return builds, (actor, shape, trial, judge.decided)
    return builds, None


def _reshapable_actors(nodes: Sequence[SceneNode], onsets: Sequence["FailureOnset"], shapes: CorridorShapes) -> List[ConcreteActor]:
    """The ships with a corridor that the failures of the seed name.

    First those named at the seed's first failed node, by id, as the search has always tried
    them; then those named by later failure onsets, in the order of their first onset. Every
    ship with a corridor when the failures name none.
    """
    corridors = latched_domains_from_nodes(nodes, shapes)
    first_index = onsets[0].node if onsets else None
    leading = {actor for onset in onsets if onset.node == first_index for actor in (onset.relation.actor1, onset.relation.actor2) if actor in corridors}
    named = sorted(leading, key=lambda actor: actor.id)
    for onset in onsets:
        for actor in sorted((onset.relation.actor1, onset.relation.actor2), key=lambda actor: actor.id):
            if actor in corridors and actor not in named:
                named.append(actor)
    return named or sorted(corridors, key=lambda actor: actor.id)


class FailureOnset(NamedTuple):
    """A rule of a vessel pair (or of one vessel, keyed by itself) turning FAILED at the node with index ``node`` of a seed."""

    node: int
    relation: Relation
    rule: COLREGSRule


def _failed_rule_keys(node: SceneNode) -> List[Tuple[Relation, COLREGSRule]]:
    """The rules failed at ``node``, in the monitor's order."""
    return [(relation, rule) for relation, rules in node.monitor_result_map_set.get_failed_rules().items() for rule in rules]


def failure_onsets(nodes: Sequence[SceneNode]) -> List[FailureOnset]:
    """Every failure of the seed where it begins, in node order.

    A rule's result is carried from node to node, so a failed rule stays failed at every later
    node until the rule restarts; it counts once, at the node where it turned FAILED, and once
    more for every time it fails again after a restart. The root is not judged
    (`first_failure_index`), so the first onset is at the first failed node.
    """
    onsets: List[FailureOnset] = []
    previous: Set[Tuple[Relation, COLREGSRule]] = set()
    for index, node in enumerate(nodes):
        if index == 0:
            continue
        failed = _failed_rule_keys(node)
        onsets.extend(FailureOnset(index, relation, rule) for relation, rule in failed if (relation, rule) not in previous)
        previous = set(failed)
    return onsets


def onsets_improve(current: Sequence[FailureOnset], trial: Sequence[FailureOnset], min_gain: int) -> bool:
    """Whether a trial seed with the failure onsets ``trial`` beats the seed with ``current``.

    The onsets are compared by node, position by position; a missing one is later than any.
    At the first position where they differ, the trial is better when its onset comes at least
    ``min_gain`` nodes after the current one, or it has none there. Equal lists are not better.
    """
    for position in range(max(len(current), len(trial))):
        if position >= len(trial):
            return True
        if position >= len(current):
            return False
        if trial[position].node != current[position].node:
            return trial[position].node >= current[position].node + min_gain
    return False


class TrialJudge:
    """Ends a trial seed as soon as `onsets_improve` of it against ``current`` can no longer change.

    Given to `build_seed_nodes` as ``stop_when``: each call reads the nodes appended since the
    last one. The trial is decided when it has a failure onset that differs from the current
    seed's at that position (earlier, or less than ``min_gain`` later), when it has gone
    ``min_gain`` nodes past the current seed's next onset without one of its own, or when it has
    matched every onset of the current seed (it can then tie or fail more, never do better).
    The verdict itself is `onsets_improve` of what was built.
    """

    def __init__(self, current: Sequence[FailureOnset], min_gain: int) -> None:
        self._current = [onset.node for onset in current]
        self._min_gain = min_gain
        self._matched = 0
        self._previous: Set[Tuple[Relation, COLREGSRule]] = set()
        self._judged = 1  # the root is not judged
        self.decided = False

    def __call__(self, nodes: Sequence[SceneNode]) -> bool:
        while not self.decided and self._judged < len(nodes):
            self.decided = self._judge(self._judged, nodes[self._judged])
            self._judged += 1
        return self.decided

    def _judge(self, index: int, node: SceneNode) -> bool:
        failed = _failed_rule_keys(node)
        for key in failed:
            if key in self._previous:
                continue
            if self._matched >= len(self._current) or self._current[self._matched] != index:
                return True
            self._matched += 1
        self._previous = set(failed)
        if self._matched >= len(self._current):
            return True
        upcoming = self._current[self._matched]
        return index >= upcoming and index + 1 >= upcoming + self._min_gain


class RepairHold:
    """Vessels that keep the heading a repaired stretch left them on, and the pairs of the failure it repaired.

    A repaired stretch that does not rejoin the seed ends with its vessels turned out. Following the
    corridor from there turned them straight back at full rate: a hook, a Rule 8(b) failure (course held
    after the manoeuvre) and the next repair, which turned them out again. Held, they come back once,
    after the manoeuvre has done its work. They are let go for good once every pair has passed each
    other (the monitor's ``actors_passed_each_other``; a pair it does not track does not keep them) and
    HEADING_PERSISTENCE_TIME has passed since the hold began.
    """

    def __init__(self, vessels: Set[ConcreteActor], pairs: Sequence[Relation]) -> None:
        self.vessels: Set[ConcreteActor] = set(vessels)
        self.pairs: List[Relation] = list(pairs)
        self.since: Optional[float] = None

    def held(self, monitored: MonitoredSceneWithResults, colregs_constants: COLREGSConstraints) -> Set[ConcreteActor]:
        """The vessels held at this scene; none once they have been let go."""
        if not self.vessels:
            return set()
        timestamp = float(monitored.timestamp)
        if self.since is None:
            self.since = timestamp
        if timestamp - self.since >= colregs_constants.HEADING_PERSISTENCE_TIME and self._pairs_passed(monitored):
            self.vessels = set()
            return set()
        return set(self.vessels)

    def _pairs_passed(self, monitored: MonitoredSceneWithResults) -> bool:
        states = monitored.colregs_state_set
        for relation in self.pairs:
            if relation in states and not states[relation].actors_passed_each_other:
                return False
        return True


def failed_pairs(node: SceneNode) -> List[Relation]:
    """The pairs of vessels with a failed encounter rule at this node (rules kept per vessel left out)."""
    return [relation for relation, rules in node.monitor_result_map_set.get_failed_rules().items() if rules and relation.actor1 != relation.actor2]


def extend_seed_nodes(
    nodes: List[SceneNode],
    monitor: COLREGSMonitor,
    original_headings: Dict[ConcreteActor, float],
    time_step: int,
    horizon: float,
    should_stop: Optional[Callable[[], bool]] = None,
    shapes: Optional[CorridorShapes] = None,
    hold: Optional[RepairHold] = None,
) -> List[SceneNode]:
    """The seed on from the last of ``nodes``, the vessels of ``hold`` on their heading until it lets them go."""
    latched = LatchedGiveWayStore(shapes)
    for node in nodes:
        latched.update(node.monitored_scene_with_results)
    current = nodes[-1]
    while seed_goes_on(nodes, latched, horizon):
        if should_stop is not None and should_stop():
            break
        current = _append_seed_step(nodes, current, monitor, original_headings, time_step, latched, hold)
    return nodes


def _append_seed_step(
    nodes: List[SceneNode],
    current: SceneNode,
    monitor: COLREGSMonitor,
    original_headings: Dict[ConcreteActor, float],
    time_step: int,
    latched: LatchedGiveWayStore,
    hold: Optional[RepairHold] = None,
) -> SceneNode:
    latched.update(current.monitored_scene_with_results)
    held = stand_on_bound_actors(current.monitored_scene_with_results, monitor.colregs_constants)
    if hold is not None:
        held |= hold.held(current.monitored_scene_with_results, monitor.colregs_constants)
    next_scene, changes = follow_step(current.scene, latched.domains(), original_headings, time_step, monitor.colregs_constants, held)
    monitored = monitor.step(current.monitored_scene_with_results, next_scene, time_step)
    node = SceneNode(monitored_scene_with_results=monitored)
    node.heading_steps = changes
    node.inherit_running_extremes(current)
    record_turn_signs(node, current, time_step, monitor.colregs_constants)
    nodes.append(node)
    return node


def seed_maneuver_finished(nodes: Sequence[SceneNode], latched: LatchedGiveWayStore) -> bool:
    domains = latched.domains()
    if not domains or len(nodes) < SEED_SETTLE_STEPS + 1:
        return False
    for node in nodes[-SEED_SETTLE_STEPS:]:
        if not _nodes_past_d(node, domains):
            return False
    return True


def _nodes_past_d(node: SceneNode, domains: Dict[ConcreteActor, ManeuveringDomain]) -> bool:
    for actor, domain in domains.items():
        along, across = domain.local(node.scene[actor].p)
        if not domain.reached_d(along, across):
            return False
    return True


def first_failure_index(nodes: Sequence[SceneNode]) -> Optional[int]:
    for index, node in enumerate(nodes):
        if index == 0:
            continue
        if node.monitor_result_map_set.is_failed():
            return index
    return None


def failure_give_way_actors(nodes: Sequence[SceneNode], failure_index: int) -> Set[ConcreteActor]:
    """The vessels a repair of the failed node ``nodes[failure_index]`` may steer.

    A rule kept per vessel (keyed by the vessel with itself, such as Rule 17) was broken by
    that vessel, so it is the one to steer: it has no situation context of its own, and
    falling back to the live give-way vessels freed nobody once the encounter was over.
    A rule of an encounter frees the give-way vessels of that encounter, as they were in the
    last scene up to the failure in which the pair was in a COLREGS situation. Rule 8(d) is
    checked until the vessels are past and clear, after their encounter has reverted to OTHER:
    freeing the live give-way vessels then freed the own ship, which gave way to another
    vessel, and never the overtaking ship that owed the room, so no repair could pass it.
    """
    node = nodes[failure_index]
    free: Set[ConcreteActor] = set()
    for relation, rules in node.monitor_result_map_set.get_failed_rules().items():
        if not rules:
            continue
        if relation.actor1 == relation.actor2:
            free.add(relation.actor1)
            continue
        free.update(_encounter_give_way_actors(nodes, failure_index, relation))
    if free:
        return free
    return _all_give_way_actors(node)


def _encounter_give_way_actors(nodes: Sequence[SceneNode], failure_index: int, relation: Relation) -> Set[ConcreteActor]:
    """The give-way vessels of ``relation`` in the last node up to ``failure_index`` where the pair was in a COLREGS situation."""
    for node in reversed(nodes[: failure_index + 1]):
        context = node.monitored_scene_with_results.situation_context_set.get(relation)
        if context is None or context.situation_type is COLREGSType.OTHER:
            continue
        return {actor for actor in context.actors if context.is_give_way_actor(actor)}
    return set()


def _all_give_way_actors(node: SceneNode) -> Set[ConcreteActor]:
    free: Set[ConcreteActor] = set()
    for context in node.monitored_scene_with_results.situation_context_set.values():
        if context.situation_type is COLREGSType.OTHER:
            continue
        for actor in context.actors:
            if context.is_give_way_actor(actor):
                free.add(actor)
    return free


def repair_window(
    nodes: List[SceneNode],
    failure_index: int,
    extra_phase: bool,
    rejoin_tolerance: float,
    shapes: Optional[CorridorShapes] = None,
) -> Optional[WindowRepairSpec]:
    if failure_index <= 0 or failure_index >= len(nodes):
        return None
    free_actors = failure_give_way_actors(nodes, failure_index)
    if not free_actors:
        return None
    start, end = _repair_span(nodes, failure_index, free_actors, extra_phase, shapes)
    return WindowRepairSpec(
        seed_nodes=nodes,
        start=start,
        end=end,
        free_actors=free_actors,
        rejoin_scene=nodes[end].scene,
        rejoin_tolerance=rejoin_tolerance,
    )


def _repair_span(
    nodes: List[SceneNode],
    failure_index: int,
    free_actors: Set[ConcreteActor],
    extra_phase: bool,
    shapes: Optional[CorridorShapes] = None,
) -> Tuple[int, int]:
    parent = nodes[failure_index - 1]
    domains = latched_domains_from_nodes(nodes[:failure_index], shapes)
    starts: List[int] = []
    ends: List[int] = []
    for actor in free_actors:
        bounds = _actor_phase_bounds(nodes, parent, actor, domains.get(actor), extra_phase)
        if bounds is not None:
            starts.append(bounds[0])
            ends.append(bounds[1])
    if starts:
        start, end = min(starts), max(ends)
    else:
        start = max(0, failure_index - 1 - PHASE_PAD_STEPS)
        end = min(len(nodes) - 1, failure_index + PHASE_PAD_STEPS)
    start = min(start, max(0, failure_index - 1))
    end = max(end, min(len(nodes) - 1, failure_index))
    if end <= start:
        end = min(len(nodes) - 1, start + 1)
    return _clamp_window(start, end, failure_index, len(nodes))


def _clamp_window(start: int, end: int, failure_index: int, node_count: int) -> Tuple[int, int]:
    if end - start <= MAX_WINDOW_STEPS:
        return start, end
    start = max(0, failure_index - 1 - PHASE_PAD_STEPS)
    end = min(node_count - 1, start + MAX_WINDOW_STEPS)
    if end <= start:
        end = min(node_count - 1, start + 1)
    return start, end


def _actor_phase_bounds(
    nodes: List[SceneNode],
    parent: SceneNode,
    actor: ConcreteActor,
    domain: Optional[ManeuveringDomain],
    extra_phase: bool,
) -> Optional[Tuple[int, int]]:
    phase = phase_of_actor(actor, parent, domain)
    phases = {phase, next_phase(phase)} if extra_phase else {phase}
    return _phase_bounds(nodes, actor, domain, phases)


def _phase_bounds(
    nodes: List[SceneNode],
    actor: ConcreteActor,
    domain: Optional[ManeuveringDomain],
    phases: Set[str],
) -> Optional[Tuple[int, int]]:
    hits = [index for index, node in enumerate(nodes) if phase_of_actor(actor, node, domain) in phases]
    if not hits:
        return None
    start = max(0, min(hits) - PHASE_PAD_STEPS)
    end = min(len(nodes) - 1, max(hits) + PHASE_PAD_STEPS)
    return start, end


def original_headings_from_root(root: SceneNode) -> Dict[ConcreteActor, float]:
    return {actor: root.scene[actor].heading for actor in root.scene.vessels}


def clone_as_root(node: SceneNode) -> SceneNode:
    clone = SceneNode(monitored_scene_with_results=node.monitored_scene_with_results)
    clone.heading_steps = dict(node.heading_steps)
    clone.path_cost = 0.0
    clone.goal_distances = dict(node.goal_distances)
    clone.encountered = set(node.encountered)
    clone.turn_signs = dict(node.turn_signs)
    clone.window_depth = 0
    return clone


def detach_node(node: SceneNode) -> SceneNode:
    node.id = -1
    node.parent = None
    node.children = set()
    node.is_dead_end = False
    return node


def window_rejoins(node: SceneNode, spec: WindowRepairSpec, time_step: int) -> bool:
    """Whether the window path that ends in ``node`` is back on the seed.

    Every free vessel has to be within its tolerance of the seed's track around the window's
    end (``WindowRepairSpec.track_miss`` and ``tolerance``), heading within one maximum turn
    of the seed there. It may lag behind the seed's point at the window's last step: it keeps
    its speed, so any detour leaves it behind, and the seed after the window is built again
    from where the path ends. Asking for that point at the same time, within a meter, was met
    by no window search.
    """
    if node.window_depth < spec.length:
        return False
    for actor in spec.free_actors:
        miss, heading_error = spec.track_miss(actor, node.scene[actor])
        if miss > spec.tolerance(actor, time_step):
            return False
        if heading_error > actor.get_max_heading_step(time_step) + EPSILON:
            return False
    return True
