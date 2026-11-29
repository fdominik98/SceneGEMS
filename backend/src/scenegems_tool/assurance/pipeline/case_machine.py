"""How a case moves: one job event at a time, in the engine's transaction, with optimistic versions.

The exploration case of a campaign that explores the design space (the one case of the class
exploration) starts at explore_design_space. When its job succeeds, every FEC it found
becomes a class explored/<index> of the campaign, pinned by its functional scenario artifact
(which the exploration case holds), with the quota of the config; the classes are open when
later steps run their cases and complete at once otherwise. The exploration case is then
ready and is completed without a verdict. An exploration that finds no FEC drops the case,
so its class ends partial and the campaign ends.

Every other case starts active at the stage of the first step cases run, from its input:
a catalog class's content, a functional scenario given as content or an explored FEC (generate_scene), an
item's scene (generate_trajectories) or an item's trajectories (simulate). An item case
records the item's hash and source (input_artifact, input_source); a scenario case the
scenario's hash. The case moves through the stage graph as its jobs succeed: each success
records what it produced (artifact references, run records, pending verdicts) in the case's
progress and writes the intents of the jobs that became due. A monitored scene or trajectory
set gets its monitor job beside the next step's job; the monitor's result is the step's
pending verdict. Every move goes through CaseStore.move_case with the version the case was
read at.

Tries (config format 4). Each job is one try of its task. A try fails when its job fails or
expires (a timeout, a lost worker node, an error that is retryable), or when the job succeeds
without a usable result: a scene that is not valid, trajectories that are not valid or not
complete, an exploration that found no FEC because its time ran out or it was stopped. While
the failure budget of the task's step (CampaignConfig.failure_budget_of, a monitor and a
calibration under the step they judge) allows another, the task starts over in the same case:
a new pipeline job and job (PayloadBuilder.retry_submission), with a new seed for a generation
task. A failure a new try cannot change starts no new try: a failure that is not retryable (a
refused payload, a missing artifact, an attended run nobody started), a cancel, an exploration
that ended exhausted or unsatisfiable. The engine judges every try when its job ends
(pipeline_job.outcome). The outputs of a try another follows are kept only under retention all
(held by the case as try:<t>:<role>). Before format 4 every budget is 0: a job has three
attempts with the same seed instead, and no task starts over.

A case leaves the pipeline early, on its task's last try (from format 4 on its reason then
starts with "on try n of m: "), as

    dropped    the scene is invalid, or the trajectory generator found no trajectory, or no
               complete one while a simulation follows (the reason is recorded;
               trajectories_complete says which); when trajectory generation is the last
               step, a valid but incomplete trajectory set (the best path found) completes
               the case with trajectories_complete false
    failed     a job ended failed (out of attempts or tries, or a failure that is not retryable), was
               cancelled by someone else, or returned a result its stage cannot use; the case
               is quarantined with the error
    cancelled  the campaign stopped, or the coverage controller cut it (above the quota)

A dropped or failed case is not replaced: its class ends partial when fewer than its quota of
cases complete. A final case keeps its state; later events of its jobs change nothing, and the
jobs it still has are cancelled.

Events are processed once: the step of an event already in the case's progress is skipped, and
so is an event of a try other than the one that runs now, so a job with several
terminal-looking events (an expired lease, then a failure) is handled once.
"""

import logging
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Set, Tuple

from sqlalchemy.orm import Session

from scenegems_tool.assurance.campaign.campaign_config import CampaignStep, InputItem, RetentionPolicy
from scenegems_tool.assurance.campaign.campaign_inputs import explored_class_spec
from scenegems_tool.assurance.pipeline import retention
from scenegems_tool.assurance.pipeline.campaign_context import CampaignContext, CampaignContexts
from scenegems_tool.assurance.pipeline.payload_builder import PayloadError
from scenegems_tool.assurance.pipeline.pipeline_queries import job_facts, job_record, unfinished_jobs_of_cases
from scenegems_tool.assurance.pipeline.stage_graph import EXPLORATION_STEP, GENERATION_MONITORS, SCENE_MONITOR_STEP, SCENE_STEP, TRAJECTORIES_MONITOR_STEP, TRAJECTORIES_STEP, CaseProgress, Step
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
from scenegems_tool.persistence.schema import (
    ArtifactHolderKind,
    CampaignEventKind,
    CaseState,
    JobEventKind,
    MonitorImplementation,
    PipelineStage,
    StepKind,
    TryOutcome,
    VerdictState,
)
from scenegems_tool.persistence.stores import EXPLORATION_CLASS_ID, UNSET, AssuranceStores, CaseConflict, CaseRecord, NewCase, PipelineJobEvent

logger = logging.getLogger(__name__)

SUCCEEDED, FAILED, CANCELLED = "succeeded", "failed", "cancelled"
NO_LATER_STEP = "the campaign runs no step after the exploration"  # why the explored FECs of such a campaign are complete at once
# What an exploration's stop reason says about the FECs it returned
STOP_REASONS = {
    "exhausted": "every FEC of the design space",
    "unsatisfiable": "the specification has no model",
    "cap_reached": "the cap was reached, there may be more",
    "timeout": "the time limit ended the exploration, there may be more",
    "stopped": "the exploration was stopped, there may be more",
}
# Stop reasons of an exploration that found no FEC for which a new try, with a new seed, may find one: it was cut short
RETRIED_STOP_REASONS = ("timeout", "stopped")
TRY_OUTCOMES = {SUCCEEDED: TryOutcome.SUCCEEDED, FAILED: TryOutcome.FAILED, CANCELLED: TryOutcome.CANCELLED}


@dataclass
class StepOutbox:
    """What a step of the engine leaves to do after its transaction, and what it touched."""

    jobs_to_cancel: Dict[str, str] = field(default_factory=dict)  # job id to the reason
    touched_classes: Set[Tuple[str, str]] = field(default_factory=set)  # (campaign id, class id) whose cases changed
    events_applied: int = 0
    cases_started: int = 0

    def cancel(self, job_ids, reason: str) -> None:
        for job_id in job_ids:
            self.jobs_to_cancel.setdefault(job_id, reason)

    def snapshot(self) -> tuple:
        return dict(self.jobs_to_cancel), set(self.touched_classes), self.events_applied, self.cases_started

    def restore(self, saved: tuple) -> None:
        jobs, touched, self.events_applied, self.cases_started = saved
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


class CaseMachine:
    def __init__(self, stores: AssuranceStores, session: Session, contexts: CampaignContexts, outbox: StepOutbox):
        self.stores = stores
        self.session = session
        self.contexts = contexts
        self.outbox = outbox
        self._judged: Optional[str] = None  # the job whose try the event being applied judged already

    # Starting cases

    def start_cases(self, context: CampaignContext, planned: List[Tuple[str, int]]) -> List[CaseRecord]:
        """Creates the planned cases (class id, index) with their seeds and inputs, and the intents of their first step's jobs."""
        if not planned:
            return []
        created = self.stores.cases.create_cases(context.campaign_id, [self._new_case(context, class_id, index) for class_id, index in planned], session=self.session)
        for case in created:
            self.outbox.touched_classes.add((context.campaign_id, case.class_id))
            try:
                self._intents(context, case, self._first_steps(context, case))
            except PayloadError as error:
                first = CampaignStep.DESIGN_SPACE_EXPLORATION if case.class_id == EXPLORATION_CLASS_ID else context.graph.first_case_step
                self.end(context, case, CaseState.FAILED, f"the {first.value.replace('_', ' ')} payload could not be built: {error}")
        self.outbox.cases_started += len(created)
        return created

    @staticmethod
    def _new_case(context: CampaignContext, class_id: str, index: int) -> NewCase:
        input_artifact, input_source = context.case_input(class_id)
        return NewCase(
            class_id=class_id,
            case_index=index,
            seed=context.config.case_seed(class_id, index),
            config_version=context.campaign.config_version,
            stage=context.graph.first_stage(class_id),
            input_artifact=input_artifact,
            input_source=input_source,
        )

    def _first_steps(self, context: CampaignContext, case: CaseRecord) -> List[Tuple[Step, Dict[str, Any]]]:
        """The jobs a new case starts with: the exploration's for the exploration case, else those of the first step cases run, from the case's input."""
        builder, graph = context.builder, context.graph
        if case.class_id == EXPLORATION_CLASS_ID and graph.explores:
            return [(EXPLORATION_STEP, builder.design_space_exploration(case.seed))]
        if graph.first_case_step == CampaignStep.SCENE_GENERATION:
            return [(SCENE_STEP, builder.scene_generation(case.class_id, context.content_hashes[case.class_id], case.seed, context.explored.get(case.class_id)))]
        item = context.input_of(case.class_id)
        if not isinstance(item, InputItem):
            raise PayloadError(f"FEC {case.class_id} has no input item")
        if graph.first_case_step == CampaignStep.TRAJECTORY_GENERATION:
            return [(TRAJECTORIES_STEP, builder.trajectory_generation_of_item(case.seed, item))]
        return [(simulate, builder.simulation_of_item(case.seed, simulate.run_index, item)) for simulate in graph.simulate_steps()]

    # Events

    def apply(self, event: PipelineJobEvent) -> None:
        pipeline_job = event.pipeline_job
        outcome = _outcome_of(event)
        if outcome is None:
            return
        case = self.stores.cases.get_case(pipeline_job.case_id, session=self.session)
        if case is None:
            return
        context = self.contexts.get(pipeline_job.campaign_id, self.session, case.config_version)
        if context is None:
            return
        self._judged = None
        if case.state.is_final:
            self._of_ended_case(context, case, event, outcome)
            return
        step = Step.of(pipeline_job.stage, pipeline_job.run_index, pipeline_job.repeat_index)
        progress = CaseProgress(case.progress)
        if progress.handled(step) or pipeline_job.try_index != progress.current_try(step):
            return  # a duplicate, or an event of an earlier try
        self.outbox.events_applied += 1
        progress.mark(step, outcome)
        if outcome != SUCCEEDED:
            self._unsuccessful(context, case, progress, step, event, outcome)
            return
        result = event.job_result or {}
        try:
            handler = {
                PipelineStage.EXPLORE_DESIGN_SPACE: self._design_space_explored,
                PipelineStage.GENERATE_SCENE: self._scene_generated,
                PipelineStage.MONITOR_SCENE: self._generation_monitored,
                PipelineStage.GENERATE_TRAJECTORIES: self._trajectories_generated,
                PipelineStage.MONITOR_TRAJECTORIES: self._generation_monitored,
                PipelineStage.SIMULATE: self._simulated,
                PipelineStage.MONITOR: self._monitored,
                PipelineStage.CALIBRATE: self._calibrated,
            }[step.stage]
            handler(context, case, progress, step, event, result)
        except (ResultError, PayloadError) as error:
            reason = f"{step.name} job {event.job_id}: {error}"
            self._judge_once(event, TryOutcome.NO_USABLE_RESULT, reason)
            self.end(context, case, CaseState.FAILED, self._on_try(context, step, pipeline_job.try_index) + reason, progress)
            return
        self._judge_once(event, TryOutcome.SUCCEEDED)

    def _of_ended_case(self, context: CampaignContext, case: CaseRecord, event: PipelineJobEvent, outcome: str) -> None:
        """A job of an ended case: its results are not needed, unless the campaign keeps everything; its try is judged as it ended."""
        if outcome == SUCCEEDED and context.config.policy.retention != RetentionPolicy.ALL:
            release_job_references(self.stores, self.session, event.job_id)
        if event.pipeline_job.outcome is None:
            self._judge(event, TRY_OUTCOMES[outcome], None if outcome == SUCCEEDED else f"its case was {case.state.value} already")

    def _unsuccessful(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, outcome: str) -> None:
        """A job that failed or was cancelled: the next try of its task while one may change it and its budget allows, else the case fails."""
        error = event.job_error or event.detail.get("reason") or "no error given"
        verb = "was cancelled" if outcome == CANCELLED else "failed"
        reason = f"{step.name} job {event.job_id} {verb}: {error}"
        if outcome == FAILED and _retryable(event) and self._start_over(context, case, progress, step, event, TryOutcome.FAILED, reason):
            return
        self._judge(event, TRY_OUTCOMES[outcome], reason)
        self.end(context, case, CaseState.FAILED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress)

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
        """How the reason of a try that ends its case starts: "on try n of m: " from format 4 on, nothing before."""
        if not context.config.has_step_tries:
            return ""
        return f"on try {try_index + 1} of {context.config.failure_budget_of(step.campaign_step) + 1}: "

    def _start_over(
        self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, outcome: TryOutcome, reason: str, result: Optional[Mapping[str, Any]] = None
    ) -> bool:
        """Starts the next try of the step's task when its step's failure budget allows one, judging this try; False, with nothing done, on the last try."""
        try_index = event.pipeline_job.try_index
        if try_index >= context.config.failure_budget_of(step.campaign_step):
            return False
        previous = job_record(self.session, event.job_id)
        if previous is None:
            return False
        next_try = try_index + 1
        key = step.idempotency_key(context.campaign_id, case.case_id, next_try)
        submission = context.builder.retry_submission(step, previous, next_try, case.seed, key)
        self._judge(event, outcome, reason)
        self._keep_or_release(context, case, event, result or {}, try_index)
        progress.start_over(step, next_try)
        if step.stage == PipelineStage.EXPLORE_DESIGN_SPACE:
            self._move(case, progress=progress.to_json())  # the exploration case stays at its one stage
            self.outbox.touched_classes.add((context.campaign_id, case.class_id))
        else:
            self._save(context, case, progress)
        self.stores.pipeline.add_intent(
            context.campaign_id,
            case.case_id,
            step.stage,
            key,
            run_index=step.run_index,
            repeat_index=step.repeat_index,
            submission=submission.model_dump(mode="json"),
            try_index=next_try,
            session=self.session,
        )
        logger.info("Case %s (%s): try %d of %s did not succeed (%s); try %d starts", case.case_id, context.scenario_name(case), try_index + 1, step.name, reason, next_try + 1)
        return True

    def _keep_or_release(self, context: CampaignContext, case: CaseRecord, event: PipelineJobEvent, result: Mapping[str, Any], try_index: int) -> None:
        """The outputs of a try another follows: held by the case as try:<t>:<role> under retention all, released otherwise."""
        if context.config.policy.retention != RetentionPolicy.ALL:
            release_job_references(self.stores, self.session, event.job_id)
            return
        if result:
            roles = {name: f"try:{try_index}:{RESULT_FIELD_ROLES.get(name, name)}" for name in result}
            record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id, roles)

    def _no_usable_result(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, reason: str, result: Mapping[str, Any]) -> bool:
        """A try whose job succeeded without a usable result: True when the task starts over; False on its last try, judged, for the caller to end the case."""
        if self._start_over(context, case, progress, step, event, TryOutcome.NO_USABLE_RESULT, reason, result):
            return True
        self._judge(event, TryOutcome.NO_USABLE_RESULT, reason)
        return False

    def _design_space_explored(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        """The exploration's result: one class per FEC found, pinned by its functional scenario artifact, and the exploration case ready."""
        section = context.config.design_space_exploration
        if section is None:
            raise ResultError("the campaign has no design_space_exploration section")
        scenarios, fecs = result.get("functional_scenarios"), result.get("fecs")
        if not isinstance(scenarios, list) or not isinstance(fecs, list) or len(scenarios) != len(fecs):
            raise ResultError("the exploration returned no list of FECs with their functional scenarios")
        stop_reason = str(result.get("stop_reason") or "")
        outcome = STOP_REASONS.get(stop_reason, stop_reason or "no stop reason given")
        if not scenarios:
            message = f": {result['message']}" if result.get("message") else ""
            reason = f"the exploration found no FEC ({outcome}){message}"
            if stop_reason in RETRIED_STOP_REASONS:
                if self._no_usable_result(context, case, progress, step, event, reason, result):
                    return
            else:
                self._judge(event, TryOutcome.NO_USABLE_RESULT, reason)  # the same specification and scope explore the same: no new try
            self.end(context, case, CaseState.DROPPED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress)
            return
        specs = []
        for index, (scenario, counts) in enumerate(zip(scenarios, fecs)):
            if not is_reference(scenario):
                raise ResultError("the exploration's FECs were not stored as artifacts (the worker node has no artifact transport)")
            reference = scenario if isinstance(scenario, ArtifactRef) else ArtifactRef.model_validate(scenario)
            vessels, obstacles = int(counts.get("vessel_count", 0)), int(counts.get("obstacle_count", 0))
            if vessels < 1:
                raise ResultError(f"FEC {index} of the exploration declares no vessel (OS or TS), so no scene can be generated for it")
            specs.append(explored_class_spec(index, reference.sha256, vessels, obstacles, section))
        # The exploration case holds every FEC's artifact (roles functional_scenarios:<index>), so the sweep keeps them
        record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
        runs_on = context.graph.first_case_step is not None
        self.stores.cases.add_classes(context.campaign_id, specs, closed_reason=None if runs_on else NO_LATER_STEP, session=self.session)
        self.contexts.forget_classes(context.campaign_id)
        detail = {"explored": {"fecs": len(specs), "stop_reason": stop_reason, "complete": bool(result.get("complete")), "outcome": outcome}}
        self.stores.campaigns.append_event(context.campaign_id, CampaignEventKind.NOTE, detail, class_id=case.class_id, session=self.session)
        self._move(case, stage=PipelineStage.VERDICT, progress=progress.to_json())
        self.outbox.touched_classes.add((context.campaign_id, case.class_id))
        logger.info("Campaign %s explored %d FECs (%s)", context.campaign_id, len(specs), outcome)

    def _scene_generated(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        if not result.get("valid") or result.get("evaluation_data") is None:
            reason = "the scene generation found no valid scene"
            if self._no_usable_result(context, case, progress, step, event, reason, result):
                return
            roles = record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
            self.end(context, case, CaseState.DROPPED, self._on_try(context, step, event.pipeline_job.try_index) + reason, progress, scene_artifact=roles.get("scene", UNSET))
            return
        roles = record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
        scene = roles.get("scene", UNSET)
        due = []
        if context.graph.scene_monitored:
            due.append((SCENE_MONITOR_STEP, context.builder.scene_monitoring(f"{context.scenario_name(case)}#scene", result)))
        if context.graph.runs_step(CampaignStep.TRAJECTORY_GENERATION):
            due.append((TRAJECTORIES_STEP, context.builder.trajectory_generation(case.seed, result)))
        case = self._save(context, case, progress, scene_artifact=scene)
        self._intents(context, case, due)

    def _trajectories_generated(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        valid, complete = bool(result.get("valid")), bool(result.get("complete"))
        on_try = self._on_try(context, step, event.pipeline_job.try_index)
        if not valid or result.get("trajectory_data") is None:
            reason = "the trajectory generator found no trajectories" + (f": {result['error_message']}" if result.get("error_message") else "")
            if self._no_usable_result(context, case, progress, step, event, reason, result):
                return
            roles = record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
            self.end(context, case, CaseState.DROPPED, on_try + reason, progress, trajectories_artifact=roles.get("trajectory_data", UNSET), trajectories_complete=False)
            return
        simulates = context.graph.runs_step(CampaignStep.SIMULATION)
        if not complete:
            reason = "the trajectory generator found no complete trajectories (its best path ends early or still fails a COLREGS rule)"
            if self._no_usable_result(context, case, progress, step, event, reason, result):
                return
            if simulates:
                roles = record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
                self.end(context, case, CaseState.DROPPED, on_try + reason, progress, trajectories_artifact=roles.get("trajectory_data", UNSET), trajectories_complete=False)
                return
            self._judge(event, TryOutcome.SUCCEEDED, reason)  # the last step keeps the incomplete set: it is the case's output
        roles = record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id)
        trajectories = roles.get("trajectory_data", UNSET)
        due = []
        if context.graph.trajectories_monitored:
            due.append((TRAJECTORIES_MONITOR_STEP, context.builder.trajectory_monitoring(f"{context.scenario_name(case)}#trajectories", result)))
        if simulates:
            due += [(simulate, context.builder.simulation(case.seed, simulate.run_index, result)) for simulate in context.graph.simulate_steps()]
        # The last step keeps a trajectory set that is not complete (the best path found), flagged
        case = self._save(context, case, progress, trajectories_artifact=trajectories, trajectories_complete=complete)
        self._intents(context, case, due)

    def _generation_monitored(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        """A scene or trajectory monitor's result: the step's pending verdict, and its frames held by the case."""
        step_kind = GENERATION_MONITORS[step.stage]
        pending = pending_from_post_hoc(result)
        record_references(self.stores, self.session, result, ArtifactHolderKind.CASE, case.case_id, context.campaign_id, event.job_id, step_roles(step_kind))
        progress.set_step_verdict(step_kind, pending)
        self._save(context, case, progress)

    def _simulated(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        run_index, repeat_index = step.run_index, step.repeat_index
        run = context.graph.run(run_index)
        if result.get("trajectories") is None and (run.monitor == MonitorImplementation.POST_HOC or context.graph.needs_calibration(run_index)):
            raise ResultError("the simulation returned no trajectories")
        facts = job_facts(self.session, [event.job_id]).get(event.job_id)
        tier = (result.get("run_record") or {}).get("repeatability_tier") or context.graph.run_tier(run_index)
        record = self.stores.results.add_run_record(
            new_run_record(
                case_id=case.case_id,
                run_index=run_index,
                repeat_index=repeat_index,
                generator=self._generator(context),
                trajectories_complete=self._trajectories_complete(context, case),
                stack=context.stack(run_index),
                environment=context.environment(run_index),
                seed=run.seed_for(case.seed),
                simulation_result=result,
                input_trajectories_hash=self._input_trajectories(context, case),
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
                due.append((next_step, context.builder.post_hoc_monitoring(f"{context.scenario_name(case)}#run{run_index}", result)))
            else:
                due.append((next_step, context.builder.calibration(context.scenario_name(case), context.stack(run_index), self._repeat_results(case, run_index, event.job_id, result))))
        case = self._save(context, case, progress)
        self._intents(context, case, due)

    def _monitored(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        pending = pending_from_post_hoc(result)
        run_record_id = progress.run_record_id(step.run_index, 0)
        if run_record_id is not None:
            record_references(self.stores, self.session, result, ArtifactHolderKind.RUN, run_record_id, context.campaign_id, event.job_id)
        progress.run(step.run_index)["verdict"] = pending
        self._save(context, case, progress)

    def _calibrated(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, step: Step, event: PipelineJobEvent, result: Mapping[str, Any]) -> None:
        calibration = new_calibration_result(result, context.stack(step.run_index), context.run_fingerprints(step.run_index), context.environment(step.run_index), context.campaign_id)
        stored = self.stores.calibrations.upsert(calibration, session=self.session)
        state = progress.run(step.run_index)
        state["calibrated"] = True
        state["calibration"] = {"calibration_id": stored.calibration_id, "exact": stored.exact, "deviation_bound_m": stored.deviation_bound_m}
        self._save(context, case, progress)

    def _repeat_results(self, case: CaseRecord, run_index: int, current_job_id: str, current: Mapping[str, Any]) -> List[Mapping[str, Any]]:
        """The simulation results of every repeat of the run, in repeat order."""
        latest: Dict[int, Any] = {}  # per repeat, its last try: the one that succeeded
        for job in self.stores.pipeline.pipeline_jobs_of_case(case.case_id, session=self.session):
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

    # Ends

    def complete(self, context: CampaignContext, case: CaseRecord) -> CaseRecord:
        """Writes the ready case's verdicts (of its monitored scene and trajectory steps, then of its runs), applies retention and completes it.

        The exploration case has no verdict and keeps its artifacts: the FECs it found are the campaign's classes.
        """
        if case.class_id == EXPLORATION_CLASS_ID and context.graph.explores:
            moved = self._move(case, state=CaseState.COMPLETE, stage=PipelineStage.VERDICT, reason=None)
            self.outbox.touched_classes.add((context.campaign_id, case.class_id))
            return moved
        progress = CaseProgress(case.progress)
        step_states: Dict[StepKind, VerdictState] = {}
        for step_kind in context.graph.monitored_steps():
            pending = progress.step_verdict(step_kind)
            if pending is None:
                raise ValueError(f"case {case.case_id} has no {step_kind.value} verdict")
            verdict = self.stores.results.add_verdict(new_verdict(case.case_id, 0, pending, None, False, step=step_kind), session=self.session)
            step_states[step_kind] = verdict.state
        states: Dict[int, VerdictState] = {}
        run_records: Dict[int, List[int]] = {}
        for run_index in range(len(context.graph.runs)):
            pending = progress.pending_verdict(run_index)
            if pending is None:
                raise ValueError(f"case {case.case_id} has no verdict for run {run_index}")
            tier = progress.run(run_index).get("tier")
            sensitive = is_sensitive(self.stores, self.session, tier, context.stack(run_index), context.run_fingerprints(run_index))
            verdict = self.stores.results.add_verdict(new_verdict(case.case_id, run_index, pending, progress.run_record_id(run_index, 0), sensitive), session=self.session)
            states[run_index] = verdict.state
            run_records[run_index] = sorted(progress.run(run_index).get("run_records", {}).values())
        keep_trajectories = context.graph.is_last(CampaignStep.TRAJECTORY_GENERATION)  # the campaign's output, like the scene
        retention.apply_on_verdicts(self.stores, self.session, context.config.policy.retention, case.case_id, states, run_records, step_states, keep_trajectories)
        moved = self._move(case, state=CaseState.COMPLETE, stage=PipelineStage.VERDICT, reason=None)
        self.outbox.touched_classes.add((context.campaign_id, case.class_id))
        return moved

    def cancel(self, context: CampaignContext, case: CaseRecord, reason: str) -> CaseRecord:
        moved = self.end(context, case, CaseState.CANCELLED, reason)
        policy: RetentionPolicy = context.config.policy.retention
        retention.apply_on_cancel(self.stores, self.session, policy, case.case_id, CaseProgress(case.progress).run_record_ids())
        return moved

    def end(self, context: CampaignContext, case: CaseRecord, state: CaseState, reason: str, progress: Optional[CaseProgress] = None, **fields: Any) -> CaseRecord:
        """Moves the case to a final state with its reason; its unfinished jobs are cancelled after the transaction."""
        if progress is not None:
            fields["progress"] = progress.to_json()
        moved = self._move(case, state=state, reason=reason, **fields)
        self.outbox.touched_classes.add((context.campaign_id, case.class_id))
        self.outbox.cancel(unfinished_jobs_of_cases(self.session, [case.case_id]), f"case {case.case_id} is {state.value}: {reason}")
        if state != CaseState.CANCELLED:
            logger.info("Case %s (%s) is %s: %s", case.case_id, context.scenario_name(case), state.value, reason)
        return moved

    # Helpers

    @staticmethod
    def _generator(context: CampaignContext):
        """The trajectory generator of the campaign's runs; None when their trajectories come from an input item."""
        return context.config.trajectories.generator if context.graph.runs_step(CampaignStep.TRAJECTORY_GENERATION) else None

    @staticmethod
    def _trajectories_complete(context: CampaignContext, case: CaseRecord) -> bool:
        """Whether the simulated trajectories were complete; an input item's count as complete (taken as given)."""
        return True if context.graph.first_step == CampaignStep.SIMULATION else bool(case.trajectories_complete)

    @staticmethod
    def _input_trajectories(context: CampaignContext, case: CaseRecord) -> Optional[str]:
        """The hash of the trajectories the runs simulate: the generated ones (None when inline), or the input item's."""
        return case.input_artifact if context.graph.first_step == CampaignStep.SIMULATION else case.trajectories_artifact

    def _save(self, context: CampaignContext, case: CaseRecord, progress: CaseProgress, **fields: Any) -> CaseRecord:
        moved = self._move(case, stage=context.graph.stage_of(progress), progress=progress.to_json(), **fields)
        self.outbox.touched_classes.add((context.campaign_id, case.class_id))
        return moved

    def _move(self, case: CaseRecord, **changes: Any) -> CaseRecord:
        try:
            return self.stores.cases.move_case(case.case_id, case.version, session=self.session, **changes)
        except CaseConflict as conflict:
            # Only the engine moves cases, so the case changed earlier in this transaction; retry on its current version
            current = conflict.current
            if current is None or current.state.is_final:
                raise
            return self.stores.cases.move_case(case.case_id, current.version, session=self.session, **changes)

    def _intents(self, context: CampaignContext, case: CaseRecord, due: List[Tuple[Step, Dict[str, Any]]]) -> bool:
        """Writes the intents of the due jobs, each checked first; an invalid payload fails the case and writes none (False)."""
        submissions = []
        for step, payload in due:
            key = step.idempotency_key(context.campaign_id, case.case_id)
            try:
                submissions.append((step, key, context.builder.submission(step, payload, key, context.pinned)))
            except PayloadError as error:
                self.end(context, case, CaseState.FAILED, f"the {step.name} payload is invalid: {error}")
                return False
        for step, key, submission in submissions:
            self.stores.pipeline.add_intent(
                context.campaign_id, case.case_id, step.stage, key, run_index=step.run_index, repeat_index=step.repeat_index, submission=submission.model_dump(mode="json"), session=self.session
            )
        return True
