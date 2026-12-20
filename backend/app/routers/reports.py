from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import visibility_clause
from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..models import Envelope, EnvelopeArtifact, EnvelopeRecipient, User
from ..report_service import (
    DEFINITIONS,
    build_ledger,
    compute_overview,
    resolve_range,
)
from ..retention_service import retention_purge_after, terminal_at
from ..routing import ACTION_ROLES
from ..security import add_audit, require_auth, require_permission_ctx
from ..serializers import dt

router = APIRouter(prefix="/api/v1/reports", tags=["reports"])


def _range_or_422(from_date: str | None, to_date: str | None) -> dict:
    try:
        return resolve_range(from_date, to_date)
    except ValueError as exc:
        raise AppError(422, "validation_failed", str(exc), [{"path": "from_date", "message": str(exc)}])


def _visible_envelopes(ctx, cfg, extra_filters=()):
    stmt = select(Envelope).where(Envelope.workspace_id == ctx.workspace_id, Envelope.deleted_at.is_(None))
    vis = visibility_clause(ctx.user.id, ctx.role, cfg)
    if vis is not None:
        stmt = stmt.where(vis)
    for f in extra_filters:
        stmt = stmt.where(f)
    return stmt


@router.get("/overview")
async def reports_overview(
    request: Request,
    from_date: str | None = Query(default=None),
    to_date: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.reports:
        raise AppError(404, "not_found", "报表分析未启用")
    require_permission_ctx(ctx, "reports.view", cfg)
    rng = _range_or_422(from_date, to_date)
    envs = (
        await db.execute(
            _visible_envelopes(
                ctx,
                cfg,
                (
                    Envelope.created_at >= rng["from_dt"],
                    Envelope.created_at < rng["to_dt_excl"],
                ),
            )
        )
    ).scalars().all()
    sender_ids = {e.sender_id for e in envs if e.sender_id}
    names: dict[str, str] = {}
    if sender_ids:
        for u in (await db.execute(select(User).where(User.id.in_(sender_ids)))).scalars().all():
            names[u.id] = u.name
    overview = compute_overview(list(envs), rng, names)
    vis_restricted = visibility_clause(ctx.user.id, ctx.role, cfg) is not None
    overview["scope"] = {"visibility": "restricted" if vis_restricted else "workspace", "role": ctx.role}
    return overview


@router.get("/envelopes")
async def reports_envelopes(
    request: Request,
    format: str = Query(default="csv", pattern="^(csv|json)$"),
    from_date: str | None = Query(default=None),
    to_date: str | None = Query(default=None),
    status: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.reports:
        raise AppError(404, "not_found", "报表分析未启用")
    require_permission_ctx(ctx, "reports.export", cfg)
    rng = _range_or_422(from_date, to_date)
    filters = [Envelope.created_at >= rng["from_dt"], Envelope.created_at < rng["to_dt_excl"]]
    if status and status != "all":
        if status not in {"draft", "sent", "delivered", "correcting", "completed", "declined", "voided", "expired"}:
            raise AppError(422, "validation_failed", "状态筛选不合法", [{"path": "status", "message": "未知状态"}])
        filters.append(Envelope.status == status)
    envs = (await db.execute(_visible_envelopes(ctx, cfg, filters).order_by(Envelope.created_at.asc(), Envelope.id.asc()).limit(50000))).scalars().all()
    env_ids = [e.id for e in envs]
    sender_ids = {e.sender_id for e in envs if e.sender_id}
    users: dict[str, User] = {}
    if sender_ids:
        for u in (await db.execute(select(User).where(User.id.in_(sender_ids)))).scalars().all():
            users[u.id] = u
    rec_rows = []
    art_rows = []
    if env_ids:
        rec_rows = (
            await db.execute(
                select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id.in_(env_ids)).order_by(EnvelopeRecipient.routing_order)
            )
        ).scalars().all()
        art_rows = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id.in_(env_ids)))).scalars().all()
    rec_by_env: dict[str, list[EnvelopeRecipient]] = {}
    for r in rec_rows:
        rec_by_env.setdefault(r.envelope_id, []).append(r)
    art_by_env: dict[str, dict[str, str]] = {}
    for a in art_rows:
        art_by_env.setdefault(a.envelope_id, {})[a.kind] = a.blob_sha256
    days = int(cfg.params.retentionDays or 0)
    rows: list[dict] = []
    for env in envs:
        recs = rec_by_env.get(env.id, [])
        arts = art_by_env.get(env.id, {})
        sender = users.get(env.sender_id)
        due = retention_purge_after(env, days) if days > 0 and env.purged_at is None else None
        rows.append(
            {
                "envelope_id": env.id,
                "title": env.title,
                "status": env.status,
                "purged": env.purged_at is not None,
                "created_at": dt(env.created_at),
                "sent_at": dt(env.sent_at),
                "completed_at": dt(env.completed_at),
                "declined_at": dt(env.declined_at),
                "voided_at": dt(env.voided_at),
                "expires_at": dt(env.expires_at),
                "sender_name": sender.name if sender else "",
                "sender_email": sender.email if sender else "",
                "action_recipients": sum(1 for r in recs if r.role in ACTION_ROLES),
                "completed_recipients": sum(1 for r in recs if r.status == "completed"),
                "participants": len(recs),
                "auth_methods": ";".join(sorted({r.auth_method for r in recs if r.role in ACTION_ROLES and r.auth_method and r.auth_method != "none"})),
                "legal_hold": bool(env.legal_hold),
                "evidence_head_hash": env.evidence_head_hash,
                "evidence_finalized_at": dt(env.evidence_finalized_at),
                "retention_purge_after": dt(due),
                "artifact_combined_sha256": arts.get("combined_pdf", ""),
                "artifact_certificate_sha256": arts.get("certificate_pdf", ""),
                "disclosure_sha256": env.disclosure_sha256,
            }
        )
    manifest_base = {
        "exported_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "exported_by": {"user_id": ctx.user.id, "email": ctx.user.email, "name": ctx.user.name},
        "workspace_id": ctx.workspace_id,
        "period": {"from": rng["from"], "to": rng["to"], "timezone": "UTC"},
        "filters": {"status": status or "all", "visibility": "restricted" if visibility_clause(ctx.user.id, ctx.role, cfg) is not None else "workspace"},
        "count": len(rows),
        "definitions": {k: DEFINITIONS[k] for k in ("cohort",)},
    }
    content, media, filename, manifest = build_ledger(rows, format, manifest_base)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="report.exported",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="report",
        resource_id="envelope_ledger",
        request=request,
        meta={"format": format, "count": len(rows), "sha256": manifest["sha256"], "from": rng["from"], "to": rng["to"], "status": status or "all"},
    )
    await db.commit()
    headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Report-Count": str(len(rows)),
        "X-Report-Sha256": manifest["sha256"],
        "Cache-Control": "no-store",
    }
    return Response(content=content, media_type=media, headers=headers)
