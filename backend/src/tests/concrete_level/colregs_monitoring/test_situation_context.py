"""SituationContext: the potential collision domain of a pair, predicted on the courses it is steering."""

import math
from typing import List

from concrete_level.colregs_monitoring.situation_context import COLREGSType, CrossingFromPortSituationContext, OtherSituationContext, SituationContext
from concrete_level.colregs_monitoring.situation_context_state_machine import SituationContextStateMachine
from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.trajectory_generation.maneuvering_domain import ManeuveringDomain
from tests.concrete_level.colregs_monitoring.monitor_runs import OWN_SHIP, TARGET, constants

# The own ship heads east from the origin, the target heads north from 4 km ahead and
# 4 km to starboard, both at the same speed: they meet at (4000, 0) and the own ship
# gives way. At 8 m/s that is 500 s off, at 2 m/s 2000 s, beyond the safe temporal
# distance of 1200 s.
NEAR_SPEED, FAR_SPEED = 8.0, 2.0
NEAR_TCPA, FAR_TCPA = 500.0, 2000.0


def crossing(speed: float, target_x: float = 4000.0) -> ConcreteScene:
    return ConcreteScene({OWN_SHIP: ActorState(0.0, 0.0, speed, 0.0), TARGET: ActorState(target_x, -4000.0, speed, math.pi / 2)})


def encounter(scene: ConcreteScene) -> SituationContext:
    return SituationContextStateMachine.create_initial(scene, OWN_SHIP, TARGET, 0, constants())


def violation_times(context: SituationContext) -> List[float]:
    return context.domain_violation_times(context.start_scene[context.actor1], context.start_scene[context.actor2])


def test_the_test_geometry_is_a_crossing_the_own_ship_gives_way_in():
    for speed, tcpa in ((NEAR_SPEED, NEAR_TCPA), (FAR_SPEED, FAR_TCPA)):
        scene = crossing(speed)
        context = encounter(scene)
        assert context.situation_type is COLREGSType.CROSSING_FROM_PORT
        assert context.is_give_way_actor(OWN_SHIP) and not context.is_give_way_actor(TARGET)
        assert math.isclose(scene.get_tcpa(TARGET, OWN_SHIP), tcpa, rel_tol=1e-6)
    assert FAR_TCPA > constants().SAFE_TEMPORAL_DISTANCE > NEAR_TCPA


def test_a_near_encounter_has_a_domain_around_its_closest_approach():
    context = encounter(crossing(NEAR_SPEED))
    first, last = violation_times(context)
    assert 0 < first < NEAR_TCPA < last
    assert not context.start_potential_collision_domains[OWN_SHIP].empty
    assert not context.start_potential_collision_domains[TARGET].empty


def test_an_encounter_beyond_the_safe_temporal_distance_still_has_a_domain():
    context = encounter(crossing(FAR_SPEED))
    first, last = violation_times(context)
    assert constants().SAFE_TEMPORAL_DISTANCE < first < FAR_TCPA < last
    assert not context.start_potential_collision_domains[OWN_SHIP].empty
    assert not context.start_potential_collision_domains[TARGET].empty


def test_the_give_way_vessel_of_a_far_encounter_has_a_corridor():
    context = encounter(crossing(FAR_SPEED))
    assert ManeuveringDomain.for_give_way_ship(OWN_SHIP, [context]) is not None
    assert ManeuveringDomain.for_give_way_ship(TARGET, [context]) is None, "the stand-on vessel gets none"


def test_a_pair_in_no_encounter_looks_no_further_than_the_safe_temporal_distance():
    near = OtherSituationContext(OWN_SHIP, TARGET, crossing(NEAR_SPEED), 0, constants())
    far = OtherSituationContext(OWN_SHIP, TARGET, crossing(FAR_SPEED), 0, constants())
    assert len(violation_times(near)) == 2
    assert violation_times(far) == []
    assert far.start_potential_collision_domains[OWN_SHIP].empty


def test_courses_that_never_enter_the_domains_give_no_domain():
    # The target starts 1 km further east and passes 707 m off.
    context = CrossingFromPortSituationContext(OWN_SHIP, TARGET, crossing(NEAR_SPEED, target_x=5000.0), 0, constants())
    assert violation_times(context) == []
    assert context.start_potential_collision_domains[OWN_SHIP].empty
    assert context.start_potential_collision_domains[TARGET].empty


# The end of an encounter. The own ship overtakes the target from 2 km astern, both
# heading east, the own ship at twice the target's speed and 50 m to starboard of its
# track. Two 30 m vessels are in sight from 5 nm (9260 m).
OVERTAKEN_SPEED, OVERTAKING_SPEED = 4.0, 8.0
TURNED_OUT = -math.pi / 3  # 60 degrees to starboard of east


def overtaking() -> SituationContext:
    scene = ConcreteScene({OWN_SHIP: ActorState(0.0, -50.0, OVERTAKING_SPEED, 0.0), TARGET: ActorState(2000.0, 0.0, OVERTAKEN_SPEED, 0.0)})
    return encounter(scene)


def later(own: ActorState, target: ActorState) -> ConcreteScene:
    return ConcreteScene({OWN_SHIP: own, TARGET: target})


def test_the_test_geometry_is_an_overtaking_the_own_ship_gives_way_in():
    context = overtaking()
    assert context.situation_type in (COLREGSType.OVERTAKING_TO_PORT, COLREGSType.OVERTAKING_TO_STARBOARD)
    assert context.is_give_way_actor(OWN_SHIP) and not context.is_give_way_actor(TARGET)
    assert not context.get_actors_passed_each_other(context.start_scene)


def test_an_overtaking_vessel_that_turned_out_but_is_still_astern_has_not_passed():
    # 60 degrees to starboard the own ship makes no headway on the target: the range
    # opens (2154 m) and the closest approach is behind them, but the own ship is still
    # astern and the target forward of its beam. Two safety distances (240 m) used to
    # end the overtaking here.
    context = overtaking()
    scene = later(ActorState(1500.0, -800.0, OVERTAKING_SPEED, TURNED_OUT), ActorState(3500.0, 0.0, OVERTAKEN_SPEED, 0.0))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert scene[OWN_SHIP].behind(scene[TARGET])
    assert not scene[TARGET].behind(scene[OWN_SHIP])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "in"
    assert not context.get_actors_passed_each_other(scene)


def test_an_overtaking_vessel_that_diverged_out_of_sight_has_passed():
    # Still astern of the target and with the target forward of its beam, but out of sight.
    context = overtaking()
    scene = later(ActorState(-5500.0, -4000.0, OVERTAKING_SPEED, TURNED_OUT), ActorState(3500.0, 0.0, OVERTAKEN_SPEED, 0.0))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert scene[OWN_SHIP].behind(scene[TARGET])
    assert not scene[TARGET].behind(scene[OWN_SHIP])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "out"
    assert context.get_actors_passed_each_other(scene)


def test_an_overtaking_vessel_that_turned_away_until_the_target_is_abaft_its_beam_has_passed():
    # The target has drifted abaft the own ship's beam while the own ship is still astern
    # of it: the own ship has given up the overtaking and the two have passed each other.
    context = overtaking()
    scene = later(ActorState(1000.0, -1500.0, OVERTAKING_SPEED, TURNED_OUT), ActorState(3500.0, 0.0, OVERTAKEN_SPEED, 0.0))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert scene[OWN_SHIP].behind(scene[TARGET]) and scene[TARGET].behind(scene[OWN_SHIP])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "in"
    assert context.get_actors_passed_each_other(scene)


def test_an_overtaking_vessel_still_astern_at_the_edge_of_sight_has_not_passed():
    # Inside the drift band around the visibility distance the pair is neither in nor
    # out of sight, and the encounter goes on until it is out.
    context = overtaking()
    target = ActorState(3500.0, 0.0, OVERTAKEN_SPEED, 0.0)
    across = math.sqrt(9260.005**2 - 8500.0**2)
    scene = later(ActorState(-5000.0, -across, OVERTAKING_SPEED, TURNED_OUT), target)
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert not scene[TARGET].behind(scene[OWN_SHIP])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "at"
    assert not context.get_actors_passed_each_other(scene)


def test_an_overtaking_vessel_that_drew_ahead_has_passed():
    # Back on the target's course, 500 m ahead of it and pulling away: the overtaking has
    # played out, well inside sight.
    context = overtaking()
    scene = later(ActorState(3000.0, -300.0, OVERTAKING_SPEED, 0.0), ActorState(2500.0, 0.0, OVERTAKEN_SPEED, 0.0))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert scene[OWN_SHIP].in_front_of(scene[TARGET])
    assert context.get_actors_passed_each_other(scene)


def test_an_overtaking_vessel_alongside_and_closing_has_not_passed():
    # Ahead of the target's beam but converging again: the closest approach is still to come.
    context = overtaking()
    scene = later(ActorState(2600.0, -300.0, OVERTAKING_SPEED, math.pi / 6), ActorState(2500.0, 0.0, OVERTAKEN_SPEED, 0.0))
    assert scene.get_tcpa(TARGET, OWN_SHIP) > 0
    assert not context.get_actors_passed_each_other(scene)


def test_a_crossing_whose_give_way_vessel_turned_round_is_still_live_in_sight():
    # The own ship gave way by turning round: the range opens (3936 m), but it has not
    # passed astern of the target, which is still in sight and still ahead of it.
    context = encounter(crossing(NEAR_SPEED))
    scene = later(ActorState(500.0, -200.0, NEAR_SPEED, math.pi), ActorState(4000.0, -2000.0, NEAR_SPEED, math.pi / 2))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert not scene[OWN_SHIP].behind(scene[TARGET])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "in"
    assert not context.get_actors_passed_each_other(scene)


def test_a_crossing_whose_give_way_vessel_passed_on_the_targets_port_side_has_passed():
    # The own ship turned to the south and passed the target port to port, 1.5 km off:
    # not astern of it, but each is abaft the other's beam and the range opens. Each sees
    # the other's stern, so they are in sight only within 2 nm (3704 m).
    context = encounter(crossing(NEAR_SPEED))
    scene = later(ActorState(2500.0, -2500.0, NEAR_SPEED, -math.pi / 2), ActorState(4000.0, -1500.0, NEAR_SPEED, math.pi / 2))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert not scene[OWN_SHIP].right_of(scene[TARGET])
    assert scene.visibility_distance_kind(OWN_SHIP, TARGET) == "in"
    assert context.get_actors_passed_each_other(scene)


def test_a_crossing_whose_give_way_vessel_passed_astern_has_passed():
    # Past the target's stern, on its starboard side, and opening.
    context = encounter(crossing(NEAR_SPEED))
    scene = later(ActorState(4300.0, 0.0, NEAR_SPEED, 0.0), ActorState(4000.0, 500.0, NEAR_SPEED, math.pi / 2))
    assert scene.get_tcpa(TARGET, OWN_SHIP) < 0
    assert context.get_actors_passed_each_other(scene)
