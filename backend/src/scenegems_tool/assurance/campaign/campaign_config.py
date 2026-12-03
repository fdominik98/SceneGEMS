"""The campaign config: what a campaign runs, as an immutable, hashed pydantic model.

Sections:
    format          1 (the default), 2, 3 or 4
    steps           format 2: the consecutive part of the chain edge_case_generation, scene_generation,
                    trajectory_generation, simulation the campaign runs, in chain order; the last three by default
    edge_case_generation      the first step's input, required when the campaign runs it: the specification (the
                    metamodel and the well-formedness constraints, the first part of a FEC specification; the one
                    of backend/assets/edge_cases/ when left out) and the
                    scope (from format 4 on 1 to MAX_EDGE_CASE_GENERATION_SCOPES independent scopes and the replicas
                    of each), a cap on the FECs, the time limit, before format 4 the quota every FEC it finds
                    gets, and a failure budget (before format 4 every FEC's it finds, from format 4 on the
                    edge case generation's own); such a campaign names no scope and no input, its FECs come from the
                    edge case generation
    scope           FECs, functional equivalence classes (catalog ids or folder patterns), each entry,
                    before format 4, with a quota (the cases the FEC starts) and a failure budget that
                    nothing reads any more (it kept a FEC replacing lost cases); formats 3 and 4 list
                    them under fecs, formats 1 and 2 under classes
    input           format 2: functional scenarios given as content (a campaign that starts with scene
                    generation) or items, outputs of earlier steps or uploaded files (one that starts later)
    domain          COLREGS constants, vessel types and obstacle types as content (defaults: the
                    cluster's domain configuration when the control node fills them in, else the default
                    presets of backend/assets/domain_config/), the scene generation timeout before
                    format 4, enforce_low_tcpa
    scene_generation  format 2: the monitor of the generated scenes (post_hoc or empty); format 4: the
                    replicas, the timeout, the failure budget and the monitor's timeout
    trajectories    the generator: monitor_driven_rrt with its search parameters (the wire keys of
                    TrajectoryGenerationParams) or straight with its timespan; the timeout; format 2:
                    the monitor of the planned trajectories (post_hoc or empty); format 4: the replicas,
                    the failure budget and the monitor's timeout
    execution       the runs of every case: a stack (the kinematic layer, ArduPilot on SITL or Gazebo, or
                    the custom controller on Gazebo, each with replay or USV Navigation on the own
                    ship), an environment, a seed, repeats, the monitor; format 4: the replicas, the runs'
                    timeout (each stack's own when empty), the failure budget and the timeouts of the
                    monitor and the calibration
    resources       the worker nodes it may use (all when none are named), required worker node labels, queue depth
                    caps per stage, priority
    policy          retention, whether to keep frames, the campaign seed, stop conditions (max_cases before
                    format 4, max_tasks from format 4 on)

Unknown fields are rejected everywhere. YAML is read with a safe loader that also rejects
duplicate keys. The hash is the sha256 of the config's canonical JSON with every default
filled in, so it pins the domain content too. Content strings get LF line endings, so a
config hashes the same from a Windows and a Linux checkout.

A format 1 config is the full chain with the fields it always had: it takes none of the
format 2 fields, and its JSON (and so its hash) leaves them out, so a campaign created
before format 2 keeps its stored hash. Sections of steps a campaign does not run are kept
but not used; the edge_case_generation section is left out of the JSON of a config that
has none, so the configs stored before the step existed keep their hashes too. Format 3 is format 2 with a scope entry's FECs under fecs instead of
classes; formats 1 and 2 keep the name classes in their JSON, so their hashes stay.

Format 4 gives each step its own timeout and failure budget: a task that fails or times out
starts over in the same case, up to failure_budget new tries, each with the step's timeout; the
monitor and calibration tasks of a step use its budget with their own timeouts. A case whose
last try fails is not replaced, so format 4 takes no failure budget of a scope entry or of a
functional scenario, and the scene generation timeout moves from the domain to
scene_generation.timeout_s; the edge case generation's failure_budget is its own new tries. Formats 1 to
3 refuse the new fields and leave them out of their JSON, so their hashes stay; each of their
jobs has LEGACY_MAX_ATTEMPTS attempts with the same seed instead (CampaignConfig.max_attempts).

Format 4 also gives each step a number of replicas (1 to MAX_REPLICAS, DEFAULT_REPLICAS when left
out) instead of the quota of a FEC: each replica is a task of its own, with its own seed and its
own tries under the step's failure budget, independent of its siblings, so replicas may run on
different worker nodes. The first step's replicas are counted per FEC (per item, per scope of the
edge case generation), a later step's per finished task of the step before: a campaign with scene
generation 2, trajectories 3 and execution 4 plans 2 x 3 x 4 runs of every run config per FEC. A
monitor or a calibration judges the task it belongs to and has no replicas. So format 4 takes no
quota (of a scope entry, a functional scenario or the edge case generation), no single edge case generation scope
(edge_case_generation.scopes instead), no max_cases (policy.stop.max_tasks, counting the
tasks of the first step, instead) and no case_id of an item's source (task_id instead); it leaves
them out of its JSON. Formats 1 to 3 refuse the replicas, scopes, max_tasks and task_id and leave
them out of their JSON. A stored campaign of formats 1 to 3 reads as a chain: its first step's
replicas are each FEC's quota (CampaignConfig.first_step_replicas is None), every later step has
one (CampaignConfig.replicas_of). Until the task engine replaces cases, a format 4 campaign runs
on cases: each FEC starts its first step's replicas as cases, the replicas of the later steps are
not used yet, and an edge case campaign runs its first scope.

The campaign seed (policy.seed) is the base the case seeds count up from: case k of a class
gets the campaign seed + k, an item's one case the campaign seed + its item number
(case_seed). Every step of a case uses its case seed: scene generation, trajectory
generation and every run, unless the run fixes its own seed (RunConfig.seed_for). A new try of a
generation step (edge case generation, scene, trajectories) counts its seed up by TRY_SEED_STRIDE per try
(try_seed); a run and a monitor keep theirs.

Replica r of a first step has the seed case k = r has (case_seed). Replica j of a later step counts
up from its parent's seed by j x REPLICA_SEED_STRIDE of the step (replica_seed): 100 for trajectory
generation, 10,000 for the simulation. Replica 0 keeps its parent's seed, so a stored campaign's
chain keeps the seeds its cases had. The strides keep the seeds within a FEC apart: the scene
replicas differ by less than 100, the trajectory replicas of all of them by less than 10,000, and
every offset stays below TRY_SEED_STRIDE, so no replica takes the seed of another's try.
"""

from enum import Enum
from pathlib import Path
from typing import Annotated, Any, Dict, Literal, Mapping, Optional, Tuple, Union

import yaml
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    TypeAdapter,
    ValidationError,
    ValidatorFunctionWrapHandler,
    WrapValidator,
    field_validator,
    model_serializer,
    model_validator,
)

from scenegems_tool.assurance.campaign.domain_presets import DOMAIN_KEYS, default_preset_file, normalize_newlines, read_domain_file
from scenegems_tool.cluster.protocol.artifacts import JSON_MEDIA_TYPE, SHA256_PATTERN
from scenegems_tool.cluster.worker_node.daemon.configuration.worker_node_configuration import DEFAULT_REFERENCE_GEOFENCE
from scenegems_tool.cluster.worker_node.jobs.simulation_runners.kinematic_runner import KinematicMode, MoosIvpPayload, UsvNavigationPayload
from scenegems_tool.cluster.worker_node.jobs.trajectory_generation_job import PARAM_KEYS, without_retired_params
from scenegems_tool.persistence.canonical_json import canonical_json_sha256
from scenegems_tool.persistence.schema import MonitorImplementation, PipelineStage, StepKind, TrajectoryGeneratorImplementation
from scenegems_tool.subsystems.edge_case_generation.edge_cases import ScopeError, default_specification
from scenegems_tool.subsystems.edge_case_generation.edge_cases import normalize_newlines as normalize_specification
from scenegems_tool.subsystems.edge_case_generation.edge_cases import parse_scope
from scenegems_tool.subsystems.trajectory_generation.trajectory_generation_types import TrajectoryGenerationParams

CONFIG_FORMAT = 1  # the format of a config that names none
LATEST_FORMAT = 4  # the newest format; the shipped presets write it
FORMATS = (1, 2, 3, 4)
TRIES_FORMAT = 4  # the first format whose steps have their own timeouts and failure budgets
MAX_SEED = 2**31 - 1  # seeds are 31-bit, so every consumer (numpy included) takes them
ITEM_CLASS_PREFIX = "item/"  # the class of input.items[n] is item/<n>

DEFAULT_COLREGS_CONSTANTS_FILE = default_preset_file("colregs_constants")
DEFAULT_VESSEL_TYPES_FILE = default_preset_file("vessel_types")
DEFAULT_OBSTACLE_TYPES_FILE = default_preset_file("obstacle_types")

# The generator choice travels in the trajectory parameters on the wire (P4.2); here it is its own field
GENERATOR_CHOICE_KEYS = frozenset({"generator", "timespan"})
SEARCH_PARAM_KEYS = frozenset(PARAM_KEYS) - GENERATOR_CHOICE_KEYS


class ConfigModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# Steps


class CampaignStep(str, Enum):
    """The steps of the chain, in chain order."""

    EDGE_CASE_GENERATION = "edge_case_generation"
    SCENE_GENERATION = "scene_generation"
    TRAJECTORY_GENERATION = "trajectory_generation"
    SIMULATION = "simulation"

    @property
    def step_kind(self) -> StepKind:
        """The step as verdicts and outputs name it; the edge case generation has none (its outputs are FECs, which no verdict judges)."""
        if self == CampaignStep.EDGE_CASE_GENERATION:
            raise ValueError("the edge case generation has no verdict step")
        return {CampaignStep.SCENE_GENERATION: StepKind.SCENE, CampaignStep.TRAJECTORY_GENERATION: StepKind.TRAJECTORIES, CampaignStep.SIMULATION: StepKind.SIMULATION}[self]


CHAIN = tuple(CampaignStep)
# The steps of a config that names none: the chain as it was before the edge case generation, which a config asks for by name
DEFAULT_STEPS = (CampaignStep.SCENE_GENERATION, CampaignStep.TRAJECTORY_GENERATION, CampaignStep.SIMULATION)


# Failure budget

UNLIMITED_FAILURE_BUDGET = "unlimited"  # the failure budget of a class that is never abandoned
_CASE_COUNT: TypeAdapter[int] = TypeAdapter(Annotated[int, Field(ge=0)])


def _case_count_or_unlimited(value: Any, handler: ValidatorFunctionWrapHandler) -> Any:
    """Validates a failure budget as a number of cases or unlimited, so an error names the field once and not each union member."""
    if value == UNLIMITED_FAILURE_BUDGET:
        return handler(value)
    try:
        return _CASE_COUNT.validate_python(value)
    except ValidationError as error:
        raise ValueError(f"a failure budget is a number of cases from 0 up or {UNLIMITED_FAILURE_BUDGET!r}, not {value!r}") from error


# Before format 4: the dropped and failed cases a class could use up before it was abandoned, or unlimited. Configs of
# formats 1 to 3 keep the field, so their hashes stay; no FEC has a failure budget any more (a FEC starts its quota of cases)
FailureBudget = Annotated[Union[int, Literal["unlimited"]], WrapValidator(_case_count_or_unlimited)]


# Tries and timeouts of a step (format 4)

MAX_FAILURE_BUDGET = 20  # the most new tries a step's task may get
DEFAULT_FAILURE_BUDGET = 2  # new tries of a failed or timed-out task: three tries, as many as a job's attempts before format 4
DEFAULT_SCENE_TIMEOUT_S = 60  # the scene generation's own time limit
DEFAULT_MONITOR_TIMEOUT_S = 600.0  # a monitoring.post_hoc job's, as its payload defaults to
DEFAULT_CALIBRATION_TIMEOUT_S = 600.0  # a calibration.deviation job's, as its payload defaults to
LEGACY_MAX_ATTEMPTS = 3  # a job's attempts before format 4, as cluster/protocol/jobs.JobSubmission defaults to
TRY_SEED_STRIDE = 2**20  # try t of a generation task counts its seed up by t x this, apart from the seeds of the next cases
_TRY_COUNT: TypeAdapter[int] = TypeAdapter(Annotated[int, Field(ge=0, le=MAX_FAILURE_BUDGET)])


def _number_of_tries(value: Any, handler: ValidatorFunctionWrapHandler) -> Any:
    """Validates a step's failure budget as a number of new tries, so an error names the field once; unlimited is not one."""
    reason = f"a step's failure budget is a number of new tries from 0 to {MAX_FAILURE_BUDGET}, not {value!r}"
    if isinstance(value, bool):
        raise ValueError(reason)
    try:
        return _TRY_COUNT.validate_python(value)
    except ValidationError as error:
        raise ValueError(reason) from error


# The new tries a step's failed or timed-out task gets, in the same case
StepFailureBudget = Annotated[int, WrapValidator(_number_of_tries)]


def try_seed(case_seed_value: int, try_index: int) -> int:
    """The seed of try try_index of a generation task: the case seed plus the try times TRY_SEED_STRIDE, within 31 bits.

    Try 0 keeps the case seed. Case k of a class already has campaign seed + k, so a stride of 1
    would give try t the scene of case k + t; the stride keeps the tries of a case apart from the
    seeds of the cases after it.
    """
    if try_index < 0:
        raise ValueError(f"try indexes start at 0, got {try_index}")
    return (case_seed_value + try_index * TRY_SEED_STRIDE) % (MAX_SEED + 1)


# Replicas of a step (format 4)

MAX_REPLICAS = 100  # the most replicas a step may have: per FEC for the first step, per finished parent task for a later one
DEFAULT_REPLICAS = 1  # a step's replicas when left out, and every step's before format 4 but the first (whose replicas are each FEC's quota)
# Replica j of a later step counts its seed up from its parent's by j x the step's stride; first-step replicas take case seeds (case_seed)
REPLICA_SEED_STRIDE: Dict[CampaignStep, int] = {CampaignStep.TRAJECTORY_GENERATION: 100, CampaignStep.SIMULATION: 10_000}
MAX_EDGE_CASE_GENERATION_SCOPES = 20  # the most independent scopes a campaign's edge case generation may have
_REPLICA_COUNT: TypeAdapter[int] = TypeAdapter(Annotated[int, Field(ge=1, le=MAX_REPLICAS)])


def _number_of_replicas(value: Any, handler: ValidatorFunctionWrapHandler) -> Any:
    """Validates a step's replicas as a number of tasks, so an error names the field once; a bool is not one."""
    reason = f"a step's replicas are a number of tasks from 1 to {MAX_REPLICAS}, not {value!r}"
    if isinstance(value, bool):
        raise ValueError(reason)
    try:
        return _REPLICA_COUNT.validate_python(value)
    except ValidationError as error:
        raise ValueError(reason) from error


# The tasks of a step each FEC (first step) or each finished parent task (later steps) starts, each with its own seed and tries
StepReplicas = Annotated[int, WrapValidator(_number_of_replicas)]


def replica_seed(parent_seed: int, step: CampaignStep, replica_index: int) -> int:
    """The seed of replica replica_index of a later step's task: its parent's seed plus the index times the step's stride, within 31 bits.

    Replica 0 keeps the parent's seed, so a stored campaign read as a chain keeps its case seeds.
    The strides (REPLICA_SEED_STRIDE) keep the seeds of a FEC's tasks apart, and every offset
    stays below TRY_SEED_STRIDE. First-step replicas (the edge case generation's, a scene
    generation's) take case seeds instead (case_seed), so they have no stride here.
    """
    stride = REPLICA_SEED_STRIDE.get(step)
    if stride is None:
        raise ValueError(f"replicas of {step.value} are first-step replicas, whose seeds are case seeds (case_seed); only {', '.join(s.value for s in REPLICA_SEED_STRIDE)} count up from a parent")
    if not 0 <= replica_index < MAX_REPLICAS:
        raise ValueError(f"replica indexes run from 0 to {MAX_REPLICAS - 1}, got {replica_index}")
    return (parent_seed + replica_index * stride) % (MAX_SEED + 1)


def _generation_step_monitor(monitor: MonitorImplementation) -> MonitorImplementation:
    if monitor == MonitorImplementation.LIVE:
        raise ValueError("a generated scene or trajectory set is monitored post_hoc or not at all (empty)")
    return monitor


# Scope


class ScopeEntry(ConfigModel):
    """FECs by id (`3vessel_0obstacle_scenarios/fec5`) or pattern, before format 4 with their quota and failure budget.

    A pattern without a slash matches catalog folders (`3vessel_*_scenarios`), one with a
    slash matches FEC ids (`2vessel_*/fec1`), both with shell wildcards. Formats 1
    and 2 call the list classes; CampaignConfig reads and writes that name for them. The
    quota is required before format 4 and refused from format 4 on, where the first step's
    replicas count the tasks each FEC starts (CampaignConfig checks both).
    """

    fecs: Tuple[str, ...] = ()
    patterns: Tuple[str, ...] = ()
    quota: Optional[int] = Field(default=None, ge=1)  # before format 4: the complete cases (with a verdict per run) the FEC needs
    failure_budget: FailureBudget = 0  # before format 4 only, kept for the stored hashes; read by nothing since a FEC starts its quota of cases

    @model_validator(mode="after")
    def _names_fecs(self) -> "ScopeEntry":
        if not self.fecs and not self.patterns:
            raise ValueError("a scope entry needs fecs (classes before format 3) or patterns")
        return self


# Input


class InputArtifactKind(str, Enum):
    FUNCTIONAL_SCENARIO = "functional_scenario"  # a functional scenario (.problem text)
    SCENE = "scene"  # a scene or a scene generation's EvaluationData
    TRAJECTORY_DATA = "trajectory_data"  # a trajectory generation's TrajectoryData
    TRAJECTORIES = "trajectories"  # Trajectories: planned trajectories or a run's state log


class InputRef(ConfigModel):
    """An artifact in the control node's store, in the wire form of cluster/protocol/artifacts.ArtifactRef.

    Its own model because the protocol's artifact kinds have no functional scenario yet.
    """

    sha256: str = Field(pattern=SHA256_PATTERN)
    size_bytes: int = Field(ge=0)
    kind: InputArtifactKind
    media_type: str = JSON_MEDIA_TYPE
    pointer: Optional[str] = None  # JSON pointer into the document, such as /trajectories; the whole document when None

    @field_validator("pointer")
    @classmethod
    def _pointer_syntax(cls, pointer: Optional[str]) -> Optional[str]:
        if pointer is not None and pointer != "" and not pointer.startswith("/"):
            raise ValueError("a JSON pointer starts with '/'")
        return pointer


class FunctionalScenarioInput(ConfigModel):
    """A functional scenario given as content: a class of its own, id scenario/<name>, its content pinned by the reference's hash."""

    name: str = Field(min_length=1, max_length=200, pattern=r"^[^/]+$")
    ref: InputRef
    quota: Optional[int] = Field(default=None, ge=1)  # before format 4, as a scope entry's: required there, refused from format 4 on
    failure_budget: FailureBudget = 0  # before format 4, as a scope entry's

    @field_validator("ref")
    @classmethod
    def _a_functional_scenario(cls, ref: InputRef) -> InputRef:
        if ref.kind != InputArtifactKind.FUNCTIONAL_SCENARIO:
            raise ValueError(f"a functional scenario's reference has kind functional_scenario, not {ref.kind.value}")
        return ref


class ItemSource(ConfigModel):
    """Where an item came from: an output of a step of an earlier campaign, or an uploaded file.

    An output is named by the task that made it from format 4 on (task_id), by its case before
    (case_id); CampaignConfig refuses the one the config's format does not take.
    """

    campaign_id: Optional[str] = Field(default=None, min_length=1, max_length=36)
    case_id: Optional[int] = Field(default=None, ge=1)  # before format 4
    task_id: Optional[int] = Field(default=None, ge=1)  # format 4
    step: Optional[CampaignStep] = None
    file: Optional[str] = Field(default=None, min_length=1, max_length=512)

    @model_validator(mode="after")
    def _one_source(self) -> "ItemSource":
        maker = (self.case_id, self.task_id)
        if self.file is not None:
            if any(value is not None for value in (self.campaign_id, self.step, *maker)):
                raise ValueError("an item comes from a file or from a campaign's output, not both")
        elif self.campaign_id is None or self.step is None or all(value is None for value in maker):
            raise ValueError("an item's source is {campaign_id, task_id, step} ({campaign_id, case_id, step} before format 4) or {file}")
        elif all(value is not None for value in maker):
            raise ValueError("an item's output is named by its task_id (format 4) or by its case_id (before format 4), not both")
        return self


class InputItem(ConfigModel):
    """A scene (for trajectory generation) or trajectories (for simulation): a class of its own, id item/<index>, quota 1."""

    name: str = Field(min_length=1, max_length=256)
    ref: InputRef
    source: ItemSource


class InputConfig(ConfigModel):
    functional_scenarios: Tuple[FunctionalScenarioInput, ...] = ()
    items: Tuple[InputItem, ...] = ()

    @field_validator("functional_scenarios")
    @classmethod
    def _distinct_names(cls, scenarios: Tuple[FunctionalScenarioInput, ...]) -> Tuple[FunctionalScenarioInput, ...]:
        names = [scenario.name for scenario in scenarios]
        twice = sorted({name for name in names if names.count(name) > 1})
        if twice:
            raise ValueError(f"functional scenario names must be distinct: {twice}")
        return scenarios


# Edge case generation


class EdgeCaseGenerationConfig(ConfigModel):
    """What the first step generates FECs from, and how the FECs it finds run through the later steps.

    The specification is Refinery source; a scope lists `<class> = <count>` or
    `<class> = <lower>..<upper>` entries (subsystems/edge_case_generation/edge_cases.py).
    Every FEC found becomes a class generated/<scope>.<replica>/<index>. Before format 4 there is one
    scope (scope) and every FEC has the quota (1 when left out; CampaignConfig fills it in). From format 4
    on there are 1 to MAX_EDGE_CASE_GENERATION_SCOPES independent scopes (scopes), no two the same, each
    run replicas times with seeds of their own, and no quota. Before format 4 the failure
    budget is each generated FEC's; from format 4 on it is the edge case generation's own (new tries of an
    edge case generation that fails), a number of tries from 0 to MAX_FAILURE_BUDGET, DEFAULT_FAILURE_BUDGET
    when left out (CampaignConfig fills it in). CampaignConfig checks which fields the config's
    format takes.
    """

    # The metamodel and the well-formedness constraints, and whatever the family fixes; the specification the control node ships when left out
    specification: str = Field(default_factory=default_specification, min_length=1)
    scope: Optional[str] = Field(default=None, min_length=1)  # before format 4: how many instances of a class a FEC has, such as "TS = 2, StaticObstacle = 0"
    scopes: Tuple[str, ...] = ()  # format 4: the independent scopes, each written as scope was, run one by one
    replicas: StepReplicas = DEFAULT_REPLICAS  # format 4: the edge case generations of each scope, each with its own seed
    max_fecs: Optional[int] = Field(default=1000, ge=1)  # the edge case generation stops at this many FECs; None: every FEC
    timeout_s: float = Field(default=600.0, gt=0)  # the edge case generation's time limit; the FECs found until then are used
    quota: Optional[int] = Field(default=None, ge=1)  # before format 4: complete cases each generated FEC needs
    failure_budget: FailureBudget = 0  # before format 4 read by nothing (it was a generated FEC's); from format 4 on: the edge case generation's new tries

    @field_validator("specification")
    @classmethod
    def _specification_text(cls, specification: str) -> str:
        if not specification.strip():
            raise ValueError("the specification is empty")
        return normalize_specification(specification)

    @field_validator("scope")
    @classmethod
    def _scope_entries(cls, scope: Optional[str]) -> Optional[str]:
        return None if scope is None else _checked_scope(scope)

    @field_validator("scopes")
    @classmethod
    def _distinct_scopes(cls, scopes: Tuple[str, ...]) -> Tuple[str, ...]:
        if len(scopes) > MAX_EDGE_CASE_GENERATION_SCOPES:
            raise ValueError(f"an edge case generation has at most {MAX_EDGE_CASE_GENERATION_SCOPES} scopes, not {len(scopes)}")
        checked: list = []
        seen: Dict[frozenset, int] = {}
        for index, scope in enumerate(scopes):
            try:
                checked.append(_checked_scope(scope))
            except ValueError as error:
                raise ValueError(f"scope {index}: {error}") from error
            entries = frozenset(parse_scope(scope))  # a scope names each class once, so its entries in any order are the same scope
            if entries in seen:
                raise ValueError(f"scope {index} is scope {seen[entries]} again: the scopes of an edge case generation must differ")
            seen[entries] = index
        return tuple(checked)

    @property
    def scopes_in_order(self) -> Tuple[str, ...]:
        """The scopes of the section, in order: scopes from format 4 on, the one scope before."""
        if self.scopes:
            return self.scopes
        return () if self.scope is None else (self.scope,)


def _checked_scope(scope: str) -> str:
    """A scope as the section keeps it, stripped; ValueError with the parser's reason when it is not one."""
    try:
        parse_scope(scope)
    except ScopeError as error:
        raise ValueError(str(error)) from error
    return scope.strip()


# Domain


class DomainConfig(ConfigModel):
    colregs_constants: str = Field(default_factory=lambda: read_domain_file(DEFAULT_COLREGS_CONSTANTS_FILE))  # YAML content
    vessel_types: str = Field(default_factory=lambda: read_domain_file(DEFAULT_VESSEL_TYPES_FILE))
    obstacle_types: str = Field(default_factory=lambda: read_domain_file(DEFAULT_OBSTACLE_TYPES_FILE))
    scene_generation_timeout_s: int = Field(default=DEFAULT_SCENE_TIMEOUT_S, gt=0)  # before format 4: the generation's own time limit (scene_generation.timeout_s from format 4 on)
    enforce_low_tcpa: bool = False

    @field_validator("colregs_constants", "vessel_types", "obstacle_types")
    @classmethod
    def _yaml_mapping(cls, content: str) -> str:
        content = normalize_newlines(content)
        try:
            parsed = yaml.safe_load(content)
        except yaml.YAMLError as error:
            raise ValueError(f"not valid YAML ({error})") from error
        if not isinstance(parsed, dict) or not parsed:
            raise ValueError("expected a YAML mapping with at least one entry")
        return content


# Scene generation


class SceneGenerationConfig(ConfigModel):
    """Format 2: the monitor of the generated scenes; format 4: also the step's replicas, timeout, failure budget and monitor timeout."""

    monitor: MonitorImplementation = MonitorImplementation.EMPTY  # post_hoc judges each scene as a one-scene log
    replicas: StepReplicas = DEFAULT_REPLICAS  # format 4: the scene generations of each FEC, each with its own seed
    timeout_s: int = Field(default=DEFAULT_SCENE_TIMEOUT_S, gt=0)  # format 4: the generation's own time limit, each try
    failure_budget: StepFailureBudget = DEFAULT_FAILURE_BUDGET  # format 4: new tries of a failed or timed-out generation or scene monitor
    monitor_timeout_s: float = Field(default=DEFAULT_MONITOR_TIMEOUT_S, gt=0)  # format 4: the scene monitor's time limit, each try

    _monitor = field_validator("monitor")(_generation_step_monitor)


# Trajectories


class TrajectoriesConfig(ConfigModel):
    generator: TrajectoryGeneratorImplementation = TrajectoryGeneratorImplementation.MONITOR_DRIVEN_RRT
    # monitor_driven_rrt (the monitor-guided planner) only: its parameters by their wire keys (timeStep, maxIterations, ...); its defaults when absent
    params: Dict[str, Union[bool, int, float]] = Field(default_factory=dict)
    timespan_s: Optional[float] = Field(default=None, gt=0)  # straight only, required there: how far every vessel goes straight on
    timeout_s: float = Field(default=1800.0, gt=0)  # how long a trajectory generation job may take (from format 4 on: each try)
    monitor: MonitorImplementation = MonitorImplementation.EMPTY  # format 2: post_hoc judges the planned trajectories
    failure_budget: StepFailureBudget = DEFAULT_FAILURE_BUDGET  # format 4: new tries of a failed or timed-out generation or trajectory monitor
    replicas: StepReplicas = DEFAULT_REPLICAS  # format 4: the trajectory generations of each FEC (first step) or of each generated scene, each with its own seed
    monitor_timeout_s: float = Field(default=DEFAULT_MONITOR_TIMEOUT_S, gt=0)  # format 4: the trajectory monitor's time limit, each try

    _monitor = field_validator("monitor")(_generation_step_monitor)

    @field_validator("params", mode="before")
    @classmethod
    def _drop_retired_params(cls, params: Any) -> Any:
        # Stored campaigns still carry the old search's unused keys; they load without them.
        return without_retired_params(dict(params)) if isinstance(params, Mapping) else params

    @model_validator(mode="after")
    def _parameters_of_the_generator(self) -> "TrajectoriesConfig":
        if self.generator == TrajectoryGeneratorImplementation.STRAIGHT:
            if self.timespan_s is None:
                raise ValueError("the straight generator needs timespan_s")
            if self.params:
                raise ValueError("the straight generator takes no search parameters")
            return self
        if self.timespan_s is not None:
            raise ValueError("timespan_s applies to the straight generator only")
        unknown = sorted(set(self.params) - SEARCH_PARAM_KEYS)
        if unknown:
            raise ValueError(f"unknown search parameters {unknown}; known are {sorted(SEARCH_PARAM_KEYS)}")
        try:
            TrajectoryGenerationParams.from_wire(dict(self.params))
        except (TypeError, ValueError) as error:
            raise ValueError(f"invalid search parameters ({error})") from error
        return self


# Execution


class WaveSettings(ConfigModel):
    amplitude: float = Field(ge=0)
    period: float = Field(ge=0)
    steepness: float = Field(ge=0)
    direction: Tuple[float, float]  # propagation vector [east, north]; its norm is the wave speed


class EnvironmentSettings(ConfigModel):
    wind_vector: Tuple[float, float, float] = (0.0, 0.0, 0.0)  # [east, north, up] m/s
    waves: Optional[WaveSettings] = None


def _check_usv_navigation_mode(mode: KinematicMode, usv_navigation: Optional[UsvNavigationPayload]) -> None:
    if usv_navigation is not None and mode != KinematicMode.USV_NAVIGATION:
        raise ValueError("usv_navigation parameters apply only to mode usv_navigation")


def _check_moos_ivp_mode(mode: KinematicMode, moos_ivp: Optional[MoosIvpPayload]) -> None:
    if moos_ivp is not None and mode != KinematicMode.MOOS_IVP:
        raise ValueError("moos_ivp parameters apply only to mode moos_ivp")


# A stack section's run length, retired: every run simulates to the last scene of its trajectories
RETIRED_STACK_KEY = "steps"
# The retired run length as the hashes cover it: every stack section but an attended one's held it, null unless set,
# so the config hash and a run's calibration key keep it null and the hashes stored before stay valid
RETIRED_STACK_ENTRY: Dict[str, Any] = {RETIRED_STACK_KEY: None}


def stack_with_retired_entry(stack: Mapping[str, Any]) -> Dict[str, Any]:
    """A stack section's JSON as the hashes cover it: with the retired steps null, except an attended stack's, which never had it."""
    if stack.get("attended"):
        return dict(stack)
    return {**stack, **RETIRED_STACK_ENTRY}


def _without_retired_steps(data: Any) -> Any:
    """The stack section without the retired steps key while it is null, as every stored config carries it; a value is refused.

    A run used to last steps x dt, the trajectories' timespan when steps was null. A run now always
    simulates to the last scene of its trajectories, so a config that still asks for a length of its
    own cannot be honoured, and saying so beats running a different length than it names.
    """
    if not isinstance(data, Mapping) or RETIRED_STACK_KEY not in data:
        return data
    if data[RETIRED_STACK_KEY] is not None:
        raise ValueError("steps is no longer a stack parameter: every run simulates to the last scene of its trajectories")
    return {key: value for key, value in data.items() if key != RETIRED_STACK_KEY}


def _without_absent(data: Dict[str, Any], stack: Any, *names: str) -> Dict[str, Any]:
    """A stack section's JSON without the named fields while they are absent, so a config written before a field existed keeps its JSON and its hash."""
    for name in names:
        if getattr(stack, name) is None:
            data.pop(name, None)
    return data


def _check_whole_seconds(dt: Optional[float]) -> Optional[float]:
    if dt is not None and not float(dt).is_integer():
        raise ValueError("the observed trajectories and the live monitor need a whole number of seconds as dt")
    return dt


class KinematicStackConfig(ConfigModel):
    """A run on the kinematic layer: every vessel replays, or the own ship runs USV Navigation or MOOS-IvP.

    The stacks on the ArduPilot layers are ArdupilotStackConfig, the custom controller on Gazebo
    CustomStackConfig; StackConfig is the union on simulation_layer and control_layer. moos_ivp is
    left out of the JSON while it is absent, so a config written before the mode existed keeps its
    JSON and its hash.
    """

    simulation_layer: Literal["kinematic"] = "kinematic"
    mode: KinematicMode = KinematicMode.REPLAY
    usv_navigation: Optional[UsvNavigationPayload] = None  # usv_navigation only; derived from each scene when absent
    moos_ivp: Optional[MoosIvpPayload] = None  # moos_ivp only; the values it names replace the ones derived from each scene
    dt: Optional[float] = Field(default=None, gt=0)  # the trajectories' time step when absent

    @model_validator(mode="before")
    @classmethod
    def _drop_retired_steps(cls, data: Any) -> Any:
        return _without_retired_steps(data)

    @model_validator(mode="after")
    def _parameters_need_their_mode(self) -> "KinematicStackConfig":
        _check_usv_navigation_mode(self.mode, self.usv_navigation)
        _check_moos_ivp_mode(self.mode, self.moos_ivp)
        return self

    @model_serializer(mode="wrap")
    def _without_absent_moos_ivp(self, handler: SerializerFunctionWrapHandler) -> Dict[str, Any]:
        return _without_absent(handler(self), self, "moos_ivp")


ARDUPILOT_LAYERS = ("ardupilot_sim", "gazebo")  # the simulation layers of ArdupilotStackConfig, as ArduPilotSimulationLayer names them
CUSTOM_CONTROL_LAYER = "custom"  # the control layer of CustomStackConfig, which its stack section names
CUSTOM_LAYERS = ("gazebo",)  # the simulation layers of CustomStackConfig
# The control layer a stack section's simulation layer implies when it names none; naming it changes nothing
IMPLIED_CONTROL_LAYERS = {"kinematic": "none", **{layer: "ardupilot" for layer in ARDUPILOT_LAYERS}}
DEFAULT_GEOFENCE_LATITUDE, DEFAULT_GEOFENCE_LONGITUDE, DEFAULT_GEOFENCE_RADIUS_M = DEFAULT_REFERENCE_GEOFENCE  # the workbench's reference area


class GeofenceSettings(ConfigModel):
    """The reference area that maps the scenes' local frame to SITL's home positions; the workbench's default when absent."""

    latitude: float = Field(default=DEFAULT_GEOFENCE_LATITUDE, ge=-90, le=90)
    longitude: float = Field(default=DEFAULT_GEOFENCE_LONGITUDE, ge=-180, le=180)
    radius_meters: float = Field(default=DEFAULT_GEOFENCE_RADIUS_M, gt=0)


class ArdupilotStackConfig(ConfigModel):
    """A run on ArduPilot SITL (ardupilot_sim) or on SITL against a Gazebo world (gazebo): every vessel replays, or the own ship runs USV Navigation or MOOS-IvP.

    Replay goes over the replay_mavlink_lockstep adapter, USV Navigation over usv_navigation_mavlink_lockstep
    and MOOS-IvP over moos_ivp_mavlink_lockstep, in the bounded repeatability tier, as the simulation job's
    ardupilot runner runs them. The job applies no environment, so a run on this stack is calm. usv_navigation
    and moos_ivp are left out of the JSON while they are absent, so a config written before a mode existed
    keeps its JSON, its hash and its calibration stack key.
    """

    simulation_layer: Literal["ardupilot_sim", "gazebo"]
    mode: KinematicMode = KinematicMode.REPLAY
    usv_navigation: Optional[UsvNavigationPayload] = None  # usv_navigation only; derived from each scene when absent
    moos_ivp: Optional[MoosIvpPayload] = None  # moos_ivp only; the values it names replace the ones derived from each scene
    speedup: int = Field(default=1, ge=1)  # SITL's requested pace, as the resolver checks it
    dt: Optional[float] = Field(default=None, gt=0)  # whole seconds; the trajectories' time step when absent, 1 s when Rover cannot take that (generated trajectories are 15 s)
    geofence: GeofenceSettings = Field(default_factory=GeofenceSettings)

    @model_validator(mode="before")
    @classmethod
    def _drop_retired_steps(cls, data: Any) -> Any:
        return _without_retired_steps(data)

    @field_validator("dt")
    @classmethod
    def _whole_seconds(cls, dt: Optional[float]) -> Optional[float]:
        return _check_whole_seconds(dt)

    @model_validator(mode="after")
    def _parameters_need_their_mode(self) -> "ArdupilotStackConfig":
        _check_usv_navigation_mode(self.mode, self.usv_navigation)
        _check_moos_ivp_mode(self.mode, self.moos_ivp)
        return self

    @model_serializer(mode="wrap")
    def _without_absent_parameters(self, handler: SerializerFunctionWrapHandler) -> Dict[str, Any]:
        return _without_absent(handler(self), self, "usv_navigation", "moos_ivp")


class CustomStackConfig(ConfigModel):
    """A run on the custom controller on Gazebo: every vessel replays through the line-of-sight follower, or the own ship runs USV Navigation or MOOS-IvP.

    The simulation job's gazebo_custom runner steps the Gazebo world itself, with no SITL, in the bounded
    repeatability tier (a thrust can reach gz sim an iteration late). The run applies its environment: the
    generated world and the hull dynamics of the controller take the same wind and waves, as far as the
    resolver supports them. The section names its control layer (control_layer: custom), which tells it
    from ArduPilot on the same layer. moos_ivp is left out of the JSON while it is absent.
    """

    simulation_layer: Literal["gazebo"]
    control_layer: Literal["custom"]
    mode: KinematicMode = KinematicMode.REPLAY
    usv_navigation: Optional[UsvNavigationPayload] = None  # usv_navigation only; derived from each scene when absent
    moos_ivp: Optional[MoosIvpPayload] = None  # moos_ivp only; the values it names replace the ones derived from each scene
    dt: Optional[float] = Field(default=None, gt=0)  # the trajectories' time step when absent; whole seconds

    @model_validator(mode="before")
    @classmethod
    def _drop_retired_steps(cls, data: Any) -> Any:
        return _without_retired_steps(data)

    @field_validator("dt")
    @classmethod
    def _whole_seconds(cls, dt: Optional[float]) -> Optional[float]:
        return _check_whole_seconds(dt)

    @model_validator(mode="after")
    def _parameters_need_their_mode(self) -> "CustomStackConfig":
        _check_usv_navigation_mode(self.mode, self.usv_navigation)
        _check_moos_ivp_mode(self.mode, self.moos_ivp)
        return self

    @model_serializer(mode="wrap")
    def _without_absent_moos_ivp(self, handler: SerializerFunctionWrapHandler) -> Dict[str, Any]:
        return _without_absent(handler(self), self, "moos_ivp")


class BrokerConfig(ConfigModel):
    """The broker of an attended run with a real vessel when it is not the cluster's: an external one such as WARA-PS's.

    The password is kept with the config as it is given, in plain text.
    """

    host: str = Field(min_length=1)
    port: int = Field(gt=0, lt=65536)
    tls: bool = False
    allow_certificates: bool = False
    user: str = ""
    password: str = ""


class AttendedStackConfig(ConfigModel):
    """A run an operator sets up vessel by vessel on the workbench and starts by hand: an attended simulation.

    simulation is the workbench's setup as the console sends it (the simulator, wind and waves, the speed-up and, per
    vessel, its ASV system and control layer), so the run's environment is the setup's and not the run's own. Mission
    Planner may steer a vessel, and a vessel may be a real one, reached through the agent on board at the topic the
    setup gives it. broker is the broker a real vessel's agent is on; the cluster's when absent. Only a workbench
    entry may have such a run (config_validation.py): a campaign has no operator to start it. The simulation job's
    attended runner runs it (cluster/worker_node/jobs/simulation_runners/attended_runner.py).
    """

    attended: Literal[True]
    simulation: Dict[str, Any]
    geofence: GeofenceSettings = Field(default_factory=GeofenceSettings)
    start_timeout_s: Optional[float] = Field(default=None, gt=0)  # how long the stack waits for the operator's Start; the runner's default when absent
    timeout_s: Optional[float] = Field(default=None, gt=0)  # the run's own time from the Start; the runner's default when absent
    broker: Optional[BrokerConfig] = None  # with a real vessel: the broker its agent is on; the cluster's when absent

    @model_validator(mode="after")
    def _the_setup_is_an_instance(self) -> "AttendedStackConfig":
        instance = self.instance()
        if self.broker is not None and all(vessel.is_simulated for vessel in instance.vessels.values()):
            raise ValueError("broker applies only to a setup with a real vessel: simulated vessels alone talk to no broker")
        return self

    def instance(self) -> Any:
        """The setup as a simulation instance; ValueError for a setup the attended runner cannot run."""
        from scenegems_tool.cluster.worker_node.jobs.simulation_runners.attended_runner import simulation_instance
        from scenegems_tool.messaging.topic_layout import CLUSTER_TOPIC_ROOT, WARAPS_TOPIC_ROOT

        return simulation_instance(dict(self.simulation), topic_root=CLUSTER_TOPIC_ROOT if self.broker is None else WARAPS_TOPIC_ROOT)

    @property
    def simulation_layer(self) -> str:
        return self.instance().simulation_layer.value


def _stack_by_layer(value: Any, handler: ValidatorFunctionWrapHandler) -> Any:
    """Validates a stack as the model of its simulation_layer and control_layer (kinematic when it names none), so an error names the field under stack and not a union member.

    control_layer custom picks CustomStackConfig. The control layer a simulation layer implies (none on
    kinematic, ardupilot on the ArduPilot layers) may be named too and is dropped, so it adds nothing to the JSON.
    """
    if isinstance(value, (KinematicStackConfig, ArdupilotStackConfig, CustomStackConfig, AttendedStackConfig)):
        return value
    if isinstance(value, Mapping) and value.get("attended"):
        return AttendedStackConfig.model_validate(value)  # the workbench's setup, vessel by vessel
    if not isinstance(value, Mapping):
        return KinematicStackConfig.model_validate(value)
    layer = value.get("simulation_layer", "kinematic")
    if layer != "kinematic" and layer not in ARDUPILOT_LAYERS:
        raise ValueError(f"unknown simulation_layer {layer!r}; a stack runs on kinematic, {', '.join(ARDUPILOT_LAYERS)}")
    control = value.get("control_layer")
    if control == CUSTOM_CONTROL_LAYER:
        if layer not in CUSTOM_LAYERS:
            raise ValueError(f"the custom control layer drives {', '.join(CUSTOM_LAYERS)} only, not {layer!r}")
        return CustomStackConfig.model_validate(value)
    if "control_layer" in value:
        implied = IMPLIED_CONTROL_LAYERS[layer]
        if control != implied:
            choices = f"{implied} or {CUSTOM_CONTROL_LAYER}" if layer in CUSTOM_LAYERS else implied
            raise ValueError(f"control_layer {control!r} does not run on {layer}; it takes {choices}")
        value = {key: field for key, field in value.items() if key != "control_layer"}
    return (ArdupilotStackConfig if layer in ARDUPILOT_LAYERS else KinematicStackConfig).model_validate(value)


StackConfig = Annotated[Union[KinematicStackConfig, ArdupilotStackConfig, CustomStackConfig, AttendedStackConfig], WrapValidator(_stack_by_layer)]


class RunConfig(ConfigModel):
    name: Optional[str] = None
    stack: StackConfig = Field(default_factory=KinematicStackConfig)
    environment: EnvironmentSettings = Field(default_factory=EnvironmentSettings)
    seed: Optional[int] = Field(default=None, ge=0, le=MAX_SEED)  # one run seed for every case; the case seed when absent
    repeats: int = Field(default=1, ge=1)  # runs with the same seed, for calibration
    monitor: MonitorImplementation = MonitorImplementation.POST_HOC
    early_stop: bool = False  # live only: stop the run once every rule is decided

    @model_validator(mode="after")
    def _early_stop_needs_the_live_monitor(self) -> "RunConfig":
        if self.early_stop and self.monitor != MonitorImplementation.LIVE:
            raise ValueError("early_stop needs the live monitor")
        if self.early_stop and isinstance(self.stack, ArdupilotStackConfig):
            raise ValueError("the ArduPilot stacks do not stop early: the lockstep run always finishes")
        if self.early_stop and isinstance(self.stack, AttendedStackConfig):
            raise ValueError("an attended run does not stop early: its operator ends it")
        if self.early_stop and isinstance(self.stack, CustomStackConfig):
            raise ValueError("the custom controller on Gazebo does not stop early: the lockstep run always finishes")
        return self

    def seed_for(self, case_seed_value: int) -> int:
        """The seed the run uses for a case: its own when it fixes one, else the case seed."""
        return self.seed if self.seed is not None else case_seed_value


class ExecutionConfig(ConfigModel):
    """The runs of every case; format 4: also the simulation step's replicas, timeout, failure budget and the timeouts of its monitor and calibration.

    A replica is another seed: each run config runs replicas times per FEC (first step) or per
    trajectory set, each with its own seed (replica_seed), unlike repeats, which keep the seed for
    the calibration.

    An attended run keeps its own timeouts (AttendedStackConfig): an operator starts and ends it.
    """

    runs: Tuple[RunConfig, ...] = Field(default_factory=lambda: (RunConfig(),), min_length=1)
    timeout_s: Optional[float] = Field(default=None, gt=0)  # format 4: each run's time limit, each try; each stack's own default when absent
    failure_budget: StepFailureBudget = DEFAULT_FAILURE_BUDGET  # format 4: new tries of a failed or timed-out run, its monitor or its calibration
    monitor_timeout_s: float = Field(default=DEFAULT_MONITOR_TIMEOUT_S, gt=0)  # format 4: the post hoc monitor's time limit, each try
    calibration_timeout_s: float = Field(default=DEFAULT_CALIBRATION_TIMEOUT_S, gt=0)  # format 4: the calibration's time limit, each try
    replicas: StepReplicas = DEFAULT_REPLICAS  # format 4: the runs of each run config per FEC (first step) or per trajectory set, each with its own seed


# Resources


class QueueDepthCaps(ConfigModel):
    """Queued jobs of the campaign per stage; a new root task starts only while the stage it starts at is under its cap.

    The cap of a stage no root task starts at holds nothing back: its jobs come from the tasks before it.
    These numbers are the least a cap is: the pipeline engine raises the cap of a stage to the slots the
    campaign's worker nodes offer for it now (assurance/pipeline/coverage_controller.py, ClusterCaps), so
    a number below the cluster's slots does not hold the campaign back.
    """

    generate_scene: int = Field(default=16, ge=1)
    generate_trajectories: int = Field(default=16, ge=1)
    simulate: int = Field(default=32, ge=1)
    monitor: int = Field(default=32, ge=1)
    calibrate: int = Field(default=8, ge=1)

    def cap(self, stage: PipelineStage) -> int:
        """The cap of a stage; the scene and trajectory monitors share the monitor's, since all three run monitoring.post_hoc."""
        if stage == PipelineStage.VERDICT:
            raise ValueError("the verdict stage queues no jobs")
        if stage in (PipelineStage.MONITOR_SCENE, PipelineStage.MONITOR_TRAJECTORIES):
            return self.monitor
        if stage == PipelineStage.GENERATE_EDGE_CASES:
            return 1  # the least; the engine raises it to the cluster's slots like every cap
        return getattr(self, stage.value)


class ResourcesConfig(ConfigModel):
    worker_nodes: Tuple[str, ...] = ()  # worker node ids the campaign's jobs may run on; empty: every worker node, also those that join later
    required_labels: Dict[str, str] = Field(default_factory=dict)  # every job of the campaign needs these worker node labels
    queue_depth: QueueDepthCaps = Field(default_factory=QueueDepthCaps)
    priority: int = 0  # base priority of the campaign's jobs; later stages run above it

    @field_validator("worker_nodes")
    @classmethod
    def _distinct_worker_node_ids(cls, worker_nodes: Tuple[str, ...]) -> Tuple[str, ...]:
        if any(not worker_node.strip() for worker_node in worker_nodes):
            raise ValueError("a worker node id must not be empty")
        if len(set(worker_nodes)) != len(worker_nodes):
            raise ValueError("worker node ids must be distinct")
        return worker_nodes


# Policy


class RetentionPolicy(str, Enum):
    ALL = "all"  # keep every artifact
    FAILURES = "failures"  # trajectories and state logs only of failed verdicts and failed cases
    VERDICTS_ONLY = "verdicts_only"  # no artifacts once a case has its verdicts


class StopConditions(ConfigModel):
    max_cases: Optional[int] = Field(default=None, ge=1)  # before format 4: no new cases after this many over all classes
    max_tasks: Optional[int] = Field(default=None, ge=1)  # format 4: no new tasks of the first step after this many over all FECs (their later tasks still run)
    max_failed_verdicts: Optional[int] = Field(default=None, ge=1)  # drain once this many verdicts failed
    max_duration_s: Optional[float] = Field(default=None, gt=0)  # drain after this long running


class PolicyConfig(ConfigModel):
    retention: RetentionPolicy = RetentionPolicy.ALL
    keep_frames: bool = False  # store the monitor's frames as artifacts
    seed: int = Field(default=0, ge=0, le=MAX_SEED)  # the campaign seed: the base the case seeds count up from
    stop: StopConditions = Field(default_factory=StopConditions)


# The config


# A scope entry's FECs: fecs from format 3 on, classes in formats 1 and 2 (and in their JSON, so their hashes stay)
FEC_KEY = "fecs"
LEGACY_FEC_KEY = "classes"
LEGACY_FORMATS = (1, 2)


# The key resources.worker_nodes has in the hashed form of a config: its name before the worker node terminology
HASHED_WORKER_NODES_KEY = "nodes"
# The name the edge case generation's step and section have in the hashed form of a config: the one the first hashes were stored under
HASHED_EDGE_CASE_GENERATION = "design_space_exploration"


def hashed_form(data: Dict[str, Any]) -> Dict[str, Any]:
    """The config JSON as the hash covers it: resources.worker_nodes under HASHED_WORKER_NODES_KEY, the edge case generation under HASHED_EDGE_CASE_GENERATION, and each run's stack with the retired steps null."""
    data = _with_hashed_step_names(_with_retired_stack_entries(data))
    resources = data.get("resources")
    if not isinstance(resources, dict) or "worker_nodes" not in resources:
        return data
    hashed = {key: value for key, value in resources.items() if key != "worker_nodes"}
    hashed[HASHED_WORKER_NODES_KEY] = resources["worker_nodes"]
    return {**data, "resources": hashed}


def _with_hashed_step_names(data: Dict[str, Any]) -> Dict[str, Any]:
    """The config JSON with the edge case generation as the hash names it: its section, its entry in steps and the step of an item's source."""
    step = CampaignStep.EDGE_CASE_GENERATION.value
    data = {(HASHED_EDGE_CASE_GENERATION if key == step else key): value for key, value in data.items()}
    if isinstance(data.get("steps"), list):
        data["steps"] = [HASHED_EDGE_CASE_GENERATION if name == step else name for name in data["steps"]]
    section = data.get("input")
    if isinstance(section, dict) and isinstance(section.get("items"), list):
        data["input"] = {**section, "items": [_with_hashed_source_step(item, step) for item in section["items"]]}
    return data


def _with_hashed_source_step(item: Any, step: str) -> Any:
    source = item.get("source") if isinstance(item, dict) else None
    if not isinstance(source, dict) or source.get("step") != step:
        return item
    return {**item, "source": {**source, "step": HASHED_EDGE_CASE_GENERATION}}


def _with_retired_stack_entries(data: Dict[str, Any]) -> Dict[str, Any]:
    execution = data.get("execution")
    if not isinstance(execution, dict) or not isinstance(execution.get("runs"), list):
        return data
    runs = [{**run, "stack": stack_with_retired_entry(run["stack"])} if isinstance(run, dict) and isinstance(run.get("stack"), Mapping) else run for run in execution["runs"]]
    return {**data, "execution": {**execution, "runs": runs}}


def _renamed_scope(scope: Any, old: str, new: str) -> Any:
    """The scope entries with the key old renamed to new; anything that is not a list of mappings as it is, for validation to report."""
    if not isinstance(scope, (list, tuple)):
        return scope
    return [{(new if key == old else key): value for key, value in entry.items()} if isinstance(entry, Mapping) else entry for entry in scope]


# The format 2 fields; a format 1 config takes none of them and its JSON leaves them out
FORMAT_2_FIELDS = ("steps", "input", "scene_generation", "edge_case_generation")
# A section that is absent unless the campaign uses it: left out of the JSON when None, so older configs keep their hashes
OPTIONAL_SECTIONS = ("edge_case_generation",)
FORMAT_2_TRAJECTORY_FIELDS = ("monitor",)
FORMAT_1_EXCLUDED: Dict[str, Any] = {**{name: True for name in FORMAT_2_FIELDS}, "trajectories": set(FORMAT_2_TRAJECTORY_FIELDS)}
# The fields of format 4 by section (a dotted path); formats 1 to 3 take none of them and their JSON leaves them out, so their hashes stay
FORMAT_4_STEP_FIELDS: Dict[str, Tuple[str, ...]] = {
    "edge_case_generation": ("scopes", "replicas"),
    "scene_generation": ("timeout_s", "failure_budget", "monitor_timeout_s", "replicas"),
    "trajectories": ("failure_budget", "monitor_timeout_s", "replicas"),
    "execution": ("timeout_s", "failure_budget", "monitor_timeout_s", "calibration_timeout_s", "replicas"),
    "policy.stop": ("max_tasks",),
}
# What the fields of format 4 replace: format 4 takes none of these and its JSON leaves them out
CLASS_BUDGET_FIELD = "failure_budget"  # of a scope entry and of a functional scenario given as content
QUOTA_FIELD = "quota"  # of a scope entry, a functional scenario given as content and the edge case generation: the first step's replicas
SCENE_TIMEOUT_FIELD = "scene_generation_timeout_s"  # of the domain section
FORMAT_4_RETIRED_FIELDS: Dict[str, Tuple[str, ...]] = {"edge_case_generation": ("scope", QUOTA_FIELD), "policy.stop": ("max_cases",)}
CASE_ID_FIELD, TASK_ID_FIELD = "case_id", "task_id"  # how an item's source names the output it is: by case before format 4, by task from format 4 on
DEFAULT_GENERATED_QUOTA = 1  # before format 4: the quota of every generated FEC when the section names none
# The section of each step's failure budget and timeouts
STEP_SECTIONS = {
    CampaignStep.EDGE_CASE_GENERATION: "edge_case_generation",
    CampaignStep.SCENE_GENERATION: "scene_generation",
    CampaignStep.TRAJECTORY_GENERATION: "trajectories",
    CampaignStep.SIMULATION: "execution",
}


def _without_keys(entries: Any, keys: Tuple[str, ...]) -> Any:
    """A list of mappings with the keys left out of each; anything else as it is."""
    if not isinstance(entries, list):
        return entries
    return [{name: value for name, value in entry.items() if name not in keys} if isinstance(entry, dict) else entry for entry in entries]


def _json_without(data: Dict[str, Any], path: str, names: Tuple[str, ...]) -> Dict[str, Any]:
    """The JSON with the named fields left out of the section at the dotted path; as it is when the section is absent."""
    head, _, rest = path.partition(".")
    section = data.get(head)
    if not isinstance(section, dict):
        return data
    if rest:
        return {**data, head: _json_without(section, rest, names)}
    return {**data, head: {name: value for name, value in section.items() if name not in names}}


def _items_without_source_key(input_json: Dict[str, Any], key: str) -> Dict[str, Any]:
    """The input section's JSON with the key left out of every item's source."""
    items = input_json.get("items")
    if not isinstance(items, list):
        return input_json
    sources = [
        {**item, "source": {name: value for name, value in item["source"].items() if name != key}} if isinstance(item, dict) and isinstance(item.get("source"), dict) else item for item in items
    ]
    return {**input_json, "items": sources}


def _model_at(model: Any, path: str) -> Any:
    """The section of the config at the dotted path; None when a section on the way is absent."""
    for name in path.split("."):
        if model is None:
            return None
        model = getattr(model, name)
    return model


class CampaignConfig(ConfigModel):
    """A campaign's config; the module docstring describes its sections and formats."""

    format: Literal[1, 2, 3, 4] = CONFIG_FORMAT
    name: str = Field(min_length=1, max_length=256)
    description: str = ""
    steps: Tuple[CampaignStep, ...] = DEFAULT_STEPS
    scope: Tuple[ScopeEntry, ...] = ()  # catalog FECs; a format 1 config needs at least one entry
    input: InputConfig = Field(default_factory=InputConfig)
    edge_case_generation: Optional[EdgeCaseGenerationConfig] = None  # required when the campaign runs the step
    domain: DomainConfig = Field(default_factory=DomainConfig)
    scene_generation: SceneGenerationConfig = Field(default_factory=SceneGenerationConfig)
    trajectories: TrajectoriesConfig = Field(default_factory=TrajectoriesConfig)
    execution: ExecutionConfig = Field(default_factory=ExecutionConfig)
    resources: ResourcesConfig = Field(default_factory=ResourcesConfig)
    policy: PolicyConfig = Field(default_factory=PolicyConfig)

    @model_validator(mode="before")
    @classmethod
    def _fec_key_of_the_format(cls, data: Any) -> Any:
        """Takes a scope entry's FECs under the name of the config's format: classes in formats 1 and 2, fecs from format 3 on."""
        config_format = data.get("format", CONFIG_FORMAT) if isinstance(data, Mapping) else None
        if config_format not in FORMATS or not isinstance(data.get("scope"), (list, tuple)):
            return data  # an unknown format is reported by the format field
        legacy = config_format in LEGACY_FORMATS
        wrong = FEC_KEY if legacy else LEGACY_FEC_KEY
        misnamed = [str(index) for index, entry in enumerate(data["scope"]) if isinstance(entry, Mapping) and wrong in entry]
        if misnamed:
            hint = "fecs need format 3; formats 1 and 2 call them classes" if legacy else f"format {config_format} calls them fecs, not classes"
            raise ValueError(f"scope.{', scope.'.join(misnamed)}: {hint}")
        return {**data, "scope": _renamed_scope(data["scope"], LEGACY_FEC_KEY, FEC_KEY)} if legacy else data

    @model_validator(mode="before")
    @classmethod
    def _edge_case_generation_defaults_of_the_format(cls, data: Any) -> Any:
        """The edge case generation's defaults that depend on the format.

        From format 4 on its failure budget is its own new tries, DEFAULT_FAILURE_BUDGET when left
        out; before, a generated FEC's, 0 when left out. Before format 4 its quota is
        DEFAULT_GENERATED_QUOTA when left out, as it always was; format 4 has none.
        """
        if not isinstance(data, Mapping):
            return data
        config_format = data.get("format", CONFIG_FORMAT)
        section = data.get("edge_case_generation")
        if config_format == TRIES_FORMAT and isinstance(section, Mapping) and CLASS_BUDGET_FIELD not in section:
            return {**data, "edge_case_generation": {**section, CLASS_BUDGET_FIELD: DEFAULT_FAILURE_BUDGET}}
        if config_format in FORMATS and config_format < TRIES_FORMAT:
            if isinstance(section, Mapping) and QUOTA_FIELD not in section:
                return {**data, "edge_case_generation": {**section, QUOTA_FIELD: DEFAULT_GENERATED_QUOTA}}
            if isinstance(section, EdgeCaseGenerationConfig) and section.quota is None:
                return {**data, "edge_case_generation": section.model_copy(update={QUOTA_FIELD: DEFAULT_GENERATED_QUOTA})}
        return data

    @field_validator("steps")
    @classmethod
    def _consecutive_steps(cls, steps: Tuple[CampaignStep, ...]) -> Tuple[CampaignStep, ...]:
        if not steps:
            raise ValueError("a campaign runs at least one step")
        positions = [CHAIN.index(step) for step in steps]
        if positions != list(range(positions[0], positions[0] + len(steps))):
            raise ValueError(f"steps must be consecutive and in chain order ({', '.join(step.value for step in CHAIN)}), got {[step.value for step in steps]}")
        return steps

    @model_validator(mode="after")
    def _fields_of_the_format(self) -> "CampaignConfig":
        if self.format == 1:
            newer = [name for name in FORMAT_2_FIELDS if name in self.model_fields_set]
            newer += [f"trajectories.{name}" for name in FORMAT_2_TRAJECTORY_FIELDS if name in self.trajectories.model_fields_set]
            if newer:
                raise ValueError(f"{', '.join(newer)} need format 2")
            if not self.scope:
                raise ValueError("a format 1 config needs at least one scope entry")
        problems = self._step_fields_of_the_format()
        if problems:
            raise ValueError("; ".join(problems))
        if self.runs_step(CampaignStep.EDGE_CASE_GENERATION) and self.edge_case_generation is None:
            raise ValueError("steps name edge_case_generation, which needs the edge_case_generation section (specification and scope)")
        return self

    def _step_fields_of_the_format(self) -> Tuple[str, ...]:
        """What the config names against its format: the fields of format 4 before it (and the quotas and the scope it needs there), what they replace from format 4 on."""
        if not self.has_step_tries:
            return self._fields_before_format_4()
        problems = []
        edge_case_generation = self.edge_case_generation
        budgets = [f"scope.{index}.{CLASS_BUDGET_FIELD}" for index, entry in enumerate(self.scope) if CLASS_BUDGET_FIELD in entry.model_fields_set]
        budgets += [f"input.functional_scenarios.{index}.{CLASS_BUDGET_FIELD}" for index, scenario in enumerate(self.input.functional_scenarios) if CLASS_BUDGET_FIELD in scenario.model_fields_set]
        if budgets:
            problems.append(f"{', '.join(budgets)}: format 4 gives each step its own failure budget (failure_budget of edge_case_generation, scene_generation, trajectories and execution)")
        quotas = [f"scope.{index}.{QUOTA_FIELD}" for index, entry in enumerate(self.scope) if entry.quota is not None]
        quotas += [f"input.functional_scenarios.{index}.{QUOTA_FIELD}" for index, scenario in enumerate(self.input.functional_scenarios) if scenario.quota is not None]
        quotas += [f"edge_case_generation.{QUOTA_FIELD}"] if edge_case_generation is not None and edge_case_generation.quota is not None else []
        if quotas:
            problems.append(f"{', '.join(quotas)}: format 4 has no quota; the replicas of the first step's section set how many tasks each FEC starts")
        if SCENE_TIMEOUT_FIELD in self.domain.model_fields_set:
            problems.append(f"domain.{SCENE_TIMEOUT_FIELD}: format 4 names it scene_generation.timeout_s")
        problems += self._edge_case_generation_in_format_4()
        if self.policy.stop.max_cases is not None:
            problems.append("policy.stop.max_cases: format 4 names it policy.stop.max_tasks (the tasks of the first step)")
        case_ids = [f"input.items.{index}.source.{CASE_ID_FIELD}" for index, item in enumerate(self.input.items) if item.source.case_id is not None]
        if case_ids:
            problems.append(f"{', '.join(case_ids)}: format 4 names an earlier campaign's output by its {TASK_ID_FIELD}")
        return tuple(problems)

    def _edge_case_generation_in_format_4(self) -> Tuple[str, ...]:
        """Format 4's edge case generation: its scopes and not the one scope, a number of tries as its failure budget."""
        edge_case_generation = self.edge_case_generation
        if edge_case_generation is None:
            return ()
        problems = []
        if edge_case_generation.scope is not None:
            problems.append("edge_case_generation.scope: format 4 lists the edge case generation's scopes under edge_case_generation.scopes")
        elif not edge_case_generation.scopes:
            problems.append("edge_case_generation.scopes: format 4 takes at least one scope")
        try:
            _number_of_tries(edge_case_generation.failure_budget, None)
        except ValueError as error:
            problems.append(f"edge_case_generation.failure_budget: from format 4 on it is the edge case generation's own; {error}")
        return tuple(problems)

    def _fields_before_format_4(self) -> Tuple[str, ...]:
        """Formats 1 to 3: none of the fields of format 4, a quota for every scope entry and functional scenario, the edge case generation's one scope."""
        problems = []
        newer = []
        for path, names in FORMAT_4_STEP_FIELDS.items():
            section = _model_at(self, path)
            if section is not None:
                newer += [f"{path}.{name}" for name in names if name in section.model_fields_set]
        newer += [f"input.items.{index}.source.{TASK_ID_FIELD}" for index, item in enumerate(self.input.items) if item.source.task_id is not None]
        if newer:
            problems.append(f"{', '.join(newer)} need format 4")
        missing = [f"scope.{index}.{QUOTA_FIELD}" for index, entry in enumerate(self.scope) if entry.quota is None]
        missing += [f"input.functional_scenarios.{index}.{QUOTA_FIELD}" for index, scenario in enumerate(self.input.functional_scenarios) if scenario.quota is None]
        if missing:
            problems.append(f"{', '.join(missing)}: a quota is required before format 4")
        if self.edge_case_generation is not None and self.edge_case_generation.scope is None:
            problems.append("edge_case_generation.scope: required before format 4 (format 4 lists scopes)")
        return tuple(problems)

    @property
    def first_step(self) -> CampaignStep:
        return self.steps[0]

    def runs_step(self, step: CampaignStep) -> bool:
        return step in self.steps

    # Tries and timeouts

    @property
    def has_step_tries(self) -> bool:
        """Whether each step has its own timeouts and failure budget (format 4), so a failed task starts over in its case."""
        return self.format >= TRIES_FORMAT

    def failure_budget_of(self, step: CampaignStep) -> int:
        """The new tries a failed or timed-out task of the step gets in its case; 0 before format 4, where a job's attempts retry it instead."""
        if not self.has_step_tries:
            return 0
        section = getattr(self, STEP_SECTIONS[step])
        if section is None:  # an edge case generation the campaign does not run
            return DEFAULT_FAILURE_BUDGET
        return int(section.failure_budget)

    @property
    def max_attempts(self) -> int:
        """The attempts of each job: 1 from format 4 on, where each try is a job of its own; before, the job default, each with the same seed."""
        return 1 if self.has_step_tries else LEGACY_MAX_ATTEMPTS

    @property
    def scene_timeout_s(self) -> int:
        """The scene generation's own time limit: scene_generation.timeout_s from format 4 on, domain.scene_generation_timeout_s before."""
        return self.scene_generation.timeout_s if self.has_step_tries else self.domain.scene_generation_timeout_s

    def monitor_timeout_of(self, step: CampaignStep) -> float:
        """The time limit of the post hoc monitor of the step's outputs; before format 4 the job's default."""
        if step == CampaignStep.EDGE_CASE_GENERATION:
            raise ValueError("the edge case generation has no monitor")
        if not self.has_step_tries:
            return DEFAULT_MONITOR_TIMEOUT_S
        return float(getattr(self, STEP_SECTIONS[step]).monitor_timeout_s)

    @property
    def run_timeout_s(self) -> Optional[float]:
        """The time limit of every run but an attended one; None: each stack's own default (always before format 4)."""
        return self.execution.timeout_s if self.has_step_tries else None

    @property
    def calibration_timeout_s(self) -> float:
        """The calibration's time limit; before format 4 the job's default."""
        return self.execution.calibration_timeout_s if self.has_step_tries else DEFAULT_CALIBRATION_TIMEOUT_S

    # Replicas, scopes and stop conditions

    def replicas_of(self, step: CampaignStep) -> int:
        """The replicas of the step: its section's from format 4 on; before, DEFAULT_REPLICAS (a stored campaign is a chain, its first step's replicas each FEC's quota)."""
        if not self.has_step_tries:
            return DEFAULT_REPLICAS
        section = getattr(self, STEP_SECTIONS[step])
        if section is None:  # an edge case generation the campaign does not run
            return DEFAULT_REPLICAS
        return int(section.replicas)

    @property
    def first_step_replicas(self) -> Optional[int]:
        """The tasks of the first step each FEC (each item, each scope of the edge case generation) starts from format 4 on; None before, where each FEC's quota counts them."""
        return self.replicas_of(self.first_step) if self.has_step_tries else None

    @property
    def edge_case_generation_scopes(self) -> Tuple[str, ...]:
        """The scopes of the edge case generation, in order: format 4's scopes, the one scope before; none without the section."""
        section = self.edge_case_generation
        return () if section is None else section.scopes_in_order

    @property
    def max_tasks(self) -> Optional[int]:
        """The stop condition on started tasks of the first step: policy.stop.max_tasks from format 4 on, max_cases before; None: no limit."""
        stop = self.policy.stop
        return stop.max_tasks if self.has_step_tries else stop.max_cases

    def to_json(self) -> Dict[str, Any]:
        """The config as JSON with every default filled in: what the database stores and the hash covers.

        A format 1 config leaves the format 2 fields out, so its hash is the one it always had;
        formats 1 and 2 write a scope entry's FECs as classes, as they always did. Formats 1 to 3
        leave the fields of format 4 out (FORMAT_4_STEP_FIELDS and an item source's task_id), so
        their hashes stay too; format 4 leaves out what it replaces: the class budgets and quotas,
        the domain's scene timeout, the edge case generation's scope and quota, max_cases and an item
        source's case_id.
        """
        data = self.model_dump(mode="json", exclude=FORMAT_1_EXCLUDED) if self.format == 1 else self.model_dump(mode="json")
        for section in OPTIONAL_SECTIONS:
            if data.get(section) is None:
                data.pop(section, None)
        if self.format in LEGACY_FORMATS:
            data["scope"] = _renamed_scope(data["scope"], FEC_KEY, LEGACY_FEC_KEY)
        if self.has_step_tries:
            entry_fields = (CLASS_BUDGET_FIELD, QUOTA_FIELD)
            data["scope"] = _without_keys(data["scope"], entry_fields)
            scenarios = _without_keys(data["input"]["functional_scenarios"], entry_fields)
            data["input"] = _items_without_source_key({**data["input"], "functional_scenarios": scenarios}, CASE_ID_FIELD)
            data["domain"] = {name: value for name, value in data["domain"].items() if name != SCENE_TIMEOUT_FIELD}
            for path, names in FORMAT_4_RETIRED_FIELDS.items():
                data = _json_without(data, path, names)
        else:
            for path, names in FORMAT_4_STEP_FIELDS.items():
                data = _json_without(data, path, names)
            if "input" in data:
                data["input"] = _items_without_source_key(data["input"], TASK_ID_FIELD)
        return data

    def config_hash(self) -> str:
        """The hash of the config. It covers to_json() with resources.worker_nodes and the edge case generation under the names they had when the first hashes were stored, so they stay valid."""
        return canonical_json_sha256(hashed_form(self.to_json()))

    def case_seed(self, class_id: str, case_index: int) -> int:
        return case_seed(self.policy.seed, class_id, case_index)


# Seeds


def case_seed(campaign_seed: int, class_id: str, case_index: int) -> int:
    """The seed of a case: the campaign seed plus the case index, within 31 bits.

    Case k of every class gets campaign seed + k. An item class (item/<n>) has one case and
    counts from its item number instead, so the items of a campaign get seeds apart.
    """
    if case_index < 0:
        raise ValueError(f"case indexes start at 0, got {case_index}")
    offset = case_index
    item = class_id[len(ITEM_CLASS_PREFIX) :] if class_id.startswith(ITEM_CLASS_PREFIX) else ""
    if item.isdigit():
        offset += int(item)
    return (campaign_seed + offset) % (MAX_SEED + 1)


# Loading


class CampaignConfigError(ValueError):
    """A config that does not load or is not valid; reasons lists every problem found."""

    def __init__(self, reasons):
        self.reasons = tuple(reasons)
        super().__init__("; ".join(self.reasons))


class _UniqueKeyLoader(yaml.SafeLoader):
    """yaml.safe_load that refuses a mapping with a key twice instead of keeping the last value."""


def _construct_unique_mapping(loader: _UniqueKeyLoader, node: yaml.MappingNode, deep: bool = False):
    keys = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=deep)
        if key in keys:
            raise yaml.constructor.ConstructorError("while constructing a mapping", node.start_mark, f"found the key {key!r} twice", key_node.start_mark)
        keys.add(key)
    return loader.construct_mapping(node, deep=deep)


_UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _construct_unique_mapping)


def _reasons(error: ValidationError) -> Tuple[str, ...]:
    return tuple(f"{'.'.join(str(part) for part in issue['loc']) or 'config'}: {issue['msg']}" for issue in error.errors())


def campaign_config_from_dict(data: Mapping[str, Any]) -> CampaignConfig:
    try:
        return CampaignConfig.model_validate(dict(data))
    except ValidationError as error:
        raise CampaignConfigError(_reasons(error)) from error


def with_domain_defaults(data: Mapping[str, Any], domain_defaults: Optional[Mapping[str, str]]) -> Dict[str, Any]:
    """The config's sections with the domain contents it leaves out taken from domain_defaults (the cluster's domain configuration).

    A domain section that is not a mapping is left as it is, so validation reports it.
    """
    filled = dict(data)
    if not domain_defaults:
        return filled
    domain = filled.get("domain", {})
    if not isinstance(domain, dict):
        return filled
    filled["domain"] = {**{key: domain_defaults[key] for key in DOMAIN_KEYS if key in domain_defaults and key not in domain}, **domain}
    return filled


def parse_campaign_config(text: str, domain_defaults: Optional[Mapping[str, str]] = None) -> CampaignConfig:
    """A config from YAML text (JSON is YAML too); domain contents it leaves out come from domain_defaults when given, else the default presets."""
    try:
        data = yaml.load(text, Loader=_UniqueKeyLoader)  # noqa: S506 (a SafeLoader subclass)
    except yaml.YAMLError as error:
        raise CampaignConfigError([f"not valid YAML: {error}"]) from error
    if not isinstance(data, dict):
        raise CampaignConfigError(["a campaign config is a mapping of its sections"])
    return campaign_config_from_dict(with_domain_defaults(data, domain_defaults))


def load_campaign_config(path: Union[str, Path]) -> CampaignConfig:
    return parse_campaign_config(Path(path).read_text(encoding="utf-8"))
