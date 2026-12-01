"""MoosIvpParameters.from_reference: how SceneGEMS derives the helm's configuration from a scenario."""

import math

import pytest

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_scene import ConcreteScene
from scenegems_tool.vessel_stack.asv_system.moos_ivp.moos_ivp_parameters import ContactCpaDistances, MoosIvpParameters, parameters_for
from tests.scenegems_tool.vessel_stack.scenarios import SPEED, encounter_scene, encounter_trajectories, make_vessel
from utils.colregs_approximations import vis_distance


@pytest.fixture
def head_on():
    trajectories = encounter_trajectories("head_on", 100)
    return trajectories, trajectories.initial_scene.os


def defaults(trajectories, own, dt: float = 1.0) -> MoosIvpParameters:
    return MoosIvpParameters.from_reference(own, trajectories.state_list(own), trajectories.initial_scene, dt)


def alone(own, states):
    """from_reference for a vessel with no other actor."""
    start = states[0] if states else ActorState(0.0, 0.0, 0.0, 0.0)
    return MoosIvpParameters.from_reference(own, states, ConcreteScene({own: start}), 1.0)


def with_target(own, target, target_state: ActorState) -> MoosIvpParameters:
    """from_reference for the own ship heading east from the origin at SPEED, with one other actor."""
    states = [ActorState(0.0, 0.0, SPEED, 0.0), ActorState(8.0, 0.0, SPEED, 0.0)]
    return MoosIvpParameters.from_reference(own, states, ConcreteScene({own: states[0], target: target_state}), 1.0)


def test_goal_and_speed_come_from_the_generated_trajectory(head_on):
    parameters = defaults(*head_on)
    assert parameters.goal == (pytest.approx(100 * SPEED), 0.0)
    assert parameters.speed == SPEED
    assert parameters.max_speed == head_on[1].max_speed


def test_speed_is_capped_at_the_vessel_maximum():
    own = make_vessel(0, True, max_speed=5.0)
    states = [ActorState(0.0, 0.0, 9.0, 0.0), ActorState(9.0, 0.0, 9.0, 0.0)]
    assert alone(own, states).speed == 5.0


def test_speed_falls_back_to_the_mean_when_the_vessel_starts_at_rest():
    own = make_vessel(0, True)
    states = [ActorState(0.0, 0.0, 0.0, 0.0), ActorState(4.0, 0.0, 4.0, 0.0), ActorState(8.0, 0.0, 8.0, 0.0)]
    assert alone(own, states).speed == pytest.approx(4.0)


def test_a_vessel_that_never_moves_is_rejected():
    own = make_vessel(0, True)
    with pytest.raises(ValueError, match="no positive reference speed"):
        alone(own, [ActorState(0.0, 0.0, 0.0, 0.0)])
    with pytest.raises(ValueError, match="empty reference trajectory"):
        alone(own, [])


@pytest.mark.parametrize(
    "name, encounter, lengths",
    [
        # The head-on ellipse (8 by 4 lengths, shifted toward the starboard bow) reaches 9.67 lengths ahead.
        ("head_on", "HEAD_ON", 9.668),
        # The give-way vessel's circle of four lengths, shifted two lengths toward 19 degrees to starboard. The own ship gives way from starboard, the target from port.
        ("crossing_from_starboard", "CROSSING_FROM_PORT", 6.0),
        ("crossing_from_port", "CROSSING_FROM_PORT", 6.0),
        # The overtaker's ellipse (5 by 4 lengths, shifted 1.25 lengths ahead).
        ("overtaking", "OVERTAKING_TO_PORT", 6.25),
    ],
)
def test_a_contact_keeps_clear_of_the_farthest_edge_of_its_encounters_domains(name, encounter, lengths):
    """The monitor fails a pair when either vessel enters the other's domain for their encounter, so no closest point of approach within the farthest edge of either has utility."""
    own = encounter_scene(name).os
    parameters = defaults(encounter_trajectories(name, 100), own)
    (contact,) = parameters.contact_cpa_dists
    assert (contact.contact_id, contact.encounter) == (1, encounter)
    assert contact.min_util_cpa_dist == pytest.approx(lengths * own.length, rel=1e-3)
    assert contact.max_util_cpa_dist == pytest.approx(contact.min_util_cpa_dist + own.safety_radius)
    assert (parameters.min_util_cpa_dist, parameters.max_util_cpa_dist) == (contact.min_util_cpa_dist, contact.max_util_cpa_dist)


def test_a_stand_on_vessel_keeps_clear_of_the_give_way_vessels_domain_too():
    """Crossing from port, the long target gives way: its shifted circle (400 m radius moved 200 m ahead) reaches 600 m from it, beyond the own ship's 120 m circle."""
    own, target = make_vessel(0, True, length=30.0), make_vessel(1, False, length=100.0)
    parameters = with_target(own, target, ActorState(3600.0, 3600.0, SPEED, -math.pi / 2))
    (contact,) = parameters.contact_cpa_dists
    assert (contact.contact_id, contact.encounter, contact.min_util_cpa_dist, contact.max_util_cpa_dist) == (1, "CROSSING_FROM_PORT", pytest.approx(600.0), pytest.approx(1000.0))


def test_a_contact_in_no_encounter_keeps_clear_of_the_larger_safety_radius():
    """A pair in no encounter is judged by the default circles, so the larger of the two radii is what neither may come within."""
    own, target = make_vessel(0, True, length=30.0), make_vessel(1, False, length=100.0)
    parameters = with_target(own, target, ActorState(0.0, 3000.0, SPEED, math.pi / 2))
    (contact,) = parameters.contact_cpa_dists
    assert (contact.contact_id, contact.encounter, contact.min_util_cpa_dist, contact.max_util_cpa_dist) == (1, "OTHER", pytest.approx(400.0), pytest.approx(800.0))
    assert (parameters.min_util_cpa_dist, parameters.max_util_cpa_dist) == (pytest.approx(400.0), pytest.approx(800.0))


def test_the_templates_distances_are_the_largest_of_the_contacts():
    """A contact without values of its own and the priority distances go by the most demanding contact: here the head-on one."""
    own, ahead, aside = make_vessel(0, True), make_vessel(1, False), make_vessel(2, False, length=60.0)
    states = [ActorState(0.0, 0.0, SPEED, 0.0), ActorState(8.0, 0.0, SPEED, 0.0)]
    scene = ConcreteScene({own: states[0], ahead: ActorState(4000.0, 0.0, SPEED, math.pi), aside: ActorState(0.0, 3000.0, SPEED, math.pi / 2)})
    parameters = MoosIvpParameters.from_reference(own, states, scene, 1.0)
    assert [(contact.contact_id, contact.encounter) for contact in parameters.contact_cpa_dists] == [(1, "HEAD_ON"), (2, "OTHER")]
    assert parameters.min_util_cpa_dist == max(contact.min_util_cpa_dist for contact in parameters.contact_cpa_dists) == pytest.approx(9.668 * 30.0, rel=1e-3)
    assert parameters.max_util_cpa_dist == max(contact.max_util_cpa_dist for contact in parameters.contact_cpa_dists)
    assert parameters.pwt_inner_dist >= parameters.max_util_cpa_dist and parameters.pwt_outer_dist >= 2 * parameters.max_util_cpa_dist


def test_a_contacts_distances_must_be_ordered():
    with pytest.raises(ValueError, match="contact 3: min_util_cpa_dist must not exceed max_util_cpa_dist"):
        ContactCpaDistances(3, "HEAD_ON", 500.0, 400.0)


def test_the_avoidance_behaviour_acts_from_the_visibility_distance(head_on):
    trajectories, own = head_on
    parameters = defaults(trajectories, own)
    visibility = vis_distance(False, 30.0, False, 30.0)
    assert parameters.pwt_outer_dist == pytest.approx(visibility) and visibility > 4 * 240.0
    assert parameters.pwt_inner_dist == pytest.approx(visibility / 2)
    assert parameters.completed_dist == pytest.approx(1.1 * visibility)


def test_a_vessel_alone_still_has_ordered_distances():
    own = make_vessel(0, True)
    states = [ActorState(0.0, 0.0, SPEED, 0.0), ActorState(8.0, 0.0, SPEED, 0.0)]
    parameters = alone(own, states)
    assert (parameters.min_util_cpa_dist, parameters.max_util_cpa_dist, parameters.contact_cpa_dists) == (120.0, 240.0, ())
    assert (parameters.pwt_inner_dist, parameters.pwt_outer_dist, parameters.completed_dist) == (240.0, 480.0, pytest.approx(528.0))


@pytest.mark.parametrize("dt, radius", [(1.0, 60.0), (15.0, 240.0)])
def test_the_goal_is_reached_within_two_lengths_and_never_within_less_than_two_steps(head_on, dt, radius):
    assert defaults(*head_on, dt=dt).capture_radius == radius


def test_the_default_avoidance_is_the_colregs_behaviour_that_never_gives_way_by_a_port_turn(head_on):
    """The monitor fails a give-way vessel that turns to port, so V22's give-way objective may not choose one; its other parameters are upstream's."""
    parameters = defaults(*head_on)
    assert parameters.avoidance == "colregs" and parameters.behaviour_options == (("pts_port_turns_ok", "false"),)


@pytest.mark.parametrize(
    "change, message",
    [
        ({"avoidance": "evasive"}, "avoidance must be one of colregs, cpa"),
        ({"speed": 0.0}, "speed must be positive"),
        ({"speed": 30.0}, "at most max_speed"),
        ({"min_util_cpa_dist": 500.0}, "min_util_cpa_dist must not exceed max_util_cpa_dist"),
        ({"pwt_inner_dist": 2000.0}, "the distances must be ordered"),
        ({"completed_dist": 100.0}, "the distances must be ordered"),
        ({"capture_radius": 0.0}, "capture_radius must be positive"),
    ],
)
def test_parameters_that_contradict_each_other_are_refused(change, message):
    valid = dict(goal=(1.0, 2.0), speed=8.0, max_speed=20.0, min_util_cpa_dist=120.0, max_util_cpa_dist=240.0, pwt_outer_dist=1500.0, pwt_inner_dist=750.0, completed_dist=1650.0, capture_radius=60.0)
    MoosIvpParameters(**valid)
    with pytest.raises(ValueError, match=message):
        MoosIvpParameters(**{**valid, **change})


def test_the_parameters_as_the_run_record_keeps_them(head_on):
    parameters = MoosIvpParameters(
        goal=(1.0, 2.0),
        speed=8.0,
        max_speed=20.0,
        min_util_cpa_dist=120.0,
        max_util_cpa_dist=240.0,
        pwt_outer_dist=1500.0,
        pwt_inner_dist=750.0,
        completed_dist=1650.0,
        capture_radius=60.0,
        avoidance="cpa",
        behaviour_options=(("pwt_grade", "quasi"),),
        contact_cpa_dists=(ContactCpaDistances(2, "HEAD_ON", 290.0, 410.0),),
    )
    assert parameters.as_dict() == {
        "goal": [1.0, 2.0],
        "speed": 8.0,
        "max_speed": 20.0,
        "avoidance": "cpa",
        "min_util_cpa_dist": 120.0,
        "max_util_cpa_dist": 240.0,
        "pwt_outer_dist": 1500.0,
        "pwt_inner_dist": 750.0,
        "completed_dist": 1650.0,
        "capture_radius": 60.0,
        "behaviour_options": [["pwt_grade", "quasi"]],
        "contact_cpa_dists": {"2": {"encounter": "HEAD_ON", "min_util_cpa_dist": 290.0, "max_util_cpa_dist": 410.0}},
    }


def test_the_callers_parameters_win_over_the_defaults(head_on):
    trajectories, own = head_on
    chosen = defaults(trajectories, own, dt=15.0)
    assert parameters_for(own, trajectories, 1.0, {own.id: chosen}) is chosen
    assert parameters_for(own, trajectories, 1.0, {99: chosen}) == defaults(trajectories, own)
    assert parameters_for(own, trajectories, 1.0) == defaults(trajectories, own)
