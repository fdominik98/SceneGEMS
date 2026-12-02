"""Line-of-sight waypoint follower of the custom controller: how it serves the replay ASV system.

The replay software hands the custom controller its trajectory as a waypoint mission: every
reference state is a waypoint, with the time the reference passes it. The follower steers by the
path's geometry and keeps the speed by its timing, once per control step (guide): a setpoint held
over a scenario step of 10 s reached the hull as one jump per step, 5 s late on average.

- path: the reference's corners smoothed until the hull can turn along them (turnable_path.py),
  with the yaw acceleration the autopilot plans with and most of its turn rate. Nothing is smoothed
  across scenario time 0, so a vessel passes its initial scene on its initial heading.
- heading: the path's course, plus the heading error at which the autopilot demands the path's
  turn rate (AutopilotGains.heading_lead), plus the line-of-sight correction
  -atan((e + i) / lookahead) of the cross-track error and its integral against drift
  (asv_system/replay/line_of_sight.py). The lookahead is LOOKAHEAD_LAGS times the time the
  autopilot's heading takes to follow, in travel at the reference's speed: the correction is then
  slower than the heading it commands, which keeps the loop damped. A lookahead of 5 s, as it was
  when hulls with two thrusters were the only ones, is faster than a ship's rudder can turn it (its
  heading takes 42 s): every hull with a rudder swung across a straight path by 2 to 7 degrees with
  a period of 85 to 190 s, and turned 42 degrees for 30.
  The projection onto the path only moves forward, so a vessel that lags behind a turn still turns
  where the path turns instead of cutting across to where the reference is in time.
- speed: the reference speed in the middle of the step, plus the distance along the path to
  where the reference is at the step's time, closed in catch_up_s but no faster than the vessel
  can brake (line_of_sight.catch_up_speed), within 0 and the vessel's max speed. It is closed
  slowly: the few metres a turn costs, closed in 10 s, were speed changes of up to 3 m/s.
"""

import math
from typing import Optional, Sequence

import numpy as np

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteVessel
from scenegems_tool.vessel_stack.asv_system.replay.line_of_sight import LineOfSight, catch_up_speed
from scenegems_tool.vessel_stack.contracts.clock import StepRequest
from scenegems_tool.vessel_stack.contracts.ports import HeadingSpeedCommand, VesselStateObservation
from scenegems_tool.vessel_stack.control_layers.custom.turnable_path import TurnablePath
from scenegems_tool.vessel_stack.control_layers.custom.twin_thrust_autopilot import AutopilotGains

LOOKAHEAD_LAGS = 2.0  # the lookahead is this many heading lags of travel: a line of sight on a first-order heading is then damped with 0.71
MIN_LOOKAHEAD_S = 5.0  # and at least this much, for a hull that turns at once
TURN_RATE_SHARE = 0.9  # of the vessel's max turn rate, which the path's turns may take; the rest corrects
SAMPLE_SHARE = 0.02  # the path's samples are this share of the heading lag apart, within the two limits
MIN_SAMPLE_S, MAX_SAMPLE_S = 0.1, 1.0
CATCH_UP_S = 60.0
# The integral's share of the damping: critically damped with the lookahead's own time constant
# (damping sqrt(factor) / 2, line_of_sight.py). The Gazebo odometry has no heading bias to correct,
# only drift in wind or current.
INTEGRAL_FACTOR = 4.0
MAX_DRIFT_CORRECTION = math.radians(5.0)
STRAIGHT_CURVATURE_SHARE = 1e-3  # a path that turns the vessel at less than this share of its max turn rate counts as straight


class LosWaypointFollower:
    def __init__(
        self,
        vessel: ConcreteVessel,
        reference_states: Sequence[ActorState],
        reference_time_step: float,
        gains: AutopilotGains,
        *,
        run_up_s: float = 0.0,
        catch_up_s: float = CATCH_UP_S,
        integral_factor: Optional[float] = INTEGRAL_FACTOR,
    ):
        """gains: those of the autopilot the follower commands. run_up_s: scenario time 0 on the reference's clock (vessel_stack/run_up.py)."""
        if len(reference_states) < 2:
            raise ValueError(f"Vessel {vessel.id} needs at least two reference states for a waypoint mission")
        if reference_time_step <= 0:
            raise ValueError(f"reference_time_step must be positive, got {reference_time_step}")
        self.vessel = vessel
        self.gains = gains
        self.participant_id = f"replay/{vessel.id}"
        self.catch_up_s = catch_up_s
        self.line_of_sight = LineOfSight(vessel, max(MIN_LOOKAHEAD_S, LOOKAHEAD_LAGS * gains.heading_lag_s), integral_factor, max_bias=MAX_DRIFT_CORRECTION)
        self._reference = tuple(reference_states)
        self._time_step = float(reference_time_step)
        self._arc = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff([float(state.x) for state in reference_states]), np.diff([float(state.y) for state in reference_states])))])
        self.path = TurnablePath(
            reference_states,
            min(max(SAMPLE_SHARE * gains.heading_lag_s, MIN_SAMPLE_S), MAX_SAMPLE_S),
            TURN_RATE_SHARE * gains.max_turn_rate,
            gains.planned_yaw_acceleration,
            start=self.reference_arc(run_up_s),
        )
        self._sample = 0
        self._last_time: Optional[float] = None

    def start(self, seed: int) -> None:
        del seed  # no randomness
        self._sample = 0
        self._last_time = None
        self.line_of_sight.reset()

    @property
    def cross_track_integral(self) -> float:
        return self.line_of_sight.integral

    def path_position(self, x: float, y: float):
        """Move the projection on past every stretch of the path the point has passed; return (cross-track error, length along the reference)."""
        self._sample, cross_track, length = self.path.project(x, y, self._sample)
        return cross_track, length

    def reference_arc(self, time: float) -> float:
        """Path length the reference has covered at a simulated time, held at both ends."""
        return float(np.interp(time / self._time_step, np.arange(len(self._arc)), self._arc))

    def reference_speed(self, time: float) -> float:
        """Reference speed at a simulated time, interpolated and held at both ends."""
        position = time / self._time_step
        last = len(self._reference) - 1
        if position <= 0:
            return float(self._reference[0].speed)
        if position >= last:
            return float(self._reference[last].speed)
        index = int(math.floor(position))
        before, after = self._reference[index].speed, self._reference[index + 1].speed
        return float(before + (after - before) * (position - index))

    def on_step(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        own = observation.own_state
        elapsed = 0.0 if self._last_time is None else request.time - self._last_time
        self._last_time = request.time
        cross_track, length = self.path_position(float(own.x), float(own.y))
        speed = self.reference_speed(request.time)
        turn_rate = self.path.curvature(length) * speed
        straight = abs(turn_rate) <= STRAIGHT_CURVATURE_SHARE * self.gains.max_turn_rate
        lead = self.gains.heading_lead(turn_rate, self.gains.yaw_authority(speed))
        heading = self.path.course(length) + lead + self.line_of_sight.correction(cross_track, speed, elapsed, straight)
        behind = self.reference_arc(request.time) - length
        planned = self.reference_speed(0.5 * (request.time + request.target_time)) + catch_up_speed(behind, self.catch_up_s, self.vessel.max_acceleration)
        return HeadingSpeedCommand(heading=math.atan2(math.sin(heading), math.cos(heading)), speed=float(np.clip(planned, 0.0, self.vessel.max_speed)))

    def guide(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        """The setpoint of one control step (contracts/clock.py, ControlStepGuide)."""
        return self.on_step(request, observation)
