import json
import random
import time
from datetime import datetime
from typing import Any, Callable, Dict, Optional

import numpy as np

from concrete_level.colregs_monitoring.monitored_trajectory import MonitoredTrajectory
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.trajectories import Trajectories
from concrete_level.trajectory_generation.monitor_guided_planner import STOPPED_BY_MAX_ITERATIONS, STOPPED_BY_SIGNAL, MonitorGuidedPlanner
from concrete_level.trajectory_generation.trajectory_builder import TrajectoryBuilder
from concrete_level.trajectory_generation.trajectory_data import MONITOR_FRAMES_KEY, TrajectoryData
from concrete_level.trajectory_generation.trajectory_generator import TIME_STEP as DEFAULT_TIME_STEP
from logical_level.constraint_satisfaction.evaluation_data import EvaluationData
from scenegems_tool.gateway.frame_series import encode_frames
from scenegems_tool.gateway.serialization import serialize_monitored_trajectory
from scenegems_tool.subsystems.pool.pool_task import TaskChannel
from scenegems_tool.subsystems.trajectory_generation.straight_trajectory_generator import straight_trajectory_data
from scenegems_tool.subsystems.trajectory_generation.trajectory_generation_types import (
    TRAJECTORY_PREVIEW_STREAM,
    TRAJECTORY_RESULT_STREAM,
    MqttTrajectoryGenerationTask,
    TrajectoryGeneratorId,
)
from utils.colregs_approximations import COLREGSConstraints
from utils.global_constants import ONE_HOUR_IN_SEC

_MIN_PREVIEW_INTERVAL_SEC = 1.0
# The next preview waits this many times as long as the last one took (PreviewPacer): previews then
# take at most a tenth of the worker's time, also on a plan of thousands of scenes.
PREVIEW_COST_FACTOR = 9.0

# Why a search ended: the result's stop-reason.
STOP_FINISHED = "finished"  # the planner ended on its own (complete or not)
STOP_TIMEOUT = "timeout"  # the search's deadline (params.timeout) cut it short
STOP_MAX_ITERATIONS = "max_iterations"
STOP_CANCELLED = "cancelled"
STOP_ERROR = "error"  # the planning raised; a best partial path may still come with it

TrajectoryDataFactory = Callable[[Trajectories, int], TrajectoryData]


def _parse_initial_scene(scenario_content: str) -> ConcreteScene:
    data = json.loads(scenario_content)
    try:
        eval_data = EvaluationData.from_dict(data)
        if isinstance(eval_data.best_scene, ConcreteScene):
            return eval_data.best_scene
    except Exception:
        pass
    for key in ("best_scene", "scene", "initial_scene"):
        if isinstance(data.get(key), dict):
            return ConcreteScene.from_dict(data[key])
    raise ValueError("Scenario content does not contain a concrete scene.")


def _scenario_name(scenario_content: str) -> str:
    try:
        data = json.loads(scenario_content)
        name = data.get("scenario_name") or data.get("config_name")
        if isinstance(name, str) and name:
            return name
    except Exception:
        pass
    return "trajectory_generation"


def _make_trajectory_data_factory(scenario_content: str, start_time: datetime, seed: int) -> TrajectoryDataFactory:
    config_name = _scenario_name(scenario_content)

    def _factory(trajectories: Trajectories, iteration: int) -> TrajectoryData:
        elapsed = (datetime.now() - start_time).total_seconds()
        return TrajectoryData(
            measurement_name="trajectory_generation",
            iter_numbers={0: iteration},
            algorithm_desc="RRTStar_algo",
            config_name=config_name,
            scene_path=None,
            random_seed=seed,
            timestamp=datetime.now().isoformat(),
            trajectories=trajectories,
            overall_eval_time=elapsed,
            rrt_evaluation_times={0: elapsed},
        )

    return _factory


def _trajectory_payload(trajectory_data: TrajectoryData, monitored: Optional[MonitoredTrajectory]) -> dict:
    """Serialized trajectory plus the monitor output recorded for each of its scenes.

    `monitor_frames` is index-aligned with `trajectories.scene_list` and written as a
    series without the sections that repeat from scene to scene (gateway/frame_series.py):
    with them a plan of 1600 scenes is 59 MB, without them 18 MB. It is omitted
    when the run disabled monitor results or the monitored path could not be
    serialized, and consumers treat it as optional.
    """
    payload = trajectory_data.to_dict()
    if monitored is None:
        return payload
    try:
        monitor_frames = serialize_monitored_trajectory(monitored)
    except Exception:
        return payload
    payload[MONITOR_FRAMES_KEY] = encode_frames(monitor_frames)
    return payload


class PreviewPacer:
    """When the next preview is due: after one went out, the next waits ``cost_factor`` times as long as
    that one took to build and send, and at least ``min_interval``.

    A preview serializes the whole path (with its monitor frames): 0.4 s at the start of a plan, 24 s at
    7,252 scenes. With one preview a second the worker spent most of a long plan building previews; spaced
    by their cost they take at most 1 / (1 + cost_factor) of its time. ``due`` is what the planner asks
    before it builds one (it builds nothing while no preview is due), ``sent`` what the observer says
    once one went out; the cost is counted from the ``due`` that let it be built.
    """

    def __init__(self, clock: Optional[Callable[[], float]] = None, min_interval: float = _MIN_PREVIEW_INTERVAL_SEC, cost_factor: float = PREVIEW_COST_FACTOR):
        self._clock = clock if clock is not None else lambda: time.monotonic()
        self._min_interval = min_interval
        self._cost_factor = cost_factor
        self._next_at = float("-inf")
        self._building_since: Optional[float] = None

    def due(self) -> bool:
        now = self._clock()
        if now < self._next_at:
            return False
        if self._building_since is None:
            self._building_since = now
        return True

    def sent(self) -> None:
        end = self._clock()
        cost = end - (end if self._building_since is None else self._building_since)
        self._next_at = end + max(self._min_interval, self._cost_factor * cost)
        self._building_since = None


def stop_reason(planner: MonitorGuidedPlanner, cancelled: bool) -> str:
    """Why the search ended: it finished on its own, or what stopped it (the termination signal is a cancel or the deadline)."""
    if planner.stopped_by is None:
        return STOP_FINISHED
    if planner.stopped_by == STOPPED_BY_MAX_ITERATIONS:
        return STOP_MAX_ITERATIONS
    if planner.stopped_by == STOPPED_BY_SIGNAL and not cancelled:
        return STOP_TIMEOUT
    return STOP_CANCELLED


def _build_planner(
    task: MqttTrajectoryGenerationTask,
    initial_scene: ConcreteScene,
    other_trajectories: Trajectories,
    colregs_constants: COLREGSConstraints,
    observer: Callable[[Trajectories, MonitoredTrajectory, int], Optional[bool]],
    termination_signal: Callable[[], bool],
    preview_due: Optional[Callable[[], bool]] = None,
) -> MonitorGuidedPlanner:
    params = task.params
    return MonitorGuidedPlanner(
        start_scene=initial_scene,
        other_trajectories=other_trajectories,
        colregs_constants=colregs_constants,
        observer=observer,
        termination_signal=termination_signal,
        max_iterations=params.max_iterations,
        anim_update_interval=params.preview_interval,
        direction_threshold=params.direction_threshold,
        best_random_nodes_k=params.best_random_nodes_k,
        verbose=False,
        preview_due=preview_due,
    )


def _current_monitored_trajectory(planner: MonitorGuidedPlanner, include_monitor_results: bool) -> Optional[MonitoredTrajectory]:
    if not include_monitor_results:
        return None
    try:
        return planner.current_best_monitored_trajectory()
    except Exception:
        return None


def _result(
    channel: TaskChannel,
    trajectory_data: Optional[Dict[str, Any]],
    valid: bool,
    complete: bool,
    error_message: Optional[str],
    reason: Optional[str] = STOP_FINISHED,
) -> None:
    """The task's result on its stream: the trajectories, whether a plan was found (valid), whether it is a whole one (complete),
    why not, and why the search ended (stop-reason: STOP_FINISHED, STOP_TIMEOUT, STOP_MAX_ITERATIONS, STOP_CANCELLED or STOP_ERROR)."""
    channel.emit(
        TRAJECTORY_RESULT_STREAM,
        {"trajectory-data": trajectory_data, "valid": bool(valid), "complete": bool(complete), "error-message": error_message, "stop-reason": reason},
        final=True,
    )


def _emit_result(
    channel: TaskChannel,
    task: MqttTrajectoryGenerationTask,
    planner: MonitorGuidedPlanner,
    factory: TrajectoryDataFactory,
) -> None:
    include_monitor_results = task.params.monitor_results_enabled
    try:
        trajectories, iter_number = planner.plan_trajectory()
        valid = trajectories is not None and len(trajectories) > 1
        # The planner returns its path also when the repair could not clear every COLREGS
        # failure, and when a deadline, a cancel or the iteration limit cut it short. Such a path
        # is the best one found, like a partial one: valid, not complete.
        complete = valid and planner.first_failed_step is None and planner.plan_finished
        payload = _trajectory_payload(factory(trajectories, iter_number), _current_monitored_trajectory(planner, include_monitor_results))
        _result(channel, payload, valid, complete, None, stop_reason(planner, channel.cancelled))
        return
    except Exception as exc:
        error = str(exc)

    # Per spec: return the best partial path when the search ends without a complete one. It
    # stays valid for the workbench, and complete false tells the two apart.
    try:
        partial = planner.current_best_trajectories()
    except Exception:
        partial = None
    if partial is not None and len(partial) > 1:
        payload = _trajectory_payload(factory(partial, planner.iteration_count), _current_monitored_trajectory(planner, include_monitor_results))
        _result(channel, payload, True, False, None, STOP_ERROR)
    else:
        _result(channel, None, False, False, f"No trajectory could be planned: {error}", STOP_ERROR)


def run_trajectory_generation_worker(task: MqttTrajectoryGenerationTask, channel: TaskChannel) -> None:
    """One task of the trajectory generation pool, in a process of its own: one plan for the task's scene.

    Previews go out on the preview stream while it searches, the result on the result stream. A search
    that plans nothing still has a result (valid false, with the reason); a cancelled one returns its best partial plan.
    """
    seed = task.seed
    random.seed(seed)
    np.random.seed(seed)

    params = task.params
    time_step = int(params.time_step) if params.time_step else DEFAULT_TIME_STEP
    deadline: Optional[float] = None
    if params.timeout and params.timeout > 0:
        deadline = time.monotonic() + float(params.timeout)

    try:
        initial_scene = _parse_initial_scene(task.scenario_content)
        colregs_constants = COLREGSConstraints.from_file_content(task.colregs_constraints_content)
    except Exception as exc:
        _result(channel, None, False, False, f"Failed to load scenario: {exc}", STOP_ERROR)
        return

    if params.generator_id == TrajectoryGeneratorId.STRAIGHT:
        trajectory_data = straight_trajectory_data(initial_scene, time_step, params.timespan, _scenario_name(task.scenario_content), seed)
        _result(channel, trajectory_data.to_dict(), True, True, None)
        return

    # The search plans one vessel against the others going straight on; that is part of the search. The hour bounds
    # only a plan in which no vessel has had to give way: one that has goes on until every give-way vessel is back on its track.
    other_trajectories = TrajectoryBuilder.default_trajectory_from_scene(initial_scene, time_step, ONE_HOUR_IN_SEC)
    factory = _make_trajectory_data_factory(task.scenario_content, datetime.now(), seed)
    pacer = PreviewPacer()

    def _termination_signal() -> bool:
        return channel.cancelled or (deadline is not None and time.monotonic() >= deadline)

    include_monitor_results = params.monitor_results_enabled

    def _observer(trajectories: Trajectories, monitored: MonitoredTrajectory, iteration: int) -> bool:
        """Publish a preview the pacer let the planner build. False for one that is not due, so the planner can offer it again."""
        if not pacer.due():
            return False
        channel.emit(TRAJECTORY_PREVIEW_STREAM, _trajectory_payload(factory(trajectories, iteration), monitored if include_monitor_results else None))
        pacer.sent()
        return True

    planner = _build_planner(task, initial_scene, other_trajectories, colregs_constants, _observer, _termination_signal, preview_due=pacer.due)
    _emit_result(channel, task, planner, factory)
