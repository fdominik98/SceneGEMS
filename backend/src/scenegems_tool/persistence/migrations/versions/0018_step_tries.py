"""Per-step tries: one pipeline job per try, FECs that end partial, no failure budget of a FEC.

From config format 4 on a failed or timed-out task starts over in the same case as a new try,
a job of its own: pipeline_job gets try_index (0 for the first try, so every row stored so far is
a first try), outcome and outcome_reason (how the engine judged the try once its job ended; NULL
until then and for the rows stored so far). A case whose last try fails is not replaced, so a FEC
starts its quota of cases and no more: campaign_class loses failure_budget, and a FEC whose cases
all ended with fewer of them complete is partial (campaign_class.state, campaign_event.kind
class_partial). artifact_reference gets an index by campaign and id, so a campaign's references
can be read in order, page by page (the export); it replaces the index by campaign alone.

The downgrade deletes what an older release cannot read: the campaigns with a format 4 config
version (with their classes, cases and pipeline jobs) and every later try, turns partial FECs and
their events into abandoned ones, and gives every FEC the failure budget 0 again.

Revision ID: 0018
Revises: 0017
Create Date: 2026-11-29
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0018"
down_revision: Union[str, Sequence[str], None] = "0017"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Enum values as of this revision; a later revision that adds a value replaces the constraint.
PREVIOUS_CAMPAIGN_CLASS_STATES = ("open", "complete", "abandoned")
CAMPAIGN_CLASS_STATES = ("open", "complete", "partial", "abandoned")
PREVIOUS_CAMPAIGN_EVENT_KINDS = (
    "created",
    "desired_state_changed",
    "started",
    "paused",
    "resumed",
    "draining",
    "stalled",
    "stopped",
    "completed",
    "class_complete",
    "class_abandoned",
    "engine_started",
    "note",
)
CAMPAIGN_EVENT_KINDS = PREVIOUS_CAMPAIGN_EVENT_KINDS + ("class_partial",)
TRY_OUTCOMES = ("succeeded", "no_usable_result", "failed", "cancelled")

TRIES_FORMAT = 4  # the first config format whose steps have their own tries (assurance/campaign/campaign_config.py)


def _one_of(column: str, values: Sequence[str]) -> str:
    return f"{column} IN ({', '.join(repr(value) for value in values)})"


def _replace_check(table: str, name: str, condition: str) -> None:
    op.drop_constraint(name, table, type_="check")
    op.create_check_constraint(name, table, condition)


def _set_constraints(class_states: Sequence[str], event_kinds: Sequence[str]) -> None:
    _replace_check("campaign_class", "ck_campaign_class_state", _one_of("state", class_states))
    _replace_check("campaign_event", "ck_campaign_event_kind", _one_of("kind", event_kinds))


def upgrade() -> None:
    op.add_column("pipeline_job", sa.Column("try_index", sa.Integer(), server_default=sa.text("0"), nullable=False))
    op.add_column("pipeline_job", sa.Column("outcome", sa.String(32), nullable=True))
    op.add_column("pipeline_job", sa.Column("outcome_reason", sa.Text(), nullable=True))
    op.create_check_constraint("ck_pipeline_job_try_index_not_negative", "pipeline_job", "try_index >= 0")
    op.create_check_constraint("ck_pipeline_job_outcome", "pipeline_job", _one_of("outcome", TRY_OUTCOMES))
    op.create_check_constraint("ck_pipeline_job_judged_when_linked", "pipeline_job", "outcome IS NULL OR job_id IS NOT NULL")
    op.drop_constraint("ck_campaign_class_failure_budget_not_negative", "campaign_class", type_="check")
    op.drop_column("campaign_class", "failure_budget")
    _set_constraints(CAMPAIGN_CLASS_STATES, CAMPAIGN_EVENT_KINDS)
    op.create_index("ix_artifact_reference_campaign_id_id", "artifact_reference", ["campaign_id", "id"])
    op.drop_index("ix_artifact_reference_campaign_id", table_name="artifact_reference")


def downgrade() -> None:
    op.execute(f"DELETE FROM campaign WHERE id IN (SELECT campaign_id FROM campaign_config_version WHERE COALESCE((config->>'format')::int, 1) >= {TRIES_FORMAT})")
    op.execute("DELETE FROM pipeline_job WHERE try_index > 0")
    op.execute("UPDATE campaign_class SET state = 'abandoned' WHERE state = 'partial'")
    op.execute("UPDATE campaign_event SET kind = 'class_abandoned' WHERE kind = 'class_partial'")
    op.create_index("ix_artifact_reference_campaign_id", "artifact_reference", ["campaign_id"])
    op.drop_index("ix_artifact_reference_campaign_id_id", table_name="artifact_reference")
    _set_constraints(PREVIOUS_CAMPAIGN_CLASS_STATES, PREVIOUS_CAMPAIGN_EVENT_KINDS)
    op.add_column("campaign_class", sa.Column("failure_budget", sa.Integer(), nullable=True))  # nullable since revision 0007 (unlimited)
    op.execute("UPDATE campaign_class SET failure_budget = 0")
    op.create_check_constraint("ck_campaign_class_failure_budget_not_negative", "campaign_class", "failure_budget >= 0")
    op.drop_constraint("ck_pipeline_job_judged_when_linked", "pipeline_job", type_="check")
    op.drop_constraint("ck_pipeline_job_outcome", "pipeline_job", type_="check")
    op.drop_constraint("ck_pipeline_job_try_index_not_negative", "pipeline_job", type_="check")
    op.drop_column("pipeline_job", "outcome_reason")
    op.drop_column("pipeline_job", "outcome")
    op.drop_column("pipeline_job", "try_index")
