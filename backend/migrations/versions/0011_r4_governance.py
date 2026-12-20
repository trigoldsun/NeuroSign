"""R4 governance: member suspension, purge markers, consent meta, step-up tokens,
append-only chained audit log.

Revision ID: 0011_r4_governance
Revises: 0010_envelope_access
Create Date: 2026-12-20
"""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy import inspect, text

revision = "0011_r4_governance"
down_revision = "0010_envelope_access"
branch_labels = None
depends_on = None


CHAIN_FN = r"""
CREATE OR REPLACE FUNCTION audit_logs_chain() RETURNS trigger AS $$
DECLARE
  last_hash text;
  prev text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(COALESCE(NEW.workspace_id, '__global__'))::bigint);
  SELECT hash INTO last_hash FROM audit_logs
   WHERE workspace_id IS NOT DISTINCT FROM NEW.workspace_id AND id <> NEW.id
   ORDER BY id DESC LIMIT 1;
  prev := COALESCE(last_hash, repeat('0', 64));
  IF NEW.created_at IS NULL THEN
    NEW.created_at := now();
  END IF;
  NEW.result := COALESCE(NEW.result, 'ok');
  NEW.actor_type := COALESCE(NEW.actor_type, 'system');
  NEW.action := COALESCE(NEW.action, '');
  NEW.resource_type := COALESCE(NEW.resource_type, '');
  NEW.meta_hash := encode(sha256(convert_to(COALESCE(NEW.metadata, '{}'::jsonb)::text, 'UTF8')), 'hex');
  NEW.prev_hash := prev;
  NEW.hash := encode(sha256(convert_to(
      prev || E'\n' || NEW.id::text || E'\n' || COALESCE(NEW.workspace_id, '') || E'\n' ||
      NEW.actor_type || E'\n' || COALESCE(NEW.actor_id, '') || E'\n' || NEW.action || E'\n' ||
      NEW.resource_type || E'\n' || COALESCE(NEW.resource_id, '') || E'\n' ||
      NEW.result || E'\n' || COALESCE(NEW.ip, '') || E'\n' || COALESCE(NEW.user_agent, '') || E'\n' ||
      COALESCE(NEW.request_id, '') || E'\n' ||
      to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || E'\n' ||
      NEW.meta_hash, 'UTF8')), 'hex');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
"""

IMMUTABLE_FN = r"""
CREATE OR REPLACE FUNCTION audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only (% blocked)', TG_OP USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql;
"""

BACKFILL = r"""
DO $$
DECLARE
  r record;
  prev_ws text;
  has_ws boolean := false;
  prev text;
  mh text;
  h text;
BEGIN
  FOR r IN SELECT * FROM audit_logs ORDER BY workspace_id NULLS FIRST, id LOOP
    IF NOT has_ws OR r.workspace_id IS DISTINCT FROM prev_ws THEN
      prev := repeat('0', 64);
      prev_ws := r.workspace_id;
      has_ws := true;
    END IF;
    mh := encode(sha256(convert_to(COALESCE(r.metadata, '{}'::jsonb)::text, 'UTF8')), 'hex');
    h := encode(sha256(convert_to(
        prev || E'\n' || r.id::text || E'\n' || COALESCE(r.workspace_id, '') || E'\n' ||
        COALESCE(r.actor_type, 'system') || E'\n' || COALESCE(r.actor_id, '') || E'\n' || COALESCE(r.action, '') || E'\n' ||
        COALESCE(r.resource_type, '') || E'\n' || COALESCE(r.resource_id, '') || E'\n' ||
        COALESCE(r.result, 'ok') || E'\n' || COALESCE(r.ip, '') || E'\n' || COALESCE(r.user_agent, '') || E'\n' ||
        COALESCE(r.request_id, '') || E'\n' ||
        to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || E'\n' ||
        mh, 'UTF8')), 'hex');
    UPDATE audit_logs SET prev_hash = prev, meta_hash = mh, hash = h WHERE id = r.id;
    prev := h;
  END LOOP;
END $$;
"""


def upgrade() -> None:
    bind = op.get_bind()
    inspector = inspect(bind)

    cols = {c["name"] for c in inspector.get_columns("memberships")}
    if "suspended_at" not in cols:
        op.add_column("memberships", sa.Column("suspended_at", sa.DateTime(timezone=True), nullable=True))

    cols = {c["name"] for c in inspector.get_columns("envelopes")}
    for name, col in (
        ("purged_at", sa.Column("purged_at", sa.DateTime(timezone=True), nullable=True)),
        ("purge_reason", sa.Column("purge_reason", sa.Text(), nullable=True)),
        ("declined_at", sa.Column("declined_at", sa.DateTime(timezone=True), nullable=True)),
    ):
        if name not in cols:
            op.add_column("envelopes", col)

    cols = {c["name"] for c in inspector.get_columns("signing_sessions")}
    for name, col in (
        ("consent_ip", sa.Column("consent_ip", sa.String(length=64), nullable=True)),
        ("consent_user_agent", sa.Column("consent_user_agent", sa.String(length=300), nullable=True)),
    ):
        if name not in cols:
            op.add_column("signing_sessions", col)

    if not inspector.has_table("step_up_tokens"):
        op.create_table(
            "step_up_tokens",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column("user_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("session_id", sa.String(length=36), sa.ForeignKey("sessions.id", ondelete="CASCADE"), nullable=False),
            sa.Column("token_hash", sa.String(length=64), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("now()")),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        )
        op.create_index("ix_step_up_tokens_user_id", "step_up_tokens", ["user_id"])
        op.create_index("ix_step_up_tokens_session_id", "step_up_tokens", ["session_id"])
        op.create_index("ix_step_up_tokens_token_hash", "step_up_tokens", ["token_hash"], unique=True)

    cols = {c["name"] for c in inspector.get_columns("audit_logs")}
    for name, col in (
        ("meta_hash", sa.Column("meta_hash", sa.String(length=64), nullable=False, server_default="")),
        ("prev_hash", sa.Column("prev_hash", sa.String(length=64), nullable=False, server_default="")),
        ("hash", sa.Column("hash", sa.String(length=64), nullable=False, server_default="")),
    ):
        if name not in cols:
            op.add_column("audit_logs", col)

    bind.execute(text("DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs"))
    bind.execute(text(CHAIN_FN))
    bind.execute(text("DROP TRIGGER IF EXISTS trg_audit_logs_chain ON audit_logs"))
    # Backfill only rows that have never been chained (fresh columns are '').
    has_unhashed = bind.execute(text("SELECT EXISTS (SELECT 1 FROM audit_logs WHERE hash = '' OR hash IS NULL)")).scalar()
    if has_unhashed:
        bind.execute(text(BACKFILL))
    bind.execute(text("CREATE TRIGGER trg_audit_logs_chain BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_chain()"))
    bind.execute(text(IMMUTABLE_FN))
    bind.execute(text("CREATE TRIGGER trg_audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable()"))


def downgrade() -> None:
    bind = op.get_bind()
    bind.execute(text("DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs"))
    bind.execute(text("DROP TRIGGER IF EXISTS trg_audit_logs_chain ON audit_logs"))
    bind.execute(text("DROP FUNCTION IF EXISTS audit_logs_immutable()"))
    bind.execute(text("DROP FUNCTION IF EXISTS audit_logs_chain()"))
    inspector = inspect(bind)
    if inspector.has_table("step_up_tokens"):
        op.drop_table("step_up_tokens")
    for table, names in (
        ("audit_logs", ["meta_hash", "prev_hash", "hash"]),
        ("signing_sessions", ["consent_ip", "consent_user_agent"]),
        ("envelopes", ["purged_at", "purge_reason", "declined_at"]),
        ("memberships", ["suspended_at"]),
    ):
        cols = {c["name"] for c in inspector.get_columns(table)}
        for name in names:
            if name in cols:
                op.drop_column(table, name)
