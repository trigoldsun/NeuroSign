"""R3 iteration 3: frontend-managed messaging integrations (SMTP + Aliyun PNVS SMS verification).

Revision ID: 0007_r3_iter3
Revises: 0006_r3_iter2
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect
from sqlalchemy.dialects import postgresql

revision = "0007_r3_iter3"
down_revision = "0006_r3_iter2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(inspect(bind).get_table_names())

    if "integration_settings" not in tables:
        op.create_table(
            "integration_settings",
            sa.Column("key", sa.String(length=32), nullable=False),
            sa.Column("settings", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
            sa.Column("updated_by", sa.String(length=36), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.PrimaryKeyConstraint("key"),
        )

    if "sms_verifications" not in tables:
        op.create_table(
            "sms_verifications",
            sa.Column("id", sa.String(length=36), nullable=False),
            sa.Column("phone", sa.String(length=20), nullable=False),
            sa.Column("purpose", sa.String(length=24), nullable=False, server_default="human_verification"),
            sa.Column("status", sa.String(length=16), nullable=False, server_default="sent"),
            sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("provider_request_id", sa.String(length=120), nullable=True),
            sa.Column("provider_biz_id", sa.String(length=120), nullable=True),
            sa.Column("ip", sa.String(length=64), nullable=True),
            sa.Column("user_agent", sa.String(length=300), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("verified_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("human_challenge_id", sa.String(length=36), nullable=True),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_sms_verifications_phone", "sms_verifications", ["phone"])
        op.create_index("ix_sms_verifications_created_at", "sms_verifications", ["created_at"])


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(inspect(bind).get_table_names())
    for table in ("sms_verifications", "integration_settings"):
        if table in tables:
            op.drop_table(table)
