"""The tasks of a campaign, the stages each passes through, the jobs they run, and a task's bookkeeping of them.

A campaign runs a tree of tasks per FEC. A task is one replica of one step (config.steps). The
first step's tasks are the roots: per FEC its replicas (the class's replicas), the edge case generation's
one per scope and replica, the simulation's (an item campaign) one per run config and replica. A
task that succeeds spawns the next step's replicas (config.replicas_of) as its children: per run
config and replica for the simulation. Each task passes the stages of its step:

    edge_case_generation:
      generate_edge_cases     edge_case_generation job over the task's scope; the FECs it finds
                              join the campaign once the task is complete
    scene_generation:
      generate_scene          scene_generation job
      monitor_scene           monitoring.post_hoc job over the scene as a one-scene log (scene_generation.monitor post_hoc)
    trajectory_generation:
      generate_trajectories   trajectory_generation job (monitor_driven_rrt or straight)
      monitor_trajectories    monitoring.post_hoc job over the planned trajectories (trajectories.monitor post_hoc)
    simulation, one run config, per repeat:
      simulate                simulation job, runner kinematic, or runner ardupilot for a run on an ArduPilot stack; it
                              needs the components of the run's vessel stacks (StageGraph.run_components); with the
                              live monitor the job judges the run itself
    simulation, one run config:
      monitor                 monitoring.post_hoc job over repeat 0's state log (post_hoc only)
      calibrate               calibration.deviation job over the run's repeats (repeats above one only)
    verdict                   no job: the engine writes the task's verdict, from the post-hoc result, the
                              simulation's monitor section (live) or as unmonitored (empty)

A format 1 config runs the full chain without the scene and trajectory monitors. A root task's first
job takes the FEC's input: the class content, a functional scenario's reference or a generated FEC's
(scene generation), an item's reference (later steps). A scene or trajectory task spawns its children
as soon as its output exists, beside its monitor, which needs only the output, not the children: a
monitor is a job of the task it judges (and a calibration of its simulation task), with no replicas.

A simulation task's verdict judges its repeat 0; the other repeats exist for the calibration (the
same seed). Every repeat gets a run record.

Each job of a task has tries; from config format 4 on a job whose try fails starts over as a new try,
a job of its own (pipeline_job.try_index), within the failure budget of its step (STEP_OF_STAGE: a
monitor and a calibration count under the step they judge). Try 0 has the job's idempotency key,
try t the key with :try:<t>. A new try of a generation job (edge case generation, scene, trajectories) gets the
seed try_seed(task seed, t) in its seed field (SEED_FIELDS); the other jobs keep their payload as it was.

A task's progress (campaign_task.progress) records what the engine has handled:

    steps     step name (generate_scene, monitor_scene, simulate:0:1, monitor:0, ...) to the job's
              outcome; an event of a step already there is a duplicate and changes nothing
    tries     step name to the try that runs now, for a job that started over; absent while none did.
              An event of an earlier try is a duplicate
    runs      a simulation task's run: run_records (repeat index to run record id), verdict (the pending
              verdict until the coverage controller completes the task), tier (the stack's
              repeatability tier), calibrated
    verdicts  a monitored scene or trajectory task's pending verdict, by its step (scene, trajectories)
    generated_fecs  an edge case generation task's FECs: their functional scenario artifacts and counts, in the order found

A task is ready when its step's output exists, its verdict (when its step is monitored) is pending
and, for a simulation with repeats, its calibration is through. The coverage controller then
completes it (writes its verdict).
"""

from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Tuple

from scenegems_tool.assurance.campaign.campaign_config import ArdupilotStackConfig, CampaignConfig, CampaignStep, CustomStackConfig, RunConfig, StackConfig
from scenegems_tool.cluster.fingerprints.components import JOB_TYPE_COMPONENTS, MONITORING, ComponentId, ordered, stack_components
from scenegems_tool.cluster.protocol.jobs import JobType
from scenegems_tool.persistence.schema import MonitorImplementation, PipelineStage, StepKind, TaskStep
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID

# Later stages run first, so started tasks finish depth first and their artifacts live briefly. These
# are the offsets without the scene and trajectory monitors; stage_priority_offsets puts those between
# their neighbours.
STAGE_PRIORITY_OFFSET = {
    PipelineStage.GENERATE_EDGE_CASES: 0,
    PipelineStage.GENERATE_SCENE: 0,
    PipelineStage.GENERATE_TRAJECTORIES: 1,
    PipelineStage.SIMULATE: 2,
    PipelineStage.MONITOR: 3,
    PipelineStage.CALIBRATE: 4,
}
STAGE_JOB_TYPES = {
    PipelineStage.GENERATE_EDGE_CASES: JobType.EDGE_CASE_GENERATION,
    PipelineStage.GENERATE_SCENE: JobType.SCENE_GENERATION,
    PipelineStage.MONITOR_SCENE: JobType.MONITORING_POST_HOC,
    PipelineStage.GENERATE_TRAJECTORIES: JobType.TRAJECTORY_GENERATION,
    PipelineStage.MONITOR_TRAJECTORIES: JobType.MONITORING_POST_HOC,
    PipelineStage.SIMULATE: JobType.SIMULATION,
    PipelineStage.MONITOR: JobType.MONITORING_POST_HOC,
    PipelineStage.CALIBRATE: JobType.CALIBRATION_DEVIATION,
}
JOB_STAGES = tuple(STAGE_JOB_TYPES)
PER_RUN_STAGES = (PipelineStage.SIMULATE, PipelineStage.MONITOR, PipelineStage.CALIBRATE)
# The monitor stage of each generation step, and the verdict step it judges
GENERATION_MONITORS = {PipelineStage.MONITOR_SCENE: StepKind.SCENE, PipelineStage.MONITOR_TRAJECTORIES: StepKind.TRAJECTORIES}
# The step whose failure budget a stage's tries use, and whose task runs it: a monitor and a calibration count under the step whose outputs they judge
STEP_OF_STAGE = {
    PipelineStage.GENERATE_EDGE_CASES: CampaignStep.EDGE_CASE_GENERATION,
    PipelineStage.GENERATE_SCENE: CampaignStep.SCENE_GENERATION,
    PipelineStage.MONITOR_SCENE: CampaignStep.SCENE_GENERATION,
    PipelineStage.GENERATE_TRAJECTORIES: CampaignStep.TRAJECTORY_GENERATION,
    PipelineStage.MONITOR_TRAJECTORIES: CampaignStep.TRAJECTORY_GENERATION,
    PipelineStage.SIMULATE: CampaignStep.SIMULATION,
    PipelineStage.MONITOR: CampaignStep.SIMULATION,
    PipelineStage.CALIBRATE: CampaignStep.SIMULATION,
}
# The stage a task of each step starts at
FIRST_STAGE_OF_STEP = {
    CampaignStep.EDGE_CASE_GENERATION: PipelineStage.GENERATE_EDGE_CASES,
    CampaignStep.SCENE_GENERATION: PipelineStage.GENERATE_SCENE,
    CampaignStep.TRAJECTORY_GENERATION: PipelineStage.GENERATE_TRAJECTORIES,
    CampaignStep.SIMULATION: PipelineStage.SIMULATE,
}
# The payload field that holds the seed of a generation stage; a new try sets it to try_seed(task seed, try). The other stages keep theirs
SEED_FIELDS = {
    PipelineStage.GENERATE_EDGE_CASES: "random_seed",
    PipelineStage.GENERATE_SCENE: "seed",
    PipelineStage.GENERATE_TRAJECTORIES: "seed",
}
TRY_KEY_INFIX = ":try:"  # the idempotency key of try t > 0 is the first try's key, this and t


def campaign_step(step: TaskStep) -> CampaignStep:
    return CampaignStep(step.value)


def task_step(step: CampaignStep) -> TaskStep:
    return TaskStep(step.value)


def try_key(first_key: str, try_index: int) -> str:
    """The idempotency key of try try_index of a job whose first try had first_key (a later try's key names the same first key)."""
    if try_index < 0:
        raise ValueError(f"try indexes start at 0, got {try_index}")
    base = first_key.split(TRY_KEY_INFIX, 1)[0]
    return base if try_index == 0 else f"{base}{TRY_KEY_INFIX}{try_index}"


def stage_priority_offsets(scene_monitored: bool = False, trajectories_monitored: bool = False) -> Dict[PipelineStage, int]:
    """The priority offset of every stage a campaign runs: its position in the chain, with the monitored generation steps' monitors inserted."""
    chain = [PipelineStage.GENERATE_SCENE]
    if scene_monitored:
        chain.append(PipelineStage.MONITOR_SCENE)
    chain.append(PipelineStage.GENERATE_TRAJECTORIES)
    if trajectories_monitored:
        chain.append(PipelineStage.MONITOR_TRAJECTORIES)
    chain += [PipelineStage.SIMULATE, PipelineStage.MONITOR, PipelineStage.CALIBRATE]
    offsets = {stage: offset for offset, stage in enumerate(chain)}
    offsets[PipelineStage.GENERATE_EDGE_CASES] = 0  # the edge case generations have slots of their own, so they compete with no other stage
    return offsets


# A job type and the components a worker node needs to run one of its jobs: what the stall check looks for
JobNeed = Tuple[JobType, Tuple[ComponentId, ...]]


def run_stack_components(stack: StackConfig) -> Tuple[ComponentId, ...]:
    """The components a run on this stack needs: every layer of every vessel's stack (the own ship's and the targets'), as the simulation job computes them from its payload."""
    from scenegems_tool.assurance.campaign.config_validation import vessel_stacks

    return stack_components((vessel.asv_system, vessel.control_layer, vessel.simulation_layer) for vessel in vessel_stacks(stack).values())


@dataclass(frozen=True)
class Step:
    """One job of a task: its stage, and its run and repeat for the per-run stages (the run is the simulation task's)."""

    stage: PipelineStage
    run_index: Optional[int] = None
    repeat_index: Optional[int] = None

    def __post_init__(self) -> None:
        if self.stage == PipelineStage.VERDICT:
            raise ValueError("the verdict stage runs no job")
        per_run = self.stage in PER_RUN_STAGES
        if per_run != (self.run_index is not None) or (self.stage == PipelineStage.SIMULATE) != (self.repeat_index is not None):
            raise ValueError(f"step {self.stage.value} with run {self.run_index} and repeat {self.repeat_index}")

    @property
    def name(self) -> str:
        """The step's name in the task's progress: generate_scene, simulate:0:1, monitor:0."""
        return ":".join([self.stage.value] + [str(index) for index in (self.run_index, self.repeat_index) if index is not None])

    @property
    def job_type(self) -> JobType:
        return STAGE_JOB_TYPES[self.stage]

    def idempotency_key(self, campaign_id: str, task_id: int, try_index: int = 0) -> str:
        """The key of the step's pipeline job and job: campaign:<id>:task:<task id>:<step name>, with :try:<t> for a later try t."""
        return try_key(f"campaign:{campaign_id}:task:{task_id}:{self.name}", try_index)

    @property
    def campaign_step(self) -> CampaignStep:
        """The step whose failure budget the job's tries use: its task's."""
        return STEP_OF_STAGE[self.stage]

    def priority(self, campaign_priority: int, offsets: Mapping[PipelineStage, int] = STAGE_PRIORITY_OFFSET) -> int:
        """The job's priority; the scene and trajectory monitors have one only with their graph's offsets (StageGraph.priority_offsets)."""
        return campaign_priority + offsets[self.stage]

    @classmethod
    def of(cls, stage: PipelineStage, run_index: Optional[int], repeat_index: Optional[int]) -> "Step":
        return cls(stage, run_index, repeat_index)


EDGE_CASE_GENERATION_STEP = Step(PipelineStage.GENERATE_EDGE_CASES)
SCENE_STEP = Step(PipelineStage.GENERATE_SCENE)
SCENE_MONITOR_STEP = Step(PipelineStage.MONITOR_SCENE)
TRAJECTORIES_STEP = Step(PipelineStage.GENERATE_TRAJECTORIES)
TRAJECTORIES_MONITOR_STEP = Step(PipelineStage.MONITOR_TRAJECTORIES)


class TaskProgress:
    """A mutable view of a task's progress JSON; to_json gives the value to store."""

    def __init__(self, progress: Optional[Mapping[str, Any]] = None):
        progress = progress or {}
        self.steps: Dict[str, str] = dict(progress.get("steps", {}))
        self.runs: Dict[str, Dict[str, Any]] = {run: dict(state) for run, state in progress.get("runs", {}).items()}
        self.verdicts: Dict[str, Dict[str, Any]] = {step: dict(pending) for step, pending in progress.get("verdicts", {}).items()}
        self.tries: Dict[str, int] = {step: int(try_index) for step, try_index in progress.get("tries", {}).items()}
        self.generated_fecs: Optional[List[Dict[str, Any]]] = None if progress.get("generated_fecs") is None else [dict(fec) for fec in progress["generated_fecs"]]

    def to_json(self) -> Dict[str, Any]:
        progress: Dict[str, Any] = {"steps": dict(self.steps), "runs": {run: dict(state) for run, state in sorted(self.runs.items(), key=lambda item: int(item[0]))}}
        if self.verdicts:
            progress["verdicts"] = {step: dict(pending) for step, pending in self.verdicts.items()}
        if self.tries:
            progress["tries"] = dict(self.tries)
        if self.generated_fecs is not None:
            progress["generated_fecs"] = [dict(fec) for fec in self.generated_fecs]
        return progress

    def handled(self, step: Step) -> bool:
        return step.name in self.steps

    def mark(self, step: Step, outcome: str) -> None:
        self.steps[step.name] = outcome

    def current_try(self, step: Step) -> int:
        """The try of the step's job that runs now (0 until it started over)."""
        return self.tries.get(step.name, 0)

    def start_over(self, step: Step, try_index: int) -> None:
        """The job starts over as try try_index: the step is not handled any more, and events of earlier tries are duplicates."""
        self.steps.pop(step.name, None)
        self.tries[step.name] = try_index

    def run(self, run_index: int) -> Dict[str, Any]:
        return self.runs.setdefault(str(run_index), {})

    def run_record_id(self, run_index: int, repeat_index: int) -> Optional[int]:
        return self.runs.get(str(run_index), {}).get("run_records", {}).get(str(repeat_index))

    def set_run_record(self, run_index: int, repeat_index: int, run_record_id: int) -> None:
        run = self.run(run_index)
        run["run_records"] = {**run.get("run_records", {}), str(repeat_index): run_record_id}

    def run_record_ids(self) -> List[int]:
        return [record_id for run in self.runs.values() for record_id in run.get("run_records", {}).values()]

    def pending_verdict(self, run_index: int) -> Optional[Dict[str, Any]]:
        return self.runs.get(str(run_index), {}).get("verdict")

    def step_verdict(self, step: StepKind) -> Optional[Dict[str, Any]]:
        """The pending verdict of a monitored scene or trajectory task."""
        return self.verdicts.get(step.value)

    def set_step_verdict(self, step: StepKind, pending: Mapping[str, Any]) -> None:
        self.verdicts[step.value] = dict(pending)


@dataclass(frozen=True)
class TaskSpec:
    """A task to start: its step, its replica index and its scope (an edge case generation) or run (a simulation)."""

    step: CampaignStep
    replica_index: int
    scope_index: Optional[int] = None
    run_index: Optional[int] = None


class StageGraph:
    """The steps and tasks of a campaign under one config, and the stages of each task."""

    def __init__(self, config: CampaignConfig):
        self.config = config
        self.steps = tuple(config.steps)
        self.first_step: CampaignStep = config.first_step
        self.generates_edge_cases = config.runs_step(CampaignStep.EDGE_CASE_GENERATION)
        # The steps of a scenario's tasks: all but the edge case generation, whose tasks belong to the class edge_case_generation
        self.task_steps = tuple(step for step in self.steps if step != CampaignStep.EDGE_CASE_GENERATION)
        self.first_task_step: Optional[CampaignStep] = self.task_steps[0] if self.task_steps else None
        # Runs exist only when the campaign simulates; a format 2 config keeps the default execution section otherwise
        self.runs: tuple = config.execution.runs if config.runs_step(CampaignStep.SIMULATION) else ()
        self.scene_monitored = config.runs_step(CampaignStep.SCENE_GENERATION) and config.scene_generation.monitor == MonitorImplementation.POST_HOC
        self.trajectories_monitored = config.runs_step(CampaignStep.TRAJECTORY_GENERATION) and config.trajectories.monitor == MonitorImplementation.POST_HOC
        self.priority_offsets = stage_priority_offsets(self.scene_monitored, self.trajectories_monitored)

    def runs_step(self, step: CampaignStep) -> bool:
        return step in self.steps

    def is_last(self, step: CampaignStep) -> bool:
        return self.steps[-1] == step

    # The tree

    def root_step(self, class_id: Optional[str] = None) -> Optional[CampaignStep]:
        """The step of a class's root tasks: the edge case generation for the edge case generation class, else the first step a scenario runs (None when the campaign only generates edge cases)."""
        if class_id == EDGE_CASE_GENERATION_CLASS_ID and self.generates_edge_cases:
            return CampaignStep.EDGE_CASE_GENERATION
        return self.first_task_step

    def first_stage(self, class_id: Optional[str] = None) -> Optional[PipelineStage]:
        """The stage a new root task of the class starts at (None when the campaign only generates edge cases)."""
        step = self.root_step(class_id)
        return None if step is None else FIRST_STAGE_OF_STEP[step]

    def next_step(self, step: CampaignStep) -> Optional[CampaignStep]:
        """The step after a task's step, whose replicas it spawns when it succeeds; None for the last step (and after the edge case generation, whose FECs are classes)."""
        if step == CampaignStep.EDGE_CASE_GENERATION or step not in self.task_steps:
            return None
        position = self.task_steps.index(step)
        return self.task_steps[position + 1] if position + 1 < len(self.task_steps) else None

    def _of_step(self, step: CampaignStep, replicas: int, scopes: int = 1) -> List[TaskSpec]:
        """The specs of one step's replicas, in start order: per scope (edge case generation) or per replica and run (simulation)."""
        if step == CampaignStep.EDGE_CASE_GENERATION:
            return [TaskSpec(step, replica, scope_index=scope) for scope in range(scopes) for replica in range(replicas)]
        if step == CampaignStep.SIMULATION:
            return [TaskSpec(step, replica, run_index=run) for replica in range(replicas) for run in range(len(self.runs))]
        return [TaskSpec(step, replica) for replica in range(replicas)]

    def roots(self, class_id: str, replicas: int) -> List[TaskSpec]:
        """A class's root tasks in start order: its replicas of its root step; the edge case generation's per scope; an item campaign's simulation per replica and run."""
        step = self.root_step(class_id)
        if step is None:
            return []
        return self._of_step(step, replicas, len(self.config.edge_case_generation_scopes))

    def children(self, step: CampaignStep) -> List[TaskSpec]:
        """The tasks a succeeded task of the step spawns: the next step's replicas (per run config for the simulation)."""
        following = self.next_step(step)
        return [] if following is None else self._of_step(following, self.config.replicas_of(following))

    def planned(self, class_id: str, replicas: int) -> Dict[CampaignStep, int]:
        """The tasks a FEC plans per step once every task succeeds: its roots, and each later step's replicas per task of the step before (config_validation.tasks_of_fec)."""
        from scenegems_tool.assurance.campaign.config_validation import tasks_of_fec

        if self.root_step(class_id) is None:
            return {}
        return tasks_of_fec(self.config, replicas, class_id == EDGE_CASE_GENERATION_CLASS_ID and self.generates_edge_cases)

    # The stages of a task

    def monitored_steps(self) -> List[StepKind]:
        """The generation steps whose output a monitor judges, in chain order."""
        return [step for step, monitored in ((StepKind.SCENE, self.scene_monitored), (StepKind.TRAJECTORIES, self.trajectories_monitored)) if monitored]

    def needs_verdict(self, step: CampaignStep) -> bool:
        """Whether a task of the step gets a verdict: a monitored scene or trajectory task, and every simulation task (unmonitored with the empty monitor)."""
        if step == CampaignStep.SCENE_GENERATION:
            return self.scene_monitored
        if step == CampaignStep.TRAJECTORY_GENERATION:
            return self.trajectories_monitored
        return step == CampaignStep.SIMULATION

    def run(self, run_index: int) -> RunConfig:
        return self.runs[run_index]

    def job_type_of(self, step: Step) -> JobType:
        return STAGE_JOB_TYPES[step.stage]

    def stage_needs(self, stage: PipelineStage) -> List[JobNeed]:
        """The job type and components of the jobs a stage may queue; the simulate stage has one need per distinct component set of the runs."""
        if stage not in STAGE_JOB_TYPES:
            return []
        job_type = STAGE_JOB_TYPES[stage]
        if stage != PipelineStage.SIMULATE:
            return [(job_type, (JOB_TYPE_COMPONENTS[job_type],))]
        needs: List[JobNeed] = []
        for run_index in range(len(self.runs)):
            need = (job_type, self.run_components(run_index))
            if need not in needs:
                needs.append(need)
        return needs

    def run_components(self, run_index: int) -> Tuple[ComponentId, ...]:
        """The components the run's simulation job needs, which decide its images: the layers of its vessels' stacks, and the monitoring subsystem when the run is judged while it runs (as the job computes them from its payload, simulation_job.required_components)."""
        components = run_stack_components(self.runs[run_index].stack)
        if self.runs[run_index].monitor == MonitorImplementation.LIVE:
            return ordered((*components, MONITORING))
        return components

    def run_tier(self, run_index: int) -> Optional[str]:
        """The repeatability tier of a run's stack when its result names none: bounded on ArduPilot (the lockstep MAVLink adapters) and on the custom controller (gz_transport_actuator), unknown on the kinematic layer."""
        return "bounded" if isinstance(self.runs[run_index].stack, (ArdupilotStackConfig, CustomStackConfig)) else None  # an attended run names its tier in its result or has none

    def simulate_steps(self, run_index: int) -> List[Step]:
        """The simulate jobs of a simulation task of the run config: one per repeat."""
        return [Step(PipelineStage.SIMULATE, run_index, repeat) for repeat in range(self.runs[run_index].repeats)]

    def needs_monitor_job(self, run_index: int) -> bool:
        return self.runs[run_index].monitor == MonitorImplementation.POST_HOC

    def needs_calibration(self, run_index: int) -> bool:
        return self.runs[run_index].repeats > 1

    def simulated(self, progress: TaskProgress, run_index: int) -> bool:
        """Every repeat of the run is simulated."""
        return all(progress.handled(step) for step in self.simulate_steps(run_index))

    def steps_after_simulation(self, progress: TaskProgress, run_index: int, repeat_index: int) -> List[Step]:
        """The jobs that become due when the given repeat of the run is simulated (and recorded in progress)."""
        due = []
        if repeat_index == 0 and self.needs_monitor_job(run_index):
            due.append(Step(PipelineStage.MONITOR, run_index))
        if self.needs_calibration(run_index) and self.simulated(progress, run_index):
            due.append(Step(PipelineStage.CALIBRATE, run_index))
        return due

    def run_finished(self, progress: TaskProgress, run_index: int) -> bool:
        run = progress.runs.get(str(run_index), {})
        return "verdict" in run and (not self.needs_calibration(run_index) or bool(run.get("calibrated")))

    def ready(self, step: CampaignStep, progress: TaskProgress, run_index: Optional[int] = None) -> bool:
        """The task's output exists, its verdict (when its step is monitored) is pending and its run, with repeats, is calibrated."""
        return self.stage_of(step, progress, run_index) == PipelineStage.VERDICT

    def stage_of(self, step: CampaignStep, progress: TaskProgress, run_index: Optional[int] = None) -> PipelineStage:
        """The earliest stage of the task with work left; verdict once it is ready."""
        if step == CampaignStep.EDGE_CASE_GENERATION:
            return PipelineStage.VERDICT if progress.handled(EDGE_CASE_GENERATION_STEP) else PipelineStage.GENERATE_EDGE_CASES
        if step == CampaignStep.SCENE_GENERATION:
            return self._generation_stage(progress, SCENE_STEP, StepKind.SCENE, self.scene_monitored, PipelineStage.MONITOR_SCENE)
        if step == CampaignStep.TRAJECTORY_GENERATION:
            return self._generation_stage(progress, TRAJECTORIES_STEP, StepKind.TRAJECTORIES, self.trajectories_monitored, PipelineStage.MONITOR_TRAJECTORIES)
        if run_index is None:
            raise ValueError("a simulation task has a run")
        return self._simulation_stage(progress, run_index)

    @staticmethod
    def _generation_stage(progress: TaskProgress, generation: Step, kind: StepKind, monitored: bool, monitor: PipelineStage) -> PipelineStage:
        """The stage of a scene or trajectory task: its generation, then its monitor when the step is monitored."""
        if not progress.handled(generation):
            return generation.stage
        if monitored and progress.step_verdict(kind) is None:
            return monitor
        return PipelineStage.VERDICT

    def _simulation_stage(self, progress: TaskProgress, run_index: int) -> PipelineStage:
        if not self.simulated(progress, run_index):
            return PipelineStage.SIMULATE
        if self.needs_monitor_job(run_index) and not progress.handled(Step(PipelineStage.MONITOR, run_index)):
            return PipelineStage.MONITOR
        if self.needs_calibration(run_index) and not progress.handled(Step(PipelineStage.CALIBRATE, run_index)):
            return PipelineStage.CALIBRATE
        return PipelineStage.VERDICT if self.run_finished(progress, run_index) else PipelineStage.MONITOR
