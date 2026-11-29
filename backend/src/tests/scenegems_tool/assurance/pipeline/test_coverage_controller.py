"""The coverage controller's rules, and the selected set under any completion order."""

import random
from dataclasses import replace
from datetime import datetime, timezone
from typing import Dict

import pytest

from scenegems_tool.assurance.campaign.campaign_config import QueueDepthCaps
from scenegems_tool.assurance.pipeline.coverage_controller import Backpressure, ClusterCaps, decide_class, plan_new_cases, startable
from scenegems_tool.persistence.schema import CampaignClassState, CaseState, PipelineStage
from scenegems_tool.persistence.stores import CaseRecord, ClassRecord

NOW = datetime(2026, 10, 25, tzinfo=timezone.utc)


def make_case(index: int, state: CaseState = CaseState.ACTIVE, ready: bool = False) -> CaseRecord:
    stage = PipelineStage.VERDICT if ready or state == CaseState.COMPLETE else PipelineStage.SIMULATE
    return CaseRecord(index + 100, "campaign", "class", index, index, 1, stage, state, 1, None, None, None, {}, None, NOW, NOW, None if state == CaseState.ACTIVE else NOW)


def make_class(quota: int = 3, complete: int = 0, dropped: int = 0, in_flight: int = 0, state: CampaignClassState = CampaignClassState.OPEN, class_id: str = "class") -> ClassRecord:
    return ClassRecord("campaign", class_id, "0" * 64, 2, 0, quota, complete, dropped, in_flight, state, None, NOW, NOW, None)


# Decisions


def test_a_ready_case_completes_only_when_every_lower_case_is_final():
    cases = [make_case(0), make_case(1, ready=True), make_case(2)]
    assert decide_class(cases, quota=3).complete == ()
    cases[0] = make_case(0, CaseState.DROPPED)
    decision = decide_class(cases, quota=3)
    assert decision.complete == (101,) and decision.close is None


def test_the_class_completes_at_its_quota_and_cuts_what_runs_above():
    # More cases than the quota exist only for a campaign that replaced lost cases before the update; the cut is a guard
    cases = [make_case(0, CaseState.COMPLETE), make_case(1, CaseState.DROPPED), make_case(2, ready=True), make_case(3), make_case(4, ready=True)]
    decision = decide_class(cases, quota=2)
    assert decision.complete == (102,)
    assert decision.cancel == (103, 104)  # a ready case above the quota is cut too
    assert decision.close == CampaignClassState.COMPLETE
    assert "up to index 2" in decision.reason


def test_the_class_is_partial_once_its_quota_of_cases_ended_with_fewer_complete():
    cases = [make_case(0, CaseState.DROPPED), make_case(1, CaseState.FAILED), make_case(2, ready=True)]
    decision = decide_class(cases, quota=3)
    assert decision.close == CampaignClassState.PARTIAL
    assert decision.complete == (102,) and decision.cancel == ()
    assert decision.reason == "1 of 3 cases complete, 2 dropped or failed"


def test_a_class_with_a_case_still_running_stays_open():
    cases = [make_case(0, CaseState.DROPPED), make_case(1)]
    assert decide_class(cases, quota=2).close is None
    assert decide_class(cases[:1], quota=2).close is None, "a class whose cases have not all started stays open"


def test_a_class_whose_every_case_dropped_is_partial_with_none_complete():
    decision = decide_class([make_case(0, CaseState.DROPPED)], quota=1)
    assert (decision.close, decision.reason) == (CampaignClassState.PARTIAL, "0 of 1 cases complete, 1 dropped or failed")


# Starting cases


def test_a_class_starts_its_quota_of_cases_and_replaces_none():
    assert startable(make_class(quota=3), started=0) == 3
    assert startable(make_class(quota=3, in_flight=3), started=3) == 0
    assert startable(make_class(quota=3, dropped=1, in_flight=2), started=3) == 0, "a lost case is not replaced"
    assert startable(make_class(quota=3, in_flight=1), started=1) == 2
    assert startable(make_class(state=CampaignClassState.COMPLETE), started=0) == 0
    assert startable(make_class(state=CampaignClassState.PARTIAL), started=0) == 0


def test_new_cases_go_round_robin_in_index_order():
    classes = [make_class(quota=1, class_id="a"), make_class(quota=8, class_id="b")]
    assert plan_new_cases(classes, {"b": 5}, room=3) == [("a", 0), ("b", 5), ("b", 6)]
    assert plan_new_cases(classes, {"b": 5}, room=10) == [("a", 0), ("b", 5), ("b", 6), ("b", 7)], "no case beyond the quota"
    assert plan_new_cases(classes[1:], {"b": 8}, room=10) == []


def test_backpressure_stops_new_cases_while_any_stage_is_at_its_cap():
    caps = QueueDepthCaps(generate_scene=4, simulate=2)
    assert Backpressure(caps, {PipelineStage.GENERATE_SCENE: 1}).room_for_new_cases() == 3
    pressure = Backpressure(caps, {PipelineStage.SIMULATE: 2})
    assert pressure.full_stages() == [PipelineStage.SIMULATE] and pressure.room_for_new_cases() == 0


# The selected set does not depend on the order cases finish in


def _run_class(outcomes: Dict[int, str], quota: int, rng: random.Random, room: int) -> tuple:
    """Plays a class with the given outcome per index (complete or dropped), finishing in-flight cases in a random order."""
    cases: Dict[int, CaseRecord] = {}
    state = CampaignClassState.OPEN
    while state == CampaignClassState.OPEN:
        record = make_class(quota)
        for index in range(len(cases), len(cases) + min(room, startable(record, len(cases)))):
            cases[index] = make_case(index)
        running = [case for case in cases.values() if case.state == CaseState.ACTIVE and case.stage != PipelineStage.VERDICT]
        if running:
            case = rng.choice(running)
            outcome = outcomes.get(case.case_index, "complete")
            cases[case.case_index] = replace(case, stage=PipelineStage.VERDICT) if outcome == "complete" else replace(case, state=CaseState.DROPPED)
        decision = decide_class(list(cases.values()), quota)
        by_id = {case.case_id: case for case in cases.values()}
        for case_id in decision.complete:
            cases[by_id[case_id].case_index] = replace(by_id[case_id], state=CaseState.COMPLETE)
        for case_id in decision.cancel:
            cases[by_id[case_id].case_index] = replace(by_id[case_id], state=CaseState.CANCELLED)
        if decision.close is not None:
            state = decision.close
        assert running or decision.close is not None, "the class stopped moving"
    assert len(cases) == quota, "a class starts exactly its quota of cases"
    assert not any(case.state == CaseState.CANCELLED for case in cases.values()), "a case above the quota was started"
    return state, tuple(sorted(case.case_index for case in cases.values() if case.state == CaseState.COMPLETE))


def _expected(outcomes: Dict[int, str], quota: int) -> tuple:
    selected = tuple(index for index in range(quota) if outcomes.get(index, "complete") == "complete")
    return (CampaignClassState.COMPLETE if len(selected) == quota else CampaignClassState.PARTIAL), selected


@pytest.mark.parametrize(
    "outcomes, quota",
    [
        ({}, 5),
        ({1: "dropped", 4: "dropped"}, 5),
        ({0: "dropped", 1: "dropped", 2: "dropped"}, 4),
        ({index: "dropped" for index in range(3)}, 3),
        ({0: "dropped"}, 1),
        ({7: "dropped"}, 4),  # a drop beyond the quota's cases never runs
    ],
)
def test_the_selected_cases_do_not_depend_on_the_completion_order(outcomes, quota):
    expected = _expected(outcomes, quota)
    for seed in range(40):
        for room in (1, 3, 100):
            assert _run_class(outcomes, quota, random.Random(seed), room) == expected, (seed, room)


def test_an_item_class_runs_its_one_case_once():
    assert startable(make_class(quota=1, class_id="item/0"), started=0) == 1
    assert startable(make_class(quota=1, class_id="item/0", in_flight=1), started=1) == 0
    assert startable(make_class(quota=1, class_id="item/0", dropped=1), started=1) == 0  # never a second run of the same item


def test_a_cap_follows_the_slots_of_the_cluster_and_never_goes_below_the_configs():
    caps = QueueDepthCaps(generate_scene=16, generate_trajectories=16, simulate=32, monitor=32)
    cluster = ClusterCaps(caps, {PipelineStage.GENERATE_SCENE: 64, PipelineStage.GENERATE_TRAJECTORIES: 4, PipelineStage.MONITOR_SCENE: 48})
    assert cluster.cap(PipelineStage.GENERATE_SCENE) == 64, "more slots than the config's cap: a job for every slot"
    assert cluster.cap(PipelineStage.GENERATE_TRAJECTORIES) == 16, "fewer slots: the config's cap stays"
    assert cluster.cap(PipelineStage.SIMULATE) == 32, "no worker node offers the stage: the config's cap"
    assert (cluster.cap(PipelineStage.MONITOR_SCENE), cluster.cap(PipelineStage.MONITOR)) == (48, 32), "each monitor stage by its own slots"
    assert ClusterCaps(caps).cap(PipelineStage.GENERATE_SCENE) == 16


def test_the_exploration_keeps_its_cap_of_one_whatever_the_cluster_offers():
    cluster = ClusterCaps(QueueDepthCaps(), {PipelineStage.EXPLORE_DESIGN_SPACE: 8})
    assert cluster.cap(PipelineStage.EXPLORE_DESIGN_SPACE) == 1
    assert Backpressure(cluster, {}, PipelineStage.EXPLORE_DESIGN_SPACE).room_for_new_cases() == 1


def test_backpressure_starts_a_case_for_every_free_slot_of_the_first_stage():
    caps = QueueDepthCaps(generate_scene=16, generate_trajectories=16)
    # A cluster with 64 scene slots: under the config's cap a tick started 16 cases and left 48 slots without work
    assert Backpressure(caps, {}).room_for_new_cases() == 16
    cluster = ClusterCaps(caps, {PipelineStage.GENERATE_SCENE: 64, PipelineStage.GENERATE_TRAJECTORIES: 64})
    assert Backpressure(cluster, {}).room_for_new_cases() == 64
    assert Backpressure(cluster, {PipelineStage.GENERATE_SCENE: 60}).room_for_new_cases() == 4
    # A later stage holds new cases back only once it has a job queued for each of its slots
    assert Backpressure(cluster, {PipelineStage.GENERATE_TRAJECTORIES: 20}).room_for_new_cases() == 64
    pressure = Backpressure(cluster, {PipelineStage.GENERATE_TRAJECTORIES: 64})
    assert pressure.full_stages() == [PipelineStage.GENERATE_TRAJECTORIES] and pressure.room_for_new_cases() == 0


def test_backpressure_counts_new_cases_at_the_first_stage():
    caps = QueueDepthCaps(generate_scene=16, simulate=3, monitor=2)
    assert Backpressure(caps, {PipelineStage.SIMULATE: 1}, PipelineStage.SIMULATE).room_for_new_cases() == 2
    assert Backpressure(caps, {PipelineStage.GENERATE_TRAJECTORIES: 4}, PipelineStage.GENERATE_TRAJECTORIES).room_for_new_cases() == 12
    pressure = Backpressure(caps, {PipelineStage.MONITOR_SCENE: 2})  # the scene monitor shares the monitor's cap
    assert pressure.full_stages() == [PipelineStage.MONITOR_SCENE] and pressure.room_for_new_cases() == 0
