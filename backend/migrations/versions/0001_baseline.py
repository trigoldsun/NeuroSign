"""R1 baseline schema (also creates current metadata on a fresh database).

Revision ID: 0001_baseline
Revises:
Create Date: 2026-12-19
"""
from __future__ import annotations

from alembic import op

from app.models import Base

revision = "0001_baseline"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    Base.metadata.create_all(bind=bind, checkfirst=True)


def downgrade() -> None:
    bind = op.get_bind()
    Base.metadata.drop_all(bind=bind, checkfirst=True)
