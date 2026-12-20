"""R3 iteration 5: reviewer role, date formats and signature styles on fields.

Revision ID: 0009_fields_signing
Revises: 0008_password_reset
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

revision = "0009_fields_signing"
down_revision = "0008_password_reset"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in inspect(bind).get_columns("envelope_fields")}
    if "date_format" not in cols:
        op.add_column(
            "envelope_fields",
            sa.Column("date_format", sa.String(length=40), nullable=False, server_default="YYYY-MM-DD HH:mm:ss UTC"),
        )
    if "signature_style" not in cols:
        op.add_column(
            "envelope_fields",
            sa.Column("signature_style", sa.String(length=16), nullable=False, server_default="standard"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in inspect(bind).get_columns("envelope_fields")}
    for name in ("signature_style", "date_format"):
        if name in cols:
            op.drop_column("envelope_fields", name)
