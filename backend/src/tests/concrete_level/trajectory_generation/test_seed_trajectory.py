"""Seed trajectory helpers: phases of a give-way manoeuvre, latched domains and the repair window around a failure."""

import json
import math
import os
from types import SimpleNamespace

import numpy as np
import pytest

from concrete_level.colregs_monitoring.colregs_monitor import COLREGSMonitor
from concrete_level.colregs_monitoring.situation_context import COLREGSType
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.relation import Relation
from concrete_level.trajectory_generation import seed_trajectory
from concrete_level.trajectory_generation.maneuvering_domain import CorridorShape
from concrete_level.trajectory_generation.seed_trajectory import (
    CORRIDOR_OUTBOUND_ANGLES_DEG,
    CORRIDOR_WIDTH_FACTORS,
    MAX_WINDOW_STEPS,
    PHASE_AFTER,
    PHASE_BEFORE,
    PHASE_INBOUND,
    PHASE_OUTBOUND,
    PHASE_PARALLEL,
    FailureOnset,
    LatchedGiveWayStore,
    RepairHold,
    TrialJudge,
    build_seed_nodes,
    clone_as_root,
    corridor_shape_ladder,
    detach_node,
    extend_seed_nodes,
    failed_pairs,
    failure_give_way_actors,
    failure_onsets,
    first_failure_index,
    follow_step,
    latched_domains_from_nodes,
    next_phase,
    onsets_improve,
    original_headings_from_root,
    phase_of_actor,
    phase_of_pose,
    repair_window,
    search_seed_corridors,
    seed_desired_heading,
    seed_goes_on,
    seed_maneuver_finished,
    seed_reached_its_end,
    stand_on_bound_actors,
    window_rejoins,
)
from concrete_level.trajectory_generation.trajectory_tree_builder import SceneNode, WindowRepairSpec
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, TARGET, constants, monitored_run

CROSSING = (3600.0, -3600.0)


def _nodes(steps=120, **turn):
    return [SceneNode(result) for result in monitored_run(CROSSING, steps, **turn)]


@pytest.fixture
def failing_nodes():
    """The target, standing on, turns at second 30: Rule 17 fails at node 31 and the own ship gives way."""
    return _nodes(turn_at=30, turn_s=30)


@pytest.fixture
def clean_nodes():
    return _nodes(60)


def _domain():
    return SimpleNamespace(t0=10.0, along_c=50.0, near_outer=lambda across: abs(across) > 20.0, near_track=lambda across: abs(across) < 5.0)


def _latched(nodes) -> LatchedGiveWayStore:
    store = LatchedGiveWayStore()
    for node in nodes:
        store.update(node.monitored_scene_with_results)
    return store


def _seed(target: ActorState, horizon: float):
    scene = ConcreteScene({OWN_SHIP: ActorState(0.0, 0.0, 8.0, 0.0), TARGET: target})
    return build_seed_nodes(COLREGSMonitor(scene, constants(), judge_initial_scene=False), 15, horizon)


class TestSeedLength:
    """The seed ends once every give-way ship is back on its track, and at the horizon only when no ship gives way."""

    CROSSING_TARGET = ActorState(3600.0, -3600.0, 8.0, math.pi / 2)
    PARALLEL_TARGET = ActorState(0.0, 12000.0, 8.0, 0.0)  # 12 km to port on the same course: never an encounter

    def test_a_seed_with_no_give_way_ship_ends_at_the_horizon(self):
        nodes = _seed(self.PARALLEL_TARGET, 300.0)
        assert not _latched(nodes).domains()
        assert nodes[-1].monitored_scene_with_results.timestamp == 300

    def test_a_seed_goes_on_past_the_horizon_until_the_give_way_ship_is_back(self):
        nodes = _seed(self.CROSSING_TARGET, 60.0)
        latched = _latched(nodes)
        assert set(latched.domains()) == {OWN_SHIP}
        assert nodes[-1].monitored_scene_with_results.timestamp > 60
        assert seed_maneuver_finished(nodes, latched)
        assert not seed_maneuver_finished(nodes[:-1], latched), "it ends at the first node it is back"

    def test_the_return_deadline_is_three_times_the_way_round_the_corridor(self):
        latched = _latched(_seed(self.CROSSING_TARGET, 60.0))
        domain = latched.domains()[OWN_SHIP]
        path = max(domain.along_d, domain.along_c) + 2.0 * abs(domain.outer_across)
        assert latched.return_deadline() == pytest.approx(seed_trajectory.SEED_RETURN_TIME_FACTOR * path / 8.0)

    def test_a_seed_that_cannot_get_back_ends_at_the_return_deadline(self, monkeypatch):
        monkeypatch.setattr(seed_trajectory, "seed_maneuver_finished", lambda nodes, latched: False)
        latched = SimpleNamespace(domains=lambda: {OWN_SHIP: object()}, return_deadline=lambda: 900.0)

        def at(timestamp):
            return [SimpleNamespace(monitored_scene_with_results=SimpleNamespace(timestamp=timestamp))]

        assert seed_goes_on(at(885), latched, horizon=60.0), "the horizon no longer bounds it"
        assert not seed_goes_on(at(900), latched, horizon=60.0)

    def test_a_seed_whose_give_way_ships_are_back_ends_before_the_horizon(self, monkeypatch):
        monkeypatch.setattr(seed_trajectory, "seed_maneuver_finished", lambda nodes, latched: True)
        latched = SimpleNamespace(domains=lambda: {OWN_SHIP: object()}, return_deadline=lambda: 900.0)
        assert not seed_goes_on([SimpleNamespace(monitored_scene_with_results=SimpleNamespace(timestamp=30))], latched, horizon=3600.0)


class TestSeedReachedItsEnd:
    """A path is a whole plan only where the seed rules end it; a stop that cut it short leaves it unfinished."""

    def test_a_seed_whose_give_way_ship_is_back_reached_its_end(self):
        nodes = _seed(TestSeedLength.CROSSING_TARGET, 60.0)
        assert seed_reached_its_end(nodes, None, 60.0)

    def test_a_seed_cut_before_the_give_way_ship_is_back_did_not(self):
        nodes = _seed(TestSeedLength.CROSSING_TARGET, 60.0)
        assert not seed_reached_its_end(nodes[: len(nodes) // 2], None, 60.0)
        assert not seed_reached_its_end(nodes[:-1], None, 60.0), "one step short of back on its track"

    def test_a_seed_with_no_give_way_ship_reached_its_end_at_the_horizon_only(self):
        nodes = _seed(TestSeedLength.PARALLEL_TARGET, 300.0)
        assert seed_reached_its_end(nodes, None, 300.0)
        assert not seed_reached_its_end(nodes[:-1], None, 300.0)

    def test_a_seed_ended_by_the_return_deadline_did_not_reach_its_end(self, monkeypatch):
        """The deadline ends a seed whose ships cannot get back: they are not back, so it is no complete plan."""
        nodes = _seed(TestSeedLength.CROSSING_TARGET, 60.0)
        monkeypatch.setattr(seed_trajectory, "seed_maneuver_finished", lambda nodes, latched: False)
        assert not seed_reached_its_end(nodes, None, 60.0)


class TestRepairHold:
    """A repaired stretch that does not rejoin leaves its vessels turned out: the seed after it holds them until past and clear."""

    PAIR = Relation(OWN_SHIP, TARGET)

    @classmethod
    def _scene(cls, timestamp, passed=None):
        states = {} if passed is None else {cls.PAIR: SimpleNamespace(actors_passed_each_other=passed)}
        return SimpleNamespace(timestamp=timestamp, colregs_state_set=states)

    def test_the_vessels_are_held_until_the_pair_has_passed_and_then_for_good(self):
        hold = RepairHold({TARGET}, [self.PAIR])
        assert hold.held(self._scene(0, False), constants()) == {TARGET}
        assert hold.held(self._scene(90, False), constants()) == {TARGET}, "past the persistence time, but not past each other"
        assert hold.held(self._scene(105, True), constants()) == set()
        assert hold.held(self._scene(120, False), constants()) == set(), "once let go, not held again"

    def test_the_vessels_are_held_for_the_heading_persistence_time_at_least(self):
        persistence = constants().HEADING_PERSISTENCE_TIME
        hold = RepairHold({TARGET}, [self.PAIR])
        assert hold.held(self._scene(30, True), constants()) == {TARGET}
        assert hold.held(self._scene(30 + persistence - 1, True), constants()) == {TARGET}
        assert hold.held(self._scene(30 + persistence, True), constants()) == set()

    def test_a_pair_the_monitor_does_not_track_does_not_keep_them(self):
        hold = RepairHold({TARGET}, [self.PAIR])
        hold.held(self._scene(0), constants())
        assert hold.held(self._scene(constants().HEADING_PERSISTENCE_TIME), constants()) == set()

    def test_the_failed_pairs_leave_rules_kept_per_vessel_out(self):
        failed = {self.PAIR: ["Rule 8(d)"], Relation(TARGET, TARGET): ["Rule 17"], Relation(OWN_SHIP, OWN_SHIP): []}
        node = SimpleNamespace(monitor_result_map_set=SimpleNamespace(get_failed_rules=lambda: failed))
        assert failed_pairs(node) == [self.PAIR]

    def test_the_seed_on_from_a_repair_keeps_a_held_vessel_on_its_heading(self):
        """The own ship gives way to a crossing target and starts its outbound turn at node ``turn``."""
        scene = ConcreteScene({OWN_SHIP: ActorState(0.0, 0.0, 8.0, 0.0), TARGET: TestSeedLength.CROSSING_TARGET})
        monitor = COLREGSMonitor(scene, constants(), judge_initial_scene=False)
        seed = build_seed_nodes(monitor, 15, 60.0)
        turn = next(index for index, node in enumerate(seed) if abs(node.heading_steps.get(OWN_SHIP, 0.0)) > 1e-9)
        headings = original_headings_from_root(seed[0])
        free = extend_seed_nodes(seed[:turn], monitor, headings, 15, 60.0)
        held = extend_seed_nodes(seed[:turn], monitor, headings, 15, 60.0, hold=RepairHold({OWN_SHIP}, []))

        def heading(nodes, index):
            return nodes[index].scene[OWN_SHIP].heading

        assert heading(free, turn) != heading(free, turn - 1), "without a hold it turns where the seed did"
        steps = constants().HEADING_PERSISTENCE_TIME // 15 + 1  # 70 s: held for five steps of 15 s
        assert all(heading(held, turn + k) == heading(held, turn - 1) for k in range(steps))
        assert heading(held, turn + steps) != heading(held, turn - 1), "let go, it follows its corridor"


class TestPhases:
    @pytest.mark.parametrize(
        "along, across, phase",
        [(0.0, 0.0, PHASE_BEFORE), (20.0, 0.0, PHASE_OUTBOUND), (20.0, 30.0, PHASE_PARALLEL), (60.0, 30.0, PHASE_INBOUND), (60.0, 0.0, PHASE_AFTER)],
    )
    def test_the_phase_follows_the_position_in_the_domain(self, along, across, phase):
        assert phase_of_pose(_domain(), along, across) == phase

    def test_without_a_domain_everything_is_before(self):
        assert phase_of_pose(None, 100.0, 0.0) == PHASE_BEFORE

    def test_next_phase_walks_the_order_and_stops_at_after(self):
        phases = (PHASE_BEFORE, PHASE_OUTBOUND, PHASE_PARALLEL, PHASE_INBOUND, PHASE_AFTER)
        assert [next_phase(phase) for phase in phases] == [PHASE_OUTBOUND, PHASE_PARALLEL, PHASE_INBOUND, PHASE_AFTER, PHASE_AFTER]
        assert next_phase("unknown") == PHASE_AFTER

    # The corridor's first leg is speed times half of IMMEDIATE_HEADING_CHANGE_TIME: 240 m at 8 m/s and the shipped
    # 60 s, so the give-way ship is outbound from node 30.
    def test_a_run_goes_from_before_to_outbound_for_the_give_way_ship(self, failing_nodes):
        domain = latched_domains_from_nodes(failing_nodes)[OWN_SHIP]
        assert phase_of_actor(OWN_SHIP, failing_nodes[20], domain) == PHASE_BEFORE
        assert phase_of_actor(OWN_SHIP, failing_nodes[29], domain) == PHASE_BEFORE
        assert phase_of_actor(OWN_SHIP, failing_nodes[31], domain) == PHASE_OUTBOUND
        assert phase_of_actor(OWN_SHIP, failing_nodes[80], domain) == PHASE_OUTBOUND
        assert phase_of_actor(OWN_SHIP, failing_nodes[80], None) == PHASE_BEFORE

    def test_the_desired_heading_is_the_original_one_without_a_domain_or_before_it(self, failing_nodes):
        domain = latched_domains_from_nodes(failing_nodes)[OWN_SHIP]
        assert seed_desired_heading(failing_nodes[0].scene[OWN_SHIP], None, 1.25) == 1.25
        assert seed_desired_heading(failing_nodes[0].scene[OWN_SHIP], domain, 1.25) == 1.25  # still before the manoeuvre
        assert seed_desired_heading(failing_nodes[80].scene[OWN_SHIP], domain, 1.25) != 1.25


class TestLatchedDomains:
    def test_the_give_way_ship_gets_a_domain_and_the_stand_on_ship_does_not(self, failing_nodes):
        assert set(latched_domains_from_nodes(failing_nodes)) == {OWN_SHIP}

    def test_a_domain_is_cached_and_stays_after_the_encounter_ends(self, failing_nodes):
        store = LatchedGiveWayStore()
        for node in failing_nodes[:20]:
            store.update(node.monitored_scene_with_results)
        latched = store.domains()
        assert store.domains() is latched
        store.update(failing_nodes[119].monitored_scene_with_results)
        assert set(store.domains()) == {OWN_SHIP}

    def test_the_manoeuvre_is_not_finished_without_domains_or_enough_nodes(self, failing_nodes):
        assert not seed_maneuver_finished(failing_nodes, LatchedGiveWayStore())
        store = LatchedGiveWayStore()
        for node in failing_nodes:
            store.update(node.monitored_scene_with_results)
        assert not seed_maneuver_finished(failing_nodes[:3], store)
        assert not seed_maneuver_finished(failing_nodes[:40], store)  # still outbound


class TestFailures:
    def test_the_first_failure_is_the_step_where_a_rule_fails_and_never_the_root(self, failing_nodes, clean_nodes):
        assert first_failure_index(failing_nodes) == 31
        assert first_failure_index(clean_nodes) is None

    def test_a_rule_kept_per_vessel_frees_the_vessel_that_broke_it(self, failing_nodes):
        """Rule 17 is keyed by the target with itself: the repair has to steer the target, not the own ship."""
        failed = [relation for relation, rules in failing_nodes[31].monitor_result_map_set.get_failed_rules().items() if rules]
        assert failed == [Relation(TARGET, TARGET)]
        assert failure_give_way_actors(failing_nodes, 31) == {TARGET}

    def test_a_rule_of_an_encounter_frees_its_give_way_actors(self, clean_nodes):
        results = SimpleNamespace(get_failed_rules=lambda: {Relation(OWN_SHIP, TARGET): ["a failed rule"]})
        node = SimpleNamespace(monitor_result_map_set=results, monitored_scene_with_results=clean_nodes[10].monitored_scene_with_results)
        assert failure_give_way_actors([node], 0) == {OWN_SHIP}

    def test_a_vessel_rule_can_be_repaired_after_every_encounter_is_over(self, failing_nodes):
        """With every context OTHER nobody gives way; the fallback freed no one and the repair gave up."""
        results = SimpleNamespace(get_failed_rules=lambda: {Relation(TARGET, TARGET): ["a failed rule"]})
        over = SimpleNamespace(situation_context_set={})
        node = SimpleNamespace(monitor_result_map_set=results, monitored_scene_with_results=over)
        assert failure_give_way_actors([node], 0) == {TARGET}

    def test_without_a_failed_rule_every_live_give_way_actor_is_named(self, clean_nodes):
        assert failure_give_way_actors(clean_nodes, 10) == {OWN_SHIP}

    def test_a_rule_of_an_encounter_that_is_over_frees_the_vessel_that_gave_way_in_it(self):
        """Rule 8(d) is checked until the vessels are past and clear, after their encounter has reverted to OTHER.

        The live give-way vessel (here the own ship, giving way in another encounter) is not the one that
        owed the room: the target gave way in this pair while it was still in a situation.
        """
        pair = Relation(OWN_SHIP, TARGET)

        def context(situation_type, give_way=()):
            return SimpleNamespace(situation_type=situation_type, actors=(OWN_SHIP, TARGET), is_give_way_actor=lambda actor: actor in give_way)

        def node(contexts, failed=()):
            results = SimpleNamespace(get_failed_rules=lambda: {relation: ["Rule 8(d)"] for relation in failed})
            return SimpleNamespace(monitor_result_map_set=results, monitored_scene_with_results=SimpleNamespace(situation_context_set=contexts))

        other_encounter = context(COLREGSType.CROSSING_FROM_PORT, give_way=(OWN_SHIP,))
        nodes = [
            node({pair: context(COLREGSType.OTHER)}),
            node({pair: context(COLREGSType.OVERTAKING_TO_PORT, give_way=(TARGET,)), "another pair": other_encounter}),
            node({pair: context(COLREGSType.OTHER), "another pair": other_encounter}),
            node({pair: context(COLREGSType.OTHER), "another pair": other_encounter}, failed=(pair,)),
        ]
        assert failure_give_way_actors(nodes, 3) == {TARGET}
        assert failure_give_way_actors(nodes[:1] + nodes[2:], 2) == {OWN_SHIP}, "a pair never in a situation falls back to the live give-way vessels"

    @pytest.mark.slow
    def test_the_overtaking_ship_is_freed_once_its_overtaking_is_over(self):
        """The three-vessel scene on its default corridors: Rule 8(d) fails between the own ship and TS1 at 630 s.

        TS1 overtook the own ship until 615 s; the own ship gives way to TS2. Freeing the own ship left no
        repair that could pass the step, whatever it did from 330 s on; TS1 is the vessel to steer.
        """
        scene = _three_vessel_scene()
        nodes = build_seed_nodes(COLREGSMonitor(scene, constants(), judge_initial_scene=False), 15, 3600.0)
        failure = first_failure_index(nodes)
        vessels = {vessel.name: vessel for vessel in scene.vessels}
        assert failure == 42
        assert nodes[failure].monitor_result_map_set.get_failed_rules()[Relation(vessels["os"], vessels["ts1"])]
        assert failure_give_way_actors(nodes, failure) == {vessels["ts1"]}

    @pytest.mark.parametrize("extra_phase", [False, True])
    def test_the_repair_window_surrounds_the_failure(self, failing_nodes, extra_phase):
        spec = repair_window(failing_nodes, 31, extra_phase, 5.0)
        assert (spec.start, spec.end, spec.length, spec.free_actors, spec.rejoin_tolerance) == (29, 37, 8, {TARGET}, 5.0)
        assert spec.rejoin_scene is failing_nodes[37].scene

    @pytest.mark.parametrize("index", [0, -1, 500])
    def test_no_window_for_the_root_or_an_index_outside_the_nodes(self, failing_nodes, index):
        assert repair_window(failing_nodes, index, False, 5.0) is None

    def test_no_window_when_nobody_gives_way(self):
        nodes = _nodes(5)
        for node in nodes:
            node.monitored_scene_with_results.situation_context_set.clear()
        assert repair_window(nodes, 2, False, 5.0) is None

    @pytest.mark.parametrize("start, end, expected", [(5, 10, (5, 10)), (0, 8, (0, 8)), (0, 30, (18, 26))])
    def test_a_window_is_never_longer_than_the_limit(self, start, end, expected):
        assert MAX_WINDOW_STEPS == 8
        assert seed_trajectory._clamp_window(start, end, 20, 100) == expected

    def test_a_clamped_window_ends_at_the_last_node_at_most(self):
        assert seed_trajectory._clamp_window(0, 30, 99, 100) == (97, 99)
        assert seed_trajectory._clamp_window(0, 30, 99, 98) == (97, 97)


class TestStandOn:
    """A vessel Rule 17 binds keeps its heading in the seed, whatever its corridor asks for."""

    def test_the_stand_on_vessel_is_bound_and_the_give_way_vessel_is_not(self, clean_nodes):
        assert stand_on_bound_actors(clean_nodes[10].monitored_scene_with_results, constants()) == {TARGET}

    def test_it_is_released_once_the_give_way_vessel_has_let_its_window_pass(self):
        """Rule 17(a)(ii): the own ship never turns in this run, so after IMMEDIATE_HEADING_CHANGE_TIME the target may act."""
        late = _nodes(120)[constants().IMMEDIATE_HEADING_CHANGE_TIME + 5]
        assert stand_on_bound_actors(late.monitored_scene_with_results, constants()) == set()

    def test_a_held_vessel_keeps_its_heading_and_the_others_steer(self, clean_nodes):
        scene = clean_nodes[0].scene
        wanted = {OWN_SHIP: scene[OWN_SHIP].heading - 0.5, TARGET: scene[TARGET].heading - 0.5}
        next_scene, changes = follow_step(scene, {}, wanted, 15, constants(), {TARGET})
        assert changes[TARGET] == 0.0 and next_scene[TARGET].heading == scene[TARGET].heading
        assert changes[OWN_SHIP] < 0.0

    def test_without_held_vessels_every_vessel_steers(self, clean_nodes):
        scene = clean_nodes[0].scene
        wanted = {OWN_SHIP: scene[OWN_SHIP].heading - 0.5, TARGET: scene[TARGET].heading - 0.5}
        _, changes = follow_step(scene, {}, wanted, 15, constants())
        assert changes[OWN_SHIP] < 0.0 and changes[TARGET] < 0.0


class TestHeadOnWhileOvertaken:
    """A generated scene the seed failed on: the own ship meets TS3 head-on and is overtaken by TS1.

    The seed used to fail Rule 16 at 75 s (first turn after the window), then Rule 17 at 375 s (the
    own ship turned back to its track while TS1 was still overtaking it), and TS1 never settled on
    its course again.

    The scene also holds TS2, which the own ship is overtaking. That pair is in sight from the
    start, so its encounter starts again as soon as the own ship is back on its heading (135 s),
    and the seed leaves it to the window repair. TS2 is left out here, so the seed is the one of
    the head-on while overtaken alone; test_monitor_guided_planner plans the whole scene.
    """

    TIME_STEP = 15

    @pytest.fixture(scope="class")
    def seed(self):
        with open(os.path.join(os.path.dirname(__file__), "data", "four_vessel_head_on_overtaken.json"), encoding="utf-8") as file:
            whole_scene = ConcreteScene.from_dict(json.load(file)["best_scene"])
        scene = ConcreteScene({actor: state for actor, state in whole_scene.items() if actor.name != "ts2"})
        monitor = COLREGSMonitor(scene, constants(), judge_initial_scene=False)
        nodes = build_seed_nodes(monitor, self.TIME_STEP, 720.0)
        return nodes, {vessel.name: vessel for vessel in scene.vessels}

    def _headings(self, seed, name):
        nodes, vessels = seed
        return [math.degrees(node.scene[vessels[name]].heading) for node in nodes]

    def test_the_seed_fails_no_rule(self, seed):
        """It runs past the 720 s horizon it is given, to 885 s, where every give-way ship is back on its track."""
        nodes, _ = seed
        assert len(nodes) == 60
        assert first_failure_index(nodes) is None
        assert seed_maneuver_finished(nodes, _latched(nodes))

    def test_every_give_way_ship_turns_inside_the_early_action_window(self, seed):
        window = constants().IMMEDIATE_HEADING_CHANGE_TIME // self.TIME_STEP
        for name in ("os", "ts1", "ts3"):
            headings = self._headings(seed, name)
            assert headings[window] != pytest.approx(headings[0]), name

    def test_the_own_ship_holds_its_course_until_the_overtaking_ship_is_clear(self, seed):
        """It is past C at node 24 (360 s) and would turn back there; TS1 is clear at node 42 (630 s).

        TS1 never draws ahead: it diverges 11 degrees and passes 1.6 km off, and the overtaking
        ends when each vessel is abaft the other's beam.
        """
        headings = self._headings(seed, "os")
        assert headings[24:43] == pytest.approx([90.0] * 19)
        assert headings[43] == pytest.approx(120.0)

    def test_a_slow_turning_ship_settles_on_its_course_on_the_parallel_leg(self, seed):
        """TS1 turns 25.8 degrees a step at most; the rest of the way back used to alternate around the course."""
        headings = self._headings(seed, "ts1")
        assert headings[20:40] == pytest.approx([headings[0]] * 20)


class TestNodes:
    def test_the_original_headings_are_those_of_the_root_vessels(self, failing_nodes):
        assert original_headings_from_root(failing_nodes[0]) == {OWN_SHIP: 0.0, TARGET: failing_nodes[0].scene[TARGET].heading}

    def test_a_clone_is_a_fresh_root_with_the_same_bookkeeping(self, failing_nodes):
        source = failing_nodes[5]
        source.path_cost, source.window_depth, source.goal_distances = 9.0, 3, {OWN_SHIP: 1.0}
        clone = clone_as_root(source)
        assert (clone.path_cost, clone.window_depth, clone.goal_distances, clone.encountered) == (0.0, 0, {OWN_SHIP: 1.0}, source.encountered)
        assert clone.monitored_scene_with_results is source.monitored_scene_with_results
        assert clone.goal_distances is not source.goal_distances

    def test_detaching_resets_the_tree_links(self, failing_nodes):
        node = failing_nodes[6]
        node.id, node.parent, node.children, node.is_dead_end = 4, 3, {5}, True
        assert detach_node(node) is node
        assert (node.id, node.parent, node.children, node.is_dead_end) == (-1, None, set(), False)


class TestWindowRejoin:
    """The own ship runs east along the x axis at 8 m/s; one node per second."""

    @staticmethod
    def _spec(nodes, tolerance=5.0, end=2):
        return WindowRepairSpec(seed_nodes=nodes, start=0, end=end, free_actors={OWN_SHIP}, rejoin_scene=nodes[end].scene, rejoin_tolerance=tolerance)

    @staticmethod
    def _at(node, depth, dy=0.0):
        seed = node.scene[OWN_SHIP]
        return SimpleNamespace(window_depth=depth, scene={OWN_SHIP: ActorState(seed.x, seed.y + dy, seed.speed, seed.heading)})

    def test_a_node_behind_the_seed_point_on_its_track_rejoins(self, failing_nodes):
        """A detour at the same speed leaves a vessel behind the seed: it may rejoin half a window back."""
        spec = self._spec(failing_nodes, end=4)
        assert window_rejoins(self._at(failing_nodes[3], 4), spec, 1)
        assert window_rejoins(self._at(failing_nodes[2], 4), spec, 1)
        assert not window_rejoins(self._at(failing_nodes[0], 4), spec, 1), "16 m behind the track's start, more than half the window back"

    def test_a_node_beside_the_track_rejoins_within_the_tolerance_only(self, failing_nodes):
        spec = self._spec(failing_nodes, end=4)
        assert window_rejoins(self._at(failing_nodes[3], 4, dy=4.5), spec, 1)
        assert not window_rejoins(self._at(failing_nodes[3], 4, dy=5.5), spec, 1)

    def test_the_tolerance_grows_to_a_quarter_of_the_way_a_vessel_makes_in_a_step(self, failing_nodes):
        spec = self._spec(failing_nodes)
        assert spec.tolerance(OWN_SHIP, 1) == 5.0, "2 m a quarter step is less than the tolerance given"
        assert spec.tolerance(OWN_SHIP, 15) == pytest.approx(0.25 * 8.0 * 15)
        assert window_rejoins(self._at(failing_nodes[2], 2, dy=25.0), spec, 15)

    def test_the_track_miss_is_the_distance_to_the_track_and_the_heading_error_against_it(self, failing_nodes):
        spec = self._spec(failing_nodes, end=4)
        seed = failing_nodes[3].scene[OWN_SHIP]
        miss, heading_error = spec.track_miss(OWN_SHIP, ActorState(seed.x, seed.y - 3.0, seed.speed, seed.heading + 0.2))
        assert miss == pytest.approx(3.0)
        assert heading_error == pytest.approx(0.2)

    def test_a_node_too_early_in_the_window_does_not_rejoin(self, failing_nodes):
        failing_nodes[2].window_depth = 1
        assert not window_rejoins(failing_nodes[2], self._spec(failing_nodes), 1)

    def test_a_node_on_the_target_pose_rejoins(self, failing_nodes):
        failing_nodes[2].window_depth = 2
        assert window_rejoins(failing_nodes[2], self._spec(failing_nodes), 1)

    def test_a_node_too_far_away_does_not_rejoin(self, failing_nodes):
        far = SimpleNamespace(window_depth=2, scene={OWN_SHIP: ActorState(500.0, 0.0, 8.0, 0.0)})
        assert not window_rejoins(far, self._spec(failing_nodes), 1)

    def test_a_node_on_the_spot_but_turned_too_far_does_not_rejoin(self, failing_nodes):
        target = failing_nodes[2].scene[OWN_SHIP]
        turned = SimpleNamespace(window_depth=2, scene={OWN_SHIP: ActorState(target.x, target.y, 8.0, 1.5)})
        assert not window_rejoins(turned, self._spec(failing_nodes), 1)


def _three_vessel_scene(without=()):
    with open(os.path.join(os.path.dirname(__file__), "data", "three_vessel_crossing_while_overtaken.json"), encoding="utf-8") as file:
        whole_scene = ConcreteScene.from_dict(json.load(file)["best_scene"])
    return ConcreteScene({actor: state for actor, state in whole_scene.items() if actor.name not in without})


class TestCorridorShapeLadder:
    def test_it_holds_every_angle_with_every_width_and_starts_with_the_default_shape(self):
        ladder = corridor_shape_ladder(math.radians(30.0))
        assert len(ladder) == len(set(ladder)) == len(CORRIDOR_OUTBOUND_ANGLES_DEG) * len(CORRIDOR_WIDTH_FACTORS)
        assert ladder[0] == CorridorShape()

    def test_the_shapes_come_in_the_order_of_the_progress_they_lose(self):
        ladder = corridor_shape_ladder(math.radians(30.0))
        lost = [shape.lost_progress(math.radians(30.0)) for shape in ladder]
        assert lost == sorted(lost)
        assert ladder[-1] == CorridorShape(math.radians(80.0), 6.0)


class TestCorridorSearch:
    """A generated scene: the own ship (4.8 m/s) gives way to TS2 (8.6 m/s), which crosses from 16 degrees abaft
    its starboard beam and would pass 537 m off against 723 m, 1800 s on. TS1, which overtakes the own ship
    in the whole scene, is left out here; test_monitor_guided_planner plans the three vessels.

    The corridor its frozen domains give the own ship is 843 m to starboard at 30 degrees. It does not resolve
    the crossing: the relative motion runs across the own ship's track, so the shift gains about 190 m of miss
    distance and the progress lost on the outbound leg costs as much. Passing astern of TS2 does.
    """

    TIME_STEP = 15
    HORIZON = 3600.0

    @pytest.fixture(scope="class")
    def monitor(self):
        return COLREGSMonitor(_three_vessel_scene(without=("ts1",)), constants(), judge_initial_scene=False)

    @pytest.fixture(scope="class")
    def searched(self, monitor):
        reported = []
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON, on_progress=lambda nodes: reported.append(len(nodes)))
        vessels = {vessel.name: vessel for vessel in nodes[0].scene.vessels}
        return nodes, shapes, vessels, reported

    @staticmethod
    def _poses(node):
        return sorted((vessel.name, float(state.x), float(state.y), float(state.heading)) for vessel, state in node.scene.items())

    @staticmethod
    def _closest_approach(nodes, vessels):
        return min(float(np.linalg.norm(node.scene[vessels["os"]].p - node.scene[vessels["ts2"]].p)) for node in nodes)

    def test_the_default_corridor_crosses_ahead_and_then_fails_the_safe_distance(self, monitor):
        """The own ship crosses TS2's heading line ahead of it (Rule 15) at node 103, three steps before it enters TS2's domain (Rule 8(d))."""
        nodes = build_seed_nodes(monitor, self.TIME_STEP, self.HORIZON)
        vessels = {vessel.name: vessel for vessel in nodes[0].scene.vessels}
        assert (len(nodes), first_failure_index(nodes)) == (165, 103)

        def failed_numbers(index):
            return [rule.rule_number for rules in nodes[index].monitor_result_map_set.get_failed_rules().values() for rule in rules]

        assert failed_numbers(103) == ["15"]
        assert "8(d)" not in failed_numbers(105) and "8(d)" in failed_numbers(106)
        assert self._closest_approach(nodes, vessels) < vessels["ts2"].safety_radius

    def test_a_seed_cut_at_its_first_failure_ends_there(self, monitor):
        nodes = build_seed_nodes(monitor, self.TIME_STEP, self.HORIZON, stop_when=lambda nodes: nodes[-1].monitor_result_map_set.is_failed())
        assert len(nodes) == 104 and first_failure_index(nodes) == 103

    def test_the_search_gives_a_seed_that_fails_no_rule(self, searched):
        nodes, _, _, _ = searched
        assert first_failure_index(nodes) is None
        assert len(nodes) == 198

    def test_the_own_ship_takes_a_steep_wide_corridor_and_passes_astern(self, searched):
        nodes, shapes, vessels, _ = searched
        assert shapes == {vessels["os"]: CorridorShape(math.radians(80.0), 3.0)}
        assert self._closest_approach(nodes, vessels) > vessels["ts2"].safety_radius
        # At the closest approach the own ship is abaft of TS2: TS2 has crossed ahead of it.
        closest = min(nodes, key=lambda node: float(np.linalg.norm(node.scene[vessels["os"]].p - node.scene[vessels["ts2"]].p)))
        own_ship, target = closest.scene[vessels["os"]], closest.scene[vessels["ts2"]]
        assert float(np.dot(own_ship.p - target.p, target.v)) < 0.0

    def test_the_seed_follows_the_corridor_in_the_shape_the_search_chose(self, searched):
        nodes, shapes, vessels, _ = searched
        domain = latched_domains_from_nodes(nodes, shapes)[vessels["os"]]
        assert math.degrees(domain.hold_heading_change) == pytest.approx(-80.0)
        headings = [math.degrees(node.scene[vessels["os"]].heading) for node in nodes]
        assert min(headings[:10]) == pytest.approx(90.0 - 80.0)
        assert headings[-1] == pytest.approx(90.0), "back on its course at the end"
        assert latched_domains_from_nodes(nodes)[vessels["os"]].outer_across == pytest.approx(domain.outer_across / 3.0)

    def test_only_the_first_seed_reports_its_steps(self, searched):
        _, _, _, reported = searched
        assert reported == list(range(2, 166)), "the 164 steps of the default seed, none of the trials"

    def test_a_clean_seed_is_not_searched(self):
        """Without TS2 the own ship is only overtaken: the default corridors pass."""
        monitor = COLREGSMonitor(_three_vessel_scene(without=("ts2",)), constants(), judge_initial_scene=False)
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON)
        assert shapes == {}
        assert first_failure_index(nodes) is None
        default = build_seed_nodes(monitor, self.TIME_STEP, self.HORIZON)
        assert [self._poses(node) for node in nodes] == [self._poses(node) for node in default]

    def test_without_a_build_left_the_failing_seed_is_returned_whole(self, monitor, monkeypatch):
        monkeypatch.setattr(seed_trajectory, "SEARCH_MAX_BUILDS", 0)
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON)
        assert shapes == {}
        assert (len(nodes), first_failure_index(nodes)) == (165, 103)

    def test_a_shape_that_gains_too_little_is_not_taken(self, monitor, monkeypatch):
        """No shape moves the failure a thousand steps on, so every shape is tried and none is kept."""
        monkeypatch.setattr(seed_trajectory, "SEARCH_MIN_GAIN_STEPS", 1000)
        monkeypatch.setattr(seed_trajectory, "CORRIDOR_OUTBOUND_ANGLES_DEG", (0.0, 45.0))
        monkeypatch.setattr(seed_trajectory, "CORRIDOR_WIDTH_FACTORS", (1.0, 1.5))
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON)
        assert shapes == {}
        assert (len(nodes), first_failure_index(nodes)) == (165, 103)

    def test_a_stop_signal_ends_the_search_at_once(self, monitor):
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON, should_stop=lambda: True)
        assert (len(nodes), shapes) == (1, {})


PAIR = Relation(OWN_SHIP, TARGET)
TARGET_ALONE = Relation(TARGET, TARGET)


def _stub_nodes(length, failed_at):
    """``length`` node stubs; ``failed_at`` maps a node index to the (relation, rule) pairs failed there."""

    def node(failed):
        by_relation = {}
        for relation, rule in failed:
            by_relation.setdefault(relation, []).append(rule)
        return SimpleNamespace(monitor_result_map_set=SimpleNamespace(get_failed_rules=lambda: by_relation, is_failed=lambda: bool(by_relation)))

    return [node(failed_at.get(index, ())) for index in range(length)]


def _onsets(*indices):
    return [FailureOnset(index, PAIR, "a rule") for index in indices]


class TestFailureOnsets:
    """A rule's result is carried from node to node, so a failure is counted where it begins."""

    def test_a_failure_counts_once_at_the_node_where_it_begins(self):
        nodes = _stub_nodes(6, {2: [(PAIR, "8(d)")], 3: [(PAIR, "8(d)")], 4: [(PAIR, "8(d)"), (TARGET_ALONE, "17")], 5: [(TARGET_ALONE, "17")]})
        assert failure_onsets(nodes) == [FailureOnset(2, PAIR, "8(d)"), FailureOnset(4, TARGET_ALONE, "17")]

    def test_a_rule_that_fails_again_after_a_restart_counts_again(self):
        nodes = _stub_nodes(4, {1: [(PAIR, "8(d)")], 3: [(PAIR, "8(d)")]})
        assert [onset.node for onset in failure_onsets(nodes)] == [1, 3]

    def test_the_root_is_not_judged_so_the_first_onset_is_the_first_failed_node(self):
        nodes = _stub_nodes(3, {0: [(PAIR, "8(d)")], 1: [(PAIR, "8(d)")], 2: [(PAIR, "8(d)")]})
        assert failure_onsets(nodes) == [FailureOnset(1, PAIR, "8(d)")]
        assert first_failure_index(nodes) == 1

    def test_on_a_monitored_run(self, failing_nodes, clean_nodes):
        """The target turns to port while it stands on: Rules 17(a)(i) and 17(c) at node 31. The own ship, which
        holds its course, then fails Rule 16 at node 61. Each failure counts once, though it stays failed."""
        onsets = failure_onsets(failing_nodes)
        assert [(onset.node, onset.relation, onset.rule.rule_number) for onset in onsets] == [(31, TARGET_ALONE, "17(a)(i)"), (31, TARGET_ALONE, "17(c)"), (61, PAIR, "16")]
        assert onsets[0].node == first_failure_index(failing_nodes)
        assert failure_onsets(clean_nodes) == []


class TestOnsetsImprove:
    """Seeds are compared by the nodes of their failure onsets, at the first position where they differ."""

    def test_a_trial_whose_onset_comes_the_gain_later_is_better(self):
        assert onsets_improve(_onsets(4, 4, 33, 42), _onsets(4, 4, 37), 4)
        assert not onsets_improve(_onsets(4, 4, 33, 42), _onsets(4, 4, 36), 4), "three steps later is too little"

    def test_a_trial_without_the_failure_is_better(self):
        assert onsets_improve(_onsets(4, 4, 33, 42), _onsets(4, 4, 33), 4)
        assert onsets_improve(_onsets(4), [], 4)

    def test_an_earlier_onset_is_worse(self):
        assert not onsets_improve(_onsets(4, 4, 33), _onsets(4, 3), 4)
        assert not onsets_improve(_onsets(4), _onsets(2), 4)

    def test_more_failures_or_the_same_ones_are_not_better(self):
        assert not onsets_improve(_onsets(4, 4), _onsets(4, 4, 100), 4)
        assert not onsets_improve(_onsets(4, 4), _onsets(4, 4), 4)
        assert not onsets_improve([], [], 4)

    def test_onsets_at_the_same_node_match_whatever_the_rule(self):
        current = [FailureOnset(4, PAIR, "8(c)"), FailureOnset(33, PAIR, "17(c)")]
        trial = [FailureOnset(4, TARGET_ALONE, "16")]
        assert onsets_improve(current, trial, 4)


class TestTrialJudge:
    """The judge ends a trial seed as soon as its comparison with the seed in use is decided."""

    CURRENT = [FailureOnset(4, PAIR, "8(c)"), FailureOnset(4, TARGET_ALONE, "8(c)"), FailureOnset(33, PAIR, "17(c)")]

    @staticmethod
    def _first_stop(judge, nodes):
        for length in range(1, len(nodes) + 1):
            if judge(nodes[:length]):
                return length
        return None

    def test_a_trial_that_keeps_the_shared_failure_runs_until_it_has_gone_the_gain_past_the_next(self):
        shared = [(PAIR, "8(c)"), (TARGET_ALONE, "8(c)")]
        nodes = _stub_nodes(60, {index: shared for index in range(4, 60)})
        judge = TrialJudge(self.CURRENT, 4)
        assert self._first_stop(judge, nodes) == 37, "node 36 is four nodes past the onset at 33"
        assert judge.decided
        assert onsets_improve(self.CURRENT, failure_onsets(nodes[:37]), 4)

    def test_an_earlier_onset_decides_at_once(self):
        nodes = _stub_nodes(60, {index: [(PAIR, "8(d)")] for index in range(2, 60)})
        judge = TrialJudge(self.CURRENT, 4)
        assert self._first_stop(judge, nodes) == 3
        assert not onsets_improve(self.CURRENT, failure_onsets(nodes[:3]), 4)

    def test_an_onset_less_than_the_gain_later_decides_there(self):
        current = [FailureOnset(4, PAIR, "8(c)")]
        nodes = _stub_nodes(60, {index: [(PAIR, "8(d)")] for index in range(6, 60)})
        judge = TrialJudge(current, 4)
        assert self._first_stop(judge, nodes) == 7
        assert not onsets_improve(current, failure_onsets(nodes[:7]), 4)

    def test_a_trial_that_matches_every_onset_is_decided_not_better(self):
        current = [FailureOnset(4, PAIR, "8(c)")]
        nodes = _stub_nodes(60, {index: [(PAIR, "8(c)")] for index in range(4, 60)})
        judge = TrialJudge(current, 4)
        assert self._first_stop(judge, nodes) == 5
        assert not onsets_improve(current, failure_onsets(nodes[:5]), 4)

    def test_a_clean_trial_is_decided_better_the_gain_past_the_first_onset(self):
        nodes = _stub_nodes(60, {})
        judge = TrialJudge(self.CURRENT, 4)
        assert self._first_stop(judge, nodes) == 8, "node 7 is four nodes past the onset at 4"
        assert onsets_improve(self.CURRENT, failure_onsets(nodes[:8]), 4)

    def test_a_trial_that_ends_undecided_is_judged_on_what_it_has(self):
        nodes = _stub_nodes(7, {})
        judge = TrialJudge(self.CURRENT, 4)
        assert self._first_stop(judge, nodes) is None
        assert onsets_improve(self.CURRENT, failure_onsets(nodes), 4), "a seed that ends clean before the first failure is better"


class TestCorridorSearchPastASharedFailure:
    """Task 1810 of a scene campaign: TS1 and TS2 both give way to the own ship, crossing from port, and have no encounter of their own.

    On constant courses TS1 and TS2 pass 1732 m apart (TS2's safety radius is 1464 m). The first step of
    either ship's starboard turn for the own ship, 17 degrees at 30 s, puts them on a collision course: a
    TS1-TS2 crossing begins at 40 s and Rule 8(c) fails for both, at every corridor shape, since every shape
    makes that first turn. On the default corridors TS2 then turns back to port while it stands on for TS1
    (Rule 17(c), 330 s) and they pass 1070 m apart (Rule 8(d), 420 s). The search used to compare the first
    failure only, so it kept no shape; it now looks past the failure every shape keeps.
    """

    TIME_STEP = 10
    HORIZON = 3600.0

    @pytest.fixture(scope="class")
    def monitor(self):
        with open(os.path.join(os.path.dirname(__file__), "data", "three_vessel_two_give_way_ships_crossing.json"), encoding="utf-8") as file:
            scene = ConcreteScene.from_dict(json.load(file)["best_scene"])
        return COLREGSMonitor(scene, constants(), judge_initial_scene=False)

    @pytest.fixture(scope="class")
    def searched(self, monitor):
        nodes, shapes = search_seed_corridors(monitor, self.TIME_STEP, self.HORIZON)
        return nodes, shapes, {vessel.name: vessel for vessel in nodes[0].scene.vessels}

    @staticmethod
    def _onsets(nodes):
        return [(onset.node * TestCorridorSearchPastASharedFailure.TIME_STEP, onset.rule.rule_number, onset.relation.actor1.name, onset.relation.actor2.name) for onset in failure_onsets(nodes)]

    @staticmethod
    def _closest(nodes, vessels):
        return min(float(np.linalg.norm(node.scene[vessels["ts1"]].p - node.scene[vessels["ts2"]].p)) for node in nodes)

    def test_the_default_corridors_fail_rule_8c_at_the_first_turn_and_clash_later(self, monitor):
        nodes = build_seed_nodes(monitor, self.TIME_STEP, self.HORIZON)
        vessels = {vessel.name: vessel for vessel in nodes[0].scene.vessels}
        assert self._onsets(nodes) == [(40, "8(c)", "ts1", "ts1"), (40, "8(c)", "ts2", "ts2"), (330, "17(c)", "ts2", "ts2"), (420, "8(d)", "ts1", "ts2")]
        assert self._closest(nodes, vessels) < vessels["ts2"].safety_radius

    def test_the_search_removes_every_failure_after_the_shared_one(self, searched):
        nodes, shapes, vessels = searched
        assert self._onsets(nodes) == [(40, "8(c)", "ts1", "ts1"), (40, "8(c)", "ts2", "ts2")]
        assert self._closest(nodes, vessels) > max(vessels["ts1"].safety_radius, vessels["ts2"].safety_radius)

    def test_both_ships_are_reshaped_ts1_first_as_ships_are_tried_by_id(self, searched):
        """TS1 at 45 degrees removes the Rule 8(d), TS2 one and a half times as wide its Rule 17(c) at 330 s, and TS1
        at 80 degrees and one and a half times as wide the Rule 17(c) that TS2 then has at 470 s."""
        _, shapes, vessels = searched
        assert shapes == {vessels["ts1"]: CorridorShape(math.radians(80.0), 1.5), vessels["ts2"]: CorridorShape(0.0, 1.5)}

    def test_the_seed_comes_back_whole(self, searched):
        """The trials taken were cut short by their judge; the seed returned is built again in full."""
        nodes, shapes, _ = searched
        assert seed_reached_its_end(nodes, shapes, self.HORIZON)
        assert len(nodes) == 178


class TestShapedHelpers:
    def test_the_store_shapes_the_corridor_of_the_ship_named(self, failing_nodes):
        shape = CorridorShape(math.radians(60.0), 2.0)
        default = latched_domains_from_nodes(failing_nodes)[OWN_SHIP]
        shaped = latched_domains_from_nodes(failing_nodes, {OWN_SHIP: shape})[OWN_SHIP]
        assert shaped.outer_across == pytest.approx(2.0 * default.outer_across)
        assert latched_domains_from_nodes(failing_nodes, {TARGET: shape})[OWN_SHIP].outer_across == default.outer_across

    def test_the_repair_window_is_laid_on_the_shaped_corridors(self, failing_nodes, monkeypatch):
        shapes = {OWN_SHIP: CorridorShape(width_factor=6.0)}
        asked = []
        monkeypatch.setattr(seed_trajectory, "latched_domains_from_nodes", lambda nodes, shapes=None: asked.append(shapes) or {})
        assert repair_window(failing_nodes, 31, False, 1.0, shapes) is not None
        assert repair_window(failing_nodes, 31, False, 1.0) is not None
        assert asked == [shapes, None]
