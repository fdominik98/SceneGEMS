"""Campaign tasks: a tree of tasks per FEC replaces the cases.

From this revision on a campaign runs tasks (campaign_task): one replica of one step for one
FEC, with its own seed and tries. The first step's tasks are the roots; a task that succeeds
spawns the next step's replicas. Pipeline jobs, run records and verdicts belong to a task
(task_id), a verdict to exactly one; artifact references held by a case are held by a task
(holder kind task). campaign_class.quota becomes replicas (the root tasks a FEC starts), and an
explored FEC records the exploration tasks that found it (found_by).

Up refuses a database that holds a campaign with a format 4 config version: an engine before
this revision ran such a campaign on cases, which do not split into replicas. Delete those
campaigns first. Every other case becomes its chain of tasks, as formats 1 to 3 run from now on:

    exploration case   one exploration task (scope 0, replica 0), path 0.0
    scene generation   a root task, replica = the case index, path <index>
    trajectories       its child, replica 0 (path <index>/0), or the root of an item campaign
    simulation         one task per run config, replica 0 (path <index>/0/<run>.0), or roots <run>.<index>

Every task keeps the case seed (replica 0 keeps its parent's seed), its config version, its
part of the progress (its jobs' steps and tries, its run, its pending verdict) and its stage. A
task beyond the root exists when the case wrote a job for it. Active cases split into active
tasks, so a paused or running campaign goes on. A complete case gives complete tasks. Of a case
that dropped, failed or was cancelled, the task where it ended takes the case's state and
reason (the deepest task for a drop; for a failure the first task in chain order with a failed
or cancelled job, else the first unfinished one); every other task is complete when it has
finished and needs no verdict, and cancelled otherwise ("its case was <state> before it was
judged"). Pipeline jobs, run records (by run), verdicts (by step and run) and the case's
artifact references move to their task: a reference by its role (scene, scene_frames;
trajectory_data, trajectory_frames; functional_scenarios:<i>), an earlier try's (try:<t>:<role>)
and any other by the job whose result names it. An input source naming a case names the task of
its step instead; an explored FEC records the exploration task as found_by. The class counts are
counted again from the tasks. Idempotency keys stay as they are.

Down deletes the campaigns with a format 4 config version and rebuilds one case per chain: the
tasks of a FEC with the same root replica (case index = that replica, seed = the root's). Its
state is complete when every task is, active while one is, else the state and reason of the
first lost task in chain order (cancelled when none is lost); its stage is the stage of its
first unfinished task (verdict when none is); its progress merges its tasks'. Pipeline jobs, run
records, verdicts, references and input sources go back to the cases; replicas becomes quota.

Revision ID: 0019
Revises: 0018
Create Date: 2026-11-30
"""

import json
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

import sqlalchemy as sa
from alembic import context, op
from sqlalchemy.dialects import postgresql

revision: str = "0019"
down_revision: Union[str, Sequence[str], None] = "0018"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Enum values as of this revision; a later revision that adds a value replaces the constraint.
TASK_STATES = ("active", "complete", "dropped", "failed", "cancelled")
TASK_STEPS = ("design_space_exploration", "scene_generation", "trajectory_generation", "simulation")
PIPELINE_STAGES = ("explore_design_space", "generate_scene", "monitor_scene", "generate_trajectories", "monitor_trajectories", "simulate", "monitor", "calibrate", "verdict")
PREVIOUS_ARTIFACT_HOLDER_KINDS = ("campaign", "case", "run", "job", "calibration", "upload")
ARTIFACT_HOLDER_KINDS = ("campaign", "task", "run", "job", "calibration", "upload")

TRIES_FORMAT = 4  # the first config format with replicas per step (assurance/campaign/campaign_config.py)
DEFAULT_STEPS = ("scene_generation", "trajectory_generation", "simulation")  # a format 1 config's
EXPLORATION, SCENE, TRAJECTORIES, SIMULATION = TASK_STEPS
SHA256_HEX = "'^[0-9a-f]{64}$'"
NEWER_CONFIGS = "SELECT DISTINCT campaign_id FROM campaign_config_version WHERE COALESCE((config->>'format')::int, 1) >= 4"
# Up stops, in SQL so the rendered script stops too, while a campaign with a format 4 config exists
REFUSE_FORMAT_4 = (
    "DO $$ DECLARE newer text; BEGIN"
    f" SELECT string_agg(campaign_id, ', ' ORDER BY campaign_id) INTO newer FROM ({NEWER_CONFIGS}) AS ids;"
    " IF newer IS NOT NULL THEN RAISE EXCEPTION USING MESSAGE = 'revision 0019 splits cases into tasks; the campaigns with a format 4 config ran on cases, which do not split"
    " into replicas, so delete them before upgrading: ' || newer; END IF; END $$"
)
# The rendered script splits no case: it upgrades a database without cases (run the upgrade online for one with cases)
REFUSE_CASES = "DO $$ BEGIN IF EXISTS (SELECT 1 FROM scenario_case) THEN RAISE EXCEPTION 'revision 0019 splits cases in Python: run it online, not from rendered SQL'; END IF; END $$"
REFUSE_TASKS = "DO $$ BEGIN IF EXISTS (SELECT 1 FROM campaign_task) THEN RAISE EXCEPTION 'revision 0019 rebuilds cases in Python: run its downgrade online, not from rendered SQL'; END IF; END $$"

# The stages of each step's task and the stage its main job runs at
STAGES_OF_STEP = {
    EXPLORATION: ("explore_design_space",),
    SCENE: ("generate_scene", "monitor_scene"),
    TRAJECTORIES: ("generate_trajectories", "monitor_trajectories"),
    SIMULATION: ("simulate", "monitor", "calibrate"),
}
STEP_OF_STAGE = {stage: step for step, stages in STAGES_OF_STEP.items() for stage in stages}
VERDICT_STEP_OF = {"scene": SCENE, "trajectories": TRAJECTORIES, "simulation": SIMULATION}  # a verdict's step to its task's step
ROLE_STEPS = {"scene": SCENE, "scene_frames": SCENE, "trajectory_data": TRAJECTORIES, "trajectory_frames": TRAJECTORIES, "functional_scenarios": EXPLORATION}
TRY_ROLE_PREFIX = "try:"


def _one_of(column: str, values: Sequence[str]) -> str:
    return f"{column} IN ({', '.join(repr(value) for value in values)})"


def _sha256(column: str) -> str:
    return f"{column} IS NULL OR {column} ~ {SHA256_HEX}"


def _timestamp() -> sa.DateTime:
    return sa.DateTime(timezone=True)


def _replace_check(table: str, name: str, condition: str) -> None:
    op.drop_constraint(name, table, type_="check")
    op.create_check_constraint(name, table, condition)


# The config as the migration reads it: the stored JSON, every default as the config model fills it in


class StoredConfig:
    def __init__(self, config: Optional[Dict[str, Any]]):
        config = config or {}
        self.steps: Tuple[str, ...] = tuple(config.get("steps") or DEFAULT_STEPS)
        self.case_steps = tuple(step for step in self.steps if step != EXPLORATION)
        runs = (config.get("execution") or {}).get("runs") or [{}]
        self.runs: Tuple[Dict[str, Any], ...] = tuple(runs) if SIMULATION in self.steps else ()
        self.scene_monitored = SCENE in self.steps and (config.get("scene_generation") or {}).get("monitor", "empty") == "post_hoc"
        self.trajectories_monitored = TRAJECTORIES in self.steps and (config.get("trajectories") or {}).get("monitor", "empty") == "post_hoc"

    def repeats(self, run_index: int) -> int:
        return int(self.runs[run_index].get("repeats", 1)) if run_index < len(self.runs) else 1

    def run_monitor(self, run_index: int) -> str:
        return str(self.runs[run_index].get("monitor", "post_hoc")) if run_index < len(self.runs) else "post_hoc"


class TaskPlan:
    """One task a case splits into, before it is written."""

    def __init__(self, key: str, step: str, parent: Optional["TaskPlan"], replica: int, scope_index: Optional[int] = None, run_index: Optional[int] = None):
        self.key, self.step, self.parent, self.replica = key, step, parent, replica
        self.scope_index, self.run_index = scope_index, run_index
        segment = f"{scope_index}.{replica}" if scope_index is not None else (f"{run_index}.{replica}" if run_index is not None else str(replica))
        self.path = segment if parent is None else f"{parent.path}/{segment}"
        self.progress: Dict[str, Any] = {}
        self.stage = STAGES_OF_STEP[step][0]
        self.state = "active"
        self.reason: Optional[str] = None
        self.done = False  # its jobs are through and its verdict, if it needs one, is pending
        self.needs_verdict = False
        self.task_id: Optional[int] = None

    @property
    def path_key(self) -> List[int]:
        return [int(number) for segment in self.path.split("/") for number in segment.split(".")]


def _task_key(step: str, run_index: Optional[int] = None) -> str:
    return f"{SIMULATION}:{run_index}" if step == SIMULATION else step


def _progress_of(progress: Dict[str, Any], step: str, run_index: Optional[int]) -> Dict[str, Any]:
    """The part of a case's progress that belongs to one task: its jobs' steps and tries, its run, its pending verdict."""

    def belongs(name: str) -> bool:
        parts = name.split(":")
        if STEP_OF_STAGE.get(parts[0]) != step:
            return False
        return step != SIMULATION or (len(parts) > 1 and parts[1] == str(run_index))

    part: Dict[str, Any] = {"steps": {name: outcome for name, outcome in (progress.get("steps") or {}).items() if belongs(name)}, "runs": {}}
    if step == SIMULATION and str(run_index) in (progress.get("runs") or {}):
        part["runs"] = {str(run_index): dict(progress["runs"][str(run_index)])}
    verdict_step = {SCENE: "scene", TRAJECTORIES: "trajectories"}.get(step)
    if verdict_step is not None and verdict_step in (progress.get("verdicts") or {}):
        part["verdicts"] = {verdict_step: dict(progress["verdicts"][verdict_step])}
    tries = {name: value for name, value in (progress.get("tries") or {}).items() if belongs(name)}
    if tries:
        part["tries"] = tries
    return part


def _judge(plan: TaskPlan, config: StoredConfig) -> None:
    """The task's stage, whether it finished its jobs and whether it needs a verdict, from its progress."""
    steps = plan.progress.get("steps") or {}
    verdicts = plan.progress.get("verdicts") or {}
    if plan.step == EXPLORATION:
        plan.done = "explore_design_space" in steps
        plan.stage = "verdict" if plan.done else "explore_design_space"
        return
    if plan.step in (SCENE, TRAJECTORIES):
        main, monitor = STAGES_OF_STEP[plan.step]
        monitored = config.scene_monitored if plan.step == SCENE else config.trajectories_monitored
        plan.needs_verdict = monitored
        verdict = verdicts.get("scene" if plan.step == SCENE else "trajectories")
        if main not in steps:
            plan.stage = main
        elif monitored and monitor not in steps:
            plan.stage = monitor
        else:
            plan.stage = "verdict"
        plan.done = main in steps and (not monitored or verdict is not None)
        return
    run_index = plan.run_index or 0
    run = (plan.progress.get("runs") or {}).get(str(run_index), {})
    repeats = config.repeats(run_index)
    simulated = all(f"simulate:{run_index}:{repeat}" in steps for repeat in range(repeats))
    plan.needs_verdict = True
    if not simulated:
        plan.stage = "simulate"
    elif config.run_monitor(run_index) == "post_hoc" and f"monitor:{run_index}" not in steps:
        plan.stage = "monitor"
    elif repeats > 1 and f"calibrate:{run_index}" not in steps:
        plan.stage = "calibrate"
    else:
        plan.stage = "verdict"
    plan.done = "verdict" in run and (repeats <= 1 or bool(run.get("calibrated")))


def split_case(case: Dict[str, Any], config: StoredConfig, job_keys: set) -> List[TaskPlan]:
    """The tasks a case becomes, parents first, with their states; job_keys are the task keys the case wrote jobs for."""
    progress = case["progress"] or {}
    index = case["case_index"]
    plans: List[TaskPlan] = []
    if case["class_id"] == "exploration" and EXPLORATION in config.steps:
        plans.append(TaskPlan(EXPLORATION, EXPLORATION, None, index, scope_index=0))
    elif config.case_steps:
        first = config.case_steps[0]
        parent: Optional[TaskPlan] = None
        if first == SIMULATION:
            plans += [TaskPlan(_task_key(SIMULATION, run), SIMULATION, None, index, run_index=run) for run in range(len(config.runs))]
        else:
            parent = TaskPlan(first, first, None, index)
            plans.append(parent)
            simulated = any(key.startswith(f"{SIMULATION}:") for key in job_keys)  # a run implies the trajectories it ran
            if first == SCENE and TRAJECTORIES in config.case_steps and (TRAJECTORIES in job_keys or simulated):
                parent = TaskPlan(TRAJECTORIES, TRAJECTORIES, parent, 0)
                plans.append(parent)
            if parent.step == TRAJECTORIES and SIMULATION in config.case_steps:
                plans += [TaskPlan(_task_key(SIMULATION, run), SIMULATION, parent, 0, run_index=run) for run in range(len(config.runs)) if _task_key(SIMULATION, run) in job_keys]
    for plan in plans:
        plan.progress = _progress_of(progress, plan.step, plan.run_index)
        _judge(plan, config)
    _set_states(case, plans)
    return plans


def _set_states(case: Dict[str, Any], plans: List[TaskPlan]) -> None:
    state, reason = case["state"], case["reason"]
    if not plans or state == "active":
        return
    if state == "complete":
        for plan in plans:
            plan.state, plan.stage = "complete", "verdict"
        return
    ended: Optional[TaskPlan] = None
    if state == "dropped":
        ended = plans[-1] if plans[-1].step != SIMULATION else next((plan for plan in reversed(plans) if plan.step != SIMULATION), plans[-1])
    elif state == "failed":
        ended = next((plan for plan in plans if any(outcome in ("failed", "cancelled") for outcome in (plan.progress.get("steps") or {}).values())), None)
        ended = ended or next((plan for plan in plans if not plan.done), None) or plans[-1]
    for plan in plans:
        if plan is ended:
            plan.state, plan.reason = state, reason
        elif plan.done and not plan.needs_verdict:
            plan.state, plan.stage = "complete", "verdict"
        else:
            plan.state, plan.reason = "cancelled", f"its case was {state} before it was judged: {reason}"


def _job_task_key(stage: str, run_index: Optional[int]) -> str:
    return _task_key(STEP_OF_STAGE[stage], run_index)


def _reference_step(role: str) -> Optional[str]:
    """The step whose task holds a reference of this role, when the role says it (an earlier try's role by the role it carries)."""
    if role.startswith(TRY_ROLE_PREFIX):
        role = role.split(":", 2)[2] if role.count(":") >= 2 else role
    return ROLE_STEPS.get(role.split(":", 1)[0])


def upgrade() -> None:
    op.execute(REFUSE_FORMAT_4)
    op.create_table(
        "campaign_task",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=True), nullable=False),
        sa.Column("campaign_id", sa.String(36), nullable=False),
        sa.Column("class_id", sa.String(256), nullable=False),
        sa.Column("step", sa.String(32), nullable=False),
        sa.Column("parent_id", sa.BigInteger(), nullable=True),
        sa.Column("path", sa.String(256), nullable=False),
        sa.Column("path_key", postgresql.ARRAY(sa.Integer()), nullable=False),
        sa.Column("replica_index", sa.Integer(), nullable=False),
        sa.Column("scope_index", sa.Integer(), nullable=True),
        sa.Column("run_index", sa.Integer(), nullable=True),
        sa.Column("seed", sa.BigInteger(), nullable=False),
        sa.Column("config_version", sa.Integer(), nullable=False),
        sa.Column("stage", sa.String(32), nullable=False),
        sa.Column("state", sa.String(32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("input_artifact", sa.String(64), nullable=True),
        sa.Column("input_source", postgresql.JSONB(), nullable=True),
        sa.Column("output_artifact", sa.String(64), nullable=True),
        sa.Column("output_complete", sa.Boolean(), nullable=True),
        sa.Column("progress", postgresql.JSONB(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("created_at", _timestamp(), nullable=False),
        sa.Column("updated_at", _timestamp(), nullable=False),
        sa.Column("finished_at", _timestamp(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_campaign_task"),
        sa.ForeignKeyConstraint(["campaign_id"], ["campaign.id"], name="fk_campaign_task_campaign_id_campaign", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["campaign_id", "class_id"], ["campaign_class.campaign_id", "campaign_class.class_id"], name="fk_campaign_task_campaign_class", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["parent_id"], ["campaign_task.id"], name="fk_campaign_task_parent_id_campaign_task", ondelete="CASCADE"),
        sa.UniqueConstraint("campaign_id", "class_id", "path", name="uq_campaign_task_campaign_id_class_id_path"),
        sa.CheckConstraint(_one_of("step", TASK_STEPS), name="ck_campaign_task_step"),
        sa.CheckConstraint(_one_of("stage", PIPELINE_STAGES), name="ck_campaign_task_stage"),
        sa.CheckConstraint(_one_of("state", TASK_STATES), name="ck_campaign_task_state"),
        sa.CheckConstraint("replica_index >= 0", name="ck_campaign_task_replica_index_not_negative"),
        sa.CheckConstraint("seed >= 0", name="ck_campaign_task_seed_not_negative"),
        sa.CheckConstraint("version >= 1", name="ck_campaign_task_version_positive"),
        sa.CheckConstraint("(step = 'design_space_exploration') = (scope_index IS NOT NULL)", name="ck_campaign_task_scope_of_an_exploration"),
        sa.CheckConstraint("(step = 'simulation') = (run_index IS NOT NULL)", name="ck_campaign_task_run_of_a_simulation"),
        sa.CheckConstraint("(scope_index IS NULL OR scope_index >= 0) AND (run_index IS NULL OR run_index >= 0)", name="ck_campaign_task_indexes_not_negative"),
        sa.CheckConstraint(_sha256("output_artifact"), name="ck_campaign_task_output_artifact_is_sha256_hex"),
        sa.CheckConstraint(_sha256("input_artifact"), name="ck_campaign_task_input_artifact_is_sha256_hex"),
        sa.CheckConstraint("(state = 'active') = (finished_at IS NULL)", name="ck_campaign_task_finished_when_final"),
    )
    op.create_index("ix_campaign_task_campaign_id_state", "campaign_task", ["campaign_id", "state"])
    op.create_index("ix_campaign_task_campaign_id_step_class_id", "campaign_task", ["campaign_id", "step", "class_id"])
    op.create_index("ix_campaign_task_parent_id", "campaign_task", ["parent_id"])
    for table in ("pipeline_job", "run_record", "verdict"):
        op.add_column(table, sa.Column("task_id", sa.BigInteger(), nullable=True))
    op.add_column("campaign_class", sa.Column("found_by", postgresql.JSONB(none_as_null=True), nullable=True))
    op.drop_constraint("ck_campaign_class_quota_positive", "campaign_class", type_="check")
    op.alter_column("campaign_class", "quota", new_column_name="replicas")
    op.create_check_constraint("ck_campaign_class_replicas_positive", "campaign_class", "replicas >= 1")
    op.drop_constraint("ck_campaign_class_case_counts_not_negative", "campaign_class", type_="check")
    op.create_check_constraint("ck_campaign_class_task_counts_not_negative", "campaign_class", "complete_count >= 0 AND dropped_count >= 0 AND in_flight_count >= 0")
    if context.is_offline_mode():
        op.execute(REFUSE_CASES)
    else:
        _split_cases(op.get_bind())
    for table in ("pipeline_job", "run_record", "verdict"):
        op.alter_column(table, "task_id", nullable=False)
        op.create_foreign_key(f"fk_{table}_task_id_campaign_task", table, "campaign_task", ["task_id"], ["id"], ondelete="CASCADE")
        op.drop_column(table, "case_id")  # its foreign key, index and unique constraints go with it
    op.create_index("ix_pipeline_job_task_id", "pipeline_job", ["task_id"])
    op.create_unique_constraint("uq_run_record_task_id_repeat_index", "run_record", ["task_id", "repeat_index"])
    op.create_unique_constraint("uq_verdict_task_id", "verdict", ["task_id"])
    op.drop_table("scenario_case")


def _task_keys_of_cases(bind) -> Dict[int, set]:
    """Per case, the keys of the tasks its pipeline jobs, run records and verdicts belong to."""
    jobs: Dict[int, set] = {}
    for row in bind.execute(sa.text("SELECT case_id, stage, run_index FROM pipeline_job")):
        jobs.setdefault(row.case_id, set()).add(_job_task_key(row.stage, row.run_index))
    # A run recorded without a pipeline job (a live session's) and a verdict need their task too
    for row in bind.execute(sa.text("SELECT case_id, run_index FROM run_record")):
        jobs.setdefault(row.case_id, set()).add(_task_key(SIMULATION, row.run_index))
    for row in bind.execute(sa.text("SELECT case_id, step, run_index FROM verdict")):
        jobs.setdefault(row.case_id, set()).add(_task_key(VERDICT_STEP_OF[row.step], row.run_index))
    return jobs


def _task_values(case: Dict[str, Any], plan: "TaskPlan") -> Dict[str, Any]:
    """The row of a task the case splits into: the root takes the case's input, a scene or trajectory task its output."""
    root = plan.parent is None
    output_artifact, output_complete = None, None
    if plan.step == SCENE:
        output_artifact = case["scene_artifact"]
    elif plan.step == TRAJECTORIES:
        output_artifact, output_complete = case["trajectories_artifact"], case["trajectories_complete"]
    return {
        "campaign_id": case["campaign_id"],
        "class_id": case["class_id"],
        "step": plan.step,
        "parent_id": None if root else plan.parent.task_id,
        "path": plan.path,
        "path_key": plan.path_key,
        "replica_index": plan.replica,
        "scope_index": plan.scope_index,
        "run_index": plan.run_index,
        "seed": case["seed"],
        "config_version": case["config_version"],
        "stage": plan.stage,
        "state": plan.state,
        "input_artifact": case["input_artifact"] if root else None,
        "input_source": json.dumps(case["input_source"]) if root and case["input_source"] is not None else None,
        "output_artifact": output_artifact,
        "output_complete": output_complete,
        "progress": json.dumps(plan.progress),
        "reason": plan.reason,
        "created_at": case["created_at"],
        "updated_at": case["updated_at"],
        "finished_at": None if plan.state == "active" else (case["finished_at"] or case["updated_at"]),
    }


def _split_cases(bind) -> None:
    """Writes every case's tasks and moves the case's rows and references to them."""
    configs = {(row.campaign_id, row.version): StoredConfig(row.config) for row in bind.execute(sa.text("SELECT campaign_id, version, config FROM campaign_config_version"))}
    jobs = _task_keys_of_cases(bind)
    tasks: Dict[Tuple[int, str], int] = {}  # (case id, task key) to task id
    exploration_tasks: Dict[str, TaskPlan] = {}  # campaign id to its exploration task
    insert = sa.text(
        "INSERT INTO campaign_task (campaign_id, class_id, step, parent_id, path, path_key, replica_index, scope_index, run_index, seed, config_version, stage, state,"
        " version, input_artifact, input_source, output_artifact, output_complete, progress, reason, created_at, updated_at, finished_at)"
        " VALUES (:campaign_id, :class_id, :step, :parent_id, :path, :path_key, :replica_index, :scope_index, :run_index, :seed, :config_version, :stage, :state,"
        " 1, :input_artifact, CAST(:input_source AS jsonb), :output_artifact, :output_complete, CAST(:progress AS jsonb), :reason, :created_at, :updated_at, :finished_at) RETURNING id"
    ).bindparams(sa.bindparam("path_key", type_=postgresql.ARRAY(sa.Integer())))
    for case in bind.execute(sa.text("SELECT * FROM scenario_case ORDER BY id")).mappings():
        config = configs.get((case["campaign_id"], case["config_version"])) or StoredConfig(None)
        for plan in split_case(dict(case), config, jobs.get(case["id"], set())):
            plan.task_id = bind.execute(insert, _task_values(dict(case), plan)).scalar_one()
            tasks[(case["id"], plan.key)] = plan.task_id
            if plan.step == EXPLORATION:
                exploration_tasks[case["campaign_id"]] = plan
    op.execute("CREATE TEMPORARY TABLE task_of_case (case_id bigint, task_key text, task_id bigint) ON COMMIT DROP")
    if tasks:
        bind.execute(
            sa.text("INSERT INTO task_of_case (case_id, task_key, task_id) VALUES (:case_id, :task_key, :task_id)"), [{"case_id": c, "task_key": k, "task_id": t} for (c, k), t in tasks.items()]
        )
    simulation_key = f"'{SIMULATION}:' || "
    stage_key = "CASE p.stage " + " ".join(f"WHEN '{stage}' THEN '{step}'" for stage, step in STEP_OF_STAGE.items() if step != SIMULATION) + f" ELSE {simulation_key}p.run_index END"
    op.execute(f"UPDATE pipeline_job p SET task_id = m.task_id FROM task_of_case m WHERE m.case_id = p.case_id AND m.task_key = {stage_key}")
    op.execute(f"UPDATE run_record r SET task_id = m.task_id FROM task_of_case m WHERE m.case_id = r.case_id AND m.task_key = {simulation_key}r.run_index")
    verdict_key = "CASE v.step " + " ".join(f"WHEN '{kind}' THEN '{step}'" for kind, step in VERDICT_STEP_OF.items() if step != SIMULATION) + f" ELSE {simulation_key}v.run_index END"
    op.execute(f"UPDATE verdict v SET task_id = m.task_id FROM task_of_case m WHERE m.case_id = v.case_id AND m.task_key = {verdict_key}")
    op.execute("DROP TABLE task_of_case")
    orphans = bind.execute(
        sa.text("SELECT (SELECT count(*) FROM pipeline_job WHERE task_id IS NULL) + (SELECT count(*) FROM run_record WHERE task_id IS NULL) + (SELECT count(*) FROM verdict WHERE task_id IS NULL)")
    ).scalar_one()
    if orphans:
        raise RuntimeError(f"revision 0019 found {orphans} pipeline jobs, run records or verdicts that belong to no task of their case")
    _move_references_to_tasks(bind, tasks)
    _sources_to_tasks(bind, tasks)
    for campaign_id, plan in exploration_tasks.items():
        bind.execute(
            sa.text(
                "UPDATE campaign_class SET found_by = jsonb_build_array(jsonb_build_object('task_id', CAST(:task AS bigint), 'path', CAST(:path AS text), 'scope_index', 0,"
                " 'replica_index', CAST(:replica AS int), 'index', CAST(substr(class_id, 10) AS int))) WHERE campaign_id = :campaign AND class_id LIKE 'explored/%'"
            ),
            {"task": plan.task_id, "path": plan.path, "replica": plan.replica, "campaign": campaign_id},
        )
    _recount("campaign_task", bind)


def _move_references_to_tasks(bind, tasks: Dict[Tuple[int, str], int]) -> None:
    _replace_check("artifact_reference", "ck_artifact_reference_holder_kind", _one_of("holder_kind", sorted(set(PREVIOUS_ARTIFACT_HOLDER_KINDS) | set(ARTIFACT_HOLDER_KINDS))))
    by_case: Dict[int, List[Tuple[str, int]]] = {}
    for (case_id, key), task_id in tasks.items():
        by_case.setdefault(case_id, []).append((key, task_id))
    moves = []
    for reference in bind.execute(sa.text("SELECT id, artifact_hash, holder_id, role FROM artifact_reference WHERE holder_kind = 'case'")):
        case_id = int(reference.holder_id)
        owned = dict(by_case.get(case_id, []))
        step = _reference_step(reference.role)
        key = None if step is None else (step if step != SIMULATION else None)
        if key is None or key not in owned:
            found = bind.execute(
                sa.text("SELECT p.stage, p.run_index FROM pipeline_job p JOIN job j ON j.id = p.job_id WHERE p.case_id = :case AND strpos(CAST(j.result AS text), :hash) > 0 ORDER BY p.id LIMIT 1"),
                {"case": case_id, "hash": reference.artifact_hash},
            ).first()
            key = _job_task_key(found.stage, found.run_index) if found is not None else None
        if key not in owned:
            key = next(iter(owned), None)  # the case's first task: its root
        if key is None:
            continue  # a reference of a case without tasks: dropped below, as the case goes
        moves.append({"id": reference.id, "task": str(owned[key])})
    if moves:
        bind.execute(sa.text("UPDATE artifact_reference SET holder_kind = 'task', holder_id = :task WHERE id = :id"), moves)
    op.execute("DELETE FROM artifact_reference WHERE holder_kind = 'case'")
    _replace_check("artifact_reference", "ck_artifact_reference_holder_kind", _one_of("holder_kind", ARTIFACT_HOLDER_KINDS))


def _sources_to_tasks(bind, tasks: Dict[Tuple[int, str], int]) -> None:
    """An input source that names a case names the task of its step in that case, when the case had one."""
    keys = {EXPLORATION: EXPLORATION, SCENE: SCENE, TRAJECTORIES: TRAJECTORIES, SIMULATION: _task_key(SIMULATION, 0)}
    for row in bind.execute(sa.text("SELECT id, input_source FROM campaign_task WHERE input_source ? 'case_id'")).all():
        source = dict(row.input_source)
        task_id = tasks.get((int(source["case_id"]), keys.get(source.get("step"), "")))
        if task_id is None:
            continue
        source.pop("case_id")
        source["task_id"] = task_id
        bind.execute(sa.text("UPDATE campaign_task SET input_source = CAST(:source AS jsonb) WHERE id = :id"), {"source": json.dumps(source), "id": row.id})


def _recount(table: str, bind) -> None:
    """The class counts from the class's rows of the table (tasks up, cases down)."""
    for column, states in (("complete_count", "('complete')"), ("dropped_count", "('dropped', 'failed')"), ("in_flight_count", "('active')")):
        bind.execute(sa.text(f"UPDATE campaign_class c SET {column} = (SELECT count(*) FROM {table} t WHERE t.campaign_id = c.campaign_id AND t.class_id = c.class_id AND t.state IN {states})"))


# Down


def downgrade() -> None:
    op.execute(f"DELETE FROM campaign WHERE id IN ({NEWER_CONFIGS})")
    op.create_table(
        "scenario_case",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=True), nullable=False),
        sa.Column("campaign_id", sa.String(36), nullable=False),
        sa.Column("class_id", sa.String(256), nullable=False),
        sa.Column("case_index", sa.Integer(), nullable=False),
        sa.Column("seed", sa.BigInteger(), nullable=False),
        sa.Column("config_version", sa.Integer(), nullable=False),
        sa.Column("stage", sa.String(32), nullable=False),
        sa.Column("state", sa.String(32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("scene_artifact", sa.String(64), nullable=True),
        sa.Column("trajectories_artifact", sa.String(64), nullable=True),
        sa.Column("trajectories_complete", sa.Boolean(), nullable=True),
        sa.Column("progress", postgresql.JSONB(), nullable=False),
        sa.Column("reason", sa.Text(), nullable=True),
        sa.Column("created_at", _timestamp(), nullable=False),
        sa.Column("updated_at", _timestamp(), nullable=False),
        sa.Column("finished_at", _timestamp(), nullable=True),
        sa.Column("input_artifact", sa.String(64), nullable=True),
        sa.Column("input_source", postgresql.JSONB(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_scenario_case"),
        sa.ForeignKeyConstraint(["campaign_id"], ["campaign.id"], name="fk_scenario_case_campaign_id_campaign", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["campaign_id", "class_id"], ["campaign_class.campaign_id", "campaign_class.class_id"], name="fk_scenario_case_campaign_class", ondelete="CASCADE"),
        sa.UniqueConstraint("campaign_id", "class_id", "case_index", name="uq_scenario_case_campaign_id_class_id_case_index"),
        sa.CheckConstraint(_one_of("stage", PIPELINE_STAGES), name="ck_scenario_case_stage"),
        sa.CheckConstraint(_one_of("state", TASK_STATES), name="ck_scenario_case_state"),
        sa.CheckConstraint("case_index >= 0", name="ck_scenario_case_case_index_not_negative"),
        sa.CheckConstraint("seed >= 0", name="ck_scenario_case_seed_not_negative"),
        sa.CheckConstraint("version >= 1", name="ck_scenario_case_version_positive"),
        sa.CheckConstraint(_sha256("scene_artifact"), name="ck_scenario_case_scene_artifact_is_sha256_hex"),
        sa.CheckConstraint(_sha256("trajectories_artifact"), name="ck_scenario_case_trajectories_artifact_is_sha256_hex"),
        sa.CheckConstraint(_sha256("input_artifact"), name="ck_scenario_case_input_artifact_is_sha256_hex"),
        sa.CheckConstraint("(state = 'active') = (finished_at IS NULL)", name="ck_scenario_case_finished_when_final"),
    )
    op.create_index("ix_scenario_case_campaign_id_state", "scenario_case", ["campaign_id", "state"])
    for table in ("pipeline_job", "run_record", "verdict"):
        op.add_column(table, sa.Column("case_id", sa.BigInteger(), nullable=True))
    _replace_check("artifact_reference", "ck_artifact_reference_holder_kind", _one_of("holder_kind", sorted(set(PREVIOUS_ARTIFACT_HOLDER_KINDS) | set(ARTIFACT_HOLDER_KINDS))))
    if context.is_offline_mode():
        op.execute(REFUSE_TASKS)
    else:
        _cases_from_tasks(op.get_bind())
    _replace_check("artifact_reference", "ck_artifact_reference_holder_kind", _one_of("holder_kind", PREVIOUS_ARTIFACT_HOLDER_KINDS))
    op.drop_constraint("ck_campaign_class_task_counts_not_negative", "campaign_class", type_="check")
    op.create_check_constraint("ck_campaign_class_case_counts_not_negative", "campaign_class", "complete_count >= 0 AND dropped_count >= 0 AND in_flight_count >= 0")
    op.drop_constraint("ck_campaign_class_replicas_positive", "campaign_class", type_="check")
    op.alter_column("campaign_class", "replicas", new_column_name="quota")
    op.create_check_constraint("ck_campaign_class_quota_positive", "campaign_class", "quota >= 1")
    op.drop_column("campaign_class", "found_by")
    if not context.is_offline_mode():
        _recount("scenario_case", op.get_bind())
    op.execute("DELETE FROM pipeline_job WHERE case_id IS NULL")
    op.execute("DELETE FROM run_record WHERE case_id IS NULL")
    op.execute("DELETE FROM verdict WHERE case_id IS NULL")
    op.drop_constraint("uq_verdict_task_id", "verdict", type_="unique")
    op.drop_constraint("uq_run_record_task_id_repeat_index", "run_record", type_="unique")
    op.drop_index("ix_pipeline_job_task_id", table_name="pipeline_job")
    for table in ("pipeline_job", "run_record", "verdict"):
        op.alter_column(table, "case_id", nullable=False)
        op.create_foreign_key(f"fk_{table}_case_id_scenario_case", table, "scenario_case", ["case_id"], ["id"], ondelete="CASCADE")
        op.drop_column(table, "task_id")
    op.create_index("ix_pipeline_job_case_id", "pipeline_job", ["case_id"])
    op.create_unique_constraint("uq_run_record_case_id_run_index_repeat_index", "run_record", ["case_id", "run_index", "repeat_index"])
    op.create_unique_constraint("uq_verdict_case_id_step_run_index", "verdict", ["case_id", "step", "run_index"])
    op.drop_table("campaign_task")


STEP_RANK = {step: rank for rank, step in enumerate(TASK_STEPS)}


def _root_replica(path: str) -> int:
    return int(path.split("/")[0].split(".")[-1])


def _cases_from_tasks(bind) -> None:
    """Rebuilds the cases and moves the tasks' pipeline jobs, run records, verdicts and references to them."""
    cases = _rebuild_cases(bind)
    op.execute("CREATE TEMPORARY TABLE case_of_task (task_id bigint, case_id bigint) ON COMMIT DROP")
    if cases:
        bind.execute(sa.text("INSERT INTO case_of_task (task_id, case_id) VALUES (:task_id, :case_id)"), [{"task_id": t, "case_id": c} for t, c in cases.items()])
    for table in ("pipeline_job", "run_record", "verdict"):
        op.execute(f"UPDATE {table} x SET case_id = m.case_id FROM case_of_task m WHERE m.task_id = x.task_id")
    op.execute(
        "INSERT INTO artifact_reference (artifact_hash, holder_kind, holder_id, role, campaign_id, created_at, expires_at)"
        " SELECT r.artifact_hash, 'case', CAST(m.case_id AS text), r.role, r.campaign_id, r.created_at, r.expires_at"
        " FROM artifact_reference r JOIN case_of_task m ON CAST(m.task_id AS text) = r.holder_id WHERE r.holder_kind = 'task'"
        " ON CONFLICT DO NOTHING"
    )
    op.execute("DELETE FROM artifact_reference WHERE holder_kind = 'task'")
    op.execute("DROP TABLE case_of_task")


def _chain_state(chain: List[Dict[str, Any]]) -> Tuple[str, Optional[str], str]:
    """The state, reason and stage of the case a chain of tasks becomes: complete when every task is, else active, lost or cancelled as its tasks are."""
    states = [task["state"] for task in chain]
    if all(state == "complete" for state in states):
        return "complete", None, "verdict"
    lost = next((task for task in chain if task["state"] in ("dropped", "failed")), None)
    if "active" in states:
        state, reason = "active", None
    elif lost is not None:
        state, reason = lost["state"], lost["reason"]
    else:
        state, reason = "cancelled", next((task["reason"] for task in chain if task["state"] == "cancelled"), None)
    return state, reason, next((task["stage"] for task in chain if task["state"] != "complete"), "verdict")


def _chain_progress(chain: List[Dict[str, Any]]) -> Dict[str, Any]:
    """The progress of the case a chain becomes: its tasks' steps, runs, verdicts and tries together."""
    progress: Dict[str, Any] = {"steps": {}, "runs": {}}
    for task in chain:
        part = task["progress"] or {}
        progress["steps"].update(part.get("steps") or {})
        progress["runs"].update(part.get("runs") or {})
        for name in ("verdicts", "tries"):
            if part.get(name):
                progress.setdefault(name, {}).update(part[name])
    return progress


def _rebuild_cases(bind) -> Dict[int, int]:
    """One case per chain (the tasks of a FEC with the same root replica); returns task id to case id."""
    chains: Dict[Tuple[str, str, int], List[Dict[str, Any]]] = {}
    for task in bind.execute(sa.text("SELECT * FROM campaign_task ORDER BY id")).mappings():
        chains.setdefault((task["campaign_id"], task["class_id"], _root_replica(task["path"])), []).append(dict(task))
    tasks = {task["id"]: task for chain in chains.values() for task in chain}
    insert = sa.text(
        "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, scene_artifact, trajectories_artifact,"
        " trajectories_complete, progress, reason, created_at, updated_at, finished_at, input_artifact, input_source)"
        " VALUES (:campaign_id, :class_id, :case_index, :seed, :config_version, :stage, :state, 1, :scene_artifact, :trajectories_artifact,"
        " :trajectories_complete, CAST(:progress AS jsonb), :reason, :created_at, :updated_at, :finished_at, :input_artifact, CAST(:input_source AS jsonb)) RETURNING id"
    )
    cases: Dict[int, int] = {}
    case_of_chain: Dict[Tuple[str, str, int], int] = {}
    sources: List[Tuple[int, Dict[str, Any]]] = []
    for chain_key, chain in sorted(chains.items()):
        campaign_id, class_id, root = chain_key
        chain.sort(key=lambda task: (STEP_RANK[task["step"]], task["run_index"] or 0, task["id"]))
        roots = [task for task in chain if task["parent_id"] is None] or chain
        state, reason, stage = _chain_state(chain)
        progress = _chain_progress(chain)
        scene = next((task for task in chain if task["step"] == SCENE), None)
        trajectories = next((task for task in chain if task["step"] == TRAJECTORIES), None)
        values = {
            "campaign_id": campaign_id,
            "class_id": class_id,
            "case_index": root,
            "seed": roots[0]["seed"],
            "config_version": roots[0]["config_version"],
            "stage": stage,
            "state": state,
            "scene_artifact": None if scene is None else scene["output_artifact"],
            "trajectories_artifact": None if trajectories is None else trajectories["output_artifact"],
            "trajectories_complete": None if trajectories is None else trajectories["output_complete"],
            "progress": json.dumps(progress),
            "reason": reason,
            "created_at": min(task["created_at"] for task in chain),
            "updated_at": max(task["updated_at"] for task in chain),
            "finished_at": None if state == "active" else max(task["finished_at"] or task["updated_at"] for task in chain),
            "input_artifact": roots[0]["input_artifact"],
            "input_source": None,
        }
        case_id = bind.execute(insert, values).scalar_one()
        case_of_chain[chain_key] = case_id
        for task in chain:
            cases[task["id"]] = case_id
        if roots[0]["input_source"] is not None:
            sources.append((case_id, dict(roots[0]["input_source"])))
    for case_id, source in sources:
        named = tasks.get(int(source["task_id"])) if "task_id" in source else None
        if named is not None:
            resolved = case_of_chain[(named["campaign_id"], named["class_id"], _root_replica(named["path"]))]
            source = {**{key: value for key, value in source.items() if key != "task_id"}, "case_id": resolved}
        bind.execute(sa.text("UPDATE scenario_case SET input_source = CAST(:source AS jsonb) WHERE id = :id"), {"source": json.dumps(source), "id": case_id})
    return cases
