"""Trajectory tree builder: the per-vessel cache of the give-way domain, the cost of turning and of missing the seed at a window's end."""

from types import SimpleNamespace

import pytest

from concrete_level.models.actor_state import ActorState
from concrete_level.models.relation import Relation
from concrete_level.trajectory_generation import trajectory_tree_builder
from concrete_level.trajectory_generation.trajectory_tree_builder import (
    SceneNode,
    TrajectoryObjective,
    TrajectoryObjectiveSet,
    WindowRepairSpec,
    record_turn_signs,
    significant_turn_threshold,
)
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, constants, monitored_run

CROSSING = (3600.0, -3600.0)  # the target crosses from the own ship's starboard side: the own ship gives way
OUT_OF_SIGHT = (60000.0, 60000.0)  # no situation with the target
TIME_STEP = 15


def _node(target_start) -> SceneNode:
    return SceneNode(monitored_run(target_start, 2)[1])


def _step(change, last_turn=0):
    """A parent whose last turn went ``last_turn`` (0 for none) and a child that changes heading by ``change``."""
    parent = SimpleNamespace(turn_signs={OWN_SHIP: last_turn} if last_turn else {})
    child = SimpleNamespace(heading_steps={OWN_SHIP: change}, maneuver_state_set={Relation(OWN_SHIP, OWN_SHIP): SimpleNamespace(colregs_constants=constants())})
    return parent, child


class TestTurnCost:
    @pytest.fixture
    def objective(self):
        return TrajectoryObjective(OWN_SHIP, _node(CROSSING), TIME_STEP)

    @property
    def max_turn(self):
        return OWN_SHIP.get_max_heading_step(TIME_STEP)

    @property
    def band(self):
        return significant_turn_threshold(OWN_SHIP, TIME_STEP, constants())

    def test_holding_the_course_costs_nothing(self, objective):
        assert objective.turn_cost(*_step(0.0, last_turn=1)) == 0.0

    def test_a_wiggle_inside_the_undetectable_band_costs_its_share_of_a_full_turn_and_is_no_reversal(self, objective):
        change = -0.5 * self.band
        assert objective.turn_cost(*_step(change, last_turn=1)) == pytest.approx(TrajectoryObjective.TURN_WEIGHT * abs(change) / self.max_turn)

    def test_a_turn_the_way_of_the_last_one_costs_its_size(self, objective):
        assert objective.turn_cost(*_step(self.max_turn, last_turn=1)) == pytest.approx(TrajectoryObjective.TURN_WEIGHT)
        assert objective.turn_cost(*_step(-self.max_turn)) == pytest.approx(TrajectoryObjective.TURN_WEIGHT), "the first turn reverses nothing"

    def test_a_turn_back_costs_the_reversal_too(self, objective):
        expected = TrajectoryObjective.TURN_WEIGHT + TrajectoryObjective.REVERSAL_WEIGHT
        assert objective.turn_cost(*_step(-self.max_turn, last_turn=1)) == pytest.approx(expected)

    def test_the_step_cost_adds_the_turn_to_the_corridor_pull(self, objective):
        parent, child = _step(-self.max_turn, last_turn=1)
        node = _node(CROSSING)
        node.heading_steps = child.heading_steps
        assert objective.step_cost(parent, node) == pytest.approx(objective.magnet_cost(node) + objective.turn_cost(parent, node))


class TestTurnSigns:
    def test_a_turn_beyond_the_band_is_noted_and_a_held_course_keeps_the_last_one(self):
        band = significant_turn_threshold(OWN_SHIP, TIME_STEP, constants())
        root, turned, held, wiggled = (SimpleNamespace(turn_signs={}, heading_steps={}) for _ in range(4))
        turned.heading_steps = {OWN_SHIP: -2.0 * band}
        held.heading_steps = {OWN_SHIP: 0.0}
        wiggled.heading_steps = {OWN_SHIP: 0.5 * band}
        record_turn_signs(turned, root, TIME_STEP, constants())
        record_turn_signs(held, turned, TIME_STEP, constants())
        record_turn_signs(wiggled, held, TIME_STEP, constants())
        assert (turned.turn_signs, held.turn_signs, wiggled.turn_signs) == ({OWN_SHIP: -1}, {OWN_SHIP: -1}, {OWN_SHIP: -1})


class TestRejoinCost:
    """The own ship runs east along the x axis at 8 m/s, one node per second, so its tolerance is 30 m at a 15 s step."""

    @pytest.fixture
    def seed(self):
        return [SceneNode(result) for result in monitored_run(CROSSING, 8)]

    def _cost(self, seed, dy):
        objectives = TrajectoryObjectiveSet(seed[0], TIME_STEP)
        spec = WindowRepairSpec(seed_nodes=seed, start=0, end=6, free_actors={OWN_SHIP}, rejoin_scene=seed[6].scene, rejoin_tolerance=1.0)
        behind = seed[4].scene[OWN_SHIP]
        node = SimpleNamespace(scene={OWN_SHIP: ActorState(behind.x, behind.y + dy, behind.speed, behind.heading)})
        return objectives._rejoin_cost(node, spec)

    def test_a_vessel_behind_the_seed_point_on_its_track_costs_nothing(self, seed):
        assert self._cost(seed, 0.0) == pytest.approx(0.0)

    def test_the_miss_is_counted_in_the_vessel_s_own_tolerance(self, seed):
        assert self._cost(seed, 60.0) == pytest.approx(TrajectoryObjectiveSet.REJOIN_WEIGHT * 2.0), "60 m off is two tolerances of 30 m, not 60 of 1 m"


class TestDomainCache:
    def test_the_domain_of_a_context_set_is_computed_once(self):
        node = _node(CROSSING)
        objective = TrajectoryObjective(OWN_SHIP, node, 1)
        domain = objective._union_domain(node)
        assert domain is not None
        assert objective._union_domain(node) is domain

    def test_a_context_set_at_the_address_of_another_gets_its_own_domain(self, monkeypatch):
        """The cache is keyed by id(), which a new context set can share with one that was freed.

        Both sets get the same key here, as after such a reuse: each must still get the
        domain of its own contexts, not the one cached under the key.
        """
        encounter, clear = _node(CROSSING), _node(OUT_OF_SIGHT)
        objective = TrajectoryObjective(OWN_SHIP, encounter, 1)
        objective._domain_cache.clear()
        monkeypatch.setattr(trajectory_tree_builder, "id", lambda _: 1, raising=False)
        assert objective._union_domain(encounter) is not None
        assert objective._union_domain(clear) is None
        assert objective._union_domain(encounter) is not None
