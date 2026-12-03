"""Validation of a campaign config against the class catalog, the artifact store and the vessel stack resolver.

A config is accepted only as a whole: the input must match the first step it runs (none for
an edge case generation, whose FECs come from the edge case generation; catalog
classes or functional scenarios given as content for scene generation, scene items for
trajectory generation, trajectory items for simulation), every scope entry must name
classes the catalog has (a pattern must match at least one), no class may be named by two
entries, every input reference must name an artifact the store has, and every run's stack
must be available on the resolver for an unattended run in its environment. Sections of
steps the campaign does not run are not checked (no runs are resolved without the
simulation step). Every problem is reported with its reason; nothing is dropped silently.

The result carries what creating the campaign needs: the config as JSON and its hash, and
the classes with their pinned content hashes and replicas: catalog classes in scope order, then
the functional scenarios given as content, then the items. A class's replicas (its root tasks) are
its entry's quota before config format 4 (an item's 1) and the first step's replicas from format 4
on (campaign_inputs.class_replicas). The edge case generation class is pinned by every scope of the
edge case generation. tasks_planned counts the tasks each step plans over the classes (tasks_of_fec: a
FEC's roots and, per task of a step, the next step's replicas, per run config for the simulation);
a FEC may plan at most MAX_TASKS_PER_FEC, a generated FEC as the step after the edge case generation plans
it. A run whose stack is exact (deterministic) warns about simulation replicas, which repeat the
same run there.
"""

from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from scenegems_tool.assurance.campaign.campaign_config import (
    ArdupilotStackConfig,
    AttendedStackConfig,
    CampaignConfig,
    CampaignConfigError,
    CampaignStep,
    CustomStackConfig,
    InputArtifactKind,
    InputRef,
    RunConfig,
    StackConfig,
)
from scenegems_tool.assurance.campaign.campaign_inputs import InputContentError, class_replicas, edge_case_generation_class_spec, generated_replicas, item_class_spec, scenario_class_spec
from scenegems_tool.assurance.campaign.class_catalog import ClassCatalog
from scenegems_tool.cluster.worker_node.jobs.simulation_runners.kinematic_runner import OWN_SHIP_ASV_SYSTEMS
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID, ClassSpec
from scenegems_tool.vessel_stack.asv_system.moos_ivp.moos_ivp_specs import MOOS_IVP_MAVLINK_LOCKSTEP
from scenegems_tool.vessel_stack.asv_system.replay.replay_specs import REPLAY_MAVLINK_LOCKSTEP
from scenegems_tool.vessel_stack.asv_system.usv_navigation.usv_navigation_specs import USV_NAVIGATION_MAVLINK_LOCKSTEP
from scenegems_tool.vessel_stack.contracts.roles import AsvSystemId, ControlLayerId, SimulationLayerId
from scenegems_tool.vessel_stack.contracts.vessel_stack_config import EnvironmentConfig, SimulationInstanceConfig, VesselConfig, VesselStackConfig, WaveConfig
from scenegems_tool.vessel_stack.registry.catalog import default_resolver
from scenegems_tool.vessel_stack.registry.resolver import StackResolver

OWN_SHIP, TARGET_SHIP = "own_ship", "target_ship"
MAX_TASKS_PER_FEC = 10_000  # the most tasks a FEC may plan over its steps
EXACT_TIER = "exact"  # a stack whose runs repeat exactly: the seed changes nothing on it

ArtifactExists = Callable[[str], bool]  # whether the artifact store has the artifact with this sha256
ReadArtifact = Callable[[str], bytes]  # the content of the artifact with this sha256

# The item kinds a campaign takes by its first step; one that starts with scene generation takes no items
ITEM_KINDS_OF_FIRST_STEP = {
    CampaignStep.TRAJECTORY_GENERATION: (InputArtifactKind.SCENE,),
    CampaignStep.SIMULATION: (InputArtifactKind.TRAJECTORY_DATA, InputArtifactKind.TRAJECTORIES),
}


class CampaignConfigRejected(CampaignConfigError):
    """The config is well formed, but the catalog or the resolver refuses it."""


@dataclass(frozen=True)
class RunStacks:
    """The stacks of one run as the resolver accepted them."""

    run_index: int
    vessels: Dict[str, VesselStackConfig]  # own_ship, and target_ship for the other vessels
    repeatability_tier: Optional[str]  # exact, bounded or none
    environment: Dict  # the environment the run applies (wind, waves), for the run record; the seed is per task
    warnings: Tuple[str, ...]


@dataclass(frozen=True)
class ValidatedCampaign:
    config: CampaignConfig
    config_json: Dict
    config_hash: str
    classes: Tuple[
        ClassSpec, ...
    ]  # catalog classes in scope order (each once), then scenario classes, then item classes; the edge case generation class alone for a campaign that generates edge cases
    runs: Tuple[RunStacks, ...]  # empty when the campaign does not simulate

    @property
    def tasks_planned(self) -> Dict[CampaignStep, int]:
        """The tasks each step plans over the classes once every task succeeds; an edge case campaign's generated FECs are not known yet, so its later steps plan none here."""
        planned: Dict[CampaignStep, int] = {}
        for spec in self.classes:
            for step, count in tasks_of_fec(self.config, spec.replicas, spec.class_id == EDGE_CASE_GENERATION_CLASS_ID).items():
                planned[step] = planned.get(step, 0) + count
        return planned


def tasks_of_fec(config: CampaignConfig, replicas: int, edge_case_generation: bool = False) -> Dict[CampaignStep, int]:
    """The tasks one FEC plans per step, in chain order: its roots (replicas; per scope for the edge case generation class, per run config for a first simulation) and, per task of a step, the next step's replicas (per run config for the simulation)."""
    runs = len(config.execution.runs) if config.runs_step(CampaignStep.SIMULATION) else 0
    if edge_case_generation:
        return {CampaignStep.EDGE_CASE_GENERATION: replicas * max(1, len(config.edge_case_generation_scopes))}
    steps = [step for step in config.steps if step != CampaignStep.EDGE_CASE_GENERATION]
    planned: Dict[CampaignStep, int] = {}
    count = 0
    for position, step in enumerate(steps):
        per_parent = replicas if position == 0 else config.replicas_of(step)
        count = per_parent * (runs if step == CampaignStep.SIMULATION else 1) * (1 if position == 0 else count)
        planned[step] = count
    return planned


def _check_task_limits(config: CampaignConfig, classes: Tuple[ClassSpec, ...]) -> List[str]:
    """No FEC plans more than MAX_TASKS_PER_FEC tasks; for an edge case campaign, each generated FEC as the step after the edge case generation plans it."""
    reasons = []
    sizes = {spec.class_id: (spec.replicas, False) for spec in classes if spec.class_id != EDGE_CASE_GENERATION_CLASS_ID}
    if config.first_step == CampaignStep.EDGE_CASE_GENERATION and len(config.steps) > 1:
        sizes["each generated FEC"] = (generated_replicas(config), False)
    for name, (replicas, edge_case_generation) in sizes.items():
        planned = tasks_of_fec(config, replicas, edge_case_generation)
        total = sum(planned.values())
        if total > MAX_TASKS_PER_FEC:
            shape = " + ".join(f"{count} {step.value.replace('_', ' ')}" for step, count in planned.items())
            reasons.append(f"{name} plans {total} tasks ({shape}), more than {MAX_TASKS_PER_FEC}: lower the replicas")
    return reasons


def _replica_warnings(config: CampaignConfig, runs: List[RunStacks]) -> List[RunStacks]:
    """A run on an exact stack gets a warning when the simulation has replicas: its replicas of a trajectory set repeat the same run."""
    replicas = config.replicas_of(CampaignStep.SIMULATION)
    if replicas <= 1:
        return runs
    warned = []
    for stacks in runs:
        if stacks.repeatability_tier == EXACT_TIER:
            warning = f"execution.replicas: the stack of run {stacks.run_index} is exact, so the seed changes nothing on it and its {replicas} replicas repeat the same run"
            stacks = RunStacks(stacks.run_index, stacks.vessels, stacks.repeatability_tier, stacks.environment, stacks.warnings + (warning,))
        warned.append(stacks)
    return warned


# The lockstep MAVLink adapter of each ASV system on ArduPilot, as the ardupilot runner's instance names them (mavlink_lockstep_runner.mavlink_instance)
ARDUPILOT_ADAPTERS = {
    AsvSystemId.REPLAY: REPLAY_MAVLINK_LOCKSTEP.id,
    AsvSystemId.USV_NAVIGATION: USV_NAVIGATION_MAVLINK_LOCKSTEP.id,
    AsvSystemId.MOOS_IVP: MOOS_IVP_MAVLINK_LOCKSTEP.id,
}


def _layers(stack: StackConfig) -> Tuple[ControlLayerId, SimulationLayerId]:
    if isinstance(stack, ArdupilotStackConfig):
        return ControlLayerId.ARDUPILOT, SimulationLayerId(stack.simulation_layer)
    if isinstance(stack, CustomStackConfig):
        return ControlLayerId.CUSTOM, SimulationLayerId(stack.simulation_layer)
    return ControlLayerId.NONE, SimulationLayerId.KINEMATIC


def vessel_stacks(stack: StackConfig) -> Dict[str, VesselStackConfig]:
    """The triple of the own ship and of the target ships for a run's stack: every vessel replays, and in the modes usv_navigation and moos_ivp the own ship runs that software.

    An attended stack names each vessel's triple itself, so its stacks are by agent id."""
    if isinstance(stack, AttendedStackConfig):
        return {agent_id: vessel.stack for agent_id, vessel in stack.instance().vessels.items()}
    control_layer, simulation_layer = _layers(stack)
    replay = VesselStackConfig(AsvSystemId.REPLAY, control_layer, simulation_layer)
    own_ship_asv_system = OWN_SHIP_ASV_SYSTEMS.get(stack.mode)
    if own_ship_asv_system is not None:
        return {OWN_SHIP: VesselStackConfig(own_ship_asv_system, control_layer, simulation_layer), TARGET_SHIP: replay}
    return {OWN_SHIP: replay, TARGET_SHIP: replay}


def _vessel_config(agent_id: str, stack: VesselStackConfig, run_stack: StackConfig) -> VesselConfig:
    """A vessel of the run's instance; on ArduPilot the lockstep adapter is named, as the ardupilot runner's instance names it."""
    adapters = (ARDUPILOT_ADAPTERS[stack.asv_system],) if isinstance(run_stack, ArdupilotStackConfig) else ()
    return VesselConfig(agent_id=agent_id, stack=stack, adapter_ids=adapters)


def _environment(run: RunConfig) -> EnvironmentConfig:
    waves = run.environment.waves
    wave = WaveConfig(amplitude=0.0, period=0.0, steepness=0.0, direction=np.zeros(2))
    if waves is not None:
        wave = WaveConfig(amplitude=waves.amplitude, period=waves.period, steepness=waves.steepness, direction=np.array(waves.direction, dtype=float))
    return EnvironmentConfig(wind_vector=np.array(run.environment.wind_vector, dtype=float), wave=wave)


def _calm_only(run: RunConfig) -> List[str]:
    """Why a run on an ArduPilot stack cannot carry this environment: the ArduPilot simulation jobs run calm water, so wind and waves would be dropped silently."""
    environment = run.environment
    reasons = []
    if any(component != 0.0 for component in environment.wind_vector):
        reasons.append("the ArduPilot stacks run without wind: the ArduPilot simulation jobs apply no environment, so environment.wind_vector must stay zero")
    if environment.waves is not None:
        reasons.append("the ArduPilot stacks run without waves: the ArduPilot simulation jobs apply no environment, so environment.waves must stay absent")
    return reasons


def resolve_run(run: RunConfig, run_index: int, resolver: StackResolver, attended: bool = False) -> Tuple[Optional[RunStacks], List[str]]:
    """The run's stacks on the resolver, as an unattended run; the reasons when it refuses them.

    attended: the config is a workbench entry, whose operator is there to start a run. Only then may a run have an attended
    stack, which the resolver judges as an attended run (Mission Planner is allowed)."""
    label = f"execution.runs.{run_index}" + (f" ({run.name})" if run.name else "")
    if isinstance(run.stack, AttendedStackConfig):
        if not attended:
            return None, [f"{label}: an attended run waits for its operator's Start, so only a workbench entry may have one"]
        instance = run.stack.instance()
        resolution = resolver.resolve_instance(instance, attended=True)
        if resolution.errors or not resolution.accepted:
            return None, [f"{label}: {error}" for error in resolution.errors] or [f"{label}: the resolver refuses the setup"]
        tier = resolution.repeatability_tier
        environment = {key: value for key, value in resolution.effective_environment().items() if key != "seed"}
        return RunStacks(run_index, vessel_stacks(run.stack), None if tier is None else tier.value, environment, resolution.warnings), []
    stacks = vessel_stacks(run.stack)
    reasons = _calm_only(run) if isinstance(run.stack, ArdupilotStackConfig) else []
    instance = SimulationInstanceConfig(
        simulation_layer=SimulationLayerId(run.stack.simulation_layer),
        environment=_environment(run),
        vessels={agent_id: _vessel_config(agent_id, stack, run.stack) for agent_id, stack in stacks.items()},
        speedup=run.stack.speedup if isinstance(run.stack, ArdupilotStackConfig) else 1,
    )
    resolution = resolver.resolve_instance(instance, attended=False)
    reasons += list(resolution.errors)
    if reasons or not resolution.accepted:
        return None, [f"{label}: {error}" for error in reasons]
    tier = resolution.repeatability_tier
    environment = {key: value for key, value in resolution.effective_environment().items() if key != "seed"}
    return RunStacks(run_index, stacks, None if tier is None else tier.value, environment, resolution.warnings), []


def resolve_scope(config: CampaignConfig, catalog: ClassCatalog) -> Tuple[Tuple[ClassSpec, ...], List[str]]:
    """The classes of the scope in order, each once, with their entry's quota as replicas (the first step's replicas from format 4 on)."""
    reasons: List[str] = []
    chosen: Dict[str, Tuple[int, ClassSpec]] = {}
    for entry_index, entry in enumerate(config.scope):
        named = []
        for class_id in entry.fecs:
            if class_id in catalog:
                named.append(catalog.get(class_id))
            else:
                reasons.append(f"scope.{entry_index}: no FEC {class_id!r} in the catalog")
        for pattern in entry.patterns:
            matched = catalog.expand(pattern)
            if not matched:
                reasons.append(f"scope.{entry_index}: the pattern {pattern!r} matches no FEC")
            named.extend(matched)
        for scenario_class in named:
            earlier = chosen.get(scenario_class.class_id)
            if earlier is not None:
                if earlier[0] != entry_index:
                    reasons.append(f"scope.{entry_index}: FEC {scenario_class.class_id!r} is in scope.{earlier[0]} already")
                continue
            spec = ClassSpec(
                class_id=scenario_class.class_id,
                content_hash=scenario_class.content_hash,
                vessel_count=scenario_class.vessel_count,
                obstacle_count=scenario_class.obstacle_count,
                replicas=class_replicas(config, entry.quota),
            )
            chosen[scenario_class.class_id] = (entry_index, spec)
    return tuple(spec for _, spec in chosen.values()), reasons


def _check_edge_case_generation_input(config: CampaignConfig) -> List[str]:
    """A campaign that starts with the edge case generation names no FECs and no input: they come from the edge case generation."""
    reasons = []
    if config.scope:
        reasons.append("scope: a campaign that starts with edge_case_generation takes its FECs from the edge case generation, not from the catalog")
    if config.input.functional_scenarios or config.input.items:
        reasons.append("input: a campaign that starts with edge_case_generation takes its FECs from the edge case generation, not functional scenarios or items")
    return reasons


def check_input(config: CampaignConfig) -> List[str]:
    """The input matches the first step: none for an edge case generation, catalog classes or functional scenarios for scene generation, items of the right kind after it."""
    first, reasons = config.first_step, []
    scenarios, items = config.input.functional_scenarios, config.input.items
    if first == CampaignStep.EDGE_CASE_GENERATION:
        return _check_edge_case_generation_input(config)
    if first == CampaignStep.SCENE_GENERATION:
        if not config.scope and not scenarios:
            reasons.append("input: a campaign that starts with scene_generation needs scope entries or input.functional_scenarios")
        if items:
            reasons.append("input.items: a campaign that starts with scene_generation takes catalog FECs or functional scenarios, not items")
        return reasons
    if config.scope:
        reasons.append(f"scope: a campaign that starts with {first.value} takes input.items, not catalog FECs")
    if scenarios:
        reasons.append(f"input.functional_scenarios: a campaign that starts with {first.value} takes input.items, not functional scenarios")
    if not items:
        reasons.append(f"input.items: a campaign that starts with {first.value} needs at least one item")
    kinds = ITEM_KINDS_OF_FIRST_STEP[first]
    for index, item in enumerate(items):
        if item.ref.kind not in kinds:
            reasons.append(f"input.items.{index} ({item.name}): a campaign that starts with {first.value} takes {' or '.join(kind.value for kind in kinds)} items, not {item.ref.kind.value}")
    return reasons


def resolve_input(config: CampaignConfig, artifact_exists: Optional[ArtifactExists], read_artifact: Optional[ReadArtifact]) -> Tuple[Tuple[ClassSpec, ...], List[str]]:
    """The classes of the functional scenarios given as content and of the items, read from the artifact store, with their replicas (class_replicas)."""
    entries: List[Tuple[str, InputRef, Callable[[bytes], ClassSpec]]] = []
    for index, scenario in enumerate(config.input.functional_scenarios):
        replicas = class_replicas(config, scenario.quota)
        entries.append((f"input.functional_scenarios.{index} ({scenario.name})", scenario.ref, lambda content, scenario=scenario, replicas=replicas: scenario_class_spec(scenario, content, replicas)))
    item_replicas = class_replicas(config, 1)
    for index, item in enumerate(config.input.items):
        entries.append((f"input.items.{index} ({item.name})", item.ref, lambda content, index=index, item=item: item_class_spec(index, item, content, item_replicas)))
    if not entries:
        return (), []
    if artifact_exists is None or read_artifact is None:
        return (), ["input: there is no artifact store to check the input references against"]
    classes, reasons = [], []
    for label, ref, make_class in entries:
        if not artifact_exists(ref.sha256):
            reasons.append(f"{label}: no artifact {ref.sha256} in the artifact store")
            continue
        try:
            classes.append(make_class(read_artifact(ref.sha256)))
        except InputContentError as error:
            reasons.append(f"{label}: {error}")
    return tuple(classes), reasons


def validate_campaign_config(
    config: CampaignConfig,
    catalog: Optional[ClassCatalog] = None,
    resolver: Optional[StackResolver] = None,
    artifact_exists: Optional[ArtifactExists] = None,
    read_artifact: Optional[ReadArtifact] = None,
    attended: bool = False,
) -> ValidatedCampaign:
    """Checks the config against the catalog, the artifact store and the resolver; raises CampaignConfigRejected with every reason.

    attended: the config is a workbench entry, so a run may be an attended one (resolve_run).

    artifact_exists and read_artifact reach the control node's artifact store; a config with
    functional scenarios or items given is rejected without them.
    """
    catalog = catalog or ClassCatalog.default()
    reasons = check_input(config)
    scope_classes, scope_reasons = resolve_scope(config, catalog)
    input_classes, input_reasons = resolve_input(config, artifact_exists, read_artifact)
    reasons += scope_reasons + input_reasons
    runs = []
    if config.runs_step(CampaignStep.SIMULATION):
        resolver = resolver or default_resolver()
        for run_index, run in enumerate(config.execution.runs):
            resolved, run_reasons = resolve_run(run, run_index, resolver, attended)
            reasons.extend(run_reasons)
            if resolved is not None:
                runs.append(resolved)
    classes = scope_classes + input_classes
    if config.first_step == CampaignStep.EDGE_CASE_GENERATION:
        classes = (edge_case_generation_class_spec(config.edge_case_generation),)  # the generated FECs join when the edge case generation has run
    reasons += _check_task_limits(config, classes)
    if reasons:
        raise CampaignConfigRejected(reasons)
    config_json = config.to_json()
    return ValidatedCampaign(config=config, config_json=config_json, config_hash=config.config_hash(), classes=classes, runs=tuple(_replica_warnings(config, runs)))
