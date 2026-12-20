"""R4-2: strong step-up level, audit anchors, self-built CA keys, legacy backfill.

Revision ID: 0012_r4_followup
Revises: 0011_r4_governance
Create Date: 2026-12-20
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect, text

revision = "0012_r4_followup"
down_revision = "0011_r4_governance"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)

    cols = {c["name"] for c in inspector.get_columns("step_up_tokens")}
    if "level" not in cols:
        op.add_column(
            "step_up_tokens",
            sa.Column("level", sa.String(length=16), nullable=False, server_default="password"),
        )

    if not inspector.has_table("audit_anchors"):
        op.create_table(
            "audit_anchors",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("anchor_seq", sa.Integer(), nullable=False),
            sa.Column("last_entry_id", sa.BigInteger(), nullable=False),
            sa.Column("entry_count", sa.Integer(), nullable=False),
            sa.Column("head_hash", sa.String(length=64), nullable=False),
            sa.Column("prev_anchor_hash", sa.String(length=64), nullable=False, server_default=""),
            sa.Column("object_bucket", sa.String(length=80), nullable=False, server_default=""),
            sa.Column("object_key", sa.String(length=240), nullable=False),
            sa.Column("object_sha256", sa.String(length=64), nullable=False),
            sa.Column("object_lock_mode", sa.String(length=24), nullable=False, server_default=""),
            sa.Column("anchored_by", sa.String(length=36), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
            sa.UniqueConstraint("workspace_id", "anchor_seq", name="uq_audit_anchor_seq"),
            sa.UniqueConstraint("workspace_id", "last_entry_id", name="uq_audit_anchor_entry"),
        )
        op.create_index("ix_audit_anchors_workspace_id", "audit_anchors", ["workspace_id"])

    if not inspector.has_table("ca_keys"):
        op.create_table(
            "ca_keys",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column("kind", sa.String(length=16), nullable=False),
            sa.Column("common_name", sa.String(length=120), nullable=False),
            sa.Column("cert_pem", sa.Text(), nullable=False),
            sa.Column("key_pem_enc", sa.Text(), nullable=False),
            sa.Column("fingerprint_sha256", sa.String(length=64), nullable=False),
            sa.Column("serial_hex", sa.String(length=64), nullable=False),
            sa.Column("not_before", sa.DateTime(timezone=True), nullable=False),
            sa.Column("not_after", sa.DateTime(timezone=True), nullable=False),
            sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.text("true")),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
        )
        op.create_index("ix_ca_keys_kind", "ca_keys", ["kind"])
        op.create_index("ix_ca_keys_fingerprint_sha256", "ca_keys", ["fingerprint_sha256"])

    # Backfill declined_at from the evidence event chain (occurred_at is ISO-8601 UTC text).
    bind.execute(
        text(
            """
            UPDATE envelopes e
               SET declined_at = sub.ts
              FROM (
                    SELECT envelope_id, MIN(occurred_at::timestamptz) AS ts
                      FROM envelope_events
                     WHERE type = 'envelope.declined'
                     GROUP BY envelope_id
                   ) sub
             WHERE e.id = sub.envelope_id
               AND e.declined_at IS NULL
               AND e.status = 'declined'
            """
        )
    )
    # Bind legacy envelopes without a pinned disclosure to their workspace's latest active version.
    bind.execute(
        text(
            """
            UPDATE envelopes e
               SET disclosure_version_id = d.id,
                   disclosure_sha256 = d.body_sha256
              FROM (
                    SELECT DISTINCT ON (workspace_id) workspace_id, id, body_sha256
                      FROM disclosure_versions
                     ORDER BY workspace_id, active DESC, version DESC
                   ) d
             WHERE e.workspace_id = d.workspace_id
               AND (e.disclosure_version_id IS NULL OR e.disclosure_sha256 IS NULL)
            """
        )
    )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)
    if inspector.has_table("ca_keys"):
        op.drop_table("ca_keys")
    if inspector.has_table("audit_anchors"):
        op.drop_table("audit_anchors")
    cols = {c["name"] for c in inspector.get_columns("step_up_tokens")}
    if "level" in cols:
        op.drop_column("step_up_tokens", "level")
