from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace

from app.access_service import (
    effective_status,
    manage_allowed,
    visibility_clause,
)
from app.config_service import validate_config
from app.mail import FALLBACK_TEMPLATES
from app.models import Envelope, EnvelopeAccessRequest, utcnow


def _env(sender="u-sender", handover=None):
    return Envelope(id="e1", workspace_id="w1", sender_id=sender, handover_user_id=handover)


def _ctx(role: str, user_id: str = "u2"):
    return SimpleNamespace(role=role, user=SimpleNamespace(id=user_id))


def test_access_control_config_defaults_and_bounds():
    cfg = validate_config({})
    assert cfg.features.envelopeAccessControl is True
    assert cfg.params.accessRequestExpireHours == 168
    assert cfg.params.accessGrantHours == 72


def test_visibility_clause_privileged_and_restricted():
    cfg = validate_config({})
    assert visibility_clause("u1", "owner", cfg) is None
    assert visibility_clause("u1", "auditor", cfg) is None
    for role in ("admin", "sender"):
        assert visibility_clause("u1", role, cfg) is not None
    disabled = validate_config({"features": {**cfg.model_dump()["features"], "envelopeAccessControl": False}})
    assert visibility_clause("u1", "sender", disabled) is None


def test_manage_envelope_matrix():
    cfg = validate_config({})
    env = _env(sender="u-sender")
    assert manage_allowed(_ctx("owner", "u-owner"), env, cfg) is True
    assert manage_allowed(_ctx("auditor", "u-audit"), env, cfg) is False
    assert manage_allowed(_ctx("sender", "u-sender"), env, cfg) is True
    assert manage_allowed(_ctx("admin", "u-other"), env, cfg) is False
    assert manage_allowed(_ctx("sender", "u-other"), env, cfg) is False
    assert manage_allowed(_ctx("sender", "u-successor"), env, cfg) is False

    env_ho = _env(sender="u-sender", handover="u-successor")
    # Handover successor is only a fallback while the original sender is inactive.
    assert manage_allowed(_ctx("sender", "u-successor"), env_ho, cfg, sender_active=True) is False
    assert manage_allowed(_ctx("admin", "u-successor"), env_ho, cfg, sender_active=True) is False
    assert manage_allowed(_ctx("sender", "u-successor"), env_ho, cfg, sender_active=False) is True
    assert manage_allowed(_ctx("admin", "u-successor"), env_ho, cfg, sender_active=False) is True
    assert manage_allowed(_ctx("sender", "u-other"), env_ho, cfg, sender_active=False) is False
    assert manage_allowed(_ctx("auditor", "u-owner"), env_ho, cfg, sender_active=False) is False


def test_effective_status_marks_expired_pending_only():
    now = utcnow()
    base = dict(
        id="r1",
        workspace_id="w1",
        envelope_id="e1",
        requester_user_id="u1",
        requester_email="a@example.com",
        approver_user_id="u2",
        approver_email="s@example.com",
        token_hash="x" * 64,
        expires_at=now - timedelta(hours=1),
    )
    pending = EnvelopeAccessRequest(**base, status="pending")
    assert effective_status(pending, now) == "expired"
    pending.expires_at = now + timedelta(hours=1)
    assert effective_status(pending, now) == "pending"
    approved = EnvelopeAccessRequest(**base, status="approved")
    assert effective_status(approved, now) == "approved"
    rejected = EnvelopeAccessRequest(**base, status="rejected")
    assert effective_status(rejected, now) == "rejected"


def test_access_email_templates_have_approve_and_reject_links():
    subject, body = FALLBACK_TEMPLATES["access_request"]
    assert "{approveLink}" in body and "{rejectLink}" in body and "{requesterName}" in body
    assert "{title}" in subject
    for key in ("access_approved", "access_rejected"):
        subj, text = FALLBACK_TEMPLATES[key]
        assert "{title}" in subj and "{requesterName}" in text
