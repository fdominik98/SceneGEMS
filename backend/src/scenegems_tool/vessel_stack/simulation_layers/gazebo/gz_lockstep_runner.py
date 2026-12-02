"""Lockstep runner of the custom control layer on Gazebo: ASV system, autopilot and physics on one clock.

Every vessel has an ASV participant (the line-of-sight waypoint follower for replay, USV
Navigation for usv_navigation, MOOS-IvP's helm for moos_ivp) and a TwinThrustAutopilot with gains
from its generated hull, whose steering type (skid, rudder or vectored thrust) decides what the
autopilot commands: two thrusts, or one thrust and a helm angle.
Both come from a hosting (vessel_stack/hosting.py): built in this process, or the vessel's ASV
system and controller containers, which this runner then carries the messages between.
The world is paused and advances only through the gz-transport actuator (gz_transport_actuator.py):

    for every scenario step of dt:
        the participants compute heading and speed commands from the states at the step's start
        for every control step of control_dt within it:
            a participant that guides control steps (the waypoint follower) sets its command from its hull's latest odometry
            each autopilot turns its command and its hull's latest odometry into thrusts and, with a helm, a helm angle
            the actuator applies them and steps the world control_dt / PHYSICS_STEP_S iterations

Nothing reads the wall clock except the timeouts and the reported pace, so a run is a function of
its inputs and Gazebo's physics. A thrust that reached gz sim only after the first iteration of
its control step is counted (late_commands); a run with none is repeatable by construction.

The world loads with the vessels at rest at the first scene of the trajectories it was generated
from, and they float without thrust for settle_s. Without a run-up that is scenario time 0. With
one (run_up.py, the simulation jobs always give one), the world was generated from the run-up's
trajectories, every vessel first sails its run-up for run_up.steps steps, and scenario time 0 is
when they reach the initial scene at speed: the run's states, odometry and the step observer start
there, with index 0.

An optional step observer sees each scenario step's states, keyed by vessel id, when recorded.
"""

import dataclasses
import hashlib
import struct
import time
from dataclasses import dataclass
from functools import partial
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

import numpy as np

from concrete_level.models.actor_state import ActorState
from concrete_level.models.concrete_actors import ConcreteVessel
from concrete_level.models.trajectories import Trajectories
from logical_level.mapping.vessel_type import SteeringType
from scenegems_tool.vessel_stack.asv_system.asv_system_runtime import ParticipantRequest, RunParameters
from scenegems_tool.vessel_stack.asv_system.moos_ivp.moos_ivp_parameters import MoosIvpParameters
from scenegems_tool.vessel_stack.asv_system.usv_navigation.usv_navigation_parameters import UsvNavigationParameters
from scenegems_tool.vessel_stack.contracts.clock import LockstepClock, LockstepParticipant, StepAck, StepRequest, derive_seed
from scenegems_tool.vessel_stack.contracts.ports import HeadingSpeedCommand, VesselStateObservation
from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId, ControlLayerId, SimulationLayerId
from scenegems_tool.vessel_stack.contracts.stack_services import vessel_stack_name
from scenegems_tool.vessel_stack.contracts.vessel_stack_config import AgentConnection, EnvironmentConfig, SimulationInstanceConfig, VesselConfig, VesselStackConfig
from scenegems_tool.vessel_stack.control_layers.custom.los_waypoint_follower import LosWaypointFollower
from scenegems_tool.vessel_stack.control_layers.custom.twin_thrust_autopilot import AutopilotGains, TwinThrustAutopilot
from scenegems_tool.vessel_stack.hosting import InProcessHosting, StackHosting
from scenegems_tool.vessel_stack.registry.catalog import default_resolver
from scenegems_tool.vessel_stack.registry.resolver import StackResolver, StackUnavailableError, vessel_steering_types
from scenegems_tool.vessel_stack.run_up import RunUp, handed_over, reference_trajectories, run_up_duration_of, run_up_steps_of
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_dynamics import VesselDynamics, derive_vessel_dynamics
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_model_catalog import vessel_dynamics_overrides
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.vessel_model_generator import sdf_value, thruster_names
from scenegems_tool.vessel_stack.simulation_layers.gazebo.generators.world_generator import PHYSICS_STEP_S
from scenegems_tool.vessel_stack.simulation_layers.gazebo.gz_lockstep_link import GzLockstepLink, HullOdometry
from scenegems_tool.vessel_stack.simulation_layers.gazebo.gz_transport_actuator import DEFAULT_PORT

CONTROL_DT_S = 0.1  # autopilot step; a multiple of the odometry period (generators/vessel_model_generator.ODOMETRY_RATE_HZ)
SETTLE_S = 2.0  # floating without thrust before scenario time 0, so the hull has found its draft
FLUID_DENSITY = 1025.0

StepObserver = Callable[[int, Mapping[int, ActorState]], None]  # (step index, the state of each vessel id)


@dataclass(frozen=True)
class GzRunResult:
    vessel_ids: Tuple[int, ...]
    dt: float
    control_dt: float
    run_seed: int
    participant_seeds: Tuple[Tuple[str, int], ...]
    states: Tuple[Tuple[ActorState, ...], ...]  # per scenario step from t = 0, one state per vessel in vessel_ids order
    odometry: Tuple[Tuple[HullOdometry, ...], ...]  # per control step from t = 0, every vessel's odometry
    late_commands: int  # thrusters whose command was not in effect from their control step's first iteration, the run-up's included
    epoch_sim_time_ns: int  # Gazebo time of scenario time 0
    wall_s: float  # from scenario time 0 to the last step
    run_record: Mapping[str, Any]
    run_up_steps: int = 0  # steps of the run-up before scenario time 0, not in states or odometry

    @property
    def steps(self) -> int:
        return len(self.states) - 1

    @property
    def achieved_speedup(self) -> Optional[float]:
        return self.steps * self.dt / self.wall_s if self.wall_s > 0 else None

    def state_digest(self) -> str:
        """SHA-256 over the exact float64 bits of every recorded odometry (every control step)."""
        digest = hashlib.sha256()
        for step in self.odometry:
            for odometry in step:
                digest.update(struct.pack("<13d", *dataclasses.astuple(odometry)))
        return digest.hexdigest()


def hull_dynamics(vessel: ConcreteVessel, environment: EnvironmentConfig, preset_id: Optional[str] = None) -> VesselDynamics:
    """The dynamics of the vessel's generated model, as the model's generator derives them.

    preset_id: the vessel model preset the model was generated with (VesselConfig.vessel_model_preset);
    None for the automatic model, from the vessel and the override files alone.
    """
    wind_speed = float(np.linalg.norm(environment.wind_vector))
    return derive_vessel_dynamics(vessel, wind_speed, vessel_dynamics_overrides(vessel, preset_id))


def thruster_constants(dynamics: VesselDynamics) -> Dict[str, Any]:
    """What the actuator is told of a model (an entry of GzLockstepLink.start).

    Its steering type, its thrusters in the order their thrusts are commanded, whether it has
    a helm, and the Thruster system's constants as the SDF gives them to gz sim (rounded), for the
    actuator's check of applied thrust.
    """
    return {
        "steering_type": dynamics.steering_type,
        "thrusters": list(thruster_names(dynamics.steering_type)),
        "helm": dynamics.steering_type != SteeringType.SKID.value,
        "thrust_coefficient": sdf_value(dynamics.thrust_coefficient),
        "propeller_diameter": sdf_value(dynamics.propeller_diameter),
        "fluid_density": FLUID_DENSITY,
        "max_thrust": sdf_value(dynamics.max_thrust),
    }


def run_gz_lockstep(
    link: GzLockstepLink,
    models: Mapping[int, str],
    participants: Mapping[int, LockstepParticipant],
    autopilots: Mapping[int, TwinThrustAutopilot],
    vessels: Mapping[int, ConcreteVessel],
    thrusters: Mapping[int, Mapping[str, Any]],
    dt: float,
    steps: int,
    run_seed: int,
    *,
    control_dt: float = CONTROL_DT_S,
    settle_s: float = SETTLE_S,
    on_step: Optional[StepObserver] = None,
    run_up_steps: int = 0,
) -> GzRunResult:
    """Start the actuator on the models, let them settle, then run run_up_steps steps of the run-up and `steps` scenario steps of dt. Everything is keyed by vessel id.

    thrusters: each vessel's thruster_constants. An autopilot's command must fit them: one thrust per thruster, a helm angle with a helm.
    The participants are stepped through the run-up as well; the result and on_step start at scenario time 0.
    """
    vessel_ids = tuple(sorted(models))
    sub_steps = int(round(dt / control_dt))
    iterations = int(round(control_dt / PHYSICS_STEP_S))
    if sub_steps < 1 or abs(sub_steps * control_dt - dt) > 1e-9 or abs(iterations * PHYSICS_STEP_S - control_dt) > 1e-9:
        raise ValueError(f"dt {dt} must be a whole number of control steps of {control_dt} s, and each a whole number of {PHYSICS_STEP_S} s physics steps")
    clock = LockstepClock(dt, (participants[vessel_id].participant_id for vessel_id in vessel_ids))
    seeds: Dict[str, int] = {}
    for vessel_id in vessel_ids:
        participant = participants[vessel_id]
        seeds[participant.participant_id] = derive_seed(run_seed, participant.participant_id)
        participant.start(seeds[participant.participant_id])
        autopilots[vessel_id].reset()

    step_ns = int(round(PHYSICS_STEP_S * 1e9))
    latest = link.start({models[vessel_id]: thrusters[vessel_id] for vessel_id in vessel_ids}, step_ns, int(round(settle_s / PHYSICS_STEP_S)))
    epoch = latest.sim_time_ns
    odometry_log: List[Tuple[HullOdometry, ...]] = []
    recorded: List[Tuple[ActorState, ...]] = []
    late = 0
    wall_start = time.monotonic()
    last = run_up_steps + steps
    for index in range(last + 1):
        states = {vessel_id: latest.odometry[models[vessel_id]].actor_state() for vessel_id in vessel_ids}
        if index == run_up_steps:
            epoch = latest.sim_time_ns
            wall_start = time.monotonic()
            odometry_log.append(tuple(latest.odometry[models[vessel_id]] for vessel_id in vessel_ids))
        if index >= run_up_steps:
            recorded.append(tuple(states[vessel_id] for vessel_id in vessel_ids))
            if on_step is not None:
                on_step(index - run_up_steps, dict(states))
        if index == last:
            break
        request = clock.request()
        commands = _step_commands(clock, participants, vessels, states)
        latest, step_late, step_odometry = _control_steps(link, latest, request, models, participants, vessels, autopilots, commands, sub_steps, iterations, control_dt)
        late += step_late  # the run-up's too: a late command there moves the scenario's start
        if index >= run_up_steps:
            odometry_log.extend(step_odometry)
    return GzRunResult(
        vessel_ids=vessel_ids,
        dt=dt,
        control_dt=control_dt,
        run_seed=run_seed,
        participant_seeds=tuple(sorted(seeds.items())),
        states=tuple(recorded),
        odometry=tuple(odometry_log),
        late_commands=late,
        epoch_sim_time_ns=epoch,
        wall_s=time.monotonic() - wall_start,
        run_record={},
        run_up_steps=run_up_steps,
    )


def _control_steps(
    link: GzLockstepLink,
    latest: Any,
    request: StepRequest,
    models: Mapping[int, str],
    participants: Mapping[int, LockstepParticipant],
    vessels: Mapping[int, ConcreteVessel],
    autopilots: Mapping[int, TwinThrustAutopilot],
    commands: Mapping[int, HeadingSpeedCommand],
    sub_steps: int,
    iterations: int,
    control_dt: float,
) -> Tuple[Any, int, List[Tuple[HullOdometry, ...]]]:
    """The control steps of one scenario step: each autopilot turns its command and its hull's latest odometry into an actuation, then the world steps.

    The command is that of the participant's guide where it has one, and otherwise the scenario step's.
    Returns the latest reading, how many thrusts were late, and every vessel's odometry after each control step.
    """
    vessel_ids = tuple(sorted(models))
    late = 0
    odometry: List[Tuple[HullOdometry, ...]] = []
    guides = {vessel_id: guide for vessel_id in vessel_ids if (guide := getattr(participants[vessel_id], "guide", None)) is not None}
    for sub_step in range(sub_steps):
        time_s = request.time + sub_step * control_dt
        control_step = StepRequest(index=request.index, time=time_s, target_time=time_s + control_dt)
        actuation = {}
        for vessel_id in vessel_ids:
            hull = latest.odometry[models[vessel_id]]
            command = commands[vessel_id]
            if vessel_id in guides:
                observation = VesselStateObservation(sim_time=time_s, vessel=vessels[vessel_id], own_state=hull.actor_state(), target_states={})
                command = guides[vessel_id](control_step, observation) or command
            actuation[models[vessel_id]] = autopilots[vessel_id].command(command.heading, command.speed, hull.observation(), control_dt)
        latest = link.step(iterations, actuation)
        late += len(latest.late)
        odometry.append(tuple(latest.odometry[models[vessel_id]] for vessel_id in vessel_ids))
    return latest, late, odometry


def _step_commands(clock: LockstepClock, participants: Mapping[int, LockstepParticipant], vessels: Mapping[int, ConcreteVessel], states: Mapping[int, ActorState]) -> Dict[int, HeadingSpeedCommand]:
    request = clock.request()
    commands = {}
    acks = []
    for vessel_id in sorted(states):
        participant = participants[vessel_id]
        observation = VesselStateObservation(
            sim_time=request.time,
            vessel=vessels[vessel_id],
            own_state=states[vessel_id],
            target_states={other: state for other, state in states.items() if other != vessel_id},
        )
        commands[vessel_id] = participant.on_step(request, observation)
        acks.append(StepAck(participant_id=participant.participant_id, index=request.index))
    clock.advance(acks)
    return commands


def gz_custom_instance(
    trajectories: Trajectories,
    asv_system: Optional[Mapping[int, AsvSystemId]] = None,
    *,
    environment: Optional[EnvironmentConfig] = None,
    speedup: int = 1,
) -> SimulationInstanceConfig:
    """A Gazebo instance where every vessel runs on the custom control layer; replay unless asv_system names another per vessel id.

    Agent names (and so model names) are vessel_<id>. Feed it to build_simulation_docker_stack_artifacts
    for the stack and to run_gz_custom for the run.
    """
    asv_system = dict(asv_system or {})
    return SimulationInstanceConfig(
        simulation_layer=SimulationLayerId.GAZEBO,
        environment=environment or EnvironmentConfig.calm(),
        speedup=speedup,
        vessels={
            str(vessel.id): VesselConfig(
                agent_id=str(vessel.id),
                stack=VesselStackConfig(asv_system.get(vessel.id, AsvSystemId.REPLAY), ControlLayerId.CUSTOM, SimulationLayerId.GAZEBO),
                connection=AgentConnection(agent_name=vessel_stack_name(vessel.id), topic=""),
            )
            for vessel in trajectories.initial_scene.vessels
        },
    )


def run_gz_custom(
    trajectories: Trajectories,
    simulation: SimulationInstanceConfig,
    *,
    host: str = "gazebo",
    port: int = DEFAULT_PORT,
    dt: Optional[float] = None,
    steps: Optional[int] = None,
    control_dt: float = CONTROL_DT_S,
    usv_navigation_parameters: Optional[Mapping[int, UsvNavigationParameters]] = None,
    moos_ivp_parameters: Optional[Mapping[int, MoosIvpParameters]] = None,
    machine: Optional[str] = None,
    resolver: Optional[StackResolver] = None,
    connect_timeout_s: float = 600.0,
    on_step: Optional[StepObserver] = None,
    hosting: Optional[StackHosting] = None,
    run_up: Optional[RunUp] = None,
) -> GzRunResult:
    """Run every simulated vessel on a running Gazebo stack with the custom controller, through the registry.

    The instance is validated as an unattended run (machine names the host for per-host limits).
    hosting decides where each vessel's ASV system and autopilot run: in this process by default,
    in the vessel's ASV system and controller containers with ContainerHosting. Replay hands the
    controller its trajectory as a waypoint mission, which the controller's line-of-sight follower
    steers every control step; USV Navigation and MOOS-IvP (parameters from the vessel's trajectory unless given) set
    the autopilot's heading and speed every step. host and port reach the gz-transport actuator in the Gazebo
    container. dt defaults to the trajectory time step and steps to its timespan. The run seed is
    environment.seed.

    run_up is the run-up the stack's world was generated from (run_up.with_run_up of these
    trajectories and dt). A replay vessel follows it as the start of its reference; a vessel on
    USV Navigation or MOOS-IvP follows it with a line-of-sight follower and is handed to its ASV
    system at scenario time 0, whose parameters come from these trajectories. The run record says
    how long it was and how far each vessel arrived from its initial state.
    """
    resolver = resolver or default_resolver()
    resolution = resolver.require_instance(simulation, attended=False, host=machine, steering_types=vessel_steering_types(trajectories.initial_scene.vessels))
    wrong = [f"vessel {agent_id} runs on {chain.stack.control_layer.value}" for agent_id, chain in resolution.chains.items() if chain.stack.control_layer != ControlLayerId.CUSTOM]
    if wrong:
        raise StackUnavailableError([f"run_gz_custom needs the custom control layer for every simulated vessel: {', '.join(wrong)}"])
    hosting = hosting or InProcessHosting()
    dt = float(trajectories.time_step) if dt is None else dt
    run_up_steps = run_up_steps_of(run_up, dt)
    scene = trajectories.initial_scene
    models: Dict[int, str] = {}
    participants: Dict[int, LockstepParticipant] = {}
    autopilots: Dict[int, TwinThrustAutopilot] = {}
    vessels: Dict[int, ConcreteVessel] = {}
    thrusters: Dict[int, Dict[str, Any]] = {}
    presets: Dict[str, str] = {}
    parameters = RunParameters({AsvSystemId.USV_NAVIGATION: usv_navigation_parameters, AsvSystemId.MOOS_IVP: moos_ivp_parameters})
    link = GzLockstepLink(host, port)
    try:
        for agent_id, vessel_config in simulation.simulated_vessels.items():
            vessel = scene.get_by_id(agent_id)
            if not isinstance(vessel, ConcreteVessel):
                raise ValueError(f"Vessel {vessel} is not a ConcreteVessel.")
            software = vessel_config.stack.asv_system
            agent_name = vessel_config.require_connection().agent_name
            request = ParticipantRequest(
                vessel=vessel,
                agent_name=agent_name,
                asv_system=software,
                adapter=resolution.chains[agent_id].asv_adapter,
                trajectories=reference_trajectories(trajectories, run_up, software),
                dt=dt,
                parameters=parameters.resolve(software, vessel, trajectories, dt),
                run_up_s=run_up_duration_of(run_up, software),
            )
            dynamics = hull_dynamics(vessel, simulation.environment, preset_id=vessel_config.vessel_model_preset)
            if vessel_config.vessel_model_preset is not None:
                presets[str(vessel.id)] = vessel_config.vessel_model_preset
            gains = AutopilotGains.from_dynamics(dynamics, vessel, control_dt)
            participant, autopilots[vessel.id] = hosting.custom_control(request, gains)
            participants[vessel.id] = handed_over(participant, vessel, software, run_up, partial(LosWaypointFollower, gains=gains, run_up_s=run_up.duration_s if run_up is not None else 0.0))
            thrusters[vessel.id] = thruster_constants(dynamics)
            models[vessel.id] = agent_name
            vessels[vessel.id] = vessel
        steps = steps if steps is not None else trajectories.steps_to_last_scene(dt)
        link.connect(connect_timeout_s)
        result = run_gz_lockstep(link, models, participants, autopilots, vessels, thrusters, dt, steps, simulation.environment.seed, control_dt=control_dt, on_step=on_step, run_up_steps=run_up_steps)
    finally:
        link.close()
        hosting.close()

    tier = resolution.repeatability_tier
    run_record = {
        "stack": sorted({str(vessel.stack) for vessel in simulation.simulated_vessels.values()}),
        "specs": list(dict.fromkeys(spec.id for chain in resolution.chains.values() for spec in chain.specs)),
        "dt": dt,
        "control_dt": control_dt,
        "physics_step_s": PHYSICS_STEP_S,
        "steps": result.steps,
        "speedup": simulation.speedup,
        "achieved_speedup": result.achieved_speedup,
        "epoch_sim_time_ns": result.epoch_sim_time_ns,
        "late_commands": result.late_commands,
        "run_seed": simulation.environment.seed,
        "participant_seeds": dict(result.participant_seeds),
        "repeatability_tier": tier.value if tier is not None else None,
        "environment": resolution.effective_environment(),
        "state_digest": result.state_digest(),
        "steering_types": {str(vessel_id): thrusters[vessel_id]["steering_type"] for vessel_id in sorted(thrusters)},
    }
    if presets:
        run_record["vessel_model_presets"] = presets  # by vessel id, where a vessel's model comes from a preset
    if run_up is not None:
        run_record["run_up"] = run_up.record(scene, dict(zip(result.vessel_ids, result.states[0])))
    run_record.update(parameters.record())  # usv_navigation and moos_ivp: each vessel's parameters, where a vessel runs one
    return dataclasses.replace(result, run_record=run_record)
