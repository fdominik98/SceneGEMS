import pytest

from scenegems_tool.persistence.schema import (
    ArtifactReferenceRow,
    CalibrationResultRow,
    CampaignActualState,
    CampaignClassRow,
    CampaignKind,
    CampaignOrigin,
    CampaignRow,
    CampaignTaskRow,
    PipelineJobRow,
    RunRecordRow,
    TaskState,
    TaskStep,
    VerdictRow,
)
from scenegems_tool.persistence.schema.artifact_tables import require_sha256_hex, sha256_hex_check
from scenegems_tool.persistence.schema.campaign_tables import KIND_OF_ORIGIN_CHECK

MAX_IDENTIFIER = 63  # Postgres truncates longer names


def _names(table):
    return {constraint.name for constraint in table.constraints} | {index.name for index in table.indexes}


def test_every_name_fits_postgres():
    from scenegems_tool.persistence.schema import Base

    too_long = sorted(name for table in Base.metadata.tables.values() for name in _names(table) if name and len(name) > MAX_IDENTIFIER)
    assert too_long == []


def test_hash_columns_hold_sha256_hex():
    assert {"ck_campaign_task_output_artifact_is_sha256_hex", "ck_campaign_task_input_artifact_is_sha256_hex"} <= _names(CampaignTaskRow.__table__)
    assert "ck_campaign_class_content_hash_is_sha256_hex" in _names(CampaignClassRow.__table__)
    assert sha256_hex_check("hash") == "hash ~ '^[0-9a-f]{64}$'"
    assert sha256_hex_check("scene", nullable=True) == "scene IS NULL OR scene ~ '^[0-9a-f]{64}$'"


@pytest.mark.parametrize("value", ["a" * 63, "A" * 64, "g" * 64, None, 12])
def test_require_sha256_hex_refuses(value):
    with pytest.raises(ValueError):
        require_sha256_hex(value)


def test_require_sha256_hex_accepts():
    assert require_sha256_hex("0f" * 32) == "0f" * 32


def test_keys_of_the_engine_and_the_api():
    assert {"uq_campaign_task_campaign_id_class_id_path", "ix_campaign_task_parent_id", "ix_campaign_task_campaign_id_step_class_id"} <= _names(CampaignTaskRow.__table__)
    assert {"uq_pipeline_job_idempotency_key", "uq_pipeline_job_job_id", "ix_pipeline_job_intents"} <= _names(PipelineJobRow.__table__)
    assert "uq_run_record_task_id_repeat_index" in _names(RunRecordRow.__table__)
    assert {"uq_verdict_task_id", "ix_verdict_campaign_id_class_id_state", "ck_verdict_unmonitored_by_the_empty_monitor"} <= _names(VerdictRow.__table__)
    assert {"ix_verdict_campaign_id_step_state", "ck_verdict_one_verdict_per_generation_step"} <= _names(VerdictRow.__table__)
    assert "uq_artifact_reference_artifact_hash_holder_kind_holder_id_role" in _names(ArtifactReferenceRow.__table__)
    assert {"ck_artifact_reference_uploads_expire", "ix_artifact_reference_expires_at"} <= _names(ArtifactReferenceRow.__table__)
    assert {"ix_campaign_kind_created_at", "ck_campaign_origin_of_the_kind"} <= _names(CampaignRow.__table__)


def test_origins_belong_to_one_kind():
    assert {origin for origin in CampaignOrigin if origin.kind == CampaignKind.CAMPAIGN} == {CampaignOrigin.WIZARD, CampaignOrigin.CLI}
    assert {origin.kind for origin in CampaignOrigin} == set(CampaignKind)
    assert "origin IN ('wizard', 'cli')" in KIND_OF_ORIGIN_CHECK
    assert "uq_calibration_result_key" in _names(CalibrationResultRow.__table__)


def test_intent_index_covers_intents_only():
    index = next(index for index in PipelineJobRow.__table__.indexes if index.name == "ix_pipeline_job_intents")
    assert str(index.dialect_options["postgresql"]["where"]) == "job_id IS NULL"


def test_artifacts_are_not_foreign_keys_of_tasks_and_runs():
    # Retention deletes artifacts that tasks and runs still name, once their references are gone
    assert not CampaignTaskRow.__table__.c.output_artifact.foreign_keys and not CampaignTaskRow.__table__.c.input_artifact.foreign_keys
    (foreign_key,) = ArtifactReferenceRow.__table__.c.artifact_hash.foreign_keys
    assert foreign_key.ondelete == "RESTRICT"


def test_final_states():
    assert {state for state in CampaignActualState if state.is_final} == {CampaignActualState.STOPPED, CampaignActualState.COMPLETED}
    assert {state for state in TaskState if not state.is_final} == {TaskState.ACTIVE}
    assert {state for state in TaskState if state.is_lost} == {TaskState.DROPPED, TaskState.FAILED}


def test_a_task_names_its_parent_and_its_scope_or_run():
    (parent,) = CampaignTaskRow.__table__.c.parent_id.foreign_keys
    assert (parent.target_fullname, parent.ondelete) == ("campaign_task.id", "CASCADE")
    assert CampaignTaskRow.__table__.c.parent_id.nullable  # a root has none
    assert {"ck_campaign_task_scope_of_an_exploration", "ck_campaign_task_run_of_a_simulation", "ck_campaign_task_indexes_not_negative"} <= _names(CampaignTaskRow.__table__)
    assert [step.value for step in TaskStep] == ["design_space_exploration", "scene_generation", "trajectory_generation", "simulation"]
