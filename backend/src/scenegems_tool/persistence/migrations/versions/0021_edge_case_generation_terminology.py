"""Edge case generation terminology: stored values take the names of the edge case generation.

SceneGEMS calls what was the design space exploration its edge case generation. The stored names follow:

    job type, campaign origin, task step, component, slot    design_space_exploration to edge_case_generation
    pipeline stage (also in idempotency keys and progress)   explore_design_space to generate_edge_cases
    image of a fingerprint                                   scenegems-design-space-exploration-subsystem to
                                                             scenegems-edge-case-generation-subsystem
    config: section, steps and the step of an item's source  design_space_exploration to edge_case_generation
    FEC of the campaign's first step itself                  exploration to edge_case_generation
    FEC a task of that step found                            explored/... to generated/...
    key of the FECs a task found, in its progress            explored to generated_fecs

Without them a campaign that runs on would wait for an image no worker node reports any more, look
for its jobs under another idempotency key, or not find its FECs. The CHECK constraints that name the values
are replaced. Config hashes stay: a config is hashed under the old names (hashed_form of
assurance/campaign/campaign_config.py). A calibration result is found by the hash of its
fingerprints, so that hash is computed again, in SQL as in 0015, so the revision also renders
offline. The details of events, the reasons of states and the scenario names of calibration results
keep their text: they are history. Nothing is deleted, and the downgrade renames everything back.

Revision ID: 0021
Revises: 0020
Create Date: 2026-12-03
"""

from typing import NamedTuple, Sequence, Tuple, Union

from alembic import op

revision: str = "0021"
down_revision: Union[str, Sequence[str], None] = "0020"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


class Names(NamedTuple):
    step: str  # the job type, the campaign origin, the task step, the component and the config section
    stage: str
    image: str
    own_class: str  # the class of the first step itself
    class_prefix: str  # of the classes of the FECs it found
    found_key: str  # of the FECs a task found, in its progress
    scope_check: str  # the CHECK constraint of a task's scope index


OLD = Names("design_space_exploration", "explore_design_space", "scenegems-design-space-exploration-subsystem", "exploration", "explored/", "explored", "scope_of_an_exploration")
NEW = Names("edge_case_generation", "generate_edge_cases", "scenegems-edge-case-generation-subsystem", "edge_case_generation", "generated/", "generated_fecs", "scope_of_edge_cases")

# Enum values as of this revision; a later revision that adds a value replaces the constraint.
OTHER_JOB_TYPES = ("scene_generation", "trajectory_generation", "simulation", "monitoring.post_hoc", "calibration.deviation")
OTHER_CAMPAIGN_ORIGINS = ("wizard", "cli", "scene_generation", "trajectory_generation", "simulation", "live_session")
OTHER_TASK_STEPS = ("scene_generation", "trajectory_generation", "simulation")
OTHER_PIPELINE_STAGES = ("generate_scene", "monitor_scene", "generate_trajectories", "monitor_trajectories", "simulate", "monitor", "calibrate", "verdict")
JOB_TYPES = (NEW.step,) + OTHER_JOB_TYPES
CAMPAIGN_ORIGINS = (NEW.step,) + OTHER_CAMPAIGN_ORIGINS
TASK_STEPS = (NEW.step,) + OTHER_TASK_STEPS
PIPELINE_STAGES = (NEW.stage,) + OTHER_PIPELINE_STAGES

CLASS_KEY = "fk_campaign_task_campaign_class"
# Tables whose class_id names a campaign's class
CLASS_TABLES: Tuple[str, ...] = ("campaign_class", "campaign_task", "run_record", "verdict", "campaign_event")
# Tables whose config column holds a campaign config
CONFIG_TABLES: Tuple[str, ...] = ("campaign_config_version", "campaign_preset")
# (table, JSONB column) holding a map of image name to fingerprint, or a document with one (a kept job submission)
FINGERPRINT_COLUMNS: Tuple[Tuple[str, str], ...] = (
    ("job", "required_fingerprints"),
    ("campaign", "pinned_fingerprints"),
    ("run_record", "fingerprints"),
    ("calibration_result", "fingerprints"),
    ("pipeline_job", "submission"),
)
# The canonical JSON of a JSONB map of strings: {"key":"value",...} with the keys in code point order
CANONICAL_FINGERPRINTS = (
    "'{' || COALESCE((SELECT string_agg(to_json(pair.key)::text || ':' || to_json(pair.value)::text, ',' ORDER BY pair.key COLLATE \"C\")"
    " FROM jsonb_each_text(calibration_result.fingerprints) AS pair), '') || '}'"
)


def _one_of(column: str, values: Sequence[str]) -> str:
    return f"{column} IN ({', '.join(repr(value) for value in values)})"


def _drop_checks(names: Names) -> None:
    for table in ("job", "worker_node_capability"):
        op.drop_constraint(f"ck_{table}_job_type", table, type_="check")
    op.drop_constraint("ck_campaign_origin", "campaign", type_="check")
    for name in ("step", "stage", names.scope_check):
        op.drop_constraint(f"ck_campaign_task_{name}", "campaign_task", type_="check")
    op.drop_constraint("ck_pipeline_job_stage", "pipeline_job", type_="check")


def _create_checks(names: Names) -> None:
    for table in ("job", "worker_node_capability"):
        op.create_check_constraint(f"ck_{table}_job_type", table, _one_of("job_type", (names.step,) + OTHER_JOB_TYPES))
    op.create_check_constraint("ck_campaign_origin", "campaign", _one_of("origin", (names.step,) + OTHER_CAMPAIGN_ORIGINS))
    op.create_check_constraint("ck_campaign_task_step", "campaign_task", _one_of("step", (names.step,) + OTHER_TASK_STEPS))
    op.create_check_constraint("ck_campaign_task_stage", "campaign_task", _one_of("stage", (names.stage,) + OTHER_PIPELINE_STAGES))
    op.create_check_constraint(f"ck_campaign_task_{names.scope_check}", "campaign_task", f"(step = '{names.step}') = (scope_index IS NOT NULL)")
    op.create_check_constraint("ck_pipeline_job_stage", "pipeline_job", _one_of("stage", (names.stage,) + OTHER_PIPELINE_STAGES))


def _rename_values(old: Names, new: Names) -> None:
    """The enum values, the components, the slots and the idempotency keys."""
    for table, column, before, after in (
        ("job", "job_type", old.step, new.step),
        ("worker_node_capability", "job_type", old.step, new.step),
        ("worker_node_component", "component", old.step, new.step),
        ("campaign", "origin", old.step, new.step),
        ("campaign_task", "step", old.step, new.step),
        ("campaign_task", "stage", old.stage, new.stage),
        ("pipeline_job", "stage", old.stage, new.stage),
    ):
        op.execute(f"UPDATE {table} SET {column} = '{after}' WHERE {column} = '{before}'")
    op.execute(f"UPDATE job SET required_components = {_renamed_in_list('required_components', old.step, new.step)} WHERE required_components @> '[\"{old.step}\"]'")
    for column in ("slots", "slots_in_use"):
        op.execute(f"UPDATE worker_node_resource_sample SET {column} = {_renamed_key(column, old.step, new.step)} WHERE jsonb_exists({column}, '{old.step}')")
    # campaign:<id>:task:<task id>:<stage>, with :try:<t> for a later try; a key of another form is a client's own
    for table in ("job", "pipeline_job"):
        op.execute(f"UPDATE {table} SET idempotency_key = replace(idempotency_key, '{old.stage}', '{new.stage}') WHERE starts_with(idempotency_key, 'campaign') AND {_names_stage(old)}")


def _names_stage(names: Names) -> str:
    return f"'{names.stage}' = ANY (string_to_array(idempotency_key, chr(58)))"  # chr(58): a colon


def _renamed_key(document: str, old: str, new: str) -> str:
    return f"({document} - '{old}') || jsonb_build_object('{new}', {document} -> '{old}')"


def _renamed_in_list(document: str, old: str, new: str) -> str:
    """The JSONB list with the string old as new, in the same order; an empty one for an absent list (jsonb_set with NULL would empty the whole document)."""
    return (
        f"(SELECT COALESCE(jsonb_agg(CASE WHEN entry.value = to_jsonb('{old}'::text) THEN to_jsonb('{new}'::text) ELSE entry.value END ORDER BY entry.position), '[]'::jsonb)"
        f" FROM jsonb_array_elements({document}) WITH ORDINALITY AS entry(value, position))"
    )


def _rename_configs(old: Names, new: Names) -> None:
    steps = _renamed_in_list("config -> 'steps'", old.step, new.step)
    for table in CONFIG_TABLES:
        op.execute(f"UPDATE {table} SET config = {_renamed_key('config', old.step, new.step)} WHERE jsonb_exists(config, '{old.step}')")
        op.execute(f"UPDATE {table} SET config = jsonb_set(config, '{{steps}}', {steps}) WHERE config -> 'steps' @> '[\"{old.step}\"]'")
        op.execute(
            f"UPDATE {table} SET config = jsonb_set(config, '{{input,items}}',"
            f" (SELECT jsonb_agg(CASE WHEN entry.value #>> '{{source,step}}' = '{old.step}' THEN jsonb_set(entry.value, '{{source,step}}', '\"{new.step}\"') ELSE entry.value END"
            " ORDER BY entry.position) FROM jsonb_array_elements(config #> '{input,items}') WITH ORDINALITY AS entry(value, position)))"
            f" WHERE config #> '{{input,items}}' @> jsonb_build_array(jsonb_build_object('source', jsonb_build_object('step', '{old.step}')))"
        )


def _rename_tasks(old: Names, new: Names) -> None:
    """What a task's row and its kept job submission say of the step: its progress, the source of its input, the job."""
    components = _renamed_in_list("submission #> '{requirements,components}'", old.step, new.step)
    for part in ("steps", "tries"):
        stages = _renamed_key(f"(progress -> '{part}')", old.stage, new.stage)
        op.execute(f"UPDATE campaign_task SET progress = jsonb_set(progress, '{{{part}}}', {stages})" f" WHERE jsonb_exists(progress -> '{part}', '{old.stage}')")
    op.execute(f"UPDATE campaign_task SET progress = {_renamed_key('progress', old.found_key, new.found_key)} WHERE jsonb_exists(progress, '{old.found_key}')")
    op.execute(f"UPDATE campaign_task SET input_source = jsonb_set(input_source, '{{step}}', '\"{new.step}\"') WHERE input_source ->> 'step' = '{old.step}'")
    op.execute(
        "UPDATE pipeline_job SET submission = jsonb_set(jsonb_set(jsonb_set(submission,"
        f" '{{job_type}}', '\"{new.step}\"'),"
        f" '{{idempotency_key}}', COALESCE(to_jsonb(replace(submission ->> 'idempotency_key', '{old.stage}', '{new.stage}')), 'null'::jsonb)),"
        f" '{{requirements,components}}', {components})"
        f" WHERE submission ->> 'job_type' = '{old.step}'"
    )


def _rename_image(old: str, new: str) -> None:
    # An image is named with or without a tag, so the name ends at the closing quote or at ':'
    op.execute(f"UPDATE worker_node_fingerprint SET image = '{new}' || substr(image, {len(old) + 1}) WHERE image = '{old}' OR starts_with(image, '{old}:')")
    for table, column in FINGERPRINT_COLUMNS:
        op.execute(
            f"UPDATE {table} SET {column} = replace(replace({column}::text, '\"{old}\"', '\"{new}\"'), '\"{old}:', '\"{new}:')::jsonb"
            f" WHERE {column} IS NOT NULL AND position('\"{old}' in {column}::text) > 0"
        )
    op.execute(f"UPDATE calibration_result SET fingerprints_hash = encode(sha256(convert_to({CANONICAL_FINGERPRINTS}, 'UTF8')), 'hex')" f" WHERE position('\"{new}' in fingerprints::text) > 0")


def _rename_classes(old: Names, new: Names) -> None:
    op.drop_constraint(CLASS_KEY, "campaign_task", type_="foreignkey")  # a class id is the key its tasks name
    for table in CLASS_TABLES:
        op.execute(f"UPDATE {table} SET class_id = '{new.own_class}' WHERE class_id = '{old.own_class}'")
        op.execute(f"UPDATE {table} SET class_id = '{new.class_prefix}' || substr(class_id, {len(old.class_prefix) + 1}) WHERE starts_with(class_id, '{old.class_prefix}')")
    op.create_foreign_key(CLASS_KEY, "campaign_task", "campaign_class", ["campaign_id", "class_id"], ["campaign_id", "class_id"], ondelete="CASCADE")


def _rename(old: Names, new: Names) -> None:
    _drop_checks(old)
    _rename_values(old, new)
    _rename_configs(old, new)
    _rename_tasks(old, new)
    _rename_image(old.image, new.image)
    _rename_classes(old, new)
    _create_checks(new)


def upgrade() -> None:
    _rename(OLD, NEW)


def downgrade() -> None:
    _rename(NEW, OLD)
