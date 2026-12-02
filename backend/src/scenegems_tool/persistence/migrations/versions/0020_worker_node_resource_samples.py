"""Worker node resource samples: the machine use over an entry's run, for Campaign History to replay.

Every Hello and heartbeat of a worker node adds a row to worker_node_resource_sample: its CPUs,
memory, free memory, free disk, load per CPU, CPU in use, and its slots and slots in use per job
type. The table has no foreign key to the worker node, so a removed worker node's samples stay
for the entries it ran in. The worker node row keeps the CPU in use it last reported
(worker_node.cpu_usage, empty for a worker node of an older release, which does not report it).

The samples start at this revision: an entry that ran before it has none. The downgrade drops the
table and the column, with every sample.

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-02
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0020"
down_revision: Union[str, Sequence[str], None] = "0019"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("worker_node", sa.Column("cpu_usage", sa.Float(), nullable=True))
    op.create_table(
        "worker_node_resource_sample",
        sa.Column("id", sa.BigInteger(), sa.Identity(always=True), nullable=False),
        sa.Column("worker_node_id", sa.String(length=128), nullable=False),
        sa.Column("worker_node_name", sa.String(length=256), nullable=False),
        sa.Column("machine", sa.String(length=256), nullable=True),
        sa.Column("sampled_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("cpus", sa.Float(), nullable=False),
        sa.Column("memory_mb", sa.Integer(), nullable=False),
        sa.Column("free_memory_mb", sa.Integer(), nullable=False),
        sa.Column("free_disk_mb", sa.Integer(), nullable=False),
        sa.Column("load_average", sa.Float(), nullable=False),
        sa.Column("cpu_usage", sa.Float(), nullable=True),
        sa.Column("slots", postgresql.JSONB(), nullable=False),
        sa.Column("slots_in_use", postgresql.JSONB(), nullable=True),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_worker_node_resource_sample")),
    )
    op.create_index(op.f("ix_worker_node_resource_sample_sampled_at"), "worker_node_resource_sample", ["sampled_at"])


def downgrade() -> None:
    op.drop_index(op.f("ix_worker_node_resource_sample_sampled_at"), table_name="worker_node_resource_sample")
    op.drop_table("worker_node_resource_sample")
    op.drop_column("worker_node", "cpu_usage")
