"""The path of a waypoint mission as a hull can turn along it.

A generated reference turns at its vessel type's max turn rate from one sample to the next. A hull
takes time to build up a turn and to end it: a 300 m ship with a rudder needs about a minute and a
half for 30 degrees that its reference turns in 20 s. Steered along the reference itself it comes
out of the turn far outside of it and has to turn too far to get back.

So the corners are smoothed until the hull can follow: every point of the path is the average of
the reference's points around it, with the triangular weight whose turns have the shape of the
fastest turn under a limited yaw acceleration (turn rate up, turn rate down). The average is over
the path's length, so it leaves straight legs exactly where they are, whatever the speed does on
them, and cuts a corner symmetrically: the turn starts before the reference's and ends after it,
and the path comes out of it on the reference's next leg. The width is one for the whole path, the
smallest at which every turn stays within the hull's turn rate and yaw acceleration at the
reference's speed.

Nothing is averaged across the length `start`, where the scenario begins behind its run-up: the
path goes through that point on the reference's own course, however soon the first turn comes.
What lies before it is the run-up, which is straight.

Positions along the path are lengths of the reference, not of the smoothed path (the two differ in
turns), so the reference's timing applies to them. Beyond its ends the reference goes straight on.
"""

import math
from typing import Callable, Sequence, Tuple

import numpy as np

from concrete_level.models.actor_state import ActorState

MIN_LENGTH_M = 1e-6  # a reference shorter than this stays where it is
MIN_TOP_SPEED = 1e-3  # m/s, for a reference whose states have no speed
MAX_SAMPLES = 100_000
WIDTH_GROWTH = 1.1  # step of the search for the smoothing width
MAX_HALF_WIDTH_S = 300.0  # and its end, in travel at the reference's highest speed


class TurnablePath:
    """Course, curvature and position by the length along the reference."""

    def __init__(
        self,
        states: Sequence[ActorState],
        sample_s: float,
        max_turn_rate: float,
        yaw_acceleration: Callable[[float], float],
        start: float = 0.0,
    ):
        """states: the reference. sample_s: the path's samples are this travel time apart at the reference's highest speed.

        max_turn_rate (rad/s) and yaw_acceleration (rad/s^2 at a speed) are what the hull can do.
        start: no point is averaged over a stretch that reaches across this length.
        """
        x = np.array([float(state.x) for state in states])
        y = np.array([float(state.y) for state in states])
        speeds = np.array([abs(float(state.speed)) for state in states])
        arcs = np.concatenate([[0.0], np.cumsum(np.hypot(np.diff(x), np.diff(y)))])  # reference length at every state
        length = float(arcs[-1])
        self.half_width = 0.0  # m, of the averaging
        if length < MIN_LENGTH_M:
            heading = float(states[0].heading)
            self.spacing = 1.0
            self._lengths = np.array([0.0, 1.0])
            self._points = np.array([[x[0], y[0]], [x[0] + math.cos(heading), y[0] + math.sin(heading)]])
            self._course = np.array([heading, heading])
            self._curvature = np.zeros(2)
            return
        top_speed = max(float(speeds.max()), MIN_TOP_SPEED)
        count = int(math.ceil(length / max(min(top_speed * sample_s, length / 2.0), length / MAX_SAMPLES)))
        self.spacing = length / count
        most = max(int(MAX_HALF_WIDTH_S * top_speed / self.spacing), 1)  # samples of the widest averaging, which the path reaches beyond the reference at both ends
        keep = np.concatenate([[True], np.diff(arcs) > 0.0])  # a vessel at rest repeats its point
        inside = np.arange(count + 1) * self.spacing
        reference = np.stack([np.interp(inside, arcs[keep], x[keep]), np.interp(inside, arcs[keep], y[keep])], axis=1)
        self._lengths = np.arange(-most, count + most + 1) * self.spacing
        points = _extended(reference, np.arange(-most, count + most + 1))
        start = min(max(start, 0.0), length)
        speed = np.interp(np.maximum(self._lengths, start), arcs[keep], speeds[keep])
        acceleration = np.array([yaw_acceleration(value) for value in speed])

        half = 0
        while half < most and not self._turns_within(_smoothed(points, half), speed, max_turn_rate, acceleration):
            half = min(max(half + 1, int(half * WIDTH_GROWTH)), most)
        self.half_width = half * self.spacing
        self._points = _smoothed(points, half)
        _keep_clear_of(self._points, points, half, most + int(round(start / self.spacing)))
        self._course = self._courses(self._points)
        self._curvature = np.gradient(self._course, self.spacing)

    def _courses(self, points: np.ndarray) -> np.ndarray:
        step = np.gradient(points, self.spacing, axis=0)
        return np.unwrap(np.arctan2(step[:, 1], step[:, 0]))

    def _turns_within(self, points: np.ndarray, speed: np.ndarray, max_turn_rate: float, acceleration: np.ndarray) -> bool:
        turn_rate = np.gradient(self._courses(points), self.spacing) * speed
        yaw_acceleration = np.gradient(turn_rate, self.spacing) * speed
        return bool(np.all(np.abs(turn_rate) <= max_turn_rate) and np.all(np.abs(yaw_acceleration) <= acceleration))

    def project(self, x: float, y: float, sample: int = 0) -> Tuple[int, float, float]:
        """(sample, cross-track error, length) of the first stretch from `sample` on that the point has not passed; positive errors are to port of the path."""
        last = len(self._points) - 2
        while True:
            ahead = self._points[sample + 1] - self._points[sample]
            offset = np.array([x, y]) - self._points[sample]
            fraction = float(offset @ ahead) / max(float(ahead @ ahead), 1e-300)
            if fraction < 1.0 or sample >= last:
                break
            sample += 1
        stretch = math.hypot(ahead[0], ahead[1])
        cross_track = float(ahead[0] * offset[1] - ahead[1] * offset[0]) / stretch if stretch > 0.0 else 0.0
        if sample > 0:
            fraction = max(fraction, 0.0)  # outside a corner the point is beside the corner itself
        return sample, cross_track, float(self._lengths[0]) + (sample + fraction) * self.spacing

    def course(self, length: float) -> float:
        return float(np.interp(length, self._lengths, self._course))

    def curvature(self, length: float) -> float:
        """Course change per m of reference (rad/m, positive to port)."""
        return float(np.interp(length, self._lengths, self._curvature, left=0.0, right=0.0))


def _extended(points: np.ndarray, indices: np.ndarray) -> np.ndarray:
    """The points at these indices, straight on beyond both ends."""
    last = len(points) - 1
    inside = points[np.clip(indices, 0, last)]
    before = np.minimum(indices, 0)[:, None] * (points[1] - points[0])
    after = np.maximum(indices - last, 0)[:, None] * (points[last] - points[last - 1])
    return inside + before + after


def _smoothed(points: np.ndarray, half: int) -> np.ndarray:
    """Every point averaged with the triangular weight of `half` samples to either side; the ends go straight on.

    The triangle is the average over `half` samples of the average over `half` samples, taken from
    cumulative sums so that the width does not matter for the time it takes.
    """
    if half < 2:
        return points.copy()
    origin = points[0]
    padded = _extended(points, np.arange(-half, len(points) + half)) - origin
    # Two averages over `half` samples reach half - 1 samples to either side of their middle.
    return _moving_average(_moving_average(padded, half), half)[1 : 1 + len(points)] + origin


def _moving_average(values: np.ndarray, count: int) -> np.ndarray:
    """Average over every `count` consecutive values."""
    sums = np.concatenate([np.zeros((1, values.shape[1])), np.cumsum(values, axis=0)])
    return (sums[count:] - sums[:-count]) / count


def _keep_clear_of(smoothed: np.ndarray, points: np.ndarray, half: int, origin: int) -> None:
    """Narrow the averaging of the samples near the origin so that none of it reaches across."""
    for index in range(max(origin - half + 1, 0), min(origin + half, len(points))):
        width = abs(index - origin)
        offsets = np.arange(index - width, index + width + 1)
        weights = width + 1.0 - np.abs(offsets - index)
        smoothed[index] = weights @ _extended(points, offsets) / weights.sum()
