"""R4 follow-up: envelope reading attachments for initiators.

Revision ID: 0013_reading_attachments
Revises: 0012_r4_followup
Create Date: 2026-12-20
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

revision = "0013_reading_attachments"
down_revision = "0012_r4_followup"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    if not inspector.has_table("envelope_reading_attachments"):
        op.create_table(
            "envelope_reading_attachments",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column("workspace_id", sa.String(length=36), sa.ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False),
            sa.Column("envelope_id", sa.String(length=36), sa.ForeignKey("envelopes.id", ondelete="CASCADE"), nullable=False),
            sa.Column("blob_sha256", sa.String(length=64), nullable=False),
            sa.Column("original_name", sa.String(length=240), nullable=False),
            sa.Column("mime", sa.String(length=120), nullable=False),
            sa.Column("size_bytes", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("scan_status", sa.String(length=16), nullable=False, server_default="clean"),
            sa.Column("scan_detail", sa.Text(), nullable=True),
            sa.Column("scanned_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("uploaded_by", sa.String(length=36), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        )
        op.create_index("ix_envelope_reading_attachments_workspace_id", "envelope_reading_attachments", ["workspace_id"])
        op.create_index("ix_envelope_reading_attachments_envelope_id", "envelope_reading_attachments", ["envelope_id"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    if inspector.has_table("envelope_reading_attachments"):
        op.drop_table("envelope_reading_attachments")
