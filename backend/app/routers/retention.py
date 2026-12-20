from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import visibility_clause
from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..models import Envelope, utcnow
from ..retention_service import is_purge_eligible, purge_envelope_content, retention_purge_after, terminal_at
from ..schemas import RetentionRunIn
from ..security import add_audit, require_auth, require_csrf, require_permission_ctx, require_step_up
from ..serializers import dt

router = APIRouter(prefix="/api/v1/retention", tags=["retention"])


def _item(env: Envelope, days: int) -> dict:
    due = retention_purge_after(env, days)
    return {
        "id": env.id,
        "title": env.title,
        "status": env.status,
        "legal_hold": bool(env.legal_hold),
        "terminal_at": dt(terminal_at(env)),
        "purge_after": dt(due),
    }


async def _scan(db: AsyncSession, ctx, cfg, now):
    days = int(cfg.params.retentionDays or 0)
    stmt = select(Envelope).where(
        Envelope.workspace_id == ctx.workspace_id,
        Envelope.deleted_at.is_(None),
        Envelope.purged_at.is_(None),
    )
    vis = visibility_clause(ctx.user.id, ctx.role, cfg)
    if vis is not None:
        stmt = stmt.where(vis)
    rows = (await db.execute(stmt.order_by(Envelope.updated_at.asc()))).scalars().all()
    eligible: list[Envelope] = []
    held: list[Envelope] = []
    if days > 0:
        for env in rows:
            if env.status not in {"completed", "declined", "voided"}:
                continue
            if env.legal_hold:
                held.append(env)
            elif is_purge_eligible(env, now, days):
                eligible.append(env)
    return days, eligible, held


def _plan(days: int, eligible: list[Envelope], held: list[Envelope], now) -> dict:
    cutoff = now - timedelta(days=days) if days > 0 else None
    return {
        "enabled": days > 0,
        "retention_days": days,
        "cutoff": dt(cutoff),
        "eligible_count": len(eligible),
        "held_count": len(held),
        "eligible": [_item(e, days) for e in eligible[:100]],
        "held": [_item(e, days) for e in held[:100]],
        "generated_at": dt(now),
    }


@router.get("/preview")
async def retention_preview(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.retentionPolicy:
        raise AppError(404, "not_found", "留存策略未启用")
    require_permission_ctx(ctx, "retention.manage", cfg)
    now = utcnow()
    days, eligible, held = await _scan(db, ctx, cfg, now)
    return _plan(days, eligible, held, now)


@router.post("/run")
async def retention_run(payload: RetentionRunIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.retentionPolicy:
        raise AppError(404, "not_found", "留存策略未启用")
    require_permission_ctx(ctx, "retention.manage", cfg)
    await require_step_up(request, ctx, db, cfg, level="strong")
    now = utcnow()
    days, eligible, held = await _scan(db, ctx, cfg, now)
    plan = _plan(days, eligible, held, now)
    if payload.dry_run or not payload.confirm:
        if not payload.dry_run and not payload.confirm:
            raise AppError(422, "validation_failed", "执行留存清理需要显式确认", [{"path": "confirm", "message": "请勾选确认"}])
        return {"executed": False, **plan}
    if days <= 0:
        raise AppError(409, "retention_not_configured", "尚未配置留存天数（retentionDays=0），无法执行清理")
    if not eligible:
        return {"executed": True, "purged_count": 0, "purged": [], **plan}
    purged: list[dict] = []
    totals = {"documents": 0, "recipients": 0, "fields": 0, "attachments": 0, "artifacts": 0, "signatures": 0, "blobs_removed": 0, "blob_bytes": 0}
    for env in eligible:
        info = await purge_envelope_content(db, env, now, reason="retention_expired")
        for key in totals:
            totals[key] += int(info.get(key, 0))
        purged.append({"id": env.id, "status": env.status, "purged": True, "purged_at": dt(now), **info})
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="retention.purged",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="retention",
        resource_id=ctx.workspace_id,
        request=request,
        meta={
            "purged_count": len(purged),
            "envelope_ids": [p["id"] for p in purged[:50]],
            "retention_days": days,
            "reason": "retention_expired",
            "totals": totals,
        },
    )
    await db.commit()
    return {"executed": True, "purged_count": len(purged), "purged": purged, "totals": totals, **{k: plan[k] for k in ("enabled", "retention_days", "cutoff", "held_count", "generated_at")}}
