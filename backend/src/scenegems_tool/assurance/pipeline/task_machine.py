"""How a task moves: one job event at a time, in the engine's transaction, with optimistic versions.

A root task starts active at the first stage of its step, from its FEC's input: a catalog class's
content, a functional scenario given as content or a generated FEC (generate_scene), an item's
scene (generate_trajectories) or an item's trajectories (simulate, one root per run config and
replica); an edge case generation task at generate_edge_cases over its scope. A root task records its
FEC's input hash and source (input_artifact, input_source). Its seed is the FEC's case seed of its
replica index (CampaignConfig.case_seed).

A task moves through its step's stages as its jobs succeed: each success records what it produced
(artifact references held by the task, run records, the pending verdict) in its progress and
writes the intents of the jobs that became due. A scene or trajectory task whose output is usable
spawns, in the same transaction, the next step's replicas as its children (CampaignConfig.replicas_of;
the simulation's per run config), each with the seed replica_seed(parent seed, step, replica):
replica 0 keeps its parent's seed. A monitor is a job of the task it judges, beside its children,
which need only the output; a calibration is a job of its simulation task. Every move goes through
TaskStore.move_task with the version the task was read at.

An edge case generation task that succeeds records the FECs it found (progress generated_fecs) and holds their
functional scenario artifacts; it is then ready. Once it is complete its FECs join the campaign, a
class each (add_generated_fecs, generated_fecs.py), and run through the later steps while the other
edge case generation tasks still run. A FEC several edge case generation tasks found is a class of each.

Tries (config format 4). Each job is one try. A try fails when its job fails or expires (a timeout,
a lost worker node, an error that is retryable), or when the job succeeds without a usable result: a
scene that is not valid, trajectories that are not valid or not complete, an edge case generation that found
no FEC because its time ran out or it was stopped. While the failure budget of the task's step
(CampaignConfig.failure_budget_of, a monitor and a calibration under the step they judge) allows
another, the job starts over in the same task: a new pipeline job and job
(PayloadBuilder.retry_submission, key: the first try's key with :try:<t>), with a new seed for a
generation job. A failure a new try cannot change starts no new try: a failure that is not
retryable (a refused payload, a missing artifact, an attended run nobody started), a cancel, an
edge case generation that ended exhausted or unsatisfiable. The engine judges every try when its job ends
(pipeline_job.outcome). The outputs of a try another follows are kept only under retention all
(held by the task as try:<t>:<role>). Before format 4 every budget is 0: a job has three attempts
with the same seed instead, and no job starts over.

A task leaves the pipeline early, on its job's last try (from format 4 on its reason then starts
with "on try n of m: "), as

    dropped    the scene is invalid, the trajectory generator found no trajectory or no complete one
               while a simulation follows (output_complete says which), or the edge case generation found no
               FEC; when trajectory generation is the last step, a valid but incomplete trajectory
               set (the best path found) completes the task with output_complete false
    failed     a job ended failed (out of attempts or tries, or a failure that is not retryable), was
               cancelled by someone else, or returned a result its stage cannot use; the task is
               quarantined with the error. A task whose monitor fails on its last try ends failed
               while the children it spawned go on
    cancelled  the campaign stopped

A dropped or failed task is not replaced, and its subtree is not reached: its FEC ends partial. A
final task keeps its state; later events of its jobs change nothing, and the jobs it still has
are cancelled (its children's go on).

Events are processed once: the step of an event already in the task's progress is skipped, and so
is an event of a try other than the one that runs now, so a job with several terminal-looking
events (an expired lease, then a failure) is handled once.
"""

import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Set, Tuple

from sqlalchemy.orm import Session

from scenegems_tool.assurance.campaign.campaign_config import CampaignStep, InputItem, RetentionPolicy, replica_seed
from scenegems_tool.assurance.campaign.campaign_inputs import generated_class_spec, generated_replicas
from scenegems_tool.assurance.pipeline import retention
from scenegems_tool.assurance.pipeline.campaign_context import CampaignContext, CampaignContexts
from scenegems_tool.assurance.pipeline.generated_fecs import EdgeCaseGenerationResult, FoundFec, generated_fecs_of
from scenegems_tool.assurance.pipeline.payload_builder import PayloadError, run_seed
from scenegems_tool.assurance.pipeline.pipeline_queries import job_facts, job_record, unfinished_jobs_of_tasks
from scenegems_tool.assurance.pipeline.stage_graph import (
    EDGE_CASE_GENERATION_STEP,
    FIRST_STAGE_OF_STEP,
    GENERATION_MONITORS,
    SCENE_MONITOR_STEP,
    SCENE_STEP,
    TRAJECTORIES_MONITOR_STEP,
    TRAJECTORIES_STEP,
    Step,
    TaskProgress,
    TaskSpec,
    campaign_step,
    task_step,
    try_key,
)
from scenegems_tool.assurance.pipeline.verdicts import (
    RESULT_FIELD_ROLES,
    ResultError,
    is_sensitive,
    new_calibration_result,
    new_run_record,
    new_verdict,
    pending_from_live,
    pending_from_post_hoc,
    pending_unmonitored,
    record_references,
    release_job_references,
    step_roles,
)
from scenegems_tool.cluster.protocol.artifacts import ArtifactRef, is_reference
from scenegems_tool.cluster.protocol.jobs import JobState
from scenegems_tool.persistence.schema import ArtifactHolderKind, CampaignEventKind, JobEventKind, MonitorImplementation, PipelineStage, StepKind, TaskState, TryOutcome, VerdictState
from scenegems_tool.persistence.stores import EDGE_CASE_GENERATION_CLASS_ID, UNSET, AssuranceStores, NewTask, PipelineJobEvent, TaskConflict, TaskRecord

logger = logging.getLogger(__name__)

SUCCEEDED, FAILED, CANCELLED = "succeeded", "failed", "cancelled"
NO_LATER_STEP = "the campaign runs no step after the edge case generation"  # why the generated FECs of such a campaign are complete at once
# What an edge case generation's stop reason says about the FECs it returned
STOP_REASONS = {
    "exhausted": "every FEC within the scope",
    "unsatisfiable": "the specification has no model",
    "cap_reached": "the cap was reached, there may be more",
    "timeout": "the time limit ended the edge case generation, there may be more",
    "stopped": "the edge case generation was stopped, there may be more",
}
# Stop reasons of an edge case generation that found no FEC for which a new try, with a new seed, may find one: it was cut short
RETRIED_STOP_REASONS = ("timeout", "stopped")
TRY_OUTCOMES = {SUCCEEDED: TryOutcome.SUCCEEDED, FAILED: TryOutcome.FAILED, CANCELLED: TryOutcome.CANCELLED}
VERDICT_STEPS = {CampaignStep.SCENE_GENERATION: StepKind.SCENE, CampaignStep.TRAJECTORY_GENERATION: StepKind.TRAJECTORIES}


@dataclass
class StepOutbox:
    """What a step of the engine leaves to do after its transaction, and what it touched."""

    jobs_to_cancel: Dict[str, str] = field(default_factory=dict)  # job id to the reason
    touched_classes: Set[Tuple[str, str]] = field(default_factory=set)  # (campaign id, class id) whose tasks changed
    events_applied: int = 0
    tasks_started: int = 0

    def cancel(self, job_ids, reason: str) -> None:
        for job_id in job_ids:
            self.jobs_to_cancel.setdefault(job_id, reason)

    def snapshot(self) -> tuple:
        return dict(self.jobs_to_cancel), set(self.touched_classes), self.events_applied, self.tasks_started

    def restore(self, saved: tuple) -> None:
        jobs, touched, self.events_applied, self.tasks_started = saved
        self.jobs_to_cancel, self.touched_classes = dict(jobs), set(touched)


def _outcome_of(event: PipelineJobEvent) -> Optional[str]:
    """succeeded, failed or cancelled when the event ends its job; None for an expired lease that requeued it."""
    if event.kind == JobEventKind.SUCCEEDED:
        return SUCCEEDED
    if event.kind == JobEventKind.FAILED or (event.kind == JobEventKind.EXPIRED and event.job_state == JobState.FAILED):
        return FAILED
    if event.kind == JobEventKind.CANCELLED:
        return CANCELLED
    return None


def _retryable(event: PipelineJobEvent) -> bool:
    """Whether a new try may change how the job failed: an expired lease (a lost worker node) or a failure reported retryable (a timeout, an error); not a refused payload, a missing artifact or an attended run nobody started."""
    if event.kind == JobEventKind.EXPIRED:
        return True
    return event.kind == JobEventKind.FAILED and event.detail.get("retryable", True) is not False


class TaskMachine:
    def __init__(self, stores: AssuranceStores, session: Session, contexts: CampaignContexts, outbox: StepOutbox):
        self.stores = stores
        self.session = session
        self.contexts = contexts
        self.outbox = outbox
        self._judged: Optional[str] = None  # the job whose try the event being applied judged already

    # Starting tasks

    def start_roots(self, context: CampaignContext, planned: List[Tuple[str, TaskSpec]]) -> List[TaskRecord]:
        """Creates the planned root tasks (class id, task) with their seeds and inputs, and the intents of their first jobs."""
        if not planned:
            return []
        created = self.stores.tasks.create_tasks(context.campaign_id, [self._new_root(context, class_id, spec) for class_id, spec in planned], session=self.session)
        for task in created:
            self.outbox.touched_classes.add((context.campaign_id, task.class_id))
            try:
                due = self._root_jobs(context, task)
            except PayloadError as error:
                self.end(context, task, TaskState.FAILED, f"the {task.step.value.replace('_', ' ')} payload could not be built: {error}")
                continue
            self._intents(context, task, due)
        self.outbox.tasks_started += len(created)
        return created

    @staticmethod
    def _new_root(context: CampaignContext, class_id: str, spec: TaskSpec) -> NewTask:
        input_artifact, input_source = context.task_input(class_id)
        return NewTask(
            class_id=class_id,
            step=task_step(spec.step),
            replica_index=spec.replica_index,
            seed=context.config.case_seed(class_id, spec.replica_index),
            scope_index=spec.scope_index,
            run_index=spec.run_index,
            config_version=context.campaign.config_version,
            stage=FIRST_STAGE_OF_STEP[spec.step],
            input_artifact=input_artifact,
            input_source=input_source,
        )

    def _root_jobs(self, context: CampaignContext, task: TaskRecord) -> List[Tuple[Step, Dict[str, Any]]]:
        """The jobs a root task starts with, from its FEC's input: the edge case generation of its scope, a scene of the FEC, or an item's trajectories or runs."""
        builder, graph, step = context.builder, context.graph, campaign_step(task.step)
        if step == CampaignStep.EDGE_CASE_GENERATION:
            return [(EDGE_CASE_GENERATION_STEP, builder.edge_case_generation(task.seed, task.scope_index or 0))]
        if step == CampaignStep.SCENE_GENERATION:
            return [(SCENE_STEP, builder.scene_generation(task.class_id, context.content_hashes[task.class_id], task.seed, context.generated_fecs.get(task.class_id)))]
        item = context.input_of(task.class_id)
        if not isinstance(item, InputItem):
            raise PayloadError(f"FEC {task.class_id} has no input item")
        if step == CampaignStep.TRAJECTORY_GENERATION:
            return [(TRAJECTORIES_STEP, builder.trajectory_generation_of_item(task.seed, item))]
        return [(simulate, builder.simulation_of_item(task.seed, simulate.run_index, item, task.replica_index)) for simulate in graph.simulate_steps(task.run_index)]

    def _spawn(self, context: CampaignContext, parent: TaskRecord, result: Mapping[str, Any]) -> List[TaskRecord]:
        """The next step's replicas of a task whose output is usable, with the intents of their first jobs, in the same transaction."""
        specs = context.graph.children(campaign_step(parent.step))
        if not specs:
            return []
        children = [
            NewTask(
                class_id=parent.class_id,
                step=task_step(spec.step),
                replica_index=spec.replica_index,
                seed=replica_seed(parent.seed, spec.step, spec.replica_index),
                parent_id=parent.task_id,
                parent_path=parent.path,
                run_index=spec.run_index,
                config_version=parent.config_version,
                stage=FIRST_STAGE_OF_STEP[spec.step],
            )
            for spec in specs
        ]
        created = self.stores.tasks.create_tasks(context.campaign_id, children, session=self.session)
        for child in created:
            try:
                if child.step == task_step(CampaignStep.TRAJECTORY_GENERATION):
                    due = [(TRAJECTORIES_STEP, context.builder.trajectory_generation(child.seed, result))]
                else:
                    due = [(simulate, context.builder.simulation(child.seed, simulate.run_index, result, child.replica_index)) for simulate in context.graph.simulate_steps(child.run_index)]
            except PayloadError as error:
                self.end(context, child, TaskState.FAILED, f"the {child.step.value.replace('_', ' ')} payload could not be built: {error}")
                continue
            self._intents(context, child, due)
        self.outbox.tasks_started += len(created)
        return created

    # Events

    def apply(self, event: PipelineJobEvent) -> None:
        pipeline_job = event.pipeline_job
        outcome = _outcome_of(event)
        if outcome is None:
            return
        task = self.stores.tasks.get_task(pipeline_job.task_id, session=self.session)
        if task is None:
            return
        context = self.contexts.get(pipeline_job.campaign_id, self.session, task.config_version)
        if context is None:
            return
        self._judged = None
        if task.state.is_final:
            self._of_ended_task(context, task, event, outcome)
            return
        step = Step.of(pipeline_job.stage, pipeline_job.run_index, pipeline_job.repeat_index)
        progress = TaskProgress(task.progress)
        if progress.handled(step) or pipeline_job.try_index != progress.current_try(step):
            return  # a duplicate, or an event of an earlier try
        self.outbox.events_applied += 1
        progress.mark(step, outcome)
        if outcome != SUCCEEDED:
            self._unsuccessful(context, task, progress, step, event, outcome)
            return
        result = event.job_result or {}
        try:
            handler = {
                PipelineStage.GENERATE_EDGE_CASES: self._edge_cases_generated,
                PipelineStage.GENERATE_SCENE: self._scene_generated,
                PipelineStage.MONITOR_SCENE: self._generation_monitored,
                PipelineStage.GENERATE_TRAJECTORIES: self._trajectories_generated,
                PipelineStage.MONITOR_TRAJECTORIES: self._generation_monitored,
                PipelineStage.SIMULATE: self._simulated,
                PipelineStage.MONITOR: self._monitored,
                PipelineStage.CALIBRATE: self._calibrated,
            }[step.stage]
            handler(context, task, progress, step, event, result)
        except (ResultError, PayloadError) as error:
            reason = f"{step.name} job {event.job_id}: {error}"
            self._judge_once(event, TryOutcome.NO_USABLE_RESULT, reason)
            self.end(context, self._current(task), TaskState.FAILED, self._on_try(context, step, pipeline_job.try_index) + reason, progress)
            return
        self._judge_once(event, TryOutcome.SUCCEEDED)

    def _of_ended_task(self, context: CampaignContext, task: TaskRecord, event: PipelineJobEvent, outcome: str) -> None:
        """A job of an ended task: its results are not needed, unless the campaign keeps everything; its try is judged as it ended."""
        if outcome == SUCCEEDED and context.config.policy.retention != RetentionPolicy.ALL:
            release_job_references(self.stores, self.session, event.job_id)
        if event.pipeline_job.outcome is None:
            self._judge(event, TRY_OUTCOMES[outcome], None if outcome == SUCCEEDED else f"its task was {task.state.value} already")

    def _unsuccessful(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, outcome: str) -> None:
        """A job that failed or was cancelled: its next try while one may change it and its budget allows, else the task fails."""
        error = event.job_error or event.detail.get("reason") or "no error given"
        verb = "was cancelled" if outcome == CANCELLED else "failed"
        reason = f"{step.name} job {event.job_id} {verb}: {error}"
        if outcome == FAILED and _retryable(event) and self._start_over(context, task, progress, step, event, TryOutcome.FAILED, reason):
            return
        self._judge(event, TRY_OUTCOMES[outcome], reason)
        self.end(context, task, TaskState.FAILED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress)

    # Tries

    def _judge(self, event: PipelineJobEvent, outcome: TryOutcome, reason: Optional[str] = None) -> None:
        self.stores.pipeline.judge_try(event.job_id, outcome, reason, session=self.session)
        self._judged = event.job_id

    def _judge_once(self, event: PipelineJobEvent, outcome: TryOutcome, reason: Optional[str] = None) -> None:
        """Judges the event's try unless the handler of the event judged it already."""
        if self._judged != event.job_id:
            self._judge(event, outcome, reason)

    @staticmethod
    def _on_try(context: CampaignContext, step: Step, try_index: int) -> str:
        """How the reason of a try that ends its task starts: "on try n of m: " from format 4 on, nothing before."""
        if not context.config.has_step_tries:
            return ""
        return f"on try {try_index + 1} of {context.config.failure_budget_of(step.campaign_step) + 1}: "

    def _start_over(
        self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, outcome: TryOutcome, reason: str, result: Optional[Mapping[str, Any]] = None
    ) -> bool:
        """Starts the next try of the step's job when its step's failure budget allows one, judging this try; False, with nothing done, on the last try."""
        try_index = event.pipeline_job.try_index
        if try_index >= context.config.failure_budget_of(step.campaign_step):
            return False
        previous = job_record(self.session, event.job_id)
        if previous is None:
            return False
        next_try = try_index + 1
        key = try_key(event.pipeline_job.idempotency_key, next_try)
        submission = context.builder.retry_submission(step, previous, next_try, task.seed, key)
        self._judge(event, outcome, reason)
        self._keep_or_release(context, task, event, result or {}, try_index)
        progress.start_over(step, next_try)
        self._save(context, task, progress)
        self.stores.pipeline.add_intent(
            context.campaign_id,
            task.task_id,
            step.stage,
            key,
            run_index=step.run_index,
            repeat_index=step.repeat_index,
            submission=submission.model_dump(mode="json"),
            try_index=next_try,
            session=self.session,
        )
        logger.info("Task %s (%s): try %d of %s did not succeed (%s); try %d starts", task.task_id, context.scenario_name(task), try_index + 1, step.name, reason, next_try + 1)
        return True

    def _keep_or_release(self, context: CampaignContext, task: TaskRecord, event: PipelineJobEvent, result: Mapping[str, Any], try_index: int) -> None:
        """The outputs of a try another follows: held by the task as try:<t>:<role> under retention all, released otherwise."""
        if context.config.policy.retention != RetentionPolicy.ALL:
            release_job_references(self.stores, self.session, event.job_id)
            return
        if result:
            roles = {name: f"try:{try_index}:{RESULT_FIELD_ROLES.get(name, name)}" for name in result}
            record_references(self.stores, self.session, result, ArtifactHolderKind.TASK, task.task_id, context.campaign_id, event.job_id, roles)

    def _no_usable_result(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, reason: str, result: Mapping[str, Any]) -> bool:
        """A try whose job succeeded without a usable result: True when the job starts over; False on its last try, judged, for the caller to end the task."""
        if self._start_over(context, task, progress, step, event, TryOutcome.NO_USABLE_RESULT, reason, result):
            return True
        self._judge(event, TryOutcome.NO_USABLE_RESULT, reason)
        return False

    def _hold(self, context: CampaignContext, task: TaskRecord, event: PipelineJobEvent, result: Mapping[str, Any], roles: Optional[Mapping[str, str]] = None) -> Dict[str, str]:
        """The result's artifacts, held by the task from now on."""
        return record_references(self.stores, self.session, result, ArtifactHolderKind.TASK, task.task_id, context.campaign_id, event.job_id, roles or RESULT_FIELD_ROLES)

    # Handlers

    def _edge_cases_generated(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        """An edge case generation task's result: the FECs it found, held as its artifacts (roles functional_scenarios:<index>); the task is then ready, and its FECs join the campaign once it is complete (add_generated_fecs)."""
        if context.config.edge_case_generation is None:
            raise ResultError("the campaign has no edge_case_generation section")
        scenarios, fecs = result.get("functional_scenarios"), result.get("fecs")
        if not isinstance(scenarios, list) or not isinstance(fecs, list) or len(scenarios) != len(fecs):
            raise ResultError("the edge case generation returned no list of FECs with their functional scenarios")
        stop_reason = str(result.get("stop_reason") or "")
        outcome = STOP_REASONS.get(stop_reason, stop_reason or "no stop reason given")
        if not scenarios:
            message = f": {result['message']}" if result.get("message") else ""
            reason = f"the edge case generation found no FEC ({outcome}){message}"
            if stop_reason in RETRIED_STOP_REASONS:
                if self._no_usable_result(context, task, progress, step, event, reason, result):
                    return
            else:
                self._judge(event, TryOutcome.NO_USABLE_RESULT, reason)  # the same specification and scope give the same: no new try
            self.end(context, task, TaskState.DROPPED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress)
            return
        found = []
        for index, (scenario, counts) in enumerate(zip(scenarios, fecs)):
            if not is_reference(scenario):
                raise ResultError("the edge case generation's FECs were not stored as artifacts (the worker node has no artifact transport)")
            reference = scenario if isinstance(scenario, ArtifactRef) else ArtifactRef.model_validate(scenario)
            vessels, obstacles = int(counts.get("vessel_count", 0)), int(counts.get("obstacle_count", 0))
            if vessels < 1:
                raise ResultError(f"FEC {index} of the edge case generation declares no vessel (OS or TS), so no scene can be generated for it")
            found.append(FoundFec(sha256=reference.sha256, vessel_count=vessels, obstacle_count=obstacles, index=index).to_json())
        self._hold(context, task, event, result)
        progress.generated_fecs = found
        detail = {
            "generated_fecs": {
                "task_id": task.task_id,
                "scope_index": task.scope_index,
                "replica_index": task.replica_index,
                "fecs": len(found),
                "stop_reason": stop_reason,
                "complete": bool(result.get("complete")),
                "outcome": outcome,
            }
        }
        self.stores.campaigns.append_event(context.campaign_id, CampaignEventKind.NOTE, detail, class_id=task.class_id, session=self.session)
        self._save(context, task, progress)
        logger.info("Campaign %s: edge case generation task %s (scope %s, replica %s) found %d FECs (%s)", context.campaign_id, task.task_id, task.scope_index, task.replica_index, len(found), outcome)

    def _scene_generated(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        if not result.get("valid") or result.get("evaluation_data") is None:
            reason = "the scene generation found no valid scene"
            if self._no_usable_result(context, task, progress, step, event, reason, result):
                return
            roles = self._hold(context, task, event, result)
            self.end(context, task, TaskState.DROPPED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress, output_artifact=roles.get("scene", UNSET))
            return
        roles = self._hold(context, task, event, result)
        due = []
        if context.graph.scene_monitored:
            due.append((SCENE_MONITOR_STEP, context.builder.scene_monitoring(context.scenario_name(task), result)))
        task = self._save(context, task, progress, output_artifact=roles.get("scene", UNSET))
        self._intents(context, task, due)
        self._spawn(context, task, result)

    def _trajectories_generated(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        valid, complete = bool(result.get("valid")), bool(result.get("complete"))
        on_try = self._on_try(context, step, event.pipeline_job.try_index)
        if not valid or result.get("trajectory_data") is None:
            reason = "the trajectory generator found no trajectories" + (f": {result['error_message']}" if result.get("error_message") else "")
            if self._no_usable_result(context, task, progress, step, event, reason, result):
                return
            roles = self._hold(context, task, event, result)
            self.end(context, task, TaskState.DROPPED, on_try + reason, progress, output_artifact=roles.get("trajectory_data", UNSET), output_complete=False)
            return
        simulates = context.graph.runs_step(CampaignStep.SIMULATION)
        if not complete:
            reason = "the trajectory generator found no complete trajectories (its best path ends early or still fails a COLREGS rule)"
            if self._no_usable_result(context, task, progress, step, event, reason, result):
                return
            if simulates:
                roles = self._hold(context, task, event, result)
                self.end(context, task, TaskState.DROPPED, on_try + reason, progress, output_artifact=roles.get("trajectory_data", UNSET), output_complete=False)
                return
            self._judge(event, TryOutcome.SUCCEEDED, reason)  # the last step keeps the incomplete set: it is the task's output
        roles = self._hold(context, task, event, result)
        due = []
        if context.graph.trajectories_monitored:
            due.append((TRAJECTORIES_MONITOR_STEP, context.builder.trajectory_monitoring(context.scenario_name(task), result)))
        # The last step keeps a trajectory set that is not complete (the best path found), flagged
        task = self._save(context, task, progress, output_artifact=roles.get("trajectory_data", UNSET), output_complete=complete)
        self._intents(context, task, due)
        if complete:
            self._spawn(context, task, result)

    def _generation_monitored(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        """A scene or trajectory monitor's result: the task's pending verdict, and its frames held by the task."""
        step_kind = GENERATION_MONITORS[step.stage]
        pending = pending_from_post_hoc(result)
        self._hold(context, task, event, result, step_roles(step_kind))
        progress.set_step_verdict(step_kind, pending)
        self._save(context, task, progress)

    def _simulated(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        run_index, repeat_index = step.run_index, step.repeat_index
        run = context.graph.run(run_index)
        if result.get("trajectories") is None and (run.monitor == MonitorImplementation.POST_HOC or context.graph.needs_calibration(run_index)):
            raise ResultError("the simulation returned no trajectories")
        facts = job_facts(self.session, [event.job_id]).get(event.job_id)
        tier = (result.get("run_record") or {}).get("repeatability_tier") or context.graph.run_tier(run_index)
        parent = None if task.parent_id is None else self.stores.tasks.get_task(task.parent_id, session=self.session)
        record = self.stores.results.add_run_record(
            new_run_record(
                task_id=task.task_id,
                run_index=run_index,
                repeat_index=repeat_index,
                generator=self._generator(context),
                trajectories_complete=True if parent is None else bool(parent.output_complete),  # an input item's count as complete (taken as given)
                stack=context.stack(run_index),
                environment=context.environment(run_index),
                seed=run_seed(run, task.seed, task.replica_index),
                simulation_result=result,
                input_trajectories_hash=task.input_artifact if parent is None else parent.output_artifact,
                job_id=event.job_id,
                worker_node_id=facts.lease_owner if facts is not None else event.worker_node_id,
                fingerprints=facts.required_fingerprints if facts is not None else {},
                durations_s=facts.durations_s() if facts is not None else {},
                tier=tier,
            ),
            session=self.session,
        )
        record_references(self.stores, self.session, result, ArtifactHolderKind.RUN, record.run_record_id, context.campaign_id, event.job_id)
        progress.set_run_record(run_index, repeat_index, record.run_record_id)
        if repeat_index == 0:
            state = progress.run(run_index)
            state["tier"] = record.repeatability_tier
            if run.monitor == MonitorImplementation.LIVE:
                state["verdict"] = pending_from_live(result)
            elif run.monitor == MonitorImplementation.EMPTY:
                state["verdict"] = pending_unmonitored()
        due = []
        for next_step in context.graph.steps_after_simulation(progress, run_index, repeat_index):
            if next_step.stage == PipelineStage.MONITOR:
                due.append((next_step, context.builder.post_hoc_monitoring(context.scenario_name(task), result)))
            else:
                due.append((next_step, context.builder.calibration(context.scenario_name(task), context.stack(run_index), self._repeat_results(task, run_index, event.job_id, result))))
        task = self._save(context, task, progress)
        self._intents(context, task, due)

    def _monitored(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        pending = pending_from_post_hoc(result)
        run_record_id = progress.run_record_id(step.run_index, 0)
        if run_record_id is not None:
            record_references(self.stores, self.session, result, ArtifactHolderKind.RUN, run_record_id, context.campaign_id, event.job_id)
        progress.run(step.run_index)["verdict"] = pending
        self._save(context, task, progress)

    def _calibrated(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        calibration = new_calibration_result(result, context.stack(step.run_index), context.run_fingerprints(step.run_index), context.environment(step.run_index), context.campaign_id)
        stored = self.stores.calibrations.upsert(calibration, session=self.session)
        state = progress.run(step.run_index)
        state["calibrated"] = True
        state["calibration"] = {"calibration_id": stored.calibration_id, "exact": stored.exact, "deviation_bound_m": stored.deviation_bound_m}
        self._save(context, task, progress)

    def _repeat_results(self, task: TaskRecord, run_index: int, current_job_id: str, current: Mapping[str, Any]) -> List[Mapping[str, Any]]:
        """The simulation results of every repeat of the run, in repeat order."""
        latest: Dict[int, Any] = {}  # per repeat, its last try: the one that succeeded
        for job in self.stores.pipeline.pipeline_jobs_of_task(task.task_id, session=self.session):
            if job.stage == PipelineStage.SIMULATE and job.run_index == run_index and (job.repeat_index not in latest or job.try_index > latest[job.repeat_index].try_index):
                latest[job.repeat_index] = job
        jobs = list(latest.values())
        facts = job_facts(self.session, [job.job_id for job in jobs if job.job_id is not None and job.job_id != current_job_id])
        results = []
        for job in sorted(jobs, key=lambda job: job.repeat_index):
            result = current if job.job_id == current_job_id else (facts.get(job.job_id).result if job.job_id in facts else None)
            if result is None or result.get("trajectories") is None:
                raise ResultError(f"repeat {job.repeat_index} of run {run_index} has no trajectories to calibrate with")
            results.append(result)
        return results

    # Generated FECs

    def add_generated_fecs(self, context: CampaignContext) -> int:
        """Adds the FECs of the complete edge case generation tasks that have no class yet, a class each with found_by; returns how many.

        The classes are open when later steps run their tasks and complete at once otherwise. Called
        whenever the edge case generation class is decided, so the FECs of a task join as it completes, and
        those of a task that completed under an engine that still waited for all of them join too.
        """
        classes = self.stores.tasks.list_classes(context.campaign_id, session=self.session)
        joined = {finder["task_id"] for record in classes for finder in record.found_by or ()}
        replicas = generated_replicas(context.config)
        specs = []
        for task in self.stores.tasks.list_tasks(context.campaign_id, EDGE_CASE_GENERATION_CLASS_ID, [TaskState.COMPLETE], session=self.session):
            if task.task_id in joined:
                continue
            result = EdgeCaseGenerationResult(
                task_id=task.task_id,
                path=task.path,
                scope_index=task.scope_index or 0,
                replica_index=task.replica_index,
                fecs=tuple(FoundFec.from_json(fec) for fec in task.progress.get("generated_fecs") or ()),
            )
            specs += [
                generated_class_spec(fec.scope_index, fec.replica_index, fec.index, fec.sha256, fec.vessel_count, fec.obstacle_count, replicas, fec.found_by) for fec in generated_fecs_of(result)
            ]
        if not specs:
            return 0
        runs_on = context.graph.first_task_step is not None
        self.stores.tasks.add_classes(context.campaign_id, specs, closed_reason=None if runs_on else NO_LATER_STEP, session=self.session)
        self.contexts.forget_classes(context.campaign_id)
        logger.info("Campaign %s: %d generated FECs join", context.campaign_id, len(specs))
        return len(specs)

    # Ends

    def complete(self, context: CampaignContext, task: TaskRecord) -> TaskRecord:
        """Writes the ready task's verdict (when its step is judged), applies retention and completes it.

        An edge case generation task has no verdict and keeps its artifacts: the FECs it found become the campaign's classes.
        """
        step = campaign_step(task.step)
        if step == CampaignStep.EDGE_CASE_GENERATION:
            return self._finish(context, task, state=TaskState.COMPLETE, stage=PipelineStage.VERDICT, reason=None)
        progress = TaskProgress(task.progress)
        verdict_state: Optional[VerdictState] = None
        if step in VERDICT_STEPS and context.graph.needs_verdict(step):
            pending = progress.step_verdict(VERDICT_STEPS[step])
            if pending is None:
                raise ValueError(f"task {task.task_id} has no {VERDICT_STEPS[step].value} verdict")
            verdict_state = self.stores.results.add_verdict(new_verdict(task.task_id, 0, pending, None, False, step=VERDICT_STEPS[step]), session=self.session).state
        elif step == CampaignStep.SIMULATION:
            run_index = task.run_index
            pending = progress.pending_verdict(run_index)
            if pending is None:
                raise ValueError(f"task {task.task_id} has no verdict for run {run_index}")
            sensitive = is_sensitive(self.stores, self.session, progress.run(run_index).get("tier"), context.stack(run_index), context.run_fingerprints(run_index))
            verdict = self.stores.results.add_verdict(new_verdict(task.task_id, run_index, pending, progress.run_record_id(run_index, 0), sensitive), session=self.session)
            verdict_state = verdict.state
        retention.apply_on_completion(self.stores, self.session, context.config.policy.retention, task.task_id, verdict_state, progress.run_record_ids(), VERDICT_STEPS.get(step))
        return self._finish(context, task, state=TaskState.COMPLETE, stage=PipelineStage.VERDICT, reason=None)

    def cancel(self, context: CampaignContext, task: TaskRecord, reason: str) -> TaskRecord:
        moved = self.end(context, task, TaskState.CANCELLED, reason)
        retention.apply_on_cancel(self.stores, self.session, context.config.policy.retention, task.task_id, TaskProgress(task.progress).run_record_ids())
        return moved

    def end(self, context: CampaignContext, task: TaskRecord, state: TaskState, reason: str, progress: Optional[TaskProgress] = None, **fields: Any) -> TaskRecord:
        """Moves the task to a final state with its reason; its unfinished jobs (not its children's) are cancelled after the transaction."""
        if progress is not None:
            fields["progress"] = progress.to_json()
        self.outbox.cancel(unfinished_jobs_of_tasks(self.session, [task.task_id]), f"task {task.task_id} is {state.value}: {reason}")
        moved = self._finish(context, task, state=state, reason=reason, **fields)
        if state != TaskState.CANCELLED:
            logger.info("Task %s (%s) is %s: %s", task.task_id, context.scenario_name(task), state.value, reason)
        return moved

    def _finish(self, context: CampaignContext, task: TaskRecord, **changes: Any) -> TaskRecord:
        moved = self._move(task, **changes)
        self.outbox.touched_classes.add((context.campaign_id, task.class_id))
        self._subtree_ended(context, moved)
        return moved

    def _subtree_ended(self, context: CampaignContext, task: TaskRecord) -> None:
        """Retention of a trajectory task's trajectories once it is complete and its subtree has ended: checked when it or one of its children ends."""
        policy = context.config.policy.retention
        if policy == RetentionPolicy.ALL or context.graph.is_last(CampaignStep.TRAJECTORY_GENERATION):
            return
        trajectory_step = task_step(CampaignStep.TRAJECTORY_GENERATION)
        candidate = task if task.step == trajectory_step else None
        if candidate is None and task.parent_id is not None:
            parent = self.stores.tasks.get_task(task.parent_id, session=self.session)
            candidate = parent if parent is not None and parent.step == trajectory_step else None
        if candidate is None or candidate.state != TaskState.COMPLETE or self.stores.tasks.active_in_subtree(candidate, session=self.session):
            return
        outcomes = self.stores.tasks.subtree_outcomes(candidate, session=self.session)
        lost = any(state.is_lost for state, _ in outcomes)
        verdicts = [verdict for _, verdict in outcomes]
        for related in [candidate, *self.stores.tasks.ancestors_of(candidate, session=self.session)]:
            verdict = self.stores.results.verdict_of_task(related.task_id, session=self.session)
            verdicts.append(None if verdict is None else verdict.state)
        retention.apply_on_subtree(self.stores, self.session, policy, candidate.task_id, VerdictState.FAILED in verdicts, lost)

    # Helpers

    @staticmethod
    def _generator(context: CampaignContext):
        """The trajectory generator of the campaign's runs; None when their trajectories come from an input item."""
        return context.config.trajectories.generator if context.graph.runs_step(CampaignStep.TRAJECTORY_GENERATION) else None

    def _current(self, task: TaskRecord) -> TaskRecord:
        """The task as it is now in this transaction (a handler may have moved it)."""
        return self.stores.tasks.get_task(task.task_id, session=self.session) or task

    def _save(self, context: CampaignContext, task: TaskRecord, progress: TaskProgress, **fields: Any) -> TaskRecord:
        moved = self._move(task, stage=context.graph.stage_of(campaign_step(task.step), progress, task.run_index), progress=progress.to_json(), **fields)
        self.outbox.touched_classes.add((context.campaign_id, task.class_id))
        return moved

    def _move(self, task: TaskRecord, **changes: Any) -> TaskRecord:
        try:
            return self.stores.tasks.move_task(task.task_id, task.version, session=self.session, **changes)
        except TaskConflict as conflict:
            # Only the engine moves tasks, so the task changed earlier in this transaction; retry on its current version
            current = conflict.current
            if current is None or current.state.is_final:
                raise
            return self.stores.tasks.move_task(task.task_id, current.version, session=self.session, **changes)

    def _intents(self, context: CampaignContext, task: TaskRecord, due: List[Tuple[Step, Dict[str, Any]]]) -> bool:
        """Writes the intents of the due jobs, each checked first; an invalid payload fails the task and writes none (False)."""
        submissions = []
        for step, payload in due:
            key = step.idempotency_key(context.campaign_id, task.task_id)
            try:
                submissions.append((step, key, context.builder.submission(step, payload, key, context.pinned)))
            except PayloadError as error:
                self.end(context, task, TaskState.FAILED, f"the {step.name} payload is invalid: {error}")
                return False
        for step, key, submission in submissions:
            self.stores.pipeline.add_intent(
                context.campaign_id, task.task_id, step.stage, key, run_index=step.run_index, repeat_index=step.repeat_index, submission=submission.model_dump(mode="json"), session=self.session
            )
        return True
