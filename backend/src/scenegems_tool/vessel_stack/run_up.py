"""The run-up before scenario time 0: every vessel speeds up from rest behind its initial state and reaches it at speed.

The simulated vessels of Gazebo and ArduPilot SITL start at rest. Started at the initial scene,
they would speed up while their encounter is already in force: the COLREGS monitor judges the
speed-up as a manoeuvre (Rule 17(a)(i) for a stand-on vessel, Rule 8(b) for both), and two
vessels at rest are on no collision course, so the encounter starts late. And a vessel whose
reference speed is its max speed never makes up the distance its speed-up lost.

So the run starts earlier. Every moving vessel starts at rest on its initial heading, behind its
initial position by the distance its speed-up takes. It speeds up at RUN_UP_ACCELERATION_SHARE of
what it can do at each speed (AccelerationLimit: the generated hull's thrust less its drag on
Gazebo, the vessel type's max acceleration on SITL), holds its initial speed for RUN_UP_HOLD_S, and
reaches its initial state together with every other vessel. A vessel with a shorter run-up waits
at rest at its start; vessels at rest and static obstacles stay where the scene has them.
Scenario time 0 is the instant they arrive: the run's states, its frames and the COLREGS monitor
start there, and nothing of the run-up is judged.

During the run-up every vessel follows its run-up as a replay. A vessel steered by its ASV system
(USV Navigation, MOOS-IvP) is handed to that system at scenario time 0 (RunUpHandover), which then
sees the scenario as it would without a run-up: the generated trajectories, and time 0 at the
initial scene.
"""

import dataclasses
import math
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

import numpy as np

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteVessel
from concrete_level.models.concrete_scene import ConcreteScene
from concrete_level.models.trajectories import Trajectories
from concrete_level.trajectory_generation.scene_builder import SceneBuilder
from scenegems_tool.vessel_stack.contracts.clock import LockstepParticipant, StepRequest
from scenegems_tool.vessel_stack.contracts.ports import HeadingSpeedCommand, VesselStateObservation
from utils.math_utils import heading_diff

RUN_UP_ACCELERATION_SHARE = 0.8  # of what a vessel can do at each speed, so its controller keeps up with the run-up
RUN_UP_HOLD_S = 30.0  # at the initial speed and heading before scenario time 0, so speed and heading settle
PROFILE_STEP_S = 0.1  # integration step of a speed-up profile
STANDING_SPEED = 1e-8  # a vessel this slow at the initial scene is at rest and has no run-up
MIN_ACCELERATION = 1e-6  # m/s^2: a vessel that can speed up no faster than this cannot reach its initial speed
TIME_TOLERANCE_S = 1e-9  # the run-up's times are sums of profile steps: this close to a phase's start is that start

AccelerationLimit = Callable[[float], float]  # the acceleration a vessel can reach at a speed (m/s^2)


def type_acceleration(vessel: ConcreteVessel) -> AccelerationLimit:
    """The vessel type's max acceleration at every speed: what ArduPilot is told (ATC_ACCEL_MAX)."""
    acceleration = float(vessel.max_acceleration)
    return lambda speed: acceleration


def hull_acceleration(vessel: ConcreteVessel, dynamics: Any) -> AccelerationLimit:
    """The generated hull's acceleration at a speed on a straight course: full thrust less the hull's drag over its surge mass, capped at the type's max acceleration.

    dynamics is the hull's VesselDynamics (gz_lockstep_runner.hull_dynamics). The hull is sized to
    settle at more than its max speed at full thrust, but the margin shrinks with the speed: the
    generated cruise ship has 0.093 m/s^2 at rest and 0.026 m/s^2 at its max speed, against its
    type's 0.06.
    """
    from scenegems_tool.vessel_stack.control_layers.custom.hull_surge_yaw_model import damping
    from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_model_generator import thruster_names

    thrust = len(thruster_names(dynamics.steering_type)) * float(dynamics.max_thrust)
    surge_mass = float(dynamics.total_mass) + abs(float(dynamics.xDotU))
    cap = float(vessel.max_acceleration)
    return lambda speed: min(cap, (thrust - damping(dynamics.xU, dynamics.xUabsU, speed)) / surge_mass)


@dataclass(frozen=True)
class SpeedUp:
    """One vessel's run-up from rest to its initial speed: the speed-up, then the hold."""

    speed: float  # the initial speed (m/s)
    times: Tuple[float, ...]  # s from the start of the speed-up, at every profile step
    distances: Tuple[float, ...]  # m covered by then
    hold_s: float

    @property
    def speed_up_s(self) -> float:
        return self.times[-1]

    @property
    def duration_s(self) -> float:
        return self.speed_up_s + self.hold_s

    @property
    def distance(self) -> float:
        return self.distances[-1] + self.speed * self.hold_s

    def at(self, elapsed: float) -> Tuple[float, float]:
        """(distance covered, speed) elapsed seconds after the speed-up began; at rest before it."""
        if elapsed <= TIME_TOLERANCE_S:
            return 0.0, 0.0
        if elapsed >= self.speed_up_s - TIME_TOLERANCE_S:
            return self.distances[-1] + self.speed * (elapsed - self.speed_up_s), self.speed
        distance = float(np.interp(elapsed, self.times, self.distances))
        index = int(np.searchsorted(self.times, elapsed))
        # The speed between two profile steps, from the distance they cover: the profile's own speeds would make the positions inconsistent with them.
        speed = (self.distances[index] - self.distances[index - 1]) / (self.times[index] - self.times[index - 1])
        return distance, float(speed)


def speed_up(vessel: ConcreteVessel, speed: float, acceleration: AccelerationLimit, share: float = RUN_UP_ACCELERATION_SHARE, hold_s: float = RUN_UP_HOLD_S) -> SpeedUp:
    """The vessel's speed-up from rest to speed at share of acceleration at each speed, then the hold."""
    times, distances = [0.0], [0.0]
    current = 0.0
    while current < speed:
        rate = share * acceleration(current)
        if rate < MIN_ACCELERATION:
            raise ValueError(f"vessel {vessel.id} cannot speed up to its initial speed {speed:.3f} m/s: it reaches {current:.3f} m/s at most")
        step = PROFILE_STEP_S
        following = current + rate * step
        if following >= speed:
            step = (speed - current) / rate
            following = speed
        distances.append(distances[-1] + 0.5 * (current + following) * step)
        times.append(times[-1] + step)
        current = following
    return SpeedUp(float(speed), tuple(times), tuple(distances), float(hold_s))


def _quantum_s(dt: float, time_step: float) -> float:
    """The shortest time that is a whole number of both steps (both are whole milliseconds)."""
    dt_ms, time_step_ms = int(round(dt * 1000)), int(round(time_step * 1000))
    if dt_ms <= 0 or time_step_ms <= 0:
        raise ValueError(f"dt {dt} and the trajectories' time step {time_step} must be positive")
    return math.lcm(dt_ms, time_step_ms) / 1000.0


@dataclass(frozen=True)
class RunUp:
    """The run-up of one run."""

    trajectories: Trajectories  # the run-up's scenes, then the scenario's: time 0 is the run-up's start
    steps: int  # run steps of dt before scenario time 0
    dt: float
    speed_ups: Mapping[int, SpeedUp]  # by vessel id, the vessels with a run-up

    @property
    def duration_s(self) -> float:
        return self.steps * self.dt

    def record(self, initial_scene: ConcreteScene, arrived: Mapping[int, ActorState]) -> Dict[str, Any]:
        """The run record's block: how long the run-up was, and how far each vessel was off its initial state at scenario time 0."""
        arrival = {}
        for vessel in initial_scene.vessels:
            state = arrived.get(vessel.id)
            if state is None:
                continue
            target = initial_scene[vessel]
            arrival[str(vessel.id)] = {
                "position_error_m": float(math.hypot(state.x - target.x, state.y - target.y)),
                "speed_error": float(state.speed - target.speed),
                "heading_error_deg": float(math.degrees(heading_diff(state.heading, target.heading))),
            }
        return {"duration_s": self.duration_s, "steps": self.steps, "arrival": arrival}


def with_run_up(trajectories: Trajectories, dt: float, acceleration_of: Callable[[ConcreteVessel], AccelerationLimit]) -> RunUp:
    """The trajectories with a run-up in front of them, for a run of step dt.

    The run-up lasts as long as the longest vessel's speed-up and hold, rounded up to a whole number
    of both dt and the trajectories' time step, so scenario time 0 is a step of the run and a scene
    of the trajectories. The run-up's scenes are sampled at the trajectories' time step.
    """
    initial_scene = trajectories.initial_scene
    speed_ups: Dict[int, SpeedUp] = {}
    for vessel in initial_scene.vessels:
        speed = float(initial_scene[vessel].speed)
        if speed > STANDING_SPEED:
            speed_ups[vessel.id] = speed_up(vessel, speed, acceleration_of(vessel))
    if not speed_ups:
        return RunUp(trajectories, 0, float(dt), {})
    quantum = _quantum_s(dt, trajectories.time_step)
    longest = max(run.duration_s for run in speed_ups.values())
    duration = math.ceil(longest / quantum - 1e-9) * quantum
    scenes = int(round(duration / trajectories.time_step))
    run_up_scenes: List[ConcreteScene] = []
    for index in range(scenes):
        time = index * trajectories.time_step
        states = {}
        for actor in initial_scene.actors:
            state = initial_scene[actor]
            run = speed_ups.get(actor.id) if isinstance(actor, ConcreteVessel) else None
            if run is None:
                states[actor] = state
                continue
            covered, speed = run.at(time - (duration - run.duration_s))
            behind = run.distance - covered
            states[actor] = ActorState(state.x - behind * math.cos(state.heading), state.y - behind * math.sin(state.heading), speed, state.heading)
        builder = SceneBuilder()
        builder.set_states_as_dict(states)
        run_up_scenes.append(builder.build())
    extended = dataclasses.replace(trajectories, scene_list=run_up_scenes + list(trajectories.scene_list))
    return RunUp(extended, int(round(duration / dt)), float(dt), speed_ups)


def run_up_steps_of(run_up: Optional[RunUp], dt: float) -> int:
    """How many steps of dt the run-up takes, 0 without one; ValueError for a run-up made for another step."""
    if run_up is None:
        return 0
    if abs(run_up.dt - dt) > 1e-9:
        raise ValueError(f"the run-up was made for a step of {run_up.dt} s, the run steps {dt} s")
    return run_up.steps


def reference_trajectories(trajectories: Trajectories, run_up: Optional[RunUp], asv_system: Any) -> Trajectories:
    """What a vessel's ASV system is given: a replay follows the run-up as the start of its reference, any other ASV system gets the scenario from its initial scene."""
    from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId

    return run_up.trajectories if run_up is not None and asv_system == AsvSystemId.REPLAY else trajectories


def run_up_duration_of(run_up: Optional[RunUp], asv_system: Any) -> float:
    """Scenario time 0 on the clock of the trajectories a vessel's ASV system is given (reference_trajectories)."""
    from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId

    return run_up.duration_s if run_up is not None and asv_system == AsvSystemId.REPLAY else 0.0


def handed_over(participant: LockstepParticipant, vessel: ConcreteVessel, asv_system: Any, run_up: Optional[RunUp], follower_class: Callable[..., LockstepParticipant]) -> LockstepParticipant:
    """The participant of a vessel behind its run-up: what follower_class (vessel, reference, time step) gives on the run-up until scenario time 0, then the participant.

    A replay needs none, since its reference starts with the run-up, and neither does a run without one.
    """
    from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId

    if run_up is None or run_up.steps == 0 or asv_system == AsvSystemId.REPLAY:
        return participant
    follower = follower_class(vessel, run_up.trajectories.state_list(vessel), run_up.trajectories.time_step)
    return RunUpHandover(follower, participant, run_up.steps, run_up.dt)


class RunUpHandover:
    """A vessel's ASV system behind a run-up: a replay of the run-up steers it until scenario time 0, then its ASV system does.

    The ASV system sees the run as it would without a run-up: its first step is index 0 at time 0,
    at the initial scene. It keeps the ASV system's participant id and report. The follower of the
    run-up may guide every control step of it (contracts/clock.py, ControlStepGuide); the ASV
    system's command holds for its whole step.
    """

    def __init__(self, follower: LockstepParticipant, asv_system: LockstepParticipant, run_up_steps: int, dt: float):
        self.participant_id = asv_system.participant_id
        self.follower = follower
        self.asv_system = asv_system
        self.run_up_steps = int(run_up_steps)
        self.dt = float(dt)

    def start(self, seed: int) -> None:
        self.follower.start(seed)
        self.asv_system.start(seed)

    def on_step(self, request: StepRequest, observation: VesselStateObservation) -> HeadingSpeedCommand:
        if request.index < self.run_up_steps:
            return self.follower.on_step(request, observation)
        index = request.index - self.run_up_steps
        shifted = StepRequest(index=index, time=index * self.dt, target_time=(index + 1) * self.dt)
        return self.asv_system.on_step(shifted, dataclasses.replace(observation, sim_time=shifted.time))

    def guide(self, request: StepRequest, observation: VesselStateObservation) -> Optional[HeadingSpeedCommand]:
        guide = getattr(self.follower, "guide", None) if request.index < self.run_up_steps else None
        return guide(request, observation) if guide is not None else None

    def report(self) -> Mapping[str, Any]:
        report = getattr(self.asv_system, "report", None)
        return report() if report is not None else {}
