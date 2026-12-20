from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import (
    Envelope,
    EnvelopeAccessRequest,
    EnvelopeRecipient,
    Membership,
    User,
    utcnow,
)
from .serializers import dt

PRIVILEGED_VIEW_ROLES = {"owner", "auditor"}
ALL_ROLES = {"owner", "admin", "sender", "auditor"}


def visibility_clause(user_id: str, role: str, cfg, now: datetime | None = None):
    """SQL filter for envelopes visible to a workspace member.

    Returns None when the member may see every envelope in the workspace.
    With access control enabled, only owner/auditor see all; other roles see
    envelopes they initiated, were handed over as successor, or hold an
    approved (unexpired) view grant for.
    """
    if not cfg.features.envelopeAccessControl or role in PRIVILEGED_VIEW_ROLES:
        return None
    moment = now or utcnow()
    grant_subq = select(EnvelopeAccessRequest.envelope_id).where(
        EnvelopeAccessRequest.requester_user_id == user_id,
        EnvelopeAccessRequest.status == "approved",
        EnvelopeAccessRequest.revoked_at.is_(None),
        EnvelopeAccessRequest.granted_until.is_not(None),
        EnvelopeAccessRequest.granted_until > moment,
    )
    sender_still_active = exists(
        select(Membership.id).where(
            Membership.workspace_id == Envelope.workspace_id,
            Membership.user_id == Envelope.sender_id,
            Membership.suspended_at.is_(None),
        )
    ).correlate(Envelope)
    return or_(
        Envelope.sender_id == user_id,
        and_(Envelope.handover_user_id == user_id, ~sender_still_active),
        Envelope.id.in_(grant_subq),
    )


async def get_membership(db: AsyncSession, workspace_id: str, user_id: str | None) -> Membership | None:
    if not user_id:
        return None
    return (
        await db.execute(select(Membership).where(Membership.workspace_id == workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()


async def active_membership(db: AsyncSession, workspace_id: str, user_id: str | None) -> Membership | None:
    m = await get_membership(db, workspace_id, user_id)
    if m is None or m.suspended_at is not None:
        return None
    return m


async def resolve_approver(db: AsyncSession, env: Envelope) -> tuple[User | None, str]:
    """Current approver for view requests: sender while still an active member, else handover successor."""
    if env.sender_id:
        sender = await db.get(User, env.sender_id)
        if sender and await active_membership(db, env.workspace_id, env.sender_id):
            return sender, "sender"
    if env.handover_user_id:
        successor = await db.get(User, env.handover_user_id)
        if successor and await active_membership(db, env.workspace_id, env.handover_user_id):
            return successor, "successor"
    return None, "none"


async def has_active_grant(db: AsyncSession, env_id: str, user_id: str) -> EnvelopeAccessRequest | None:
    now = utcnow()
    return (
        await db.execute(
            select(EnvelopeAccessRequest)
            .where(
                EnvelopeAccessRequest.envelope_id == env_id,
                EnvelopeAccessRequest.requester_user_id == user_id,
                EnvelopeAccessRequest.status == "approved",
                EnvelopeAccessRequest.revoked_at.is_(None),
                EnvelopeAccessRequest.granted_until.is_not(None),
                EnvelopeAccessRequest.granted_until > now,
            )
            .order_by(EnvelopeAccessRequest.decided_at.desc(), EnvelopeAccessRequest.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()


async def sender_is_active(db: AsyncSession, env: Envelope) -> bool:
    """Whether the original sender is still an active member of the workspace."""
    if not env.sender_id:
        return False
    return await active_membership(db, env.workspace_id, env.sender_id) is not None


async def access_mode(db: AsyncSession, ctx, env: Envelope, cfg) -> str:
    if not cfg.features.envelopeAccessControl:
        return "control_off"
    if ctx.role in PRIVILEGED_VIEW_ROLES:
        return "role"
    if env.sender_id == ctx.user.id:
        return "sender"
    # The handover successor is a fallback approver/manager only after the original
    # sender has left or been suspended. While the sender is active, even a recipient
    # who is also the handover successor must go through the access-request flow.
    if env.handover_user_id == ctx.user.id and not await sender_is_active(db, env):
        return "handover"
    if await has_active_grant(db, env.id, ctx.user.id):
        return "grant"
    return "none"


async def can_view_envelope(db: AsyncSession, ctx, env: Envelope, cfg) -> tuple[bool, str]:
    mode = await access_mode(db, ctx, env, cfg)
    return mode != "none", mode


def manage_allowed(ctx, env: Envelope, cfg, *, sender_active: bool = True) -> bool:
    if ctx.role == "owner":
        return True
    if ctx.role == "auditor":
        return False
    if ctx.role not in {"admin", "sender"}:
        return False
    if not cfg.features.envelopeAccessControl:
        return True
    if env.sender_id == ctx.user.id:
        return True
    # Handover successor only manages after the original sender leaves / is suspended.
    return env.handover_user_id == ctx.user.id and not sender_active


async def can_manage_envelope(db: AsyncSession, ctx, env: Envelope, cfg) -> bool:
    if ctx.role == "owner":
        return True
    if ctx.role == "auditor":
        return False
    if ctx.role not in {"admin", "sender"}:
        return False
    if not cfg.features.envelopeAccessControl:
        return True
    if env.sender_id == ctx.user.id:
        return True
    if env.handover_user_id == ctx.user.id:
        return not await sender_is_active(db, env)
    return False


async def participant_roles(db: AsyncSession, env_id: str, email: str) -> list[str]:
    rows = (
        await db.execute(
            select(EnvelopeRecipient.role)
            .where(EnvelopeRecipient.envelope_id == env_id, func.lower(EnvelopeRecipient.email) == email.strip().lower())
            .order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at)
        )
    ).scalars().all()
    return sorted(set(rows))


def effective_status(req: EnvelopeAccessRequest, now: datetime | None = None) -> str:
    if req.status == "pending":
        moment = now or utcnow()
        if req.expires_at <= moment:
            return "expired"
    return req.status


def request_dict(
    req: EnvelopeAccessRequest,
    *,
    envelope_title: str | None = None,
    ticket: str | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "id": req.id,
        "envelope_id": req.envelope_id,
        "requester_user_id": req.requester_user_id,
        "requester_name": req.requester_name,
        "requester_email": req.requester_email,
        "reason": req.reason,
        "status": effective_status(req),
        "approver_user_id": req.approver_user_id,
        "approver_name": req.approver_name,
        "approver_email": req.approver_email,
        "approver_role": req.approver_role,
        "expires_at": dt(req.expires_at),
        "created_at": dt(req.created_at),
        "decided_at": dt(req.decided_at),
        "decided_by": req.decided_by,
        "decision_note": req.decision_note,
        "granted_until": dt(req.granted_until),
    }
    if envelope_title is not None:
        data["envelope_title"] = envelope_title
    if ticket is not None:
        data["ticket"] = ticket
    return data
