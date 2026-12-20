"""R3 iteration 2: conversion, scanning, webhook ciphertext, passkeys, embedded sessions.

Revision ID: 0006_r3_iter2
Revises: 0005_r3_iter1
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect
from sqlalchemy.dialects import postgresql

revision = "0006_r3_iter2"
down_revision = "0005_r3_iter1"
branch_labels = None
depends_on = None


def _columns(bind, table: str) -> set[str]:
    return {c["name"] for c in inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    insp = inspect(bind)
    tables = set(insp.get_table_names())

    doc_cols = _columns(bind, "envelope_documents")
    for name, col in (
        ("source_blob_sha256", sa.Column("source_blob_sha256", sa.String(length=64), nullable=True)),
        ("source_filename", sa.Column("source_filename", sa.String(length=240), nullable=True)),
        ("source_mime", sa.Column("source_mime", sa.String(length=120), nullable=True)),
        ("conversion_status", sa.Column("conversion_status", sa.String(length=16), nullable=False, server_default="ready")),
        ("conversion_error", sa.Column("conversion_error", sa.Text(), nullable=True)),
    ):
        if name not in doc_cols:
            op.add_column("envelope_documents", col)

    att_cols = _columns(bind, "envelope_attachments")
    if "scan_status" not in att_cols:
        op.add_column("envelope_attachments", sa.Column("scan_status", sa.String(length=16), nullable=False, server_default="pending"))
    if "scan_detail" not in att_cols:
        op.add_column("envelope_attachments", sa.Column("scan_detail", sa.Text(), nullable=True))
    if "scanned_at" not in att_cols:
        op.add_column("envelope_attachments", sa.Column("scanned_at", sa.DateTime(timezone=True), nullable=True))
    if "scan_status" not in att_cols:
        # Attachments accepted before virus scanning existed remain usable.
        op.execute(sa.text("UPDATE envelope_attachments SET scan_status='clean', scanned_at=created_at WHERE scan_status='pending'"))

    wh_cols = _columns(bind, "webhook_endpoints")
    if "secret_enc" not in wh_cols:
        op.add_column("webhook_endpoints", sa.Column("secret_enc", sa.Text(), nullable=True))

    if "webauthn_credentials" not in tables:
        op.create_table(
            "webauthn_credentials",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("user_id", sa.String(length=36), nullable=False),
            sa.Column("credential_id", sa.String(length=1024), nullable=False),
            sa.Column("credential_data", sa.Text(), nullable=False),
            sa.Column("name", sa.String(length=80), nullable=False, server_default="通行密钥"),
            sa.Column("transports", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'[]'::jsonb")),
            sa.Column("aaguid", sa.String(length=64), nullable=False, server_default=""),
            sa.Column("sign_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("credential_id", name="uq_webauthn_credentials_credential_id"),
        )
        op.create_index("ix_webauthn_credentials_user_id", "webauthn_credentials", ["user_id"])
        op.create_index("ix_webauthn_credentials_credential_id", "webauthn_credentials", ["credential_id"], unique=True)

    if "webauthn_challenges" not in tables:
        op.create_table(
            "webauthn_challenges",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("kind", sa.String(length=16), nullable=False),
            sa.Column("user_id", sa.String(length=36), nullable=True),
            sa.Column("state", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_webauthn_challenges_user_id", "webauthn_challenges", ["user_id"])

    if "embedded_sessions" not in tables:
        op.create_table(
            "embedded_sessions",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("workspace_id", sa.String(length=36), nullable=False),
            sa.Column("envelope_id", sa.String(length=36), nullable=False),
            sa.Column("recipient_id", sa.String(length=36), nullable=False),
            sa.Column("api_key_id", sa.String(length=36), nullable=True),
            sa.Column("token_hash", sa.String(length=64), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.ForeignKeyConstraint(["workspace_id"], ["workspaces.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["envelope_id"], ["envelopes.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["recipient_id"], ["envelope_recipients.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("token_hash", name="uq_embedded_sessions_token_hash"),
        )
        for col in ("workspace_id", "envelope_id", "recipient_id"):
            op.create_index(f"ix_embedded_sessions_{col}", "embedded_sessions", [col])
        op.create_index("ix_embedded_sessions_token_hash", "embedded_sessions", ["token_hash"], unique=True)


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(inspect(bind).get_table_names())
    for table in ("embedded_sessions", "webauthn_challenges", "webauthn_credentials"):
        if table in tables:
            op.drop_table(table)
    wh_cols = _columns(bind, "webhook_endpoints")
    if "secret_enc" in wh_cols:
        op.drop_column("webhook_endpoints", "secret_enc")
    att_cols = _columns(bind, "envelope_attachments")
    for col in ("scanned_at", "scan_detail", "scan_status"):
        if col in att_cols:
            op.drop_column("envelope_attachments", col)
    doc_cols = _columns(bind, "envelope_documents")
    for col in ("conversion_error", "conversion_status", "source_mime", "source_filename", "source_blob_sha256"):
        if col in doc_cols:
            op.drop_column("envelope_documents", col)
