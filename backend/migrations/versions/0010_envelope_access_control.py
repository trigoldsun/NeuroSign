"""Envelope access control: visibility, access requests, sender handover.

Revision ID: 0010_envelope_access
Revises: 0009_fields_signing
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

revision = "0010_envelope_access"
down_revision = "0009_fields_signing"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    cols = {c["name"] for c in inspector.get_columns("envelopes")}
    for name, column in (
        ("handover_user_id", sa.Column("handover_user_id", sa.String(length=36), nullable=True)),
        ("handover_set_by", sa.Column("handover_set_by", sa.String(length=36), nullable=True)),
        ("handover_set_at", sa.Column("handover_set_at", sa.DateTime(timezone=True), nullable=True)),
    ):
        if name not in cols:
            op.add_column("envelopes", column)
    if not inspector.has_table("envelope_access_requests"):
        op.create_table(
            "envelope_access_requests",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("envelope_id", sa.String(length=36), sa.ForeignKey("envelopes.id", ondelete="CASCADE"), nullable=False),
            sa.Column("requester_user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("requester_name", sa.String(length=60), nullable=False, server_default=""),
            sa.Column("requester_email", sa.String(length=254), nullable=False),
            sa.Column("reason", sa.Text(), nullable=False, server_default=""),
            sa.Column("status", sa.String(length=16), nullable=False, server_default="pending"),
            sa.Column("approver_user_id", sa.String(length=36), nullable=False),
            sa.Column("approver_name", sa.String(length=60), nullable=False, server_default=""),
            sa.Column("approver_email", sa.String(length=254), nullable=False),
            sa.Column("approver_role", sa.String(length=16), nullable=False, server_default="sender"),
            sa.Column("token_hash", sa.String(length=64), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("decided_by", sa.String(length=36), nullable=True),
            sa.Column("decision_note", sa.Text(), nullable=True),
            sa.Column("granted_until", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        )
        op.create_index("ix_envelope_access_requests_workspace_id", "envelope_access_requests", ["workspace_id"])
        op.create_index("ix_envelope_access_requests_envelope_id", "envelope_access_requests", ["envelope_id"])
        op.create_index("ix_envelope_access_requests_requester_user_id", "envelope_access_requests", ["requester_user_id"])
        op.create_index("ix_envelope_access_requests_approver_user_id", "envelope_access_requests", ["approver_user_id"])
        op.create_index("ix_envelope_access_requests_status", "envelope_access_requests", ["status"])
    else:
        existing = {ix["name"] for ix in inspector.get_indexes("envelope_access_requests")}
        for name, cols_ in (
            ("ix_envelope_access_requests_workspace_id", ["workspace_id"]),
            ("ix_envelope_access_requests_envelope_id", ["envelope_id"]),
            ("ix_envelope_access_requests_requester_user_id", ["requester_user_id"]),
            ("ix_envelope_access_requests_approver_user_id", ["approver_user_id"]),
            ("ix_envelope_access_requests_status", ["status"]),
        ):
            if name not in existing:
                op.create_index(name, "envelope_access_requests", cols_)
    idx = {i["name"] for i in inspector.get_indexes("envelopes")}
    if "ix_envelopes_handover_user_id" not in idx:
        op.create_index("ix_envelopes_handover_user_id", "envelopes", ["handover_user_id"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    if inspector.has_table("envelope_access_requests"):
        op.drop_table("envelope_access_requests")
    cols = {c["name"] for c in inspector.get_columns("envelopes")}
    for name in ("handover_set_at", "handover_set_by", "handover_user_id"):
        if name in cols:
            op.drop_column("envelopes", name)
