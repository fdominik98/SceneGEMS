import importlib
import json
from datetime import datetime, timezone

import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from scenegems_tool.cluster.protocol.jobs import JobState, JobType
from scenegems_tool.persistence.canonical_json import canonical_json_sha256
from scenegems_tool.persistence.database import DATABASE_URL_ENV, DatabaseNotConfigured
from scenegems_tool.persistence.migrate import MIGRATIONS_FOLDER, alembic_config, main, upgrade_database
from scenegems_tool.persistence.schema import (
    ArtifactHolderKind,
    Base,
    CampaignActualState,
    CampaignClassState,
    CampaignDesiredState,
    CampaignEventKind,
    CampaignKind,
    CampaignOrigin,
    JobEventKind,
    MonitorImplementation,
    PipelineStage,
    RunSource,
    StepKind,
    TaskState,
    TaskStep,
    TrajectoryGeneratorImplementation,
    TryOutcome,
    VerdictState,
    WorkerNodeStatus,
)
from scenegems_tool.persistence.schema.campaign_tables import KIND_OF_ORIGIN_CHECK
from tests.scenegems_tool.persistence.schema.test_tables import CAMPAIGN_TABLES, CLUSTER_TABLES, SAMPLE_TABLES, SETTING_TABLES

ALL_TABLES = CLUSTER_TABLES | CAMPAIGN_TABLES | SETTING_TABLES | SAMPLE_TABLES
# The names the cluster tables had before revision 0013 renamed the node tables to worker node tables
NAME_BEFORE_0013 = {"worker_node": "node", "worker_node_capability": "node_capability", "worker_node_component": "node_component", "worker_node_fingerprint": "node_fingerprint"}
CLUSTER_TABLES_BEFORE_0013 = {NAME_BEFORE_0013.get(table, table) for table in CLUSTER_TABLES}


def _scripts() -> ScriptDirectory:
    return ScriptDirectory.from_config(alembic_config("postgresql://u:p@db/scenegems"))


def _revision(module: str):
    return importlib.import_module(f"scenegems_tool.persistence.migrations.versions.{module}")


def _values(enum_class) -> set:
    return {member.value for member in enum_class}


def test_migrations_live_in_the_package():
    assert (MIGRATIONS_FOLDER / "env.py").is_file()
    assert _scripts().dir == str(MIGRATIONS_FOLDER)


def test_revisions_form_one_line():
    scripts = _scripts()
    assert scripts.get_heads() == ["0021"]
    revisions = list(scripts.walk_revisions())
    assert [revision.revision for revision in revisions] == [
        "0021",
        "0020",
        "0019",
        "0018",
        "0017",
        "0016",
        "0015",
        "0014",
        "0013",
        "0012",
        "0011",
        "0010",
        "0009",
        "0008",
        "0007",
        "0006",
        "0005",
        "0004",
        "0003",
        "0002",
        "0001",
    ]
    assert [revision.down_revision for revision in revisions] == [
        "0020",
        "0019",
        "0018",
        "0017",
        "0016",
        "0015",
        "0014",
        "0013",
        "0012",
        "0011",
        "0010",
        "0009",
        "0008",
        "0007",
        "0006",
        "0005",
        "0004",
        "0003",
        "0002",
        "0001",
        None,
    ]
    assert all(len(revision.revision) == 4 and revision.revision.isdigit() for revision in revisions)


def test_url_with_percent_encoding_reaches_alembic_unchanged():
    assert alembic_config("postgresql://u:p%40ss@db/scenegems").get_main_option("sqlalchemy.url") == "postgresql+psycopg://u:p%40ss@db/scenegems"


def test_config_needs_a_url(monkeypatch):
    monkeypatch.delenv(DATABASE_URL_ENV, raising=False)
    with pytest.raises(DatabaseNotConfigured):
        alembic_config()


def test_revision_enum_values_match_the_code():
    # The revisions spell the CHECK constraint values out; a new enum value needs a new revision.
    # Each enum is checked against the latest revision that names its values.
    first, second, fifth, eighth = _revision("0001_cluster_tables"), _revision("0002_campaigns"), _revision("0005_partial_campaigns"), _revision("0008_split_ardupilot_simulation")
    ninth, twelfth = _revision("0009_simulation_job_and_node_components"), _revision("0012_design_space_exploration")
    eighteenth, nineteenth, newest = _revision("0018_step_tries"), _revision("0019_campaign_tasks"), _revision("0021_edge_case_generation_terminology")
    renamed = {newest.OLD.step: newest.NEW.step, newest.OLD.stage: newest.NEW.stage}
    assert set(first.JOB_TYPES) == set(second.PREVIOUS_JOB_TYPES)
    assert set(second.JOB_TYPES) == set(eighth.PREVIOUS_JOB_TYPES)
    assert set(eighth.JOB_TYPES) == set(ninth.PREVIOUS_JOB_TYPES)
    assert set(ninth.JOB_TYPES) == set(twelfth.PREVIOUS_JOB_TYPES)
    assert {renamed.get(value, value) for value in twelfth.JOB_TYPES} == set(newest.JOB_TYPES) == _values(JobType)
    assert set(first.JOB_STATES) == _values(JobState)
    assert set(first.NODE_STATUSES) == _values(WorkerNodeStatus)
    assert set(first.JOB_EVENT_KINDS) == _values(JobEventKind)
    assert set(second.CAMPAIGN_DESIRED_STATES) == _values(CampaignDesiredState)
    assert set(second.CAMPAIGN_ACTUAL_STATES) == _values(CampaignActualState)
    assert set(second.CAMPAIGN_CLASS_STATES) == set(eighteenth.PREVIOUS_CAMPAIGN_CLASS_STATES)
    assert set(eighteenth.CAMPAIGN_CLASS_STATES) == _values(CampaignClassState)
    assert set(eighteenth.TRY_OUTCOMES) == _values(TryOutcome)
    assert set(second.PIPELINE_STAGES) == set(fifth.PREVIOUS_PIPELINE_STAGES)
    assert set(fifth.PIPELINE_STAGES) == set(twelfth.PREVIOUS_PIPELINE_STAGES)
    assert set(twelfth.PIPELINE_STAGES) == set(nineteenth.PIPELINE_STAGES)
    assert {renamed.get(value, value) for value in nineteenth.PIPELINE_STAGES} == set(newest.PIPELINE_STAGES) == _values(PipelineStage)
    assert set(second.CASE_STATES) == set(nineteenth.TASK_STATES) == _values(TaskState)
    assert {renamed.get(value, value) for value in nineteenth.TASK_STEPS} == set(newest.TASK_STEPS) == _values(TaskStep)
    assert set(second.TRAJECTORY_GENERATORS) == _values(TrajectoryGeneratorImplementation)
    assert set(second.MONITORS) == _values(MonitorImplementation)
    assert set(second.VERDICT_STATES) == _values(VerdictState)
    assert set(second.CAMPAIGN_EVENT_KINDS) == set(eighteenth.PREVIOUS_CAMPAIGN_EVENT_KINDS)
    assert set(eighteenth.CAMPAIGN_EVENT_KINDS) == _values(CampaignEventKind)
    assert set(second.ARTIFACT_HOLDER_KINDS) == set(fifth.PREVIOUS_ARTIFACT_HOLDER_KINDS)
    assert set(fifth.ARTIFACT_HOLDER_KINDS) == set(nineteenth.PREVIOUS_ARTIFACT_HOLDER_KINDS)
    assert set(nineteenth.ARTIFACT_HOLDER_KINDS) == _values(ArtifactHolderKind)
    assert set(fifth.CAMPAIGN_KINDS) == _values(CampaignKind)
    assert set(fifth.CAMPAIGN_ORIGINS) == set(twelfth.PREVIOUS_CAMPAIGN_ORIGINS)
    assert {renamed.get(value, value) for value in twelfth.CAMPAIGN_ORIGINS} == set(newest.CAMPAIGN_ORIGINS) == _values(CampaignOrigin)
    assert set(fifth.STEP_KINDS) == _values(StepKind)
    assert set(fifth.RUN_SOURCES) == _values(RunSource)
    assert fifth.KIND_OF_ORIGIN == KIND_OF_ORIGIN_CHECK


def test_offline_upgrade_renders_the_tables(capsys):
    command.upgrade(alembic_config("postgresql://u:p@db/scenegems"), "head", sql=True)
    sql = capsys.readouterr().out
    for table in ALL_TABLES:
        assert f"CREATE TABLE {NAME_BEFORE_0013.get(table, table)} " in sql
    for table, before in NAME_BEFORE_0013.items():
        assert f"ALTER TABLE {before} RENAME TO {table}" in sql
    assert "ALTER TABLE job RENAME allowed_nodes TO allowed_worker_nodes" in sql
    assert "ALTER TABLE worker_node_capability RENAME CONSTRAINT fk_node_capability_node_id_node TO fk_worker_node_capability_worker_node_id_worker_node" in sql
    assert "ALTER INDEX ix_node_last_seen_at RENAME TO ix_worker_node_last_seen_at" in sql
    assert "UPDATE worker_node_component SET component = 'asv_system/' || substr(component, 14) WHERE starts_with(component, 'asv_software/')" in sql
    assert "WHERE state = 'queued'" in sql
    assert "ALTER TABLE job ADD COLUMN available_at" in sql
    assert "UPDATE job SET available_at = submitted_at" in sql
    assert "calibration.deviation" in sql
    assert "ALTER TABLE node ADD COLUMN machine VARCHAR(256)" in sql
    assert "ALTER TABLE job ADD COLUMN allowed_nodes JSONB DEFAULT '[]'::jsonb NOT NULL" in sql
    assert "UPDATE campaign SET kind = 'campaign'" in sql
    assert "UPDATE verdict SET step = 'simulation'" in sql
    assert "UPDATE run_record SET source = 'job'" in sql
    assert "'monitor_scene'" in sql and "'upload'" in sql
    assert "UPDATE job SET job_type = 'simulation.gazebo'" in sql and "'simulation.ardupilot_sim'" in sql
    assert "UPDATE job SET job_type = 'simulation', payload = jsonb_set(payload, '{runner}', '\"kinematic\"') WHERE job_type = 'simulation.kinematic'" in sql
    assert "ALTER TABLE job ADD COLUMN required_components JSONB DEFAULT '[]'::jsonb NOT NULL" in sql
    assert "UPDATE campaign_task SET step = 'edge_case_generation' WHERE step = 'design_space_exploration'" in sql
    assert "UPDATE verdict SET class_id = 'generated/' || substr(class_id, 10) WHERE starts_with(class_id, 'explored/')" in sql


@pytest.mark.postgres
def test_upgrade_on_an_empty_database(empty_database_url):
    upgrade_database(empty_database_url)
    engine = create_engine(empty_database_url)
    try:
        assert set(inspect(engine).get_table_names()) == ALL_TABLES | {"alembic_version"}
        with engine.connect() as connection:
            assert MigrationContext.configure(connection).get_current_revision() == "0021"
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_upgraded_database_matches_the_tables(empty_database_url):
    upgrade_database(empty_database_url)
    engine = create_engine(empty_database_url)
    try:
        with engine.connect() as connection:
            differences = compare_metadata(MigrationContext.configure(connection, opts={"compare_type": True}), Base.metadata)
        assert differences == []
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_upgrade_keeps_existing_jobs_available_since_their_submission(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0001")
    submitted = datetime(2026, 10, 25, 9, 30, tzinfo=timezone.utc)
    engine = create_engine(empty_database_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
                    " idempotency_key, state, attempt, failed_attempts, submitted_at, updated_at)"
                    " VALUES ('job-1', 'scene_generation', '{}', '{}', '{}', 0, 0, 0, 3, 'key-1', 'queued', 0, 0, :at, :at)"
                ),
                {"at": submitted},
            )
            connection.execute(text("INSERT INTO job_event (job_id, at, kind, to_state, attempt, detail) VALUES ('job-1', :at, 'submitted', 'queued', 0, '{}')"), {"at": submitted})
        command.upgrade(config, "head")
        with engine.connect() as connection:
            assert connection.execute(text("SELECT available_at FROM job WHERE id = 'job-1'")).scalar_one() == submitted
            assert connection.execute(text("SELECT tx_id FROM job_event WHERE job_id = 'job-1'")).scalar_one() > 0
            # the new job type is accepted now
            connection.execute(text("UPDATE job SET job_type = 'calibration.deviation' WHERE id = 'job-1'"))
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_the_machine_column_comes_and_goes_with_revision_0003(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0002")
    engine = create_engine(empty_database_url)
    registered = datetime(2026, 10, 26, 9, 30, tzinfo=timezone.utc)
    try:
        assert "machine" not in {column["name"] for column in inspect(engine).get_columns("node")}
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('node-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": registered},
            )
        command.upgrade(config, "0003")
        columns = {column["name"]: column for column in inspect(engine).get_columns("node")}
        assert columns["machine"]["nullable"] and str(columns["machine"]["type"]) == "VARCHAR(256)"
        with engine.begin() as connection:
            assert connection.execute(text("SELECT machine FROM node WHERE id = 'node-1'")).scalar_one() is None  # worker nodes of before say hello again
            connection.execute(text("UPDATE node SET machine = 'lab-pc-3' WHERE id = 'node-1'"))
        command.downgrade(config, "0002")
        assert "machine" not in {column["name"] for column in inspect(engine).get_columns("node")}
        with engine.connect() as connection:
            assert connection.execute(text("SELECT name FROM node WHERE id = 'node-1'")).scalar_one() == "worker-1"  # the worker node stays
        command.upgrade(config, "head")
        assert "machine" in {column["name"] for column in inspect(engine).get_columns("worker_node")}
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_jobs_of_before_revision_0004_may_run_on_any_node(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0003")
    submitted = datetime(2026, 10, 27, 9, 30, tzinfo=timezone.utc)
    engine = create_engine(empty_database_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
                    " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at)"
                    " VALUES ('job-1', 'scene_generation', '{}', '{}', '{}', 0, 0, 0, 3, 'key-1', 'queued', 0, 0, :at, :at, :at)"
                ),
                {"at": submitted},
            )
        command.upgrade(config, "0004")
        with engine.connect() as connection:
            assert connection.execute(text("SELECT allowed_nodes FROM job WHERE id = 'job-1'")).scalar_one() == []
        command.downgrade(config, "0003")
        assert "allowed_nodes" not in {column["name"] for column in inspect(engine).get_columns("job")}
    finally:
        engine.dispose()


SHA = "e" * 64


def _insert_a_campaign_of_revision_0004(connection, at) -> None:
    """A campaign with one case, a run record, its verdict and an artifact reference, as revision 0004 holds them."""
    connection.execute(
        text(
            "INSERT INTO campaign (id, name, desired_state, actual_state, config_version, pinned_fingerprints, created_at, updated_at)"
            " VALUES ('c-1', 'before', 'running', 'running', 1, '{}', :at, :at)"
        ),
        {"at": at},
    )
    connection.execute(
        text(
            "INSERT INTO campaign_class (campaign_id, class_id, content_hash, vessel_count, obstacle_count, quota, failure_budget, complete_count, dropped_count,"
            " in_flight_count, state, created_at, updated_at) VALUES ('c-1', 'a/b', :sha, 2, 0, 1, 0, 0, 0, 1, 'open', :at, :at)"
        ),
        {"at": at, "sha": SHA},
    )
    case_id = connection.execute(
        text(
            "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, progress, created_at, updated_at)"
            " VALUES ('c-1', 'a/b', 0, 7, 1, 'monitor', 'active', 1, '{}', :at, :at) RETURNING id"
        ),
        {"at": at},
    ).scalar_one()
    run_id = connection.execute(
        text(
            "INSERT INTO run_record (case_id, campaign_id, class_id, run_index, repeat_index, trajectory_generator, trajectories_complete, stack, environment, seed,"
            " artifacts, fingerprints, durations_s, created_at) VALUES (:case, 'c-1', 'a/b', 0, 0, 'straight', true, '{}', '{}', 7, '{}', '{}', '{}', :at) RETURNING id"
        ),
        {"at": at, "case": case_id},
    ).scalar_one()
    connection.execute(
        text(
            "INSERT INTO verdict (case_id, campaign_id, class_id, run_index, run_record_id, state, monitor, rule_outcomes, failed_rules, sensitive, created_at)"
            " VALUES (:case, 'c-1', 'a/b', 0, :run, 'passed', 'post_hoc', '{}', '[]', false, :at)"
        ),
        {"at": at, "case": case_id, "run": run_id},
    )
    connection.execute(text("INSERT INTO artifact (hash, kind, size_bytes, media_type, created_at, last_used_at) VALUES (:sha, 'scene', 3, 'application/json', :at, :at)"), {"at": at, "sha": SHA})
    connection.execute(
        text("INSERT INTO artifact_reference (artifact_hash, holder_kind, holder_id, role, campaign_id, created_at) VALUES (:sha, 'case', :case, 'scene', 'c-1', :at)"),
        {"at": at, "sha": SHA, "case": str(case_id)},
    )


@pytest.mark.postgres
def test_rows_of_before_revision_0005_become_full_chain_campaigns(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0004")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 28, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0004(connection, at)
        command.upgrade(config, "0005")
        with engine.begin() as connection:
            assert connection.execute(text("SELECT kind, origin FROM campaign")).one() == ("campaign", None)
            assert connection.execute(text("SELECT input_artifact, input_source FROM scenario_case")).one() == (None, None)
            assert connection.execute(text("SELECT step FROM verdict")).scalar_one() == "simulation"
            assert connection.execute(text("SELECT source, trajectory_generator FROM run_record")).one() == ("job", "straight")
            assert connection.execute(text("SELECT expires_at FROM artifact_reference")).scalar_one() is None
            # what the new revision allows: a scene verdict at run 0 beside the run's, a run without a generator, an upload that expires
            connection.execute(
                text(
                    "INSERT INTO verdict (case_id, campaign_id, class_id, step, run_index, state, monitor, rule_outcomes, failed_rules, sensitive, created_at)"
                    " SELECT case_id, campaign_id, class_id, 'scene', 0, 'passed', 'post_hoc', '{}', '[]', false, created_at FROM verdict"
                )
            )
            connection.execute(text("UPDATE run_record SET trajectory_generator = NULL, source = 'live_session'"))
            connection.execute(
                text("INSERT INTO artifact_reference (artifact_hash, holder_kind, holder_id, role, created_at, expires_at) VALUES (:sha, 'upload', :sha, 'upload', :at, :at)"),
                {"at": at, "sha": SHA},
            )
        for statement in (
            "UPDATE campaign SET origin = 'scene_generation'",  # a workbench origin on a campaign
            "UPDATE verdict SET run_index = 1 WHERE step = 'scene'",
            "UPDATE artifact_reference SET expires_at = NULL WHERE holder_kind = 'upload'",
            "UPDATE scenario_case SET input_artifact = 'not a hash'",
        ):
            with pytest.raises(IntegrityError), engine.begin() as connection:
                connection.execute(text(statement))
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0005_downgrades_while_its_rows_fit_revision_0004(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0004")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 28, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0004(connection, at)
        command.upgrade(config, "0005")
        with engine.begin() as connection:
            connection.execute(text("UPDATE campaign SET kind = 'workbench', origin = 'simulation'"))
            connection.execute(
                text(
                    "INSERT INTO verdict (case_id, campaign_id, class_id, step, run_index, state, monitor, rule_outcomes, failed_rules, sensitive, created_at)"
                    " SELECT case_id, campaign_id, class_id, 'trajectories', 0, 'passed', 'post_hoc', '{}', '[]', false, created_at FROM verdict"
                )
            )
        with pytest.raises(IntegrityError):  # a trajectory verdict has no place in revision 0004
            command.downgrade(config, "0004")
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM verdict WHERE step = 'trajectories'"))
        command.downgrade(config, "0004")
        with engine.connect() as connection:
            assert "kind" not in {column["name"] for column in inspect(engine).get_columns("campaign")}
            assert "step" not in {column["name"] for column in inspect(engine).get_columns("verdict")}
            assert connection.execute(text("SELECT count(*) FROM verdict")).scalar_one() == 1
            assert connection.execute(text("SELECT name FROM campaign")).scalar_one() == "before"  # a workbench entry stays as a campaign
        command.upgrade(config, "head")
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_downgrade_to_the_cluster_tables_and_upgrade_again(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "head")
    command.downgrade(config, "0001")
    engine = create_engine(empty_database_url)
    try:
        inspector = inspect(engine)
        assert set(inspector.get_table_names()) == CLUSTER_TABLES_BEFORE_0013 - {"node_component"} | {"alembic_version"}
        assert "available_at" not in {column["name"] for column in inspector.get_columns("job")}
        assert "tx_id" not in {column["name"] for column in inspector.get_columns("job_event")}
        command.upgrade(config, "head")
        assert ALL_TABLES <= set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_downgrade_to_base_and_upgrade_again(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "head")
    command.downgrade(config, "base")
    engine = create_engine(empty_database_url)
    try:
        assert set(inspect(engine).get_table_names()) == {"alembic_version"}
        command.upgrade(config, "head")
        assert ALL_TABLES <= set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_command_line_reads_the_environment(empty_database_url, monkeypatch):
    monkeypatch.setenv(DATABASE_URL_ENV, empty_database_url)
    main(["upgrade", "head"])
    engine = create_engine(empty_database_url)
    try:
        assert ALL_TABLES <= set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_the_setting_tables_come_and_go_with_revision_0006(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0005")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 29, 9, 30, tzinfo=timezone.utc)
    try:
        assert not {"cluster_domain", "campaign_preset"} & set(inspect(engine).get_table_names())
        command.upgrade(config, "0006")
        with engine.begin() as connection:
            connection.execute(text("INSERT INTO cluster_domain (id, colregs_constants, vessel_types, obstacle_types, updated_at) VALUES (1, 'A: 1', 'B: 2', 'C: 3', :at)"), {"at": at})
        with pytest.raises(IntegrityError):  # one domain configuration per cluster
            with engine.begin() as connection:
                connection.execute(text("INSERT INTO cluster_domain (id, colregs_constants, vessel_types, obstacle_types, updated_at) VALUES (2, 'A: 1', 'B: 2', 'C: 3', :at)"), {"at": at})
        command.downgrade(config, "0005")
        assert not {"cluster_domain", "campaign_preset"} & set(inspect(engine).get_table_names())
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0007_allows_an_unlimited_failure_budget_and_downgrades_without_one(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0004")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 29, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0004(connection, at)
        command.upgrade(config, "0007")
        with engine.begin() as connection:
            assert connection.execute(text("SELECT failure_budget FROM campaign_class")).scalar_one() == 0  # existing classes keep their numbers
            connection.execute(text("UPDATE campaign_class SET failure_budget = NULL"))
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(text("UPDATE campaign_class SET failure_budget = -1"))
        with pytest.raises(IntegrityError):  # an unlimited budget has no place in revision 0006
            command.downgrade(config, "0006")
        with engine.begin() as connection:
            connection.execute(text("UPDATE campaign_class SET failure_budget = 3"))
        command.downgrade(config, "0006")
        assert not next(column for column in inspect(engine).get_columns("campaign_class") if column["name"] == "failure_budget")["nullable"]
        command.upgrade(config, "head")
    finally:
        engine.dispose()


def _insert_an_ardupilot_job(connection, job_id: str, layer: str, at) -> None:
    connection.execute(
        text(
            "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
            " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at)"
            " VALUES (:id, 'simulation.ardupilot', :payload, '{}', '{}', 0, 0, 0, 3, :id, 'queued', 0, 0, :at, :at, :at)"
        ),
        {"id": job_id, "payload": f'{{"simulation_layer": "{layer}"}}', "at": at},
    )


@pytest.mark.postgres
def test_revision_0008_splits_the_ardupilot_jobs_by_their_layer_and_drops_the_old_capability(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0007")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 29, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_an_ardupilot_job(connection, "on-sitl", "ardupilot_sim", at)
            _insert_an_ardupilot_job(connection, "on-gazebo", "gazebo", at)
            connection.execute(
                text(
                    "INSERT INTO node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('node-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": at},
            )
            connection.execute(text("INSERT INTO node_capability (node_id, job_type, slots, slots_in_use) VALUES ('node-1', 'simulation.ardupilot', 1, 0), ('node-1', 'simulation.kinematic', 2, 0)"))
        command.upgrade(config, "0008")
        with engine.begin() as connection:
            job_types = dict(connection.execute(text("SELECT id, job_type FROM job")).all())
            assert job_types == {"on-sitl": "simulation.ardupilot_sim", "on-gazebo": "simulation.gazebo"}
            capabilities = connection.execute(text("SELECT job_type FROM node_capability WHERE node_id = 'node-1'")).scalars().all()
            assert capabilities == ["simulation.kinematic"], "the worker node lists its capabilities again in its Hello"
            connection.execute(text("INSERT INTO node_capability (node_id, job_type, slots, slots_in_use) VALUES ('node-1', 'simulation.gazebo', 1, 0)"))
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(text("UPDATE job SET job_type = 'simulation.ardupilot' WHERE id = 'on-sitl'"))
        command.downgrade(config, "0007")
        with engine.connect() as connection:
            assert set(connection.execute(text("SELECT job_type FROM job")).scalars().all()) == {"simulation.ardupilot"}
            assert connection.execute(text("SELECT job_type FROM node_capability WHERE node_id = 'node-1'")).scalars().all() == ["simulation.kinematic"]
    finally:
        engine.dispose()


def _insert_a_simulation_job(connection, job_id: str, job_type: str, payload: str, at) -> None:
    connection.execute(
        text(
            "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
            " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at, allowed_nodes)"
            " VALUES (:id, :job_type, :payload, '{}', '{}', 0, 0, 0, 3, :id, 'queued', 0, 0, :at, :at, :at, '[]')"
        ),
        {"id": job_id, "job_type": job_type, "payload": payload, "at": at},
    )


@pytest.mark.postgres
def test_revision_0009_merges_the_simulation_jobs_by_their_runner_and_stores_node_components(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0008")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 30, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_simulation_job(connection, "kinematic", "simulation.kinematic", '{"mode": "replay"}', at)
            _insert_a_simulation_job(connection, "sitl", "simulation.ardupilot_sim", '{"simulation_layer": "ardupilot_sim"}', at)
            _insert_a_simulation_job(connection, "world", "simulation.gazebo", '{"simulation_layer": "gazebo"}', at)
            _insert_a_simulation_job(connection, "scene", "scene_generation", '{"seed": 1}', at)
            connection.execute(
                text(
                    "INSERT INTO node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('node-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": at},
            )
            connection.execute(
                text(
                    "INSERT INTO node_capability (node_id, job_type, slots, slots_in_use) VALUES ('node-1', 'simulation.kinematic', 2, 0), ('node-1', 'simulation.gazebo', 1, 0), ('node-1', 'scene_generation', 1, 0)"
                )
            )
        command.upgrade(config, "0009")
        with engine.begin() as connection:
            jobs = {row.id: (row.job_type, row.payload, row.required_components) for row in connection.execute(text("SELECT id, job_type, payload, required_components FROM job"))}
            assert jobs == {
                "kinematic": ("simulation", {"mode": "replay", "runner": "kinematic"}, []),
                "sitl": ("simulation", {"simulation_layer": "ardupilot_sim", "runner": "ardupilot"}, []),
                "world": ("simulation", {"simulation_layer": "gazebo", "runner": "ardupilot"}, []),
                "scene": ("scene_generation", {"seed": 1}, []),
            }
            capabilities = connection.execute(text("SELECT job_type FROM node_capability WHERE node_id = 'node-1'")).scalars().all()
            assert capabilities == ["scene_generation"], "the worker node lists its slots again in its Hello"
            connection.execute(text("INSERT INTO node_capability (node_id, job_type, slots, slots_in_use) VALUES ('node-1', 'simulation', 2, 0)"))
            connection.execute(text("INSERT INTO node_component (node_id, component) VALUES ('node-1', 'simulation_layer/kinematic')"))
        with pytest.raises(IntegrityError):
            with engine.begin() as connection:
                connection.execute(text("UPDATE job SET job_type = 'simulation.kinematic' WHERE id = 'kinematic'"))
        command.downgrade(config, "0008")
        with engine.connect() as connection:
            jobs = {row.id: (row.job_type, row.payload) for row in connection.execute(text("SELECT id, job_type, payload FROM job"))}
            assert jobs == {
                "kinematic": ("simulation.kinematic", {"mode": "replay"}),
                "sitl": ("simulation.ardupilot_sim", {"simulation_layer": "ardupilot_sim"}),
                "world": ("simulation.gazebo", {"simulation_layer": "gazebo"}),
                "scene": ("scene_generation", {"seed": 1}),
            }
            assert connection.execute(text("SELECT job_type FROM node_capability WHERE node_id = 'node-1'")).scalars().all() == ["scene_generation"]
            assert "node_component" not in inspect(connection).get_table_names()
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0010_adds_nullable_encounters_that_existing_verdicts_lack(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0004")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 10, 30, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0004(connection, at)
        command.upgrade(config, "0009")
        assert "encounters" not in {column["name"] for column in inspect(engine).get_columns("verdict")}
        command.upgrade(config, "0010")
        columns = {column["name"]: column for column in inspect(engine).get_columns("verdict")}
        assert columns["encounters"]["nullable"] and type(columns["encounters"]["type"]).__name__ == "JSONB"
        with engine.begin() as connection:
            assert connection.execute(text("SELECT encounters IS NULL FROM verdict")).scalar_one(), "an existing verdict has no encounters (SQL NULL, not a JSON null)"
            connection.execute(text("""UPDATE verdict SET encounters = '{"OS_0 - TS_1": ["HEAD_ON"]}'"""))
        command.downgrade(config, "0009")
        assert "encounters" not in {column["name"] for column in inspect(engine).get_columns("verdict")}
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0011_adds_nullable_encounter_roles_that_existing_verdicts_lack(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0004")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 11, 4, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0004(connection, at)
        command.upgrade(config, "0010")
        assert "encounter_roles" not in {column["name"] for column in inspect(engine).get_columns("verdict")}
        command.upgrade(config, "0011")
        columns = {column["name"]: column for column in inspect(engine).get_columns("verdict")}
        assert columns["encounter_roles"]["nullable"] and type(columns["encounter_roles"]["type"]).__name__ == "JSONB"
        with engine.begin() as connection:
            assert connection.execute(text("SELECT encounter_roles IS NULL FROM verdict")).scalar_one(), "an existing verdict has no roles (SQL NULL, not a JSON null)"
            connection.execute(text("""UPDATE verdict SET encounter_roles = '{"OS_0 - TS_1": {"HEAD_ON": {"give_way": ["OS_0", "TS_1"], "stand_on": []}}}'"""))
        command.downgrade(config, "0010")
        assert "encounter_roles" not in {column["name"] for column in inspect(engine).get_columns("verdict")}
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_the_design_space_exploration_values_come_and_go_with_revision_0012(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0011")
    engine = create_engine(empty_database_url)
    now = datetime(2026, 11, 10, 9, 0, tzinfo=timezone.utc)
    job = (
        "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
        " idempotency_key, state, attempt, failed_attempts, submitted_at, updated_at, available_at)"
        " VALUES (:id, :job_type, '{}', '{}', '{}', 0, 0, 0, 3, :id, 'queued', 0, 0, :at, :at, :at)"
    )
    campaign = (
        "INSERT INTO campaign (id, name, kind, origin, desired_state, actual_state, config_version, pinned_fingerprints, created_at, updated_at)"
        " VALUES (:id, 'explore', :kind, :origin, 'running', 'created', 1, '{}', :at, :at)"
    )
    campaign_class = (
        "INSERT INTO campaign_class (campaign_id, class_id, content_hash, vessel_count, obstacle_count, quota, failure_budget, complete_count, dropped_count, in_flight_count, state, created_at, updated_at)"
        " VALUES (:campaign, :class_id, :hash, :vessels, 0, 1, 0, 0, 0, 0, 'open', :at, :at)"
    )
    case = (
        "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, progress, created_at, updated_at)"
        " VALUES (:campaign, :class_id, 0, 1, 1, :stage, 'active', 1, '{}', :at, :at)"
    )
    explored = {"campaign": "explored", "class_id": "exploration", "hash": "a" * 64, "vessels": 0, "at": now}
    try:
        with engine.connect() as connection:  # before the revision none of the new values is accepted
            for statement, values in (
                (job, {"id": "job-old", "job_type": "design_space_exploration", "at": now}),
                (campaign, {"id": "old", "kind": "workbench", "origin": "design_space_exploration", "at": now}),
            ):
                with pytest.raises(IntegrityError):
                    connection.execute(text(statement), values)
                connection.rollback()
        command.upgrade(config, "0012")
        with engine.begin() as connection:
            connection.execute(text(job), {"id": "job-explore", "job_type": "design_space_exploration", "at": now})
            connection.execute(text(job), {"id": "job-scene", "job_type": "scene_generation", "at": now})
            connection.execute(text(campaign), {"id": "explored", "kind": "campaign", "origin": "wizard", "at": now})
            connection.execute(text(campaign), {"id": "entry", "kind": "workbench", "origin": "design_space_exploration", "at": now})
            connection.execute(text(campaign), {"id": "plain", "kind": "campaign", "origin": "wizard", "at": now})
            connection.execute(text(campaign_class), explored)
            connection.execute(text(campaign_class), {**explored, "campaign": "plain", "class_id": "2vessel_0obstacle_scenarios/fec0", "vessels": 2})
            connection.execute(text(case), {"campaign": "explored", "class_id": "exploration", "stage": "explore_design_space", "at": now})
        command.downgrade(config, "0011")
        with engine.connect() as connection:  # what an older release cannot read is gone, the rest stays
            assert connection.execute(text("SELECT id FROM campaign ORDER BY id")).scalars().all() == ["plain"]
            assert connection.execute(text("SELECT id FROM job ORDER BY id")).scalars().all() == ["job-scene"]
            assert connection.execute(text("SELECT count(*) FROM scenario_case")).scalar_one() == 0
            with pytest.raises(IntegrityError):
                connection.execute(text(campaign_class), {**explored, "campaign": "plain", "class_id": "exploration"})
            connection.rollback()
        command.upgrade(config, "0017")  # the statement names the failure budget, which revision 0018 drops
        with engine.begin() as connection:
            connection.execute(text(campaign_class), {**explored, "campaign": "plain", "class_id": "exploration"})
        command.upgrade(config, "head")
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0013_renames_the_node_tables_columns_and_stored_keys_and_back(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0012")
    at = datetime(2026, 11, 10, 9, 30, tzinfo=timezone.utc)
    engine = create_engine(empty_database_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('node-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": at},
            )
            connection.execute(text("INSERT INTO node_capability (node_id, job_type, slots, slots_in_use) VALUES ('node-1', 'simulation', 2, 0)"))
            connection.execute(text("INSERT INTO node_component (node_id, component) VALUES ('node-1', 'simulation_layer/kinematic')"))
            connection.execute(
                text(
                    "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
                    " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at, allowed_nodes)"
                    " VALUES ('job-1', 'scene_generation', '{}', '{}', '{}', 0, 0, 0, 3, 'key-1', 'queued', 0, 0, :at, :at, :at, CAST(:allowed AS jsonb))"
                ),
                {"at": at, "allowed": '["node-1"]'},
            )
            connection.execute(
                text(
                    "INSERT INTO campaign_preset (id, name, description, config, created_at, updated_at) VALUES ('p1', 'chosen', '', CAST(:chosen AS jsonb), :at, :at), ('p2', 'any', '', CAST(:any AS jsonb), :at, :at)"
                ),
                {"at": at, "chosen": '{"resources": {"nodes": ["node-1"], "priority": 2}}', "any": '{"resources": {"priority": 0}}'},
            )
        command.upgrade(config, "0013")
        with engine.connect() as connection:
            assert connection.execute(text("SELECT name FROM worker_node WHERE id = 'node-1'")).scalar_one() == "worker-1"
            assert connection.execute(text("SELECT slots FROM worker_node_capability WHERE worker_node_id = 'node-1'")).scalar_one() == 2
            assert connection.execute(text("SELECT component FROM worker_node_component WHERE worker_node_id = 'node-1'")).scalar_one() == "simulation_layer/kinematic"
            assert connection.execute(text("SELECT allowed_worker_nodes FROM job WHERE id = 'job-1'")).scalar_one() == ["node-1"]
            assert connection.execute(text("SELECT config FROM campaign_preset WHERE id = 'p1'")).scalar_one() == {"resources": {"worker_nodes": ["node-1"], "priority": 2}}
            assert connection.execute(text("SELECT config FROM campaign_preset WHERE id = 'p2'")).scalar_one() == {"resources": {"priority": 0}}
        inspector = inspect(engine)
        assert {key["name"] for key in inspector.get_foreign_keys("worker_node_capability")} == {"fk_worker_node_capability_worker_node_id_worker_node"}
        assert {index["name"] for index in inspector.get_indexes("worker_node")} == {"ix_worker_node_last_seen_at"}
        assert inspector.get_pk_constraint("worker_node")["name"] == "pk_worker_node"
        command.downgrade(config, "0012")
        with engine.connect() as connection:
            assert set(inspect(connection).get_table_names()) >= {"node", "node_capability", "node_component", "node_fingerprint"}
            assert connection.execute(text("SELECT slots FROM node_capability WHERE node_id = 'node-1'")).scalar_one() == 2
            assert connection.execute(text("SELECT allowed_nodes FROM job WHERE id = 'job-1'")).scalar_one() == ["node-1"]
            assert connection.execute(text("SELECT config FROM campaign_preset WHERE id = 'p1'")).scalar_one() == {"resources": {"nodes": ["node-1"], "priority": 2}}
        command.upgrade(config, "head")
        with engine.connect() as connection:
            # The renamed tables are the code's tables once the later revisions are in too (0016 adds a column to worker_node)
            assert compare_metadata(MigrationContext.configure(connection, opts={"compare_type": True}), Base.metadata) == []
            assert connection.execute(text("SELECT instance_number FROM worker_node WHERE id = 'node-1'")).scalar_one() == 1
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0014_renames_the_stored_asv_system_names_and_back(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0013")
    at = datetime(2026, 11, 10, 9, 30, tzinfo=timezone.utc)
    payload = {"vessels": [{"id": 0, "stack": {"asv_software": "replay", "control_layer": "none"}}], "note": "asv_software stays in plain text"}
    engine = create_engine(empty_database_url)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO worker_node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('worker-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": at},
            )
            connection.execute(
                text(
                    "INSERT INTO worker_node_component (worker_node_id, component) VALUES ('worker-1', 'asv_software/replay'), ('worker-1', 'asv_software/usv_navigation'), ('worker-1', 'control_layer/none')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
                    " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at, required_components)"
                    " VALUES ('job-1', 'simulation', CAST(:payload AS jsonb), '{}', '{}', 0, 0, 0, 3, 'key-1', 'queued', 0, 0, :at, :at, :at, CAST(:components AS jsonb))"
                ),
                {"at": at, "payload": json.dumps(payload), "components": '["asv_software/replay", "control_layer/none"]'},
            )
        command.upgrade(config, "0014")
        with engine.connect() as connection:
            components = connection.execute(text("SELECT component FROM worker_node_component ORDER BY component")).scalars().all()
            assert components == ["asv_system/replay", "asv_system/usv_navigation", "control_layer/none"]
            assert connection.execute(text("SELECT required_components FROM job WHERE id = 'job-1'")).scalar_one() == ["asv_system/replay", "control_layer/none"]
            stored = connection.execute(text("SELECT payload FROM job WHERE id = 'job-1'")).scalar_one()
            assert stored == {"vessels": [{"id": 0, "stack": {"asv_system": "replay", "control_layer": "none"}}], "note": "asv_software stays in plain text"}
        command.downgrade(config, "0013")
        with engine.connect() as connection:
            components = connection.execute(text("SELECT component FROM worker_node_component ORDER BY component")).scalars().all()
            assert components == ["asv_software/replay", "asv_software/usv_navigation", "control_layer/none"]
            assert connection.execute(text("SELECT required_components FROM job WHERE id = 'job-1'")).scalar_one() == ["asv_software/replay", "control_layer/none"]
            assert connection.execute(text("SELECT payload FROM job WHERE id = 'job-1'")).scalar_one() == payload
        command.upgrade(config, "head")
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0015_renames_the_simulation_subsystem_image_in_stored_fingerprints_and_back(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0014")
    at = datetime(2026, 11, 11, 9, 30, tzinfo=timezone.utc)
    old = {"scenegems-scenario-execution-subsystem": "f1", "scenegems-gazebo-harmonic": "g1"}
    new = {"scenegems-simulation-subsystem": "f1", "scenegems-gazebo-harmonic": "g1"}
    tagged_old = {"scenegems-scenario-execution-subsystem:latest": "f1"}
    engine = create_engine(empty_database_url)

    def stored(connection):
        return {
            "images": connection.execute(text("SELECT image FROM worker_node_fingerprint ORDER BY image")).scalars().all(),
            "job": connection.execute(text("SELECT required_fingerprints FROM job WHERE id = 'job-1'")).scalar_one(),
            "tagged": connection.execute(text("SELECT required_fingerprints FROM job WHERE id = 'job-2'")).scalar_one(),
            "calibration": connection.execute(text("SELECT fingerprints, fingerprints_hash FROM calibration_result")).one(),
        }

    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO worker_node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
                    " VALUES ('worker-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
                ),
                {"at": at},
            )
            connection.execute(
                text(
                    "INSERT INTO worker_node_fingerprint (worker_node_id, image, fingerprint) VALUES"
                    " ('worker-1', 'scenegems-scenario-execution-subsystem', 'f1'), ('worker-1', 'scenegems-scenario-execution-subsystem:latest', 'f1'), ('worker-1', 'scenegems-gazebo-harmonic', 'g1')"
                )
            )
            for job_id, fingerprints in (("job-1", old), ("job-2", tagged_old)):
                connection.execute(
                    text(
                        "INSERT INTO job (id, job_type, payload, required_labels, required_fingerprints, min_memory_mb, min_cpus, priority, max_attempts,"
                        " idempotency_key, state, attempt, failed_attempts, submitted_at, available_at, updated_at, required_components)"
                        " VALUES (:id, 'simulation', '{}', '{}', CAST(:fingerprints AS jsonb), 0, 0, 0, 3, :id, 'queued', 0, 0, :at, :at, :at, '[]')"
                    ),
                    {"at": at, "id": job_id, "fingerprints": json.dumps(fingerprints)},
                )
            connection.execute(
                text(
                    "INSERT INTO calibration_result (stack, stack_hash, fingerprints, fingerprints_hash, environment, environment_hash, reference_scenario,"
                    " repeats, exact, envelope, created_at, updated_at)"
                    " VALUES ('{}', :stack_hash, CAST(:fingerprints AS jsonb), :fingerprints_hash, '{}', :stack_hash, 'reference', 3, true, '{}', :at, :at)"
                ),
                {"at": at, "stack_hash": canonical_json_sha256({}), "fingerprints": json.dumps(old), "fingerprints_hash": canonical_json_sha256(old)},
            )
        command.upgrade(config, "0015")
        with engine.connect() as connection:
            after = stored(connection)
        assert after["images"] == ["scenegems-gazebo-harmonic", "scenegems-simulation-subsystem", "scenegems-simulation-subsystem:latest"]
        assert after["job"] == new
        assert after["tagged"] == {"scenegems-simulation-subsystem:latest": "f1"}
        assert tuple(after["calibration"]) == (new, canonical_json_sha256(new)), "a calibration result is found by the hash of its renamed fingerprints"
        command.downgrade(config, "0014")
        with engine.connect() as connection:
            before = stored(connection)
        assert before["images"] == ["scenegems-gazebo-harmonic", "scenegems-scenario-execution-subsystem", "scenegems-scenario-execution-subsystem:latest"]
        assert before["job"] == old and before["tagged"] == tagged_old
        assert tuple(before["calibration"]) == (old, canonical_json_sha256(old))
        command.upgrade(config, "head")
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0016_numbers_the_stored_worker_nodes_in_the_order_they_registered(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0015")
    engine = create_engine(empty_database_url)
    insert = text(
        "INSERT INTO worker_node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at)"
        " VALUES (:id, :id, 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at)"
    )
    try:
        with engine.begin() as connection:
            for worker_node_id, day in (("worker-late", 12), ("worker-early", 10), ("worker-middle", 11)):
                connection.execute(insert, {"id": worker_node_id, "at": datetime(2026, 11, day, 9, 30, tzinfo=timezone.utc)})
        command.upgrade(config, "0016")
        with engine.connect() as connection:
            numbers = dict(connection.execute(text("SELECT id, instance_number FROM worker_node")).all())
        assert numbers == {"worker-early": 1, "worker-middle": 2, "worker-late": 3}
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(text("UPDATE worker_node SET instance_number = 1 WHERE id = 'worker-late'"))  # a number belongs to one worker node
        command.downgrade(config, "0015")
        assert "instance_number" not in {column["name"] for column in inspect(engine).get_columns("worker_node")}
        command.upgrade(config, "head")
        with engine.connect() as connection:
            assert dict(connection.execute(text("SELECT id, instance_number FROM worker_node")).all()) == numbers
    finally:
        engine.dispose()


@pytest.mark.postgres
def test_revision_0017_stops_the_open_live_session_entries_that_have_no_run(empty_database_url):
    """Nothing records a live session any more, so an entry that still waits for its run is asked to stop; every other entry is left as it is."""
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0016")
    at = datetime(2026, 11, 11, 9, 30, tzinfo=timezone.utc)
    engine = create_engine(empty_database_url)
    campaign = text(
        "INSERT INTO campaign (id, name, kind, origin, desired_state, actual_state, config_version, pinned_fingerprints, created_at, updated_at, finished_at)"
        " VALUES (:id, :id, 'workbench', :origin, :desired, :actual, 1, '{}', :at, :at, :finished)"
    )
    entries = {
        # id: origin, desired state, actual state
        "waiting": ("live_session", "running", "running"),
        "created": ("live_session", "running", "created"),
        "recorded": ("live_session", "running", "running"),  # its run is recorded: it has a case, and the engine finishes it
        "stopping": ("live_session", "stopped", "running"),
        "finished": ("live_session", "running", "completed"),
        "simulation": ("simulation", "running", "running"),  # a workbench run as a job: not a live session
    }

    def states(connection):
        return {row.id: (row.desired_state, row.actual_state) for row in connection.execute(text("SELECT id, desired_state, actual_state FROM campaign")).all()}

    try:
        with engine.begin() as connection:
            for campaign_id, (origin, desired, actual) in entries.items():
                connection.execute(campaign, {"id": campaign_id, "origin": origin, "desired": desired, "actual": actual, "at": at, "finished": at if actual == "completed" else None})
            connection.execute(
                text(
                    "INSERT INTO campaign_class (campaign_id, class_id, content_hash, vessel_count, obstacle_count, quota, failure_budget, complete_count, dropped_count,"
                    " in_flight_count, state, created_at, updated_at) VALUES ('recorded', 'item/0', :sha, 2, 0, 1, 0, 0, 0, 1, 'open', :at, :at)"
                ),
                {"at": at, "sha": "a" * 64},
            )
            connection.execute(
                text(
                    "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, progress, created_at, updated_at)"
                    " VALUES ('recorded', 'item/0', 0, 7, 1, 'monitor', 'active', 1, '{}', :at, :at)"
                ),
                {"at": at},
            )
        command.upgrade(config, "0017")
        with engine.connect() as connection:
            after = states(connection)
            touched = connection.execute(text("SELECT id FROM campaign WHERE updated_at > :at ORDER BY id"), {"at": at}).scalars().all()
        assert after == {
            "waiting": ("stopped", "running"),
            "created": ("stopped", "created"),
            "recorded": ("running", "running"),
            "stopping": ("stopped", "running"),
            "finished": ("running", "completed"),
            "simulation": ("running", "running"),
        }, "the engine moves a stopped entry to its final state on its next tick"
        assert touched == ["created", "waiting"], "only the entries the revision stopped were written"
        command.downgrade(config, "0016")
        with engine.connect() as connection:
            assert states(connection) == after, "a stopped entry stays stopped"
        command.upgrade(config, "head")
    finally:
        engine.dispose()


def _insert_a_campaign_of_revision_0017(connection, campaign_id: str, config_format: int, at, class_state: str = "open") -> int:
    """A campaign of the given config format with one FEC (failure budget 2), one case and its scene job's pipeline job; returns the case id."""
    connection.execute(
        text(
            "INSERT INTO campaign (id, name, kind, origin, desired_state, actual_state, config_version, pinned_fingerprints, created_at, updated_at)"
            " VALUES (:id, :id, 'campaign', 'wizard', 'running', 'running', 1, '{}', :at, :at)"
        ),
        {"id": campaign_id, "at": at},
    )
    connection.execute(
        text("INSERT INTO campaign_config_version (campaign_id, version, config, config_hash, created_at) VALUES (:id, 1, :config, :sha, :at)"),
        {"id": campaign_id, "config": json.dumps({"format": config_format, "name": campaign_id}), "sha": SHA, "at": at},
    )
    connection.execute(
        text(
            "INSERT INTO campaign_class (campaign_id, class_id, content_hash, vessel_count, obstacle_count, quota, failure_budget, complete_count, dropped_count,"
            " in_flight_count, state, created_at, updated_at, finished_at) VALUES (:id, 'a/b', :sha, 2, 0, 1, 2, 0, 0, 1, :state, :at, :at, :finished)"
        ),
        {"id": campaign_id, "sha": SHA, "at": at, "state": class_state, "finished": None if class_state == "open" else at},
    )
    case_id = connection.execute(
        text(
            "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, progress, created_at, updated_at)"
            " VALUES (:id, 'a/b', 0, 7, 1, 'generate_scene', 'active', 1, '{}', :at, :at) RETURNING id"
        ),
        {"id": campaign_id, "at": at},
    ).scalar_one()
    connection.execute(
        text("INSERT INTO pipeline_job (idempotency_key, campaign_id, case_id, stage, created_at) VALUES (:key, :id, :case, 'generate_scene', :at)"),
        {"key": f"campaign:{campaign_id}:case:{case_id}:generate_scene", "id": campaign_id, "case": case_id, "at": at},
    )
    return case_id


@pytest.mark.postgres
def test_revision_0018_numbers_the_tries_drops_the_fec_budget_and_back(empty_database_url):
    """Up: every stored pipeline job is a first try, not judged yet, and no FEC has a failure budget. Down: format 4 campaigns, later tries and partial FECs go."""
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0017")
    at = datetime(2026, 11, 29, 9, 30, tzinfo=timezone.utc)
    engine = create_engine(empty_database_url)

    def columns(table):
        return {column["name"] for column in inspect(engine).get_columns(table)}

    def indexes():
        return {index["name"] for index in inspect(engine).get_indexes("artifact_reference")}

    try:
        with engine.begin() as connection:
            _insert_a_campaign_of_revision_0017(connection, "stored", 3, at)
        command.upgrade(config, "0018")
        assert "failure_budget" not in columns("campaign_class") and {"try_index", "outcome", "outcome_reason"} <= columns("pipeline_job")
        assert "ix_artifact_reference_campaign_id_id" in indexes() and "ix_artifact_reference_campaign_id" not in indexes()
        with engine.begin() as connection:
            assert connection.execute(text("SELECT try_index, outcome, outcome_reason FROM pipeline_job")).one() == (0, None, None), "a stored pipeline job is a first try, not judged"
            case_id = _insert_a_campaign_of_revision_0017_without_budget(connection, "tries", 4, at)
            connection.execute(
                text("INSERT INTO pipeline_job (idempotency_key, campaign_id, case_id, stage, try_index, created_at) VALUES (:key, 'tries', :case, 'generate_scene', 1, :at)"),
                {"key": f"campaign:tries:case:{case_id}:generate_scene:try:1", "case": case_id, "at": at},
            )
            connection.execute(text("UPDATE campaign_class SET state = 'partial', finished_at = :at WHERE campaign_id = 'stored'"), {"at": at})
            connection.execute(text("INSERT INTO campaign_event (campaign_id, at, kind, class_id, detail) VALUES ('stored', :at, 'class_partial', 'a/b', '{}')"), {"at": at})
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(text("UPDATE pipeline_job SET try_index = -1"))
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(text("UPDATE pipeline_job SET outcome = 'failed'"))  # judged only once linked to a job
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(text("UPDATE campaign_class SET state = 'lost'"))
        command.downgrade(config, "0017")
        assert "failure_budget" in columns("campaign_class") and not {"try_index", "outcome", "outcome_reason"} & columns("pipeline_job")
        assert "ix_artifact_reference_campaign_id" in indexes() and "ix_artifact_reference_campaign_id_id" not in indexes()
        with engine.connect() as connection:
            assert connection.execute(text("SELECT id FROM campaign")).scalars().all() == ["stored"], "a format 4 campaign is deleted"
            assert connection.execute(text("SELECT state, failure_budget FROM campaign_class")).one() == ("abandoned", 0), "a partial FEC is abandoned, with the budget 0"
            assert connection.execute(text("SELECT kind FROM campaign_event WHERE campaign_id = 'stored'")).scalars().all() == ["class_abandoned"]
            assert connection.execute(text("SELECT count(*) FROM pipeline_job")).scalar_one() == 1
        command.upgrade(config, "head")
    finally:
        engine.dispose()


def _insert_a_campaign_of_revision_0017_without_budget(connection, campaign_id: str, config_format: int, at) -> int:
    """_insert_a_campaign_of_revision_0017 as revision 0018 stores it: the FEC without a failure budget."""
    connection.execute(
        text(
            "INSERT INTO campaign (id, name, kind, origin, desired_state, actual_state, config_version, pinned_fingerprints, created_at, updated_at)"
            " VALUES (:id, :id, 'campaign', 'wizard', 'running', 'running', 1, '{}', :at, :at)"
        ),
        {"id": campaign_id, "at": at},
    )
    connection.execute(
        text("INSERT INTO campaign_config_version (campaign_id, version, config, config_hash, created_at) VALUES (:id, 1, :config, :sha, :at)"),
        {"id": campaign_id, "config": json.dumps({"format": config_format, "name": campaign_id}), "sha": SHA, "at": at},
    )
    connection.execute(
        text(
            "INSERT INTO campaign_class (campaign_id, class_id, content_hash, vessel_count, obstacle_count, quota, complete_count, dropped_count,"
            " in_flight_count, state, created_at, updated_at) VALUES (:id, 'a/b', :sha, 2, 0, 1, 0, 0, 1, 'open', :at, :at)"
        ),
        {"id": campaign_id, "sha": SHA, "at": at},
    )
    case_id = connection.execute(
        text(
            "INSERT INTO scenario_case (campaign_id, class_id, case_index, seed, config_version, stage, state, version, progress, created_at, updated_at)"
            " VALUES (:id, 'a/b', 0, 7, 1, 'generate_scene', 'active', 1, '{}', :at, :at) RETURNING id"
        ),
        {"id": campaign_id, "at": at},
    ).scalar_one()
    connection.execute(
        text("INSERT INTO pipeline_job (idempotency_key, campaign_id, case_id, stage, created_at) VALUES (:key, :id, :case, 'generate_scene', :at)"),
        {"key": f"campaign:{campaign_id}:case:{case_id}:generate_scene", "id": campaign_id, "case": case_id, "at": at},
    )
    return case_id


@pytest.mark.postgres
def test_revision_0020_adds_the_resource_samples_and_leaves_the_stored_worker_nodes_without_cpu_in_use(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0019")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 12, 2, 9, 30, tzinfo=timezone.utc)
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO worker_node (id, name, status, labels, software_revision, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, registered_at, last_seen_at, instance_number)"
                    " VALUES ('worker-1', 'worker-1', 'online', '{}', 'abc', 4, 1000, 500, 5000, 0.1, :at, :at, 1)"
                ),
                {"at": at},
            )
        command.upgrade(config, "0020")
        with engine.begin() as connection:
            assert connection.execute(text("SELECT cpu_usage FROM worker_node")).scalar_one() is None
            connection.execute(
                text(
                    "INSERT INTO worker_node_resource_sample (worker_node_id, worker_node_name, sampled_at, cpus, memory_mb, free_memory_mb, free_disk_mb, load_average, slots)"
                    " VALUES ('gone', 'gone', :at, 4, 1000, 500, 5000, 0.1, '{\"simulation\": 2}')"
                ),
                {"at": at},
            )  # no worker node of that id: a sample outlives its worker node
        command.downgrade(config, "0019")
        inspector = inspect(engine)
        assert "worker_node_resource_sample" not in inspector.get_table_names()
        assert "cpu_usage" not in {column["name"] for column in inspector.get_columns("worker_node")}
        command.upgrade(config, "head")
    finally:
        engine.dispose()


OLD_IMAGE, NEW_IMAGE = "scenegems-design-space-exploration-subsystem", "scenegems-edge-case-generation-subsystem"
TABLES_OF_0021 = (
    "worker_node_capability",
    "worker_node_component",
    "worker_node_fingerprint",
    "worker_node_resource_sample",
    "job",
    "campaign",
    "campaign_config_version",
    "campaign_preset",
    "campaign_class",
    "campaign_task",
    "pipeline_job",
    "run_record",
    "verdict",
    "campaign_event",
    "calibration_result",
)


def _insert(connection, table: str, **values):
    """One row; a dict or a list is stored as JSONB, {} and [] included. Returns the id of a table that has one."""
    columns = {name: json.dumps(value) if isinstance(value, (dict, list)) and name != "path_key" else value for name, value in values.items()}
    returning = " RETURNING id" if "id" in {column["name"] for column in inspect(connection).get_columns(table)} else ""
    result = connection.execute(text(f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join(':' + name for name in columns)}){returning}"), columns)
    return result.scalar_one() if returning else None


def _insert_an_edge_case_campaign_of_revision_0020(connection, at) -> None:
    """A campaign that explores and goes on, as revision 0020 stores it: an exploration task that ended, one whose job is an intent, and an explored FEC that was simulated and judged."""
    old_config = {
        "format": 4,
        "name": "design_space_exploration",
        "steps": ["design_space_exploration", "scene_generation"],
        "design_space_exploration": {"specification": 'the problem may say "explore_design_space"', "scopes": ["TS = 1"]},
        "input": {"functional_scenarios": [], "items": [{"name": "a", "source": {"campaign_id": "x", "task_id": 1, "step": "design_space_exploration"}}, {"name": "b", "source": {"file": "f"}}]},
    }
    stamps = {"created_at": at, "updated_at": at}
    machine = {"software_revision": "abc", "cpus": 4, "memory_mb": 1000, "free_memory_mb": 500, "free_disk_mb": 5000, "load_average": 0.1}
    _insert(connection, "worker_node", id="worker-1", name="worker-1", status="online", labels={}, registered_at=at, last_seen_at=at, instance_number=1, **machine)
    for job_type in ("design_space_exploration", "simulation"):
        _insert(connection, "worker_node_capability", worker_node_id="worker-1", job_type=job_type, slots=1, slots_in_use=0)
    for component in ("design_space_exploration", "asv_system/replay"):
        _insert(connection, "worker_node_component", worker_node_id="worker-1", component=component)
    for image in (OLD_IMAGE, f"{OLD_IMAGE}:latest", "scenegems-gazebo-harmonic"):
        _insert(connection, "worker_node_fingerprint", worker_node_id="worker-1", image=image, fingerprint="f1")
    sample = {key: value for key, value in machine.items() if key != "software_revision"}
    for slots, in_use in (({"design_space_exploration": 1, "simulation": 2}, {"design_space_exploration": 0}), ({"simulation": 2}, None)):
        _insert(connection, "worker_node_resource_sample", worker_node_id="worker-1", worker_node_name="worker-1", sampled_at=at, slots=slots, slots_in_use=in_use, **sample)
    _insert(
        connection,
        "campaign",
        id="c1",
        name="c1",
        kind="workbench",
        origin="design_space_exploration",
        desired_state="running",
        actual_state="running",
        config_version=1,
        pinned_fingerprints={OLD_IMAGE: "f1", "scenegems-gazebo-harmonic": "g1"},
        **stamps,
    )
    _insert(connection, "campaign_config_version", campaign_id="c1", version=1, config=old_config, config_hash=SHA, created_at=at)
    _insert(connection, "campaign_preset", id="p1", name="preset", description="", config={key: value for key, value in old_config.items() if key != "input"}, **stamps)
    counts = {"content_hash": SHA, "obstacle_count": 0, "replicas": 1, "complete_count": 0, "dropped_count": 0, "in_flight_count": 1, "state": "open"}
    for class_id, vessels in (("exploration", 0), ("explored/0.0/00002", 2), ("all/explored", 2)):
        _insert(connection, "campaign_class", campaign_id="c1", class_id=class_id, vessel_count=vessels, **counts, **stamps)
    task = {"campaign_id": "c1", "seed": 7, "config_version": 1, "version": 1, **stamps}
    exploring = {"class_id": "exploration", "step": "design_space_exploration", "stage": "explore_design_space", **task}
    ended = _insert(
        connection,
        "campaign_task",
        path="0.0",
        path_key=[0, 0],
        replica_index=0,
        scope_index=0,
        state="active",
        progress={"steps": {"explore_design_space": "succeeded"}, "runs": {}, "tries": {"explore_design_space": 1}, "explored": [{"sha256": SHA, "index": 2}]},
        **exploring,
    )
    waiting = _insert(connection, "campaign_task", path="0.1", path_key=[0, 1], replica_index=1, scope_index=0, state="active", progress={"steps": {}, "runs": {}}, **exploring)
    scene = _insert(
        connection,
        "campaign_task",
        class_id="explored/0.0/00002",
        step="scene_generation",
        stage="generate_scene",
        path="0",
        path_key=[0],
        replica_index=0,
        state="active",
        input_source={"campaign_id": "c1", "task_id": ended, "step": "design_space_exploration"},
        progress={"steps": {}, "runs": {}},
        **task,
    )
    job = {"payload": {}, "required_labels": {}, "min_memory_mb": 0, "min_cpus": 0, "priority": 0, "max_attempts": 3, "state": "queued", "attempt": 0, "failed_attempts": 0}
    for job_id, key in (("job-1", f"campaign:c1:task:{ended}:explore_design_space:try:1"), ("job-2", "a client's explore_design_space")):
        _insert(
            connection,
            "job",
            id=job_id,
            job_type="design_space_exploration",
            idempotency_key=key,
            required_fingerprints={OLD_IMAGE: "f1"},
            required_components=["design_space_exploration"],
            submitted_at=at,
            available_at=at,
            updated_at=at,
            **job,
        )
    _insert(
        connection,
        "pipeline_job",
        idempotency_key=f"campaign:c1:task:{ended}:explore_design_space:try:1",
        campaign_id="c1",
        task_id=ended,
        stage="explore_design_space",
        try_index=1,
        job_id="job-1",
        submitted_at=at,
        created_at=at,
    )
    key = f"campaign:c1:task:{waiting}:explore_design_space"
    submission = {
        "job_type": "design_space_exploration",
        "payload": {"problem": "// says explore_design_space and design_space_exploration"},
        "requirements": {"components": ["design_space_exploration"], "fingerprints": {OLD_IMAGE: "f1"}},
        "idempotency_key": key,
    }
    _insert(connection, "pipeline_job", idempotency_key=key, campaign_id="c1", task_id=waiting, stage="explore_design_space", submission=submission, created_at=at)
    other = {"job_type": "simulation", "payload": {}, "requirements": {"components": [], "fingerprints": {}}, "idempotency_key": "k"}
    _insert(connection, "pipeline_job", idempotency_key=f"campaign:c1:task:{scene}:generate_scene", campaign_id="c1", task_id=scene, stage="generate_scene", submission=other, created_at=at)
    run = _insert(
        connection,
        "run_record",
        task_id=scene,
        campaign_id="c1",
        class_id="explored/0.0/00002",
        run_index=0,
        repeat_index=0,
        source="job",
        trajectories_complete=True,
        stack={},
        environment={},
        seed=7,
        artifacts={},
        fingerprints={OLD_IMAGE: "f1"},
        durations_s={},
        created_at=at,
    )
    _insert(
        connection,
        "verdict",
        task_id=scene,
        campaign_id="c1",
        class_id="explored/0.0/00002",
        step="scene",
        run_index=0,
        run_record_id=run,
        state="passed",
        monitor="post_hoc",
        rule_outcomes={},
        failed_rules=[],
        sensitive=False,
        created_at=at,
    )
    for class_id, detail in (("exploration", {"explored": {"fecs": 1}}), (None, {"text": "the exploration started"})):
        _insert(connection, "campaign_event", campaign_id="c1", at=at, kind="note", class_id=class_id, detail=detail)
    fingerprints = {OLD_IMAGE: "f1", "scenegems-gazebo-harmonic": "g1"}
    _insert(
        connection,
        "calibration_result",
        stack={},
        stack_hash=SHA,
        fingerprints=fingerprints,
        fingerprints_hash=canonical_json_sha256(fingerprints),
        environment={},
        environment_hash=SHA,
        reference_scenario="explored",
        repeats=3,
        exact=True,
        envelope={},
        **stamps,
    )


@pytest.mark.postgres
def test_revision_0021_names_the_edge_case_generation_in_every_stored_value_and_back(empty_database_url):
    config = alembic_config(empty_database_url)
    command.upgrade(config, "0020")
    engine = create_engine(empty_database_url)
    at = datetime(2026, 12, 3, 9, 30, tzinfo=timezone.utc)

    def stored():
        with engine.connect() as connection:
            return {table: sorted((dict(row._mapping) for row in connection.execute(text(f"SELECT * FROM {table}"))), key=str) for table in TABLES_OF_0021}

    def column(rows, table, name):
        return sorted((row[name] for row in rows[table]), key=str)

    try:
        with engine.begin() as connection:
            _insert_an_edge_case_campaign_of_revision_0020(connection, at)
        before = stored()
        command.upgrade(config, "0021")
        after = stored()
        assert column(after, "job", "job_type") == ["edge_case_generation"] * 2
        assert column(after, "job", "required_components") == [["edge_case_generation"]] * 2 and column(after, "job", "required_fingerprints") == [{NEW_IMAGE: "f1"}] * 2
        assert column(after, "worker_node_capability", "job_type") == ["edge_case_generation", "simulation"]
        assert column(after, "worker_node_component", "component") == ["asv_system/replay", "edge_case_generation"]
        assert column(after, "worker_node_fingerprint", "image") == [NEW_IMAGE, f"{NEW_IMAGE}:latest", "scenegems-gazebo-harmonic"]
        samples = sorted(((row["slots"], row["slots_in_use"]) for row in after["worker_node_resource_sample"]), key=lambda sample: len(sample[0]))
        assert samples == [({"simulation": 2}, None), ({"edge_case_generation": 1, "simulation": 2}, {"edge_case_generation": 0})]
        (campaign,) = after["campaign"]
        assert campaign["origin"] == "edge_case_generation" and campaign["pinned_fingerprints"] == {NEW_IMAGE: "f1", "scenegems-gazebo-harmonic": "g1"}
        (version,) = after["campaign_config_version"]
        section = {"specification": 'the problem may say "explore_design_space"', "scopes": ["TS = 1"]}
        assert version["config_hash"] == SHA and version["config"] == {
            "format": 4,
            "name": "design_space_exploration",  # a name the operator gave
            "steps": ["edge_case_generation", "scene_generation"],
            "edge_case_generation": section,
            "input": {"functional_scenarios": [], "items": [{"name": "a", "source": {"campaign_id": "x", "task_id": 1, "step": "edge_case_generation"}}, {"name": "b", "source": {"file": "f"}}]},
        }
        (preset,) = after["campaign_preset"]
        assert preset["config"]["steps"] == ["edge_case_generation", "scene_generation"] and preset["config"]["edge_case_generation"] == section and "input" not in preset["config"]
        assert column(after, "campaign_class", "class_id") == ["all/explored", "edge_case_generation", "generated/0.0/00002"]
        tasks = {(row["class_id"], row["path"]): row for row in after["campaign_task"]}
        ended, waiting, scene = tasks[("edge_case_generation", "0.0")], tasks[("edge_case_generation", "0.1")], tasks[("generated/0.0/00002", "0")]
        assert (ended["step"], ended["stage"]) == (waiting["step"], waiting["stage"]) == ("edge_case_generation", "generate_edge_cases")
        assert ended["progress"] == {"steps": {"generate_edge_cases": "succeeded"}, "runs": {}, "tries": {"generate_edge_cases": 1}, "generated_fecs": [{"sha256": SHA, "index": 2}]}
        assert waiting["progress"] == {"steps": {}, "runs": {}}
        assert (scene["step"], scene["input_source"]) == ("scene_generation", {"campaign_id": "c1", "task_id": ended["id"], "step": "edge_case_generation"})
        tried, kept = f"campaign:c1:task:{ended['id']}:generate_edge_cases:try:1", f"campaign:c1:task:{waiting['id']}:generate_edge_cases"
        assert column(after, "job", "idempotency_key") == sorted([tried, "a client's explore_design_space"]), "a key of another form is a client's own"
        pipeline_jobs = {row["idempotency_key"]: row for row in after["pipeline_job"]}
        assert set(pipeline_jobs) == {tried, kept, f"campaign:c1:task:{scene['id']}:generate_scene"}
        assert pipeline_jobs[tried]["stage"] == pipeline_jobs[kept]["stage"] == "generate_edge_cases" and pipeline_jobs[tried]["submission"] is None
        assert pipeline_jobs[kept]["submission"] == {
            "job_type": "edge_case_generation",
            "payload": {"problem": "// says explore_design_space and design_space_exploration"},
            "requirements": {"components": ["edge_case_generation"], "fingerprints": {NEW_IMAGE: "f1"}},
            "idempotency_key": kept,
        }
        assert pipeline_jobs[f"campaign:c1:task:{scene['id']}:generate_scene"]["submission"]["requirements"] == {"components": [], "fingerprints": {}}
        (run,), (verdict,) = after["run_record"], after["verdict"]
        assert (run["class_id"], verdict["class_id"], run["fingerprints"]) == ("generated/0.0/00002", "generated/0.0/00002", {NEW_IMAGE: "f1"})
        assert column(after, "campaign_event", "class_id") == [None, "edge_case_generation"]
        assert column(after, "campaign_event", "detail") == column(before, "campaign_event", "detail"), "what an event said is history"
        (calibration,) = after["calibration_result"]
        renamed = {NEW_IMAGE: "f1", "scenegems-gazebo-harmonic": "g1"}
        assert (calibration["fingerprints"], calibration["fingerprints_hash"], calibration["reference_scenario"]) == (renamed, canonical_json_sha256(renamed), "explored")

        for statement in (
            "UPDATE job SET job_type = 'design_space_exploration'",
            "UPDATE worker_node_capability SET job_type = 'design_space_exploration'",
            "UPDATE campaign SET origin = 'design_space_exploration'",
            "UPDATE campaign_task SET step = 'design_space_exploration'",
            "UPDATE campaign_task SET stage = 'explore_design_space'",
            "UPDATE pipeline_job SET stage = 'explore_design_space'",
            "UPDATE campaign_task SET scope_index = 0 WHERE step = 'scene_generation'",
            "UPDATE campaign_task SET class_id = 'no-such-class'",
        ):
            with pytest.raises(IntegrityError), engine.begin() as connection:
                connection.execute(text(statement))

        command.downgrade(config, "0020")
        assert stored() == before
        command.upgrade(config, "head")
        assert stored() == after
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM verdict"))
            connection.execute(text("DELETE FROM pipeline_job"))
            connection.execute(text("DELETE FROM campaign_class WHERE class_id = 'generated/0.0/00002'"))
            assert connection.execute(text("SELECT count(*) FROM campaign_task WHERE step = 'scene_generation'")).scalar_one() == 0, "the tasks of a class go with it, as before"
    finally:
        engine.dispose()
