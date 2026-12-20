from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, File, Query, Request, Response, UploadFile
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import visibility_clause
from ..audit_service import build_export, create_audit_anchor, entry_to_dict, list_anchors, verify_audit_chain
from ..member_service import active_owner_count, lock_workspace, revoke_member_credentials
from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..evidence import verify_chain
from ..models import (
    Blob,
    DisclosureVersion,
    Envelope,
    EnvelopeArtifact,
    EnvelopeEvent,
    EnvelopeRecipient,
    IpRule,
    Membership,
    Notification,
    ObjectReference,
    Session,
    TrustedDevice,
    User,
    Workspace,
    utcnow,
)
from ..schemas import DisclosurePublishIn, IpRuleIn, MemberRoleIn, MemberSuspendIn, PasswordChangeIn, ProfilePatchIn, PurgeIn, VerifyIn, WorkspacePatchIn
from ..security import (
    add_audit,
    client_ip,
    hash_password,
    ip_allowed,
    is_valid_cidr,
    require_auth,
    require_csrf,
    require_permission_ctx,
    require_role,
    require_step_up,
    sha256_hex,
    verify_password,
    workspace_ip_blocked,
)
from ..serializers import dt, envelope_brief, notification_dict
from ..storage import delete_object_by_key, storage_usage
from .misc_helpers import ensure_default_disclosure, fmt_iso, is_valid_timezone

router = APIRouter(prefix="/api/v1", tags=["misc"])


@router.get("/dashboard")
async def dashboard(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    base = select(Envelope).where(Envelope.workspace_id == ctx.workspace_id, Envelope.deleted_at.is_(None))
    vis = visibility_clause(ctx.user.id, ctx.role, cfg)
    if vis is not None:
        base = base.where(vis)
    all_envs = (await db.execute(base)).scalars().all()
    now = utcnow()
    active = [e for e in all_envs if e.status in {"sent", "delivered", "correcting"}]
    completed = [e for e in all_envs if e.status == "completed"]
    attention = [
        e
        for e in all_envs
        if e.status in {"declined", "correcting"}
        or (e.status in {"sent", "delivered"} and e.expires_at and (e.expires_at - now) <= timedelta(days=3))
    ]
    wait_stmt = (
        select(func.count())
        .select_from(EnvelopeRecipient)
        .join(Envelope, Envelope.id == EnvelopeRecipient.envelope_id)
        .where(
            Envelope.workspace_id == ctx.workspace_id,
            Envelope.deleted_at.is_(None),
            Envelope.status.in_(["sent", "delivered", "correcting"]),
            EnvelopeRecipient.status.in_(["sent", "viewed"]),
        )
    )
    if vis is not None:
        wait_stmt = wait_stmt.where(vis)
    waiting_rows = (await db.execute(wait_stmt)).scalar_one()
    recent = (
        await db.execute(base.order_by(Envelope.updated_at.desc()).limit(6))
    ).scalars().all()
    recent_items = [await envelope_brief(db, e) for e in recent]
    storage = None
    if cfg.features.storageManagement:
        storage = await storage_usage(db, ctx.workspace_id)
    return {
        "stats": {
            "active": len(active),
            "waiting": int(waiting_rows),
            "completed": len(completed),
            "attention": len(attention),
        },
        "recent": recent_items,
        "storage": storage,
    }


@router.get("/me/trusted-devices")
async def list_devices(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    rows = (
        await db.execute(
            select(TrustedDevice)
            .where(TrustedDevice.user_id == ctx.user.id, TrustedDevice.revoked_at.is_(None), TrustedDevice.expires_at > utcnow())
            .order_by(TrustedDevice.created_at.desc())
        )
    ).scalars().all()
    return {
        "items": [
            {
                "id": d.id,
                "label": d.label,
                "created_at": dt(d.created_at),
                "last_used_at": dt(d.last_used_at),
                "expires_at": dt(d.expires_at),
            }
            for d in rows
        ]
    }


@router.delete("/me/trusted-devices/{device_id}")
async def revoke_device(device_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    dev = await db.get(TrustedDevice, device_id)
    if not dev or dev.user_id != ctx.user.id:
        raise AppError(404, "not_found", "设备不存在")
    dev.revoked_at = utcnow()
    add_audit(db, workspace_id=ctx.workspace_id, action="trusted_device.removed", actor_type="user", actor_id=ctx.user.id, resource_type="trusted_device", resource_id=dev.id, request=request)
    await db.commit()
    return {"ok": True}


@router.patch("/me")
async def update_me(payload: ProfilePatchIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    if not is_valid_timezone(payload.timezone):
        raise AppError(422, "validation_failed", "时区无效", [{"path": "timezone", "message": "请输入合法的 IANA 时区，例如 Asia/Shanghai"}])
    ctx.user.name = payload.name.strip()[:50]
    ctx.user.timezone = payload.timezone
    add_audit(db, workspace_id=ctx.workspace_id, action="profile.updated", actor_type="user", actor_id=ctx.user.id, request=request)
    await db.commit()
    return {"id": ctx.user.id, "name": ctx.user.name, "email": ctx.user.email, "timezone": ctx.user.timezone}


@router.post("/me/password")
async def change_password(payload: PasswordChangeIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    if not verify_password(ctx.user.password_hash, payload.old_password):
        raise AppError(422, "validation_failed", "当前密码不正确", [{"path": "old_password", "message": "当前密码不正确"}])
    pwd = payload.new_password
    if len(pwd) < 10 or not any(c.isalpha() for c in pwd) or not any(c.isdigit() for c in pwd):
        raise AppError(422, "validation_failed", "新密码至少 10 位，且同时包含字母与数字", [{"path": "new_password", "message": "密码强度不足"}])
    ctx.user.password_hash = hash_password(pwd)
    await db.execute(
        Session.__table__.update()
        .where(Session.user_id == ctx.user.id, Session.id != ctx.session.id, Session.revoked_at.is_(None))
        .values(revoked_at=utcnow())
    )
    from ..models import StepUpToken
    await db.execute(
        StepUpToken.__table__.update()
        .where(StepUpToken.user_id == ctx.user.id, StepUpToken.revoked_at.is_(None))
        .values(revoked_at=utcnow())
    )
    add_audit(db, workspace_id=ctx.workspace_id, action="password.changed", actor_type="user", actor_id=ctx.user.id, request=request)
    await db.commit()
    return {"ok": True}


@router.get("/workspace")
async def get_workspace(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    disc = await ensure_default_disclosure(db, ctx.workspace_id)
    await db.commit()
    versions = (
        await db.execute(
            select(DisclosureVersion)
            .where(DisclosureVersion.workspace_id == ctx.workspace_id)
            .order_by(DisclosureVersion.version.desc())
            .limit(20)
        )
    ).scalars().all()
    return {
        "id": ctx.workspace.id,
        "name": ctx.workspace.name,
        "disclosure": {"id": disc.id, "version": disc.version, "body": disc.body, "sha256": disc.body_sha256},
        "disclosure_versions": [
            {"id": v.id, "version": v.version, "active": v.active, "sha256": v.body_sha256, "created_at": dt(v.created_at)}
            for v in versions
        ],
    }


@router.patch("/workspace")
async def patch_workspace(payload: WorkspacePatchIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    ctx.workspace.name = payload.name.strip()[:80]
    add_audit(db, workspace_id=ctx.workspace_id, action="workspace.settings_updated", actor_type="user", actor_id=ctx.user.id, request=request)
    await db.commit()
    return {"id": ctx.workspace.id, "name": ctx.workspace.name}


@router.put("/workspace/disclosure")
async def publish_disclosure(payload: DisclosurePublishIn, request: Request, db: AsyncSession = Depends(get_db)):
    """Publish a new immutable electronic-record disclosure version; existing envelopes keep their pinned version."""
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    body = payload.body.strip()
    if len(body) < 20:
        raise AppError(422, "validation_failed", "披露声明内容过短", [{"path": "body", "message": "至少 20 个字符"}])
    await lock_workspace(db, ctx.workspace_id)
    await ensure_default_disclosure(db, ctx.workspace_id)
    current = (
        await db.execute(
            select(DisclosureVersion)
            .where(DisclosureVersion.workspace_id == ctx.workspace_id, DisclosureVersion.active.is_(True))
            .order_by(DisclosureVersion.version.desc())
        )
    ).scalars().first()
    max_version = (
        await db.execute(
            select(func.max(DisclosureVersion.version)).where(DisclosureVersion.workspace_id == ctx.workspace_id)
        )
    ).scalar_one() or 0
    if current and current.body == body:
        raise AppError(409, "disclosure_unchanged", "新披露声明与当前生效版本内容相同")
    for row in (
        await db.execute(
            select(DisclosureVersion).where(DisclosureVersion.workspace_id == ctx.workspace_id, DisclosureVersion.active.is_(True))
        )
    ).scalars().all():
        row.active = False
    new_row = DisclosureVersion(
        workspace_id=ctx.workspace_id,
        version=int(max_version) + 1,
        body=body,
        body_sha256=sha256_hex(body),
        active=True,
    )
    db.add(new_row)
    await db.flush()
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="disclosure.version_published",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="disclosure",
        resource_id=new_row.id,
        request=request,
        meta={"version": new_row.version, "body_sha256": new_row.body_sha256},
    )
    await db.commit()
    return {"id": new_row.id, "version": new_row.version, "body": new_row.body, "sha256": new_row.body_sha256}


@router.get("/members")
async def list_members(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    rows = (
        await db.execute(
            select(Membership, User)
            .join(User, User.id == Membership.user_id)
            .where(Membership.workspace_id == ctx.workspace_id)
            .order_by(Membership.created_at)
        )
    ).all()
    return {
        "items": [
            {
                "user_id": u.id,
                "name": u.name,
                "email": u.email,
                "role": m.role,
                "suspended": m.suspended_at is not None,
                "suspended_at": dt(m.suspended_at),
                "joined_at": dt(m.created_at),
                "is_self": u.id == ctx.user.id,
            }
            for m, u in rows
        ]
    }


@router.patch("/members/{user_id}")
async def update_member_role(user_id: str, payload: MemberRoleIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    await lock_workspace(db, ctx.workspace_id)
    target = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise AppError(404, "not_found", "成员不存在")
    if target.user_id == ctx.user.id and payload.role != target.role:
        raise AppError(422, "cannot_change_own_role", "不能修改自己的角色")
    if (target.role == "owner" or payload.role == "owner") and ctx.role != "owner":
        raise AppError(403, "forbidden", "只有所有者可以授予或修改所有者角色")
    if target.role == "owner" and payload.role != "owner":
        if target.suspended_at is None and await active_owner_count(db, ctx.workspace_id) <= 1:
            raise AppError(422, "last_owner", "工作区至少需要保留一位在职所有者")
    previous = target.role
    target.role = payload.role
    add_audit(db, workspace_id=ctx.workspace_id, action="member.role_changed", actor_type="user", actor_id=ctx.user.id, resource_type="member", resource_id=user_id, request=request, meta={"role": payload.role, "previous_role": previous})
    await db.commit()
    return {"ok": True, "role": target.role}


@router.post("/members/{user_id}/suspend")
async def suspend_member(user_id: str, request: Request, payload: MemberSuspendIn | None = None, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    await lock_workspace(db, ctx.workspace_id)
    if user_id == ctx.user.id:
        raise AppError(422, "cannot_suspend_self", "不能停用自己")
    target = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise AppError(404, "not_found", "成员不存在")
    if target.role == "owner":
        if ctx.role != "owner":
            raise AppError(403, "forbidden", "只有所有者可以停用所有者")
        if target.suspended_at is None and await active_owner_count(db, ctx.workspace_id) <= 1:
            raise AppError(422, "last_owner", "工作区至少需要保留一位在职所有者")
    if target.suspended_at is not None:
        return {"ok": True, "suspended": True, "suspended_at": dt(target.suspended_at), "revoked": {}}
    reason = (payload.reason.strip() if payload else "")[:300]
    now = utcnow()
    target.suspended_at = now
    revoked = await revoke_member_credentials(db, ctx.workspace_id, user_id)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="member.suspended",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="member",
        resource_id=user_id,
        request=request,
        meta={"reason": reason, "role": target.role, "revoked": revoked},
    )
    await db.commit()
    return {"ok": True, "suspended": True, "suspended_at": dt(now), "revoked": revoked}


@router.post("/members/{user_id}/reactivate")
async def reactivate_member(user_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    await lock_workspace(db, ctx.workspace_id)
    target = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise AppError(404, "not_found", "成员不存在")
    if target.role == "owner" and ctx.role != "owner":
        raise AppError(403, "forbidden", "只有所有者可以恢复所有者")
    if target.suspended_at is not None:
        target.suspended_at = None
        add_audit(db, workspace_id=ctx.workspace_id, action="member.reactivated", actor_type="user", actor_id=ctx.user.id, resource_type="member", resource_id=user_id, request=request, meta={"role": target.role})
        await db.commit()
    return {"ok": True, "suspended": False}


@router.post("/members/{user_id}/transfer-owner")
async def transfer_owner(user_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg)
    await require_step_up(request, ctx, db, cfg, level="strong")
    require_role(ctx, {"owner"})
    await lock_workspace(db, ctx.workspace_id)
    if user_id == ctx.user.id:
        raise AppError(422, "cannot_transfer_to_self", "不能向自己转让所有权")
    target = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise AppError(404, "not_found", "成员不存在")
    if target.suspended_at is not None:
        raise AppError(422, "member_suspended", "不能向已停用成员转让所有权")
    if target.role == "owner":
        raise AppError(409, "already_owner", "该成员已经是所有者")
    self_m = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == ctx.user.id))
    ).scalar_one_or_none()
    if not self_m or self_m.role != "owner":
        raise AppError(403, "forbidden", "只有所有者可以转让所有权")
    self_m.role = "admin"
    target.role = "owner"
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="member.owner_transferred",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="member",
        resource_id=user_id,
        request=request,
        meta={"from_user_id": ctx.user.id, "to_user_id": user_id, "new_role_for_actor": "admin"},
    )
    await db.commit()
    return {"ok": True, "owner_user_id": user_id, "your_role": "admin"}


@router.delete("/members/{user_id}")
async def remove_member(user_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    await lock_workspace(db, ctx.workspace_id)
    if user_id == ctx.user.id:
        raise AppError(422, "cannot_remove_self", "不能移除自己")
    target = (
        await db.execute(select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == user_id))
    ).scalar_one_or_none()
    if not target:
        raise AppError(404, "not_found", "成员不存在")
    if target.role == "owner":
        if ctx.role != "owner":
            raise AppError(403, "forbidden", "只有所有者可以移除所有者")
        if target.suspended_at is None and await active_owner_count(db, ctx.workspace_id) <= 1:
            raise AppError(422, "last_owner", "工作区至少需要保留一位在职所有者")
    revoked = await revoke_member_credentials(db, ctx.workspace_id, user_id)
    await db.delete(target)
    add_audit(db, workspace_id=ctx.workspace_id, action="member.removed", actor_type="user", actor_id=ctx.user.id, resource_type="member", resource_id=user_id, request=request, meta={"role": target.role, "revoked": revoked})
    await db.commit()
    return {"ok": True, "revoked": revoked}


@router.get("/ip-rules")
async def list_ip_rules(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.ipRules:
        raise AppError(404, "not_found", "IP 规则未启用")
    require_permission_ctx(ctx, "config.manage", cfg)
    rows = (await db.execute(select(IpRule).where(IpRule.workspace_id == ctx.workspace_id).order_by(IpRule.created_at))).scalars().all()
    current_ip = client_ip(request)
    return {
        "items": [{"id": r.id, "effect": r.effect, "cidr": r.cidr, "note": r.note, "created_at": dt(r.created_at)} for r in rows],
        "current_ip": current_ip,
        "feature_enabled": cfg.features.ipRules,
    }


@router.post("/ip-rules")
async def create_ip_rule(payload: IpRuleIn, request: Request, confirm_self: bool = Query(default=False), db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.ipRules:
        raise AppError(404, "not_found", "IP 规则未启用")
    require_permission_ctx(ctx, "config.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not is_valid_cidr(payload.cidr):
        raise AppError(422, "validation_failed", "IP 或 CIDR 格式不正确", [{"path": "cidr", "message": "例如 203.0.113.8 或 10.0.0.0/8"}])
    existing = list((await db.execute(select(IpRule).where(IpRule.workspace_id == ctx.workspace_id))).scalars().all())
    probe = IpRule(workspace_id=ctx.workspace_id, effect=payload.effect, cidr=payload.cidr.strip(), note=payload.note.strip())
    current_ip = client_ip(request)
    would_block = not ip_allowed(existing + [probe], current_ip)
    if would_block and not confirm_self:
        raise AppError(409, "ip_would_block_self", "该规则会立即限制你当前地址的访问，请确认后再保存")
    probe.created_by = ctx.user.id
    db.add(probe)
    await db.flush()
    add_audit(db, workspace_id=ctx.workspace_id, action="ip_rule.created", actor_type="user", actor_id=ctx.user.id, resource_type="ip_rule", resource_id=probe.id, request=request, meta={"effect": probe.effect, "cidr": probe.cidr})
    await db.commit()
    return {"id": probe.id, "effect": probe.effect, "cidr": probe.cidr, "note": probe.note, "created_at": dt(probe.created_at)}


@router.delete("/ip-rules/{rule_id}")
async def delete_ip_rule(rule_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    rule = await db.get(IpRule, rule_id)
    if not rule or rule.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "规则不存在")
    add_audit(db, workspace_id=ctx.workspace_id, action="ip_rule.deleted", actor_type="user", actor_id=ctx.user.id, resource_type="ip_rule", resource_id=rule.id, request=request)
    await db.delete(rule)
    await db.commit()
    return {"ok": True}


@router.get("/audit-logs")
async def audit_logs(
    request: Request,
    q: str | None = Query(default=None),
    action: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.auditLog:
        raise AppError(404, "not_found", "审计日志未启用")
    require_permission_ctx(ctx, "audit.view", cfg)
    from ..models import AuditLog

    stmt = select(AuditLog).where(AuditLog.workspace_id == ctx.workspace_id)
    if action and action != "all":
        stmt = stmt.where(AuditLog.action == action)
    if q and q.strip():
        term = f"%{q.strip()}%"
        stmt = stmt.where(or_(AuditLog.action.ilike(term), AuditLog.resource_id.ilike(term), AuditLog.actor_id.ilike(term), AuditLog.resource_type.ilike(term)))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (
        await db.execute(stmt.order_by(AuditLog.created_at.desc(), AuditLog.id.desc()).offset((page - 1) * page_size).limit(page_size))
    ).scalars().all()
    from ..models import ApiKey, EnvelopeRecipient

    user_ids = {r.actor_id for r in rows if r.actor_type == "user" and r.actor_id}
    users: dict[str, User] = {}
    if user_ids:
        for u in (await db.execute(select(User).where(User.id.in_(user_ids)))).scalars().all():
            users[u.id] = u
    recipient_ids = {r.actor_id for r in rows if r.actor_type == "recipient" and r.actor_id}
    recipients: dict[str, EnvelopeRecipient] = {}
    if recipient_ids:
        for rec in (await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.id.in_(recipient_ids)))).scalars().all():
            recipients[rec.id] = rec
    api_key_ids = {r.actor_id for r in rows if r.actor_type == "api_key" and r.actor_id}
    keys: dict[str, ApiKey] = {}
    if api_key_ids:
        for k in (await db.execute(select(ApiKey).where(ApiKey.id.in_(api_key_ids)))).scalars().all():
            keys[k.id] = k

    def _actor_fields(row) -> tuple[str, str]:
        meta = row.meta or {}
        if row.actor_type == "user" and row.actor_id in users:
            u = users[row.actor_id]
            return u.name, u.email
        if row.actor_type == "recipient" and row.actor_id in recipients:
            rec = recipients[row.actor_id]
            return rec.name, rec.email
        if row.actor_type == "api_key" and row.actor_id in keys:
            k = keys[row.actor_id]
            return f"API Key：{k.name}", f"{k.prefix}…"
        return str(meta.get("actor_name") or meta.get("recipient_name") or row.actor_id or "系统"), str(meta.get("actor_email") or meta.get("recipient_email") or "")

    items = []
    for r in rows:
        meta = r.meta or {}
        actor_name, actor_email = _actor_fields(r)
        items.append(
            {
                "id": r.id,
                "action": r.action,
                "actor_type": r.actor_type,
                "actor_id": r.actor_id,
                "actor_name": actor_name,
                "actor_email": actor_email,
                "resource_type": r.resource_type,
                "resource_id": r.resource_id,
                "object_label": (
                    f"{meta.get('filename') or meta.get('document_name')} · {meta.get('envelope_title')}"
                    if (meta.get("filename") or meta.get("document_name")) and meta.get("envelope_title") and (meta.get("filename") or meta.get("document_name")) != meta.get("envelope_title")
                    else str(
                        meta.get("filename")
                        or meta.get("document_name")
                        or meta.get("envelope_title")
                        or meta.get("kind")
                        or ""
                    )
                ),
                "result": r.result,
                "ip": r.ip,
                "meta": meta,
                "created_at": dt(r.created_at),
            }
        )
    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "pages": max(1, (total + page_size - 1) // page_size),
    }


@router.get("/audit-logs/verify")
async def verify_audit_logs(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.auditLog:
        raise AppError(404, "not_found", "审计日志未启用")
    require_permission_ctx(ctx, "audit.view", cfg)
    summary = await verify_audit_chain(db, ctx.workspace_id)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="audit.chain_verified",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="audit_chain",
        resource_id=ctx.workspace_id,
        request=request,
        meta={"valid": summary["valid"], "entries": summary["entries"], "head_hash": summary["head_hash"]},
    )
    await db.commit()
    return summary


def _parse_day(value: str | None, *, end: bool = False) -> datetime | None:
    if not value:
        return None
    try:
        day = datetime.strptime(value.strip(), "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except ValueError:
        raise AppError(422, "validation_failed", "日期格式应为 YYYY-MM-DD", [{"path": "date", "message": "日期格式应为 YYYY-MM-DD"}])
    return day + timedelta(days=1) if end else day


@router.get("/audit-logs/export")
async def export_audit_logs(
    request: Request,
    format: str = Query(default="csv", pattern="^(csv|json)$"),
    start_date: str | None = Query(default=None),
    end_date: str | None = Query(default=None),
    action: str | None = Query(default=None),
    q: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.auditLog:
        raise AppError(404, "not_found", "审计日志未启用")
    require_permission_ctx(ctx, "audit.export", cfg)
    await require_step_up(request, ctx, db, cfg, level="strong")
    start = _parse_day(start_date)
    end_excl = _parse_day(end_date, end=True)
    if start and end_excl and start >= end_excl:
        raise AppError(422, "validation_failed", "开始日期不能晚于结束日期", [{"path": "start_date", "message": "开始日期不能晚于结束日期"}])
    from ..models import AuditLog

    stmt = select(AuditLog).where(AuditLog.workspace_id == ctx.workspace_id)
    if start:
        stmt = stmt.where(AuditLog.created_at >= start)
    if end_excl:
        stmt = stmt.where(AuditLog.created_at < end_excl)
    if action and action != "all":
        stmt = stmt.where(AuditLog.action == action)
    if q and q.strip():
        term = f"%{q.strip()}%"
        stmt = stmt.where(or_(AuditLog.action.ilike(term), AuditLog.resource_id.ilike(term), AuditLog.actor_id.ilike(term), AuditLog.resource_type.ilike(term)))
    rows = (await db.execute(stmt.order_by(AuditLog.id.asc()).limit(50000))).scalars().all()
    entries = [entry_to_dict(r) for r in rows]
    chain = await verify_audit_chain(db, ctx.workspace_id)
    filters = {"start_date": start_date, "end_date": end_date, "action": action or "all", "q": q or ""}
    manifest_base = {
        "exported_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "exported_by": {"user_id": ctx.user.id, "email": ctx.user.email, "name": ctx.user.name},
        "workspace_id": ctx.workspace_id,
        "filters": filters,
        "count": len(entries),
        "first_entry_id": entries[0]["id"] if entries else None,
        "last_entry_id": entries[-1]["id"] if entries else None,
        "chain": {
            "valid": chain["valid"],
            "entries": chain["entries"],
            "head_hash": chain["head_hash"],
            "scope": "whole_workspace_chain",
            "note": "chain verification covers the full workspace audit log before this export row is appended",
        },
    }
    content, media, filename, manifest = build_export(entries, format, manifest_base)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="audit.exported",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="audit_export",
        resource_id=ctx.workspace_id,
        request=request,
        meta={"format": format, "count": len(entries), "sha256": manifest["sha256"], "filters": filters},
    )
    await db.commit()
    headers = {
        "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Export-SHA256": manifest["sha256"],
        "X-Export-Count": str(len(entries)),
        "X-Chain-Valid": "true" if chain["valid"] else "false",
        "X-Chain-Head": chain["head_hash"] or "",
        "Cache-Control": "no-store",
    }
    return Response(content=content, media_type=media, headers=headers)


@router.post("/audit-logs/anchor")
async def write_audit_anchor(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.auditLog:
        raise AppError(404, "not_found", "审计日志未启用")
    require_permission_ctx(ctx, "audit.export", cfg)
    await require_step_up(request, ctx, db, cfg)
    try:
        anchor = await create_audit_anchor(db, ctx.workspace_id, anchored_by=ctx.user.id, request=request)
    except Exception as exc:  # noqa: BLE001
        await db.rollback()
        raise AppError(503, "anchor_unavailable", f"外部锚定写入失败：{type(exc).__name__}")
    await db.commit()
    if anchor is None:
        raise AppError(409, "anchor_empty", "当前工作区尚无审计日志可锚定")
    return anchor


@router.get("/audit-logs/anchors")
async def get_audit_anchors(request: Request, limit: int = Query(default=20, ge=1, le=100), db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.auditLog:
        raise AppError(404, "not_found", "审计日志未启用")
    require_permission_ctx(ctx, "audit.view", cfg)
    return {"items": await list_anchors(db, ctx.workspace_id, limit=limit)}


@router.get("/notifications")
async def list_notifications(
    request: Request,
    status: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=50, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg)
    stmt = select(Notification).where(Notification.workspace_id == ctx.workspace_id)
    if status and status != "all":
        stmt = stmt.where(Notification.status == status)
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (
        await db.execute(stmt.order_by(Notification.created_at.desc()).offset((page - 1) * page_size).limit(page_size))
    ).scalars().all()
    return {
        "items": [notification_dict(n) for n in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
        "pages": max(1, (total + page_size - 1) // page_size),
    }


async def _orphan_blobs(db: AsyncSession) -> list[Blob]:
    referenced = set((await db.execute(select(ObjectReference.blob_sha256))).scalars().all())
    blobs = (await db.execute(select(Blob))).scalars().all()
    return [b for b in blobs if b.sha256 not in referenced]


@router.get("/storage/usage")
async def storage_page(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.storageManagement:
        raise AppError(404, "not_found", "存储管理未启用")
    require_permission_ctx(ctx, "storage.view", cfg)
    usage = await storage_usage(db, ctx.workspace_id)
    orphans = await _orphan_blobs(db)
    usage["cleanup_candidates"] = {
        "count": len(orphans),
        "bytes": sum(b.size_bytes for b in orphans),
        "items": [{"sha256": b.sha256, "size_bytes": b.size_bytes, "created_at": dt(b.created_at)} for b in orphans[:50]],
    }
    return usage


@router.post("/storage/cleanup")
async def storage_cleanup(payload: PurgeIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.storageManagement:
        raise AppError(404, "not_found", "存储管理未启用")
    require_permission_ctx(ctx, "storage.cleanup", cfg)
    await require_step_up(request, ctx, db, cfg)
    if payload.confirm_name.strip() != ctx.workspace.name:
        raise AppError(422, "validation_failed", "工作区名称不匹配", [{"path": "confirm_name", "message": "请输入完整的工作区名称以确认"}])
    orphans = await _orphan_blobs(db)
    removed = 0
    freed = 0
    for b in orphans:
        delete_object_by_key(b.storage_key)
        await db.delete(b)
        removed += 1
        freed += b.size_bytes
    now = utcnow()
    await db.execute(delete(Session).where(Session.expires_at < now - timedelta(days=7)))
    add_audit(db, workspace_id=ctx.workspace_id, action="storage.cleaned", actor_type="user", actor_id=ctx.user.id, request=request, meta={"removed_objects": removed, "freed_bytes": freed})
    await db.commit()
    return {"removed_count": removed, "freed_bytes": freed}


@router.get("/demo-inbox")
async def demo_inbox(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not (cfg.features.demoInbox and __import__("app.settings", fromlist=["settings"]).settings.demo_mode):
        raise AppError(404, "not_found", "演示收件箱未启用")
    require_permission_ctx(ctx, "config.manage", cfg)
    rows = (
        await db.execute(
            select(Notification)
            .where(Notification.workspace_id == ctx.workspace_id)
            .order_by(Notification.created_at.desc())
            .limit(100)
        )
    ).scalars().all()
    env_ids = {n.envelope_id for n in rows if n.envelope_id}
    titles: dict[str, str] = {}
    if env_ids:
        for e in (await db.execute(select(Envelope).where(Envelope.id.in_(env_ids)))).scalars().all():
            titles[e.id] = e.title
    items = []
    for n in rows:
        d = notification_dict(n)
        d["envelope_title"] = titles.get(n.envelope_id or "", "")
        d["link"] = n.link
        items.append(d)
    return {"items": items, "demo_mode": True}


@router.post("/verify")
async def verify_evidence(payload: VerifyIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.evidenceVerify:
        raise AppError(404, "not_found", "证据校验未启用")
    env = await db.get(Envelope, payload.envelope_id.strip())
    from ..security import constant_eq, sha256_hex

    if not env or env.deleted_at is not None or env.evidence_finalized_at is None:
        raise AppError(404, "verification_failed", "校验未通过，请确认 Envelope ID 与校验码")
    code_hash = sha256_hex(payload.verification_code.strip().upper())
    if not env.verification_code_hash or not constant_eq(code_hash, env.verification_code_hash):
        raise AppError(404, "verification_failed", "校验未通过，请确认 Envelope ID 与校验码")
    events = (
        await db.execute(select(EnvelopeEvent).where(EnvelopeEvent.envelope_id == env.id).order_by(EnvelopeEvent.seq))
    ).scalars().all()
    chain = verify_chain(list(events), env.evidence_head_hash, require_finalized=True)
    artifacts = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))).scalars().all()
    display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
    return {
        "valid": bool(chain["valid"]),
        "chain_valid": bool(chain["valid"]),
        "reason": chain.get("reason"),
        "first_invalid_seq": chain.get("first_invalid_seq"),
        "envelope_id": env.id,
        "status": display_status,
        "completed_at": fmt_iso(env.completed_at),
        "voided_at": fmt_iso(env.voided_at),
        "evidence_finalized_at": fmt_iso(env.evidence_finalized_at),
        "event_count": len(events),
        "evidence_head_hash": env.evidence_head_hash,
        "artifacts": [{"kind": a.kind, "sha256": a.blob_sha256, "size_bytes": a.size_bytes} for a in artifacts],
    }


@router.get("/verify/ca")
async def public_ca_info(request: Request, db: AsyncSession = Depends(get_db)):
    """Public self-built CA certificate chain used to sign evidence packages."""
    cfg = (await load_config(db)).config
    if not cfg.features.evidencePackage:
        raise AppError(404, "not_found", "独立证据包功能未启用")
    from ..ca_service import ca_info

    info = await ca_info(db)
    await db.commit()
    return info


@router.get("/verify/ca/root.pem")
async def public_ca_root_pem(request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.evidencePackage:
        raise AppError(404, "not_found", "独立证据包功能未启用")
    from ..ca_service import ca_info

    info = await ca_info(db)
    await db.commit()
    return Response(
        content=info["root"]["cert_pem"],
        media_type="application/x-pem-file",
        headers={"Content-Disposition": 'attachment; filename="qiyin-self-built-root-ca.pem"', "Cache-Control": "no-store"},
    )


@router.post("/verify/evidence-package")
async def verify_evidence_package(request: Request, file: UploadFile = File(...), db: AsyncSession = Depends(get_db)):
    """Public offline-style verification of an uploaded evidence package ZIP (max 30 MB)."""
    cfg = (await load_config(db)).config
    if not cfg.features.evidencePackage:
        raise AppError(404, "not_found", "独立证据包功能未启用")
    from ..evidence_package import verify_package_bytes

    limit = 30 * 1024 * 1024
    data = await file.read(limit + 1)
    if len(data) > limit:
        raise AppError(413, "package_too_large", "证据包不能超过 30MB")
    if not data:
        raise AppError(422, "validation_failed", "请上传证据包 ZIP 文件", [{"path": "file", "message": "文件为空"}])
    return verify_package_bytes(data)
