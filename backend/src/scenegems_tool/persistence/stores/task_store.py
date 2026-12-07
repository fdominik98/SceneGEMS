"""Classes (FECs) and their trees of tasks: task creation, optimistic moves between stages and states, counts, outputs.

A class's counts follow its tasks of every step: every creation and every state change of a
task updates them in the same transaction (active tasks count as in flight, complete as
complete, dropped and failed as dropped, cancelled in none), so they never drift from the
tasks. recount_classes rebuilds them from the tasks, for checks after a restart.

A task is moved with the version it was read at. When another writer changed it since,
move_task raises TaskConflict and changes nothing. A final task (complete, dropped, failed,
cancelled) keeps its state; its other fields (progress, the output after retention) may still
change.

Tasks of a FEC form a tree: a root task (the first step's replica; the edge case generation's, per scope
and replica) has no parent, every other task the task of the step before that spawned it. The
path names a task within its FEC (2/1/0.3), so its ancestors are the tasks whose paths are
prefixes of its path and its descendants those whose paths start with its path and a slash.

A campaign that generates edge cases gets classes as each of its edge case generation tasks completes:
add_classes writes one class per FEC the task found (open when later steps run them, closed at once
otherwise), each with the edge case generation task that found it (found_by), and list_generated_fecs lists them.

The outputs of a step (list_task_outputs) are its tasks with what they made and their verdict: a
scene or trajectory task's own output, a simulation task's first repeat (the run its verdict
judges).

Every method takes an optional session (see store_session).
"""

from collections import Counter
from typing import Any, Collection, Dict, List, Optional, Sequence, Tuple

from sqlalchemy import and_, case, func, literal, select, update
from sqlalchemy.orm import Session, aliased, sessionmaker

from scenegems_tool.persistence.clock import Clock, utc_now
from scenegems_tool.persistence.schema import ArtifactRow, CampaignClassRow, CampaignClassState, CampaignTaskRow, PipelineJobRow, PipelineStage, RunRecordRow, TaskState, TaskStep, VerdictRow
from scenegems_tool.persistence.schema.artifact_tables import require_sha256_hex
from scenegems_tool.persistence.stores.campaign_records import (
    GENERATED_CLASS_PREFIX,
    PATH_SEPARATOR,
    ClassCounts,
    ClassRecord,
    ClassSpec,
    GeneratedFecRecord,
    NewTask,
    OutputArtifact,
    TaskOutputRecord,
    TaskRecord,
    path_key,
)
from scenegems_tool.persistence.stores.store_session import session_scope
from scenegems_tool.persistence.stores.task_output_query import NO_FILTER, TaskOutputFilter, TaskSort, apply_filter, sort_columns, tries_subquery, try_columns

# The class count each task state adds to; cancelled tasks count in none
COUNT_COLUMN_OF_STATE = {
    TaskState.ACTIVE: "in_flight_count",
    TaskState.COMPLETE: "complete_count",
    TaskState.DROPPED: "dropped_count",
    TaskState.FAILED: "dropped_count",
}
STEP_ORDER = tuple(TaskStep)  # the chain: edge case generation, scene generation, trajectory generation, simulation
TRAJECTORIES_POINTER = "/trajectories"  # where the trajectories are in a trajectory generation's trajectory data
STATE_LOG_ROLE = "state_log"  # the run record's artifact role of the simulated states
FIRST_REPEAT = 0  # the repeat of a simulation task its verdict judges


def step_order():
    """The chain position of a task's step, for ordering."""
    return case({step.value: index for index, step in enumerate(STEP_ORDER)}, value=CampaignTaskRow.step, else_=len(STEP_ORDER))


def ancestor_paths(path: str) -> List[str]:
    """The paths of a task's ancestors, root first: the prefixes of its path (2 and 2/1 for 2/1/0.3)."""
    segments = path.split(PATH_SEPARATOR)
    return [PATH_SEPARATOR.join(segments[:end]) for end in range(1, len(segments))]


class _Unset:
    def __repr__(self) -> str:
        return "UNSET"


UNSET: Any = _Unset()  # leaves a field of move_task as it is


def task_filtered(query, campaign_id: str, class_id: Optional[str] = None, states=None, stages=None, steps=None, parent_id: Any = UNSET):
    """The query narrowed to the campaign's tasks of one class, in some states, stages or steps, or of one parent (None: the roots)."""
    query = query.where(CampaignTaskRow.campaign_id == campaign_id)
    if class_id is not None:
        query = query.where(CampaignTaskRow.class_id == class_id)
    if states is not None:
        query = query.where(CampaignTaskRow.state.in_(list(states)))
    if stages is not None:
        query = query.where(CampaignTaskRow.stage.in_(list(stages)))
    if steps is not None:
        query = query.where(CampaignTaskRow.step.in_(list(steps)))
    if parent_id is not UNSET:
        query = query.where(CampaignTaskRow.parent_id.is_(None) if parent_id is None else CampaignTaskRow.parent_id == parent_id)
    return query


def output_hash_of(step: TaskStep):
    """The column of a step's output: the task's scene or trajectory data, or the state log of a simulation task's first repeat."""
    if step == TaskStep.SIMULATION:
        return RunRecordRow.artifacts[STATE_LOG_ROLE].astext
    return CampaignTaskRow.output_artifact


def task_outputs_query(columns, campaign_id: str, step: TaskStep, states=None, class_id: Optional[str] = None, parent_id: Any = UNSET, tries=None, narrowed: TaskOutputFilter = NO_FILTER):
    """The rows of a step's tasks with the given columns, joined (outer) with the first repeat's run record (simulation), the output's artifact record and the task's verdict.

    With tries (task_output_query.tries_subquery of the step) the rows are joined with their tries too, which the columns and narrowed may then name.
    """
    query = select(*columns).select_from(CampaignTaskRow)
    if step == TaskStep.SIMULATION:
        query = query.outerjoin(RunRecordRow, and_(RunRecordRow.task_id == CampaignTaskRow.id, RunRecordRow.repeat_index == FIRST_REPEAT))
    query = query.outerjoin(ArtifactRow, ArtifactRow.hash == output_hash_of(step)).outerjoin(VerdictRow, VerdictRow.task_id == CampaignTaskRow.id)
    if tries is not None:
        query = apply_filter(query.outerjoin(tries, tries.c.task_id == CampaignTaskRow.id), tries, narrowed)
    return task_filtered(query, campaign_id, class_id, states, None, [step], parent_id)


class UnknownClass(LookupError):
    pass


class UnknownTask(LookupError):
    pass


class ClassStateConflict(ValueError):
    pass


class TaskConflict(ValueError):
    """The task changed since it was read, or is not in the expected stage or state."""

    def __init__(self, message: str, current: Optional[TaskRecord]):
        super().__init__(message)
        self.current = current


def _check_move(row: CampaignTaskRow, expected_version: int, expected_stage: Optional[PipelineStage], expected_state: Optional[TaskState], new_state: TaskState) -> None:
    problem = None
    if row.version != expected_version:
        problem = f"is at version {row.version}, not {expected_version}"
    elif expected_stage is not None and row.stage != expected_stage:
        problem = f"is at stage {row.stage.value}, not {expected_stage.value}"
    elif expected_state is not None and row.state != expected_state:
        problem = f"is {row.state.value}, not {expected_state.value}"
    elif row.state.is_final and new_state != row.state:
        problem = f"is {row.state.value} and stays so"
    if problem is not None:
        raise TaskConflict(f"task {row.id} {problem}", TaskRecord.from_row(row))


class TaskStore:
    def __init__(self, session_factory: sessionmaker[Session], clock: Clock = utc_now):
        self._sessions = session_factory
        self._clock = clock

    # Classes

    def get_class(self, campaign_id: str, class_id: str, *, lock: bool = False, session: Optional[Session] = None) -> Optional[ClassRecord]:
        with session_scope(self._sessions, session) as scope:
            row = self._load_class(scope, campaign_id, class_id, lock)
            return None if row is None else ClassRecord.from_row(row)

    def list_classes(self, campaign_id: str, states: Optional[Collection[CampaignClassState]] = None, *, session: Optional[Session] = None) -> List[ClassRecord]:
        """The campaign's classes ordered by class id, optionally only those in the given states."""
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignClassRow).where(CampaignClassRow.campaign_id == campaign_id).order_by(CampaignClassRow.class_id)
            if states is not None:
                query = query.where(CampaignClassRow.state.in_(list(states)))
            return [ClassRecord.from_row(row) for row in scope.execute(query.execution_options(populate_existing=True)).scalars()]

    def set_class_state(
        self,
        campaign_id: str,
        class_id: str,
        state: CampaignClassState,
        reason: Optional[str] = None,
        expected: Optional[CampaignClassState] = None,
        *,
        session: Optional[Session] = None,
    ) -> ClassRecord:
        """Closes a class as complete, partial or abandoned (or sets the state it has). A closed class stays closed."""
        now = self._clock()
        with session_scope(self._sessions, session) as scope:
            row = self._require_class(scope, campaign_id, class_id, lock=True)
            if expected is not None and row.state != expected:
                raise ClassStateConflict(f"FEC {class_id} of campaign {campaign_id} is {row.state.value}, not {expected.value}")
            if row.state == state:
                return ClassRecord.from_row(row)
            if row.state != CampaignClassState.OPEN:
                raise ClassStateConflict(f"FEC {class_id} of campaign {campaign_id} is {row.state.value} and stays so")
            row.state = state
            row.state_reason = reason
            row.updated_at = now
            row.finished_at = now
            scope.flush()
            return ClassRecord.from_row(row)

    def class_counts_from_tasks(self, campaign_id: str, *, session: Optional[Session] = None) -> Dict[str, ClassCounts]:
        """Counts of every class of the campaign, counted from its tasks instead of read from the class."""
        with session_scope(self._sessions, session) as scope:
            counts: Dict[str, Dict[str, int]] = {class_id: {} for class_id in scope.execute(select(CampaignClassRow.class_id).where(CampaignClassRow.campaign_id == campaign_id)).scalars()}
            query = select(CampaignTaskRow.class_id, CampaignTaskRow.state, func.count()).where(CampaignTaskRow.campaign_id == campaign_id).group_by(CampaignTaskRow.class_id, CampaignTaskRow.state)
            for class_id, state, count in scope.execute(query):
                column = COUNT_COLUMN_OF_STATE.get(state)
                if column is not None:
                    counts[class_id][column] = counts[class_id].get(column, 0) + count
            return {
                class_id: ClassCounts(complete=values.get("complete_count", 0), dropped=values.get("dropped_count", 0), in_flight=values.get("in_flight_count", 0))
                for class_id, values in sorted(counts.items())
            }

    def recount_classes(self, campaign_id: str, *, session: Optional[Session] = None) -> List[ClassRecord]:
        """Sets the stored counts of every class from its tasks; returns the classes whose counts were off."""
        now = self._clock()
        with session_scope(self._sessions, session) as scope:
            counted = self.class_counts_from_tasks(campaign_id, session=scope)
            corrected = []
            rows = scope.execute(select(CampaignClassRow).where(CampaignClassRow.campaign_id == campaign_id).order_by(CampaignClassRow.class_id).with_for_update(key_share=True)).scalars()
            for row in rows:
                counts = counted.get(row.class_id, ClassCounts())
                if (row.complete_count, row.dropped_count, row.in_flight_count) != (counts.complete, counts.dropped, counts.in_flight):
                    row.complete_count, row.dropped_count, row.in_flight_count = counts.complete, counts.dropped, counts.in_flight
                    row.updated_at = now
                    corrected.append(row)
            scope.flush()
            return [ClassRecord.from_row(row) for row in corrected]

    def add_classes(self, campaign_id: str, classes: Sequence[ClassSpec], *, closed_reason: Optional[str] = None, session: Optional[Session] = None) -> List[ClassRecord]:
        """Adds classes to a campaign that exists: the FECs its edge case generation found.

        They are open and take tasks; with closed_reason they are complete at once, for a
        campaign that runs no step after the edge case generation. A class id the campaign has
        already violates the primary key.
        """
        for spec in classes:
            require_sha256_hex(spec.content_hash)
        now = self._clock()
        closed = closed_reason is not None
        with session_scope(self._sessions, session) as scope:
            rows = [
                CampaignClassRow(
                    campaign_id=campaign_id,
                    class_id=spec.class_id,
                    content_hash=spec.content_hash,
                    vessel_count=spec.vessel_count,
                    obstacle_count=spec.obstacle_count,
                    replicas=spec.replicas,
                    complete_count=0,
                    dropped_count=0,
                    in_flight_count=0,
                    state=CampaignClassState.COMPLETE if closed else CampaignClassState.OPEN,
                    state_reason=closed_reason,
                    found_by=None if spec.found_by is None else [dict(entry) for entry in spec.found_by],
                    created_at=now,
                    updated_at=now,
                    finished_at=now if closed else None,
                )
                for spec in classes
            ]
            scope.add_all(rows)
            scope.flush()
            return [ClassRecord.from_row(row) for row in rows]

    # Tasks

    def create_tasks(self, campaign_id: str, tasks: Sequence[NewTask], *, session: Optional[Session] = None) -> List[TaskRecord]:
        """Creates active tasks in open classes of the campaign; their classes count them in flight.

        Raises UnknownClass for a class the campaign does not have, ClassStateConflict for a
        closed one; a path taken already violates the unique constraint.
        """
        for task in tasks:
            if task.input_artifact is not None:
                require_sha256_hex(task.input_artifact)
        now = self._clock()
        with session_scope(self._sessions, session) as scope:
            for class_id in sorted({task.class_id for task in tasks}):
                row = self._require_class(scope, campaign_id, class_id, lock=True)
                if row.state != CampaignClassState.OPEN:
                    raise ClassStateConflict(f"FEC {class_id} of campaign {campaign_id} is {row.state.value}; it takes no new tasks")
            rows = [
                CampaignTaskRow(
                    campaign_id=campaign_id,
                    class_id=task.class_id,
                    step=task.step,
                    parent_id=task.parent_id,
                    path=task.path,
                    path_key=list(path_key(task.path)),
                    replica_index=task.replica_index,
                    scope_index=task.scope_index,
                    run_index=task.run_index,
                    seed=task.seed,
                    config_version=task.config_version,
                    stage=task.stage,
                    state=TaskState.ACTIVE,
                    version=1,
                    input_artifact=task.input_artifact,
                    input_source=None if task.input_source is None else dict(task.input_source),
                    progress={},
                    created_at=now,
                    updated_at=now,
                )
                for task in tasks
            ]
            scope.add_all(rows)
            scope.flush()
            # One update per class, in the order the classes were locked
            for class_id, created in sorted(Counter(row.class_id for row in rows).items()):
                self._count(scope, campaign_id, class_id, TaskState.ACTIVE, created, now)
            return [TaskRecord.from_row(row) for row in rows]

    def create_task(self, campaign_id: str, task: NewTask, *, session: Optional[Session] = None) -> TaskRecord:
        (record,) = self.create_tasks(campaign_id, [task], session=session)
        return record

    def get_task(self, task_id: int, *, session: Optional[Session] = None) -> Optional[TaskRecord]:
        with session_scope(self._sessions, session) as scope:
            row = scope.get(CampaignTaskRow, task_id, populate_existing=True)
            return None if row is None else TaskRecord.from_row(row)

    def find_task(self, campaign_id: str, class_id: str, path: str, *, session: Optional[Session] = None) -> Optional[TaskRecord]:
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow).where(CampaignTaskRow.campaign_id == campaign_id, CampaignTaskRow.class_id == class_id, CampaignTaskRow.path == path)
            row = scope.execute(query.execution_options(populate_existing=True)).scalar_one_or_none()
            return None if row is None else TaskRecord.from_row(row)

    def list_tasks(
        self,
        campaign_id: str,
        class_id: Optional[str] = None,
        states: Optional[Collection[TaskState]] = None,
        stages: Optional[Collection[PipelineStage]] = None,
        limit: Optional[int] = None,
        offset: int = 0,
        *,
        steps: Optional[Collection[TaskStep]] = None,
        parent_id: Any = UNSET,
        session: Optional[Session] = None,
    ) -> List[TaskRecord]:
        """Tasks of the campaign ordered by class, step and path, optionally of one class, in some states, stages or steps, or of one parent (None: the roots)."""
        with session_scope(self._sessions, session) as scope:
            query = self._task_filtered(select(CampaignTaskRow), campaign_id, class_id, states, stages, steps, parent_id)
            query = query.order_by(CampaignTaskRow.class_id, step_order(), CampaignTaskRow.path_key).offset(offset).limit(limit).execution_options(populate_existing=True)
            return [TaskRecord.from_row(row) for row in scope.execute(query).scalars()]

    def count_tasks(
        self,
        campaign_id: str,
        states: Optional[Collection[TaskState]] = None,
        *,
        class_id: Optional[str] = None,
        stages: Optional[Collection[PipelineStage]] = None,
        steps: Optional[Collection[TaskStep]] = None,
        parent_id: Any = UNSET,
        session: Optional[Session] = None,
    ) -> int:
        """How many tasks list_tasks would return for the same filters without a page."""
        with session_scope(self._sessions, session) as scope:
            query = self._task_filtered(select(func.count()).select_from(CampaignTaskRow), campaign_id, class_id, states, stages, steps, parent_id)
            return scope.execute(query).scalar_one()

    def started_roots(self, campaign_id: str, *, class_id: Optional[str] = None, session: Optional[Session] = None) -> Dict[str, int]:
        """Per class with root tasks, how many it started: the next one it starts is the next in its plan. With class_id, of that class alone."""
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow.class_id, func.count()).where(CampaignTaskRow.campaign_id == campaign_id, CampaignTaskRow.parent_id.is_(None))
            if class_id is not None:
                query = query.where(CampaignTaskRow.class_id == class_id)
            return {counted_class: count for counted_class, count in scope.execute(query.group_by(CampaignTaskRow.class_id))}

    def ancestors_of(self, task: TaskRecord, *, session: Optional[Session] = None) -> List[TaskRecord]:
        """The task's chain of parents, root first."""
        paths = ancestor_paths(task.path)
        if not paths:
            return []
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow).where(CampaignTaskRow.campaign_id == task.campaign_id, CampaignTaskRow.class_id == task.class_id, CampaignTaskRow.path.in_(paths))
            rows = scope.execute(query.order_by(func.cardinality(CampaignTaskRow.path_key)).execution_options(populate_existing=True)).scalars()
            return [TaskRecord.from_row(row) for row in rows]

    def children_of(self, task_id: int, *, session: Optional[Session] = None) -> List[TaskRecord]:
        """The tasks the task spawned, in path order."""
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow).where(CampaignTaskRow.parent_id == task_id).order_by(CampaignTaskRow.path_key).execution_options(populate_existing=True)
            return [TaskRecord.from_row(row) for row in scope.execute(query).scalars()]

    def active_in_subtree(self, task: TaskRecord, *, session: Optional[Session] = None) -> int:
        """How many of the task's descendants are active."""
        with session_scope(self._sessions, session) as scope:
            query = select(func.count()).select_from(CampaignTaskRow).where(self._descendants(task), CampaignTaskRow.state == TaskState.ACTIVE)
            return scope.execute(query).scalar_one()

    def subtree_outcomes(self, task: TaskRecord, *, session: Optional[Session] = None) -> List[Tuple[TaskState, Optional[Any]]]:
        """The state and the verdict state (None without a verdict) of each of the task's descendants, in path order."""
        with session_scope(self._sessions, session) as scope:
            query = (
                select(CampaignTaskRow.state, VerdictRow.state)
                .select_from(CampaignTaskRow)
                .outerjoin(VerdictRow, VerdictRow.task_id == CampaignTaskRow.id)
                .where(self._descendants(task))
                .order_by(CampaignTaskRow.path_key)
            )
            return [(state, verdict_state) for state, verdict_state in scope.execute(query)]

    def move_task(
        self,
        task_id: int,
        expected_version: int,
        *,
        stage: Optional[PipelineStage] = None,
        state: Optional[TaskState] = None,
        expected_stage: Optional[PipelineStage] = None,
        expected_state: Optional[TaskState] = None,
        output_artifact: Any = UNSET,
        output_complete: Any = UNSET,
        progress: Any = UNSET,
        reason: Any = UNSET,
        session: Optional[Session] = None,
    ) -> TaskRecord:
        """Moves the task to a stage and state and sets the given fields, if it is still at expected_version.

        stage and state default to the task's own; fields left UNSET keep their value.
        Raises UnknownTask, or TaskConflict when the version, expected_stage or
        expected_state do not match, or when a final task would change its state.
        """
        now = self._clock()
        with session_scope(self._sessions, session) as scope:
            row = scope.execute(select(CampaignTaskRow).where(CampaignTaskRow.id == task_id).with_for_update(key_share=True).execution_options(populate_existing=True)).scalar_one_or_none()
            if row is None:
                raise UnknownTask(task_id)
            new_state = row.state if state is None else state
            _check_move(row, expected_version, expected_stage, expected_state, new_state)
            if stage is not None:
                row.stage = stage
            if output_artifact is not UNSET:
                row.output_artifact = None if output_artifact is None else require_sha256_hex(output_artifact)
            for name, value in (("output_complete", output_complete), ("progress", progress), ("reason", reason)):
                if value is not UNSET:
                    setattr(row, name, dict(value) if name == "progress" else value)
            if new_state != row.state:
                self._count(scope, row.campaign_id, row.class_id, row.state, -1, now)
                self._count(scope, row.campaign_id, row.class_id, new_state, 1, now)
                row.state = new_state
                if new_state.is_final:
                    row.finished_at = now
            row.version += 1
            row.updated_at = now
            scope.flush()
            return TaskRecord.from_row(row)

    def step_counts(self, campaign_id: str, *, class_id: Optional[str] = None, session: Optional[Session] = None) -> Dict[str, Dict[TaskStep, Dict[TaskState, int]]]:
        """Per class with tasks, its tasks by step and state. With class_id, of that class alone."""
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow.class_id, CampaignTaskRow.step, CampaignTaskRow.state, func.count()).where(CampaignTaskRow.campaign_id == campaign_id)
            if class_id is not None:
                query = query.where(CampaignTaskRow.class_id == class_id)
            counts: Dict[str, Dict[TaskStep, Dict[TaskState, int]]] = {}
            for counted_class, step, state, count in scope.execute(query.group_by(CampaignTaskRow.class_id, CampaignTaskRow.step, CampaignTaskRow.state)):
                counts.setdefault(counted_class, {}).setdefault(step, {})[state] = count
            return counts

    # Outputs

    def list_task_outputs(
        self,
        campaign_id: str,
        step: TaskStep,
        states: Optional[Collection[TaskState]] = None,
        class_id: Optional[str] = None,
        limit: Optional[int] = 100,
        offset: int = 0,
        *,
        parent_id: Any = UNSET,
        narrowed: TaskOutputFilter = NO_FILTER,
        sort: TaskSort = "path",
        descending: bool = False,
        session: Optional[Session] = None,
    ) -> List[TaskOutputRecord]:
        """The tasks of one step with their outputs, verdicts, tries and runtimes; optionally in some states, of one class or of one parent, narrowed and sorted (task_output_query), by class and path unless sorted otherwise."""
        with session_scope(self._sessions, session) as scope:
            tries = tries_subquery(step)
            query = task_outputs_query(self._output_columns(step, tries), campaign_id, step, states, class_id, parent_id, tries, narrowed)
            query = query.order_by(*sort_columns(sort, descending, tries)).offset(offset).limit(limit)
            return [self._output(step, values) for values in scope.execute(query.execution_options(populate_existing=True))]

    def count_task_outputs(
        self,
        campaign_id: str,
        step: TaskStep,
        states: Optional[Collection[TaskState]] = None,
        class_id: Optional[str] = None,
        *,
        parent_id: Any = UNSET,
        narrowed: TaskOutputFilter = NO_FILTER,
        session: Optional[Session] = None,
    ) -> int:
        """How many rows list_task_outputs would return for the same filters without a page."""
        with session_scope(self._sessions, session) as scope:
            if narrowed.is_empty:
                query = self._task_filtered(select(func.count()).select_from(CampaignTaskRow), campaign_id, class_id, states, None, [step], parent_id)
            else:
                query = task_outputs_query([func.count()], campaign_id, step, states, class_id, parent_id, tries_subquery(step), narrowed)
            return scope.execute(query).scalar_one()

    def job_ids_of_tasks(self, task_ids: Collection[int], *, session: Optional[Session] = None) -> Dict[int, List[str]]:
        """Per task, the ids of the jobs of every stage and try that were submitted for it, oldest first; a task without one has an empty list."""
        jobs: Dict[int, List[str]] = {task_id: [] for task_id in task_ids}
        if not jobs:
            return jobs
        with session_scope(self._sessions, session) as scope:
            query = select(PipelineJobRow.task_id, PipelineJobRow.job_id).where(PipelineJobRow.task_id.in_(list(jobs)), PipelineJobRow.job_id.is_not(None)).order_by(PipelineJobRow.id)
            for task_id, job_id in scope.execute(query):
                jobs[task_id].append(job_id)
        return jobs

    def task_names(self, campaign_id: str, *, session: Optional[Session] = None) -> Dict[int, Tuple[str, str, TaskStep]]:
        """Per task of the campaign, its FEC, path and step: what names a task's outputs in an export."""
        with session_scope(self._sessions, session) as scope:
            query = select(CampaignTaskRow.id, CampaignTaskRow.class_id, CampaignTaskRow.path, CampaignTaskRow.step).where(CampaignTaskRow.campaign_id == campaign_id)
            return {task_id: (class_id, path, step) for task_id, class_id, path, step in scope.execute(query)}

    def list_generated_fecs(self, campaign_id: str, limit: Optional[int] = 100, offset: int = 0, *, session: Optional[Session] = None) -> List[GeneratedFecRecord]:
        """The FECs an edge case generation found, ordered by class id: one row per generated class, with its functional scenario's artifact and found_by."""
        with session_scope(self._sessions, session) as scope:
            query = (
                self._generated(select(CampaignClassRow, ArtifactRow.size_bytes, ArtifactRow.kind, ArtifactRow.media_type), campaign_id)
                .outerjoin(ArtifactRow, ArtifactRow.hash == CampaignClassRow.content_hash)
                .order_by(CampaignClassRow.class_id)
                .offset(offset)
                .limit(limit)
            )
            generated_fecs = []
            for row, size_bytes, kind, media_type in scope.execute(query.execution_options(populate_existing=True)):
                record = ClassRecord.from_row(row)
                artifact = OutputArtifact(sha256=row.content_hash, size_bytes=size_bytes, kind=kind, media_type=media_type)
                generated_fecs.append(GeneratedFecRecord(record=record, artifact=artifact, found_by=record.found_by or ()))
            return generated_fecs

    def count_generated_fecs(self, campaign_id: str, *, session: Optional[Session] = None) -> int:
        """How many FECs the campaign's edge case generation found."""
        with session_scope(self._sessions, session) as scope:
            return scope.execute(self._generated(select(func.count()).select_from(CampaignClassRow), campaign_id)).scalar_one()

    # Helpers

    @staticmethod
    def _descendants(task: TaskRecord):
        return and_(CampaignTaskRow.campaign_id == task.campaign_id, CampaignTaskRow.class_id == task.class_id, CampaignTaskRow.path.startswith(task.path + PATH_SEPARATOR, autoescape=True))

    @staticmethod
    def _generated(query, campaign_id: str):
        return query.where(CampaignClassRow.campaign_id == campaign_id, CampaignClassRow.class_id.startswith(GENERATED_CLASS_PREFIX, autoescape=True))

    @staticmethod
    def _output_columns(step: TaskStep, tries) -> list:
        columns = [
            CampaignTaskRow,
            ArtifactRow.size_bytes.label("size_bytes"),
            ArtifactRow.kind.label("artifact_kind"),
            ArtifactRow.media_type.label("media_type"),
            VerdictRow.state.label("verdict_state"),
            VerdictRow.failed_rules.label("failed_rules"),
            VerdictRow.first_failure_time_s.label("first_failure_time_s"),
            VerdictRow.encounters.label("encounters"),
            VerdictRow.encounter_roles.label("encounter_roles"),
            VerdictRow.monitor.label("verdict_monitor"),
            VerdictRow.sensitive.label("verdict_sensitive"),
            VerdictRow.early_stop_time_s.label("early_stop_time_s"),
            VerdictRow.margin.label("margin"),
            *try_columns(tries),
        ]
        if step == TaskStep.SIMULATION:
            counted = aliased(RunRecordRow)  # the outer query joins RunRecordRow too: correlate the task alone
            repeats = select(func.count()).select_from(counted).where(counted.task_id == CampaignTaskRow.id).correlate(CampaignTaskRow).scalar_subquery()
            columns += [
                RunRecordRow.id.label("run_record_id"),
                output_hash_of(step).label("output_hash"),
                RunRecordRow.trajectories_complete.label("run_trajectories_complete"),
                repeats.label("repeats"),
            ]
        else:
            columns += [output_hash_of(step).label("output_hash"), literal(None).label("run_record_id"), literal(0).label("repeats")]
        return columns

    @staticmethod
    def _output(step: TaskStep, values) -> TaskOutputRecord:
        task = TaskRecord.from_row(values[0])
        output_hash = values.output_hash
        artifact = None
        if output_hash is not None:
            pointer = TRAJECTORIES_POINTER if step == TaskStep.TRAJECTORY_GENERATION else None
            artifact = OutputArtifact(sha256=output_hash, size_bytes=values.size_bytes, kind=values.artifact_kind, media_type=values.media_type, pointer=pointer)
        if step == TaskStep.SIMULATION:
            valid, complete = output_hash is not None, values.run_trajectories_complete
        elif step == TaskStep.EDGE_CASE_GENERATION:
            valid, complete = task.state == TaskState.COMPLETE, None
        else:
            valid = output_hash is not None and task.state != TaskState.DROPPED
            complete = task.output_complete if step == TaskStep.TRAJECTORY_GENERATION else None
        return TaskOutputRecord(
            task=task,
            artifact=artifact,
            valid=valid,
            complete=complete,
            run_record_id=values.run_record_id,
            repeats=int(values.repeats or 0),
            verdict_state=values.verdict_state,
            failed_rules=tuple(values.failed_rules or ()),
            first_failure_time_s=values.first_failure_time_s,
            encounters=values.encounters,
            encounter_roles=values.encounter_roles,
            verdict_monitor=values.verdict_monitor,
            sensitive=values.verdict_sensitive,
            early_stop_time_s=values.early_stop_time_s,
            margin=values.margin,
            tries=int(values.tries or 0),
            last_try=int(values.last_try or 0),
            started_at=values.started_at,
            finished_at=values.finished_at,
            runtime_s=None if values.runtime_s is None else float(values.runtime_s),
        )

    @staticmethod
    def _task_filtered(query, campaign_id: str, class_id: Optional[str], states, stages, steps, parent_id: Any = UNSET):
        return task_filtered(query, campaign_id, class_id, states, stages, steps, parent_id)

    @staticmethod
    def _count(session: Session, campaign_id: str, class_id: str, state: TaskState, delta: int, now) -> None:
        column = COUNT_COLUMN_OF_STATE.get(state)
        if column is None:
            return
        counter = getattr(CampaignClassRow, column)
        session.execute(
            update(CampaignClassRow)
            .where(CampaignClassRow.campaign_id == campaign_id, CampaignClassRow.class_id == class_id)
            .values({column: counter + delta, "updated_at": now})
            .execution_options(synchronize_session=False)
        )

    @staticmethod
    def _load_class(session: Session, campaign_id: str, class_id: str, lock: bool = False) -> Optional[CampaignClassRow]:
        query = select(CampaignClassRow).where(CampaignClassRow.campaign_id == campaign_id, CampaignClassRow.class_id == class_id).execution_options(populate_existing=True)
        if lock:
            query = query.with_for_update(key_share=True)
        return session.execute(query).scalar_one_or_none()

    def _require_class(self, session: Session, campaign_id: str, class_id: str, lock: bool = False) -> CampaignClassRow:
        row = self._load_class(session, campaign_id, class_id, lock)
        if row is None:
            raise UnknownClass(f"campaign {campaign_id} has no FEC {class_id}")
        return row
