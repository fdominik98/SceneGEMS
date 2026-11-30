"""The trajectory generation worker in process: the generator choice, seeds and the complete flag."""

import json
from types import SimpleNamespace

import pytest

from concrete_level.trajectory_generation.monitor_guided_planner import STOPPED_BY_MAX_ITERATIONS, STOPPED_BY_SIGNAL
from concrete_level.trajectory_generation.trajectory_data import MONITOR_FRAMES_KEY, TrajectoryData
from scenegems_tool.gateway.frame_series import decode_frames, is_encoded
from scenegems_tool.subsystems.trajectory_generation import trajectory_generation_worker
from scenegems_tool.subsystems.trajectory_generation.trajectory_generation_types import (
    TRAJECTORY_PREVIEW_STREAM,
    TRAJECTORY_RESULT_STREAM,
    MqttTrajectoryGenerationTask,
    TrajectoryGenerationParams,
)
from tests.scenegems_tool.subsystems.pool.pool_fakes import RecordingChannel
from tests.scenegems_tool.vessel_stack.scenarios import encounter_trajectories
from utils.file_system_utils import COLREGS_CONSTANTS_FOLDER


def _task(seed=1, **params) -> MqttTrajectoryGenerationTask:
    scene = encounter_trajectories("crossing_from_starboard", 60).initial_scene
    with open(f"{COLREGS_CONSTANTS_FOLDER}/general_maritime_constants.yaml", encoding="utf-8") as file:
        constants = file.read()
    return MqttTrajectoryGenerationTask(
        sender="test",
        task_uuid="uuid",
        request_id="request",
        scenario_content=json.dumps({"best_scene": scene.to_dict(), "scenario_name": "crossing"}),
        colregs_constraints_content=constants,
        params=TrajectoryGenerationParams.from_wire(params),
        seed=seed,
    )


def _results(channel: RecordingChannel):
    """The (trajectory data, valid, complete, error) of every result the worker put on its result stream; each is final."""
    results = channel.of(TRAJECTORY_RESULT_STREAM)
    assert all(final for _, final in results)
    return [(result["trajectory-data"], result["valid"], result["complete"], result["error-message"]) for result, _ in results]


def _run(task):
    """The previews and the results of a task run in process."""
    channel = RecordingChannel()
    trajectory_generation_worker.run_trajectory_generation_worker(task, channel)
    return [preview for preview, _ in channel.of(TRAJECTORY_PREVIEW_STREAM)], _results(channel)


def test_the_straight_generator_returns_at_once_with_a_complete_plan():
    previews, results = _run(_task(seed=9, generator="straight", timespan=120, timeStep=10))
    assert previews == []
    [(payload, valid, complete, error)] = results
    assert (valid, complete, error) == (True, True, None)
    assert (payload["algorithm_desc"], payload["config_name"], payload["random_seed"]) == ("straight", "crossing", 9)
    assert len(payload["trajectories"]["scene_list"]) == 13


def test_the_search_is_repeatable_with_a_seed_and_records_it():
    first = _run(_task(seed=21, includeMonitorResults=False))[1]
    second = _run(_task(seed=21, includeMonitorResults=False))[1]
    assert first[0][1:] == (True, True, None)
    assert first[0][0]["random_seed"] == 21 and first[0][0]["algorithm_desc"] == "RRTStar_algo"
    assert first[0][0]["trajectories"] == second[0][0]["trajectories"]


def test_a_plan_the_iteration_limit_cuts_short_is_valid_but_not_complete():
    """The crossing's plan has 43 scenes; 40 seed steps end it before the own ship is back on its track."""
    channel = RecordingChannel()
    trajectory_generation_worker.run_trajectory_generation_worker(_task(seed=21, maxIterations=40, includeMonitorResults=False), channel)
    [(result, _)] = channel.of(TRAJECTORY_RESULT_STREAM)
    assert (result["valid"], result["complete"], result["stop-reason"]) == (True, False, "max_iterations")
    assert len(result["trajectory-data"]["trajectories"]["scene_list"]) == 41


def test_the_search_is_seeded_with_the_tasks_seed(monkeypatch):
    seeds = []
    monkeypatch.setattr(trajectory_generation_worker.random, "seed", seeds.append)
    _run(_task(seed=77, generator="straight"))
    assert seeds == [77], "every task has a seed: the request's, or the one drawn for it"


class _Path(list):
    """A planned path of two scenes."""

    def __init__(self):
        super().__init__([0, 1])


class _Search:
    """Stands in for MonitorGuidedPlanner at the end of a search."""

    def __init__(self, plan=None, partial=None, first_failed_step=None, plan_finished=True, stopped_by=None):
        self.plan, self.partial, self.iteration_count, self.first_failed_step = plan, partial, 7, first_failed_step
        self.plan_finished, self.stopped_by = plan_finished, stopped_by

    def plan_trajectory(self):
        if self.plan is None:
            raise RuntimeError("no complete plan")
        return self.plan, 3

    def current_best_trajectories(self):
        return self.partial

    def current_best_monitored_trajectory(self):
        return None


@pytest.mark.parametrize(
    "search, expected",
    [
        (_Search(plan=_Path()), (True, True, None, "finished")),
        (_Search(plan=_Path(), first_failed_step=25), (True, False, None, "finished")),  # a plan that still fails a COLREGS rule
        # The deadline cut the plan short: no rule fails on the scenes it has, yet it is no complete plan
        (_Search(plan=_Path(), plan_finished=False, stopped_by=STOPPED_BY_SIGNAL), (True, False, None, "timeout")),
        (_Search(plan=_Path(), plan_finished=False, stopped_by=STOPPED_BY_MAX_ITERATIONS), (True, False, None, "max_iterations")),
        (_Search(partial=_Path()), (True, False, None, "error")),  # valid for the workbench, not complete
        (_Search(), (False, False, "No trajectory could be planned: no complete plan", "error")),
    ],
)
def test_a_partial_path_is_valid_but_not_complete(search, expected, monkeypatch):
    monkeypatch.setattr(trajectory_generation_worker, "_trajectory_payload", lambda data, monitored: {"trajectories": data.trajectories})
    task = SimpleNamespace(params=TrajectoryGenerationParams(include_monitor_results=False))
    channel = RecordingChannel()
    trajectory_generation_worker._emit_result(channel, task, search, lambda trajectories, iteration: SimpleNamespace(trajectories=trajectories))
    [(payload, valid, complete, error)] = _results(channel)
    [(result, _)] = channel.of(TRAJECTORY_RESULT_STREAM)
    assert (valid, complete, error, result["stop-reason"]) == expected


def test_a_cancelled_search_says_so_and_not_timeout(monkeypatch):
    monkeypatch.setattr(trajectory_generation_worker, "_trajectory_payload", lambda data, monitored: {"trajectories": data.trajectories})
    task = SimpleNamespace(params=TrajectoryGenerationParams(include_monitor_results=False))
    channel = RecordingChannel(cancelled=True)
    search = _Search(plan=_Path(), plan_finished=False, stopped_by=STOPPED_BY_SIGNAL)
    trajectory_generation_worker._emit_result(channel, task, search, lambda trajectories, iteration: SimpleNamespace(trajectories=trajectories))
    [(result, _)] = channel.of(TRAJECTORY_RESULT_STREAM)
    assert (result["complete"], result["stop-reason"]) == (False, "cancelled")


def test_the_monitor_frames_of_a_plan_are_written_without_what_repeats_and_read_back_whole(monkeypatch):
    trajectories = encounter_trajectories("crossing_from_starboard", 60)
    data = TrajectoryData(config_name="crossing", trajectories=trajectories)
    rules = [{"relationId": "0->1", "isFailed": False, "rules": [{"ruleId": "rule:16", "result": "PASSED"}]}]
    frames = [{"ruleResults": rules, "metrics": {"scene": {"dcpa": float(index)}}} for index in range(len(trajectories.scene_list))]
    monkeypatch.setattr(trajectory_generation_worker, "serialize_monitored_trajectory", lambda monitored: frames)
    payload = trajectory_generation_worker._trajectory_payload(data, object())
    written = payload[MONITOR_FRAMES_KEY]
    assert is_encoded(written) and decode_frames(written) == frames, "one frame per scene, as the monitor gave them"
    assert all("ruleResults" not in frame and "metrics" in frame for frame in written["encoded_frames"][1:]), "the rule results that did not change are left out"
    # The trajectories themselves are untouched, and the payload still loads as trajectory data
    assert payload["trajectories"] == data.to_dict()["trajectories"]
    assert TrajectoryData.from_payload(json.loads(json.dumps(payload))).config_name == "crossing"


def test_a_plan_without_a_monitored_path_carries_no_monitor_frames(monkeypatch):
    data = TrajectoryData(config_name="crossing", trajectories=encounter_trajectories("crossing_from_starboard", 60))
    assert MONITOR_FRAMES_KEY not in trajectory_generation_worker._trajectory_payload(data, None)

    def unserializable(monitored):
        raise ValueError("a monitored path that cannot be written")

    monkeypatch.setattr(trajectory_generation_worker, "serialize_monitored_trajectory", unserializable)
    assert MONITOR_FRAMES_KEY not in trajectory_generation_worker._trajectory_payload(data, object())


def test_previews_are_spaced_by_what_the_last_one_cost(monkeypatch):
    """A preview of a long path takes seconds to build. The next one waits PREVIEW_COST_FACTOR times as long
    (at least the interval); the planner asks before it builds one and is told about a dropped one, so it can offer it again."""
    clock = [100.0]
    captured = {}

    def slow_payload(data, monitored):
        clock[0] += 5.0
        return {"trajectories": data}

    def build_planner(task, scene, others, constants, observer, termination_signal, preview_due=None):
        captured["observer"], captured["preview_due"] = observer, preview_due

    monkeypatch.setattr(trajectory_generation_worker, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(trajectory_generation_worker, "_trajectory_payload", slow_payload)
    monkeypatch.setattr(trajectory_generation_worker, "_make_trajectory_data_factory", lambda content, start, seed: lambda trajectories, iteration: (trajectories, iteration))
    monkeypatch.setattr(trajectory_generation_worker, "_build_planner", build_planner)
    monkeypatch.setattr(trajectory_generation_worker, "_emit_result", lambda *args: None)
    channel = RecordingChannel()
    trajectory_generation_worker.run_trajectory_generation_worker(_task(seed=1), channel)
    observer, preview_due = captured["observer"], captured["preview_due"]

    assert preview_due() is True
    assert observer("path", None, 1) is True  # built from 100 to 105: the next is due 9 x 5 s later, at 150
    clock[0] += 0.5
    assert (preview_due(), observer("path", None, 2)) == (False, False)
    clock[0] = 149.9
    assert preview_due() is False
    clock[0] = 150.0
    assert preview_due() is True
    assert observer("path", None, 3) is True
    assert [payload["trajectories"] for payload, _ in channel.of(TRAJECTORY_PREVIEW_STREAM)] == [("path", 1), ("path", 3)]


def test_a_cheap_preview_is_followed_by_the_next_after_the_interval():
    clock = [0.0]
    pacer = trajectory_generation_worker.PreviewPacer(clock=lambda: clock[0])
    assert pacer.due()
    clock[0] = 0.05  # built and sent in 50 ms: 9 x 50 ms is less than the interval
    pacer.sent()
    clock[0] = 1.0
    assert not pacer.due()
    clock[0] = 1.05
    assert pacer.due()


def test_the_cost_of_a_preview_counts_from_when_the_planner_was_let_build_it():
    clock = [10.0]
    pacer = trajectory_generation_worker.PreviewPacer(clock=lambda: clock[0], min_interval=1.0, cost_factor=9.0)
    assert pacer.due()  # the planner builds the path from here
    clock[0] = 12.0
    assert pacer.due()  # the observer asks again before it sends: the cost still counts from 10
    clock[0] = 13.0
    pacer.sent()  # 3 s in all: the next is due 27 s later
    clock[0] = 39.9
    assert not pacer.due()
    clock[0] = 40.0
    assert pacer.due()
