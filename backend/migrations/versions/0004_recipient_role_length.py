"""Widen recipient role for certified_delivery.

Revision ID: 0004_role_len
Revises: 0003_r2_iter2
Create Date: 2026-12-19
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect

revision = "0004_role_len"
down_revision = "0003_r2_iter2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    cols = {c["name"]: c for c in inspect(op.get_bind()).get_columns("envelope_recipients")}
    role_col = cols.get("role")
    if role_col and getattr(role_col.get("type"), "length", 0) and role_col["type"].length < 32:
        op.alter_column(
            "envelope_recipients",
            "role",
            existing_type=sa.String(length=role_col["type"].length),
            type_=sa.String(length=32),
            existing_nullable=role_col.get("nullable", False),
        )


def downgrade() -> None:
    bind = op.get_bind()
    bind.execute(sa.text("UPDATE envelope_recipients SET role='cc' WHERE role='certified_delivery'"))
    op.alter_column(
        "envelope_recipients",
        "role",
        existing_type=sa.String(length=32),
        type_=sa.String(length=16),
        existing_nullable=False,
    )
