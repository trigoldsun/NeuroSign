"""R2 iteration 2: templates and envelope comments.

Revision ID: 0003_r2_iter2
Revises: 0002_r2_iter1
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect
from sqlalchemy.dialects import postgresql

revision = "0003_r2_iter2"
down_revision = "0002_r2_iter1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(inspect(bind).get_table_names())
    if "envelope_templates" not in tables:
        op.create_table(
            "envelope_templates",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("name", sa.String(length=120), nullable=False),
            sa.Column("description", sa.String(length=500), nullable=False, server_default=""),
            sa.Column("snapshot", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
            sa.Column("created_by", sa.String(length=36), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["workspace_id"], ["workspaces.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_envelope_templates_workspace_id", "envelope_templates", ["workspace_id"])
        op.create_index("ix_templates_ws_name", "envelope_templates", ["workspace_id", "name"])
    if "envelope_comments" not in tables:
        op.create_table(
            "envelope_comments",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("envelope_id", sa.String(length=36), nullable=False),
            sa.Column("author_user_id", sa.String(length=36), nullable=True),
            sa.Column("author_name", sa.String(length=60), nullable=False, server_default=""),
            sa.Column("body", sa.Text(), nullable=False),
            sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("resolved_by", sa.String(length=36), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.ForeignKeyConstraint(["workspace_id"], ["workspaces.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["envelope_id"], ["envelopes.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_envelope_comments_workspace_id", "envelope_comments", ["workspace_id"])
        op.create_index("ix_envelope_comments_envelope_id", "envelope_comments", ["envelope_id"])


def downgrade() -> None:
    tables = set(inspect(op.get_bind()).get_table_names())
    if "envelope_comments" in tables:
        op.drop_table("envelope_comments")
    if "envelope_templates" in tables:
        op.drop_table("envelope_templates")
