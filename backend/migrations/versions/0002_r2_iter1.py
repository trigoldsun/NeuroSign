"""R2 iteration 1: workspace invites and legal hold columns.

Revision ID: 0002_r2_iter1
Revises: 0001_baseline
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

revision = "0002_r2_iter1"
down_revision = "0001_baseline"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    tables = set(inspector.get_table_names())

    if "workspace_invites" not in tables:
        op.create_table(
            "workspace_invites",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("email", sa.String(length=254), nullable=False),
            sa.Column("role", sa.String(length=16), nullable=False, server_default="sender"),
            sa.Column("token_hash", sa.String(length=64), nullable=False),
            sa.Column("invited_by", sa.String(length=36), nullable=True),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.ForeignKeyConstraint(["workspace_id"], ["workspaces.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("token_hash", name="uq_workspace_invites_token_hash"),
        )
        op.create_index("ix_workspace_invites_workspace_id", "workspace_invites", ["workspace_id"])
        op.create_index("ix_workspace_invites_email", "workspace_invites", ["email"])
        op.create_index("ix_workspace_invites_token_hash", "workspace_invites", ["token_hash"], unique=True)
        op.create_index("ix_invites_ws_email", "workspace_invites", ["workspace_id", "email"])

    cols = {c["name"] for c in inspector.get_columns("envelopes")}
    additions = [
        ("legal_hold", sa.Column("legal_hold", sa.Boolean(), nullable=False, server_default=sa.text("false"))),
        ("legal_hold_reason", sa.Column("legal_hold_reason", sa.Text(), nullable=True)),
        ("legal_hold_set_at", sa.Column("legal_hold_set_at", sa.DateTime(timezone=True), nullable=True)),
        ("legal_hold_set_by", sa.Column("legal_hold_set_by", sa.String(length=36), nullable=True)),
    ]
    for name, column in additions:
        if name not in cols:
            op.add_column("envelopes", column)


def downgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    cols = {c["name"] for c in inspector.get_columns("envelopes")}
    for name in ["legal_hold_set_by", "legal_hold_set_at", "legal_hold_reason", "legal_hold"]:
        if name in cols:
            op.drop_column("envelopes", name)
    if "workspace_invites" in set(inspector.get_table_names()):
        op.drop_table("workspace_invites")
