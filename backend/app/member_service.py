from __future__ import annotations

"""Member lifecycle helpers (R4-A2): revoke credentials on suspend/remove."""

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .models import (
    ApiKey,
    Membership,
    Session,
    StepUpToken,
    TrustedDevice,
    WebhookEndpoint,
    Workspace,
    utcnow,
)


async def lock_workspace(db: AsyncSession, workspace_id: str) -> None:
    """Serialize membership/ownership mutations within a workspace."""
    await db.execute(select(Workspace.id).where(Workspace.id == workspace_id).with_for_update())


async def active_owner_count(db: AsyncSession, workspace_id: str) -> int:
    return int(
        (
            await db.execute(
                select(func.count())
                .select_from(Membership)
                .where(
                    Membership.workspace_id == workspace_id,
                    Membership.role == "owner",
                    Membership.suspended_at.is_(None),
                )
            )
        ).scalar_one()
    )


async def revoke_member_credentials(db: AsyncSession, workspace_id: str, user_id: str) -> dict[str, int]:
    """Revoke console sessions, trusted browsers, step-up tokens, API keys and webhooks of a member."""
    now = utcnow()
    sess = await db.execute(
        update(Session)
        .where(Session.user_id == user_id, Session.workspace_id == workspace_id, Session.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    dev = await db.execute(
        update(TrustedDevice)
        .where(TrustedDevice.user_id == user_id, TrustedDevice.workspace_id == workspace_id, TrustedDevice.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    keys = await db.execute(
        update(ApiKey)
        .where(ApiKey.workspace_id == workspace_id, ApiKey.created_by == user_id, ApiKey.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    hooks = await db.execute(
        update(WebhookEndpoint)
        .where(
            WebhookEndpoint.workspace_id == workspace_id,
            WebhookEndpoint.created_by == user_id,
            WebhookEndpoint.active.is_(True),
            WebhookEndpoint.revoked_at.is_(None),
        )
        .values(active=False, revoked_at=now, updated_at=now)
    )
    await db.execute(
        update(StepUpToken).where(StepUpToken.user_id == user_id, StepUpToken.revoked_at.is_(None)).values(revoked_at=now)
    )
    return {
        "sessions": int(sess.rowcount or 0),
        "trusted_devices": int(dev.rowcount or 0),
        "api_keys": int(keys.rowcount or 0),
        "webhooks": int(hooks.rowcount or 0),
    }
