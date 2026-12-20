from __future__ import annotations

from datetime import timedelta

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import (
    PRIVILEGED_VIEW_ROLES,
    access_mode,
    effective_status,
    participant_roles,
    request_dict,
    resolve_approver,
)
from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..mail import queue_email
from ..models import (
    Envelope,
    EnvelopeAccessRequest,
    EnvelopeRecipient,
    Membership,
    User,
    new_id,
    utcnow,
)
from ..schemas import (
    AccessDecisionIn,
    AccessRequestIn,
    AccessReviewDecisionIn,
    EnvelopeHandoverIn,
)
from ..security import add_audit, random_token, require_auth, require_csrf, sha256_hex
from ..serializers import dt
from ..settings import settings

router = APIRouter(prefix="/api/v1", tags=["access"])


async def _load_workspace_env(db: AsyncSession, workspace_id: str, env_id: str) -> Envelope:
    env = (
        await db.execute(
            select(Envelope).where(
                Envelope.id == env_id,
                Envelope.workspace_id == workspace_id,
                Envelope.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if not env:
        raise AppError(404, "not_found", "信封不存在")
    return env


async def _handover_payload(db: AsyncSession, env: Envelope) -> dict | None:
    if not env.handover_user_id:
        return None
    user = await db.get(User, env.handover_user_id)
    return {
        "user_id": env.handover_user_id,
        "name": user.name if user else "",
        "email": user.email if user else "",
        "set_by": env.handover_set_by,
        "set_at": dt(env.handover_set_at),
    }


@router.get("/envelopes/{env_id}/access")
async def get_envelope_access(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    env = await _load_workspace_env(db, ctx.workspace_id, env_id)
    mode = await access_mode(db, ctx, env, cfg)
    roles = await participant_roles(db, env.id, ctx.user.email)
    sender = await db.get(User, env.sender_id)
    approver, approver_role = await resolve_approver(db, env)
    now = utcnow()
    rows = (
        await db.execute(
            select(EnvelopeAccessRequest)
            .where(
                EnvelopeAccessRequest.envelope_id == env.id,
                EnvelopeAccessRequest.requester_user_id == ctx.user.id,
            )
            .order_by(EnvelopeAccessRequest.created_at.desc())
            .limit(5)
        )
    ).scalars().all()
    latest = rows[0] if rows else None
    pending = next(
        (r for r in rows if r.status == "pending" and r.expires_at > now),
        None,
    )
    display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
    return {
        "can_view": mode != "none",
        "access_mode": mode,
        "is_participant": bool(roles),
        "participant_roles": roles,
        "envelope": {
            "id": env.id,
            "title": env.title,
            "status": env.status,
            "display_status": display_status,
            "updated_at": dt(env.updated_at),
            "sender": {"id": sender.id, "name": sender.name, "email": sender.email} if sender else None,
        },
        "pending_request": request_dict(pending, envelope_title=env.title) if pending else None,
        "latest_request": request_dict(latest, envelope_title=env.title) if latest else None,
        "approver_available": approver is not None,
        "approver_role": approver_role,
        "envelopeAccessControl": bool(cfg.features.envelopeAccessControl),
    }


@router.post("/envelopes/{env_id}/access-requests")
async def create_access_request(
    env_id: str,
    payload: AccessRequestIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.envelopeAccessControl:
        raise AppError(404, "access_control_disabled", "信封查看权限控制未启用")
    env = await _load_workspace_env(db, ctx.workspace_id, env_id)
    mode = await access_mode(db, ctx, env, cfg)
    if mode != "none":
        raise AppError(409, "already_has_access", "你已可直接查看此信封，无需申请")
    roles = await participant_roles(db, env.id, ctx.user.email)
    if not roles:
        raise AppError(403, "not_participant", "仅该信封的参与方（如本人签署人）可以申请查看文件")
    reason = payload.reason.strip()
    if len(reason) < 2:
        raise AppError(422, "validation_failed", "请填写申请理由", [{"path": "reason", "message": "至少 2 个字符"}])
    approver, approver_role = await resolve_approver(db, env)
    if not approver:
        raise AppError(
            409,
            "approver_unavailable",
            "发起人已离职且尚未设置交接受让人，请联系工作区所有者设置交接受让人后再申请",
        )
    if approver.id == ctx.user.id:
        raise AppError(409, "already_has_access", "你已可直接查看此信封，无需申请")
    now = utcnow()
    pending = (
        await db.execute(
            select(EnvelopeAccessRequest).where(
                EnvelopeAccessRequest.envelope_id == env.id,
                EnvelopeAccessRequest.requester_user_id == ctx.user.id,
                EnvelopeAccessRequest.status == "pending",
                EnvelopeAccessRequest.expires_at > now,
            )
        )
    ).scalars().first()
    if pending:
        raise AppError(409, "request_pending", "你已有一条待审批的查看申请，请等待发起人处理或撤回后重新提交")
    raw_token = random_token(32)
    hours = cfg.params.accessRequestExpireHours
    req = EnvelopeAccessRequest(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        envelope_id=env.id,
        requester_user_id=ctx.user.id,
        requester_name=ctx.user.name,
        requester_email=ctx.user.email,
        reason=reason[:500],
        status="pending",
        approver_user_id=approver.id,
        approver_name=approver.name,
        approver_email=approver.email,
        approver_role=approver_role,
        token_hash=sha256_hex(raw_token),
        expires_at=now + timedelta(hours=hours),
    )
    db.add(req)
    await db.flush()
    approve_link = f"{settings.app_base_url}/access-review?token={raw_token}&action=approve"
    reject_link = f"{settings.app_base_url}/access-review?token={raw_token}&action=reject"
    await queue_email(
        db,
        cfg,
        # Empty workspace id keeps the approval token out of /notifications and the demo inbox.
        workspace_id="",
        envelope_id=None,
        recipient_id=None,
        to_email=approver.email,
        to_name=approver.name,
        template="access_request",
        link=approve_link,
        variables={
            "brandName": cfg.params.brandName,
            "title": env.title,
            "approverName": approver.name,
            "requesterName": ctx.user.name,
            "requesterEmail": ctx.user.email,
            "reason": reason[:500],
            "approveLink": approve_link,
            "rejectLink": reject_link,
            "expiresAt": dt(req.expires_at) or "—",
        },
    )
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="access_request.created",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "request_id": req.id,
            "approver_user_id": approver.id,
            "approver_role": approver_role,
            "participant_roles": roles,
            "reason": reason[:500],
        },
    )
    await db.commit()
    return {"ok": True, "request": request_dict(req, envelope_title=env.title)}


@router.get("/me/participating-envelopes")
async def participating_envelopes(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.envelopeAccessControl or ctx.role in PRIVILEGED_VIEW_ROLES:
        return {"items": []}
    email = ctx.user.email.strip().lower()
    subq = select(EnvelopeRecipient.envelope_id).where(func.lower(EnvelopeRecipient.email) == email)
    rows = (
        await db.execute(
            select(Envelope)
            .where(
                Envelope.workspace_id == ctx.workspace_id,
                Envelope.deleted_at.is_(None),
                Envelope.id.in_(subq),
            )
            .order_by(Envelope.updated_at.desc())
            .limit(100)
        )
    ).scalars().all()
    items = []
    now = utcnow()
    for env in rows:
        mode = await access_mode(db, ctx, env, cfg)
        if mode != "none":
            continue
        sender = await db.get(User, env.sender_id)
        reqs = (
            await db.execute(
                select(EnvelopeAccessRequest)
                .where(
                    EnvelopeAccessRequest.envelope_id == env.id,
                    EnvelopeAccessRequest.requester_user_id == ctx.user.id,
                )
                .order_by(EnvelopeAccessRequest.created_at.desc())
                .limit(5)
            )
        ).scalars().all()
        latest = reqs[0] if reqs else None
        pending = next((r for r in reqs if r.status == "pending" and r.expires_at > now), None)
        display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
        items.append(
            {
                "id": env.id,
                "title": env.title,
                "status": env.status,
                "display_status": display_status,
                "updated_at": dt(env.updated_at),
                "completed_at": dt(env.completed_at),
                "sender": {"id": sender.id, "name": sender.name, "email": sender.email} if sender else None,
                "participant_roles": await participant_roles(db, env.id, ctx.user.email),
                "pending_request": request_dict(pending, envelope_title=env.title) if pending else None,
                "latest_request": request_dict(latest, envelope_title=env.title) if latest else None,
            }
        )
    return {"items": items}


@router.get("/access-requests")
async def list_access_requests(
    request: Request,
    scope: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    rows = (
        await db.execute(
            select(EnvelopeAccessRequest)
            .where(EnvelopeAccessRequest.workspace_id == ctx.workspace_id)
            .order_by(EnvelopeAccessRequest.created_at.desc())
            .limit(300)
        )
    ).scalars().all()
    env_cache: dict[str, Envelope | None] = {}
    approver_cache: dict[str, tuple[User | None, str]] = {}
    items = []
    now = utcnow()
    for req in rows:
        if req.envelope_id not in env_cache:
            env_cache[req.envelope_id] = await db.get(Envelope, req.envelope_id)
        env = env_cache[req.envelope_id]
        if not env or env.deleted_at is not None or env.workspace_id != ctx.workspace_id:
            continue
        if req.envelope_id not in approver_cache:
            approver_cache[req.envelope_id] = await resolve_approver(db, env)
        approver, approver_role = approver_cache[req.envelope_id]
        is_mine = req.requester_user_id == ctx.user.id
        is_approver = approver is not None and approver.id == ctx.user.id
        was_approver = req.approver_user_id == ctx.user.id or req.decided_by == ctx.user.id
        if not (is_mine or is_approver or was_approver):
            continue
        if scope == "mine" and not is_mine:
            continue
        if scope == "approvals" and not (is_approver or was_approver):
            continue
        can_decide = bool(req.status == "pending" and req.expires_at > now and is_approver)
        item = request_dict(req, envelope_title=env.title)
        if approver and req.status == "pending":
            item["approver_user_id"] = approver.id
            item["approver_name"] = approver.name
            item["approver_email"] = approver.email
            item["approver_role"] = approver_role
        item.update(
            {
                "can_decide": can_decide,
                "is_mine": is_mine,
                "is_approver": is_approver,
                "envelope_status": env.status,
            }
        )
        items.append(item)
    pending_count = sum(1 for i in items if i["can_decide"])
    return {"items": items, "pending_count": pending_count}


async def _decide(
    db: AsyncSession,
    cfg,
    req: EnvelopeAccessRequest,
    actor: User,
    decision: str,
    note: str | None,
    request: Request,
) -> dict:
    env = await db.get(Envelope, req.envelope_id)
    if not env or env.deleted_at is not None or env.workspace_id != req.workspace_id:
        raise AppError(404, "not_found", "信封不存在")
    now = utcnow()
    if req.status != "pending":
        raise AppError(409, "request_already_decided", "该查看申请已处理")
    if req.expires_at <= now:
        raise AppError(409, "request_expired", "审批链接已过期，请申请人重新提交查看申请")
    approver, approver_role = await resolve_approver(db, env)
    if not approver:
        raise AppError(409, "approver_unavailable", "发起人已离职且未设置交接受让人，请先由所有者设置交接受让人")
    if approver.id != actor.id:
        raise AppError(403, "approver_mismatch", "仅指定审批人可处理此查看申请")
    decided_at = now
    req.approver_user_id = approver.id
    req.approver_name = approver.name
    req.approver_email = approver.email
    req.approver_role = approver_role
    req.decided_at = decided_at
    req.decided_by = actor.id
    req.decision_note = (note or "").strip()[:500] or None
    if decision == "approve":
        grant_hours = cfg.params.accessGrantHours
        req.status = "approved"
        req.granted_until = decided_at + timedelta(hours=grant_hours)
        action = "access_request.approved"
    else:
        req.status = "rejected"
        req.granted_until = None
        grant_hours = 0
        action = "access_request.rejected"
    add_audit(
        db,
        workspace_id=req.workspace_id,
        action=action,
        actor_type="user",
        actor_id=actor.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "request_id": req.id,
            "requester_user_id": req.requester_user_id,
            "approver_role": approver_role,
            "grant_hours": grant_hours,
            "note": req.decision_note,
        },
    )
    await queue_email(
        db,
        cfg,
        workspace_id="",
        envelope_id=None,
        recipient_id=None,
        to_email=req.requester_email,
        to_name=req.requester_name,
        template="access_approved" if decision == "approve" else "access_rejected",
        link=f"{settings.app_base_url}/app/envelopes/{env.id}",
        variables={
            "brandName": cfg.params.brandName,
            "title": env.title,
            "requesterName": req.requester_name,
            "approverName": approver.name,
            "grantHours": cfg.params.accessGrantHours,
            "note": req.decision_note or "",
            "link": f"{settings.app_base_url}/app/envelopes/{env.id}",
        },
    )
    await db.commit()
    return {"ok": True, "request": request_dict(req, envelope_title=env.title)}


@router.post("/access-requests/{request_id}/decision")
async def decide_access_request(
    request_id: str,
    payload: AccessDecisionIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    req = await db.get(EnvelopeAccessRequest, request_id)
    if not req or req.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "查看申请不存在")
    return await _decide(db, cfg, req, ctx.user, payload.decision, payload.note, request)


@router.post("/access-requests/{request_id}/cancel")
async def cancel_access_request(request_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    req = await db.get(EnvelopeAccessRequest, request_id)
    if not req or req.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "查看申请不存在")
    if req.requester_user_id != ctx.user.id:
        raise AppError(403, "forbidden", "只能撤回自己提交的申请")
    if req.status != "pending" or req.expires_at <= utcnow():
        raise AppError(409, "request_not_pending", "该申请已处理或已过期，无法撤回")
    req.status = "cancelled"
    req.decided_at = utcnow()
    req.decided_by = ctx.user.id
    add_audit(
        db,
        workspace_id=req.workspace_id,
        action="access_request.cancelled",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=req.envelope_id,
        request=request,
        meta={"request_id": req.id},
    )
    await db.commit()
    return {"ok": True, "request": request_dict(req)}


async def _find_by_token(db: AsyncSession, token: str) -> EnvelopeAccessRequest:
    req = (
        await db.execute(select(EnvelopeAccessRequest).where(EnvelopeAccessRequest.token_hash == sha256_hex(token.strip())))
    ).scalar_one_or_none()
    if not req:
        raise AppError(404, "access_request_invalid", "审批链接无效")
    return req


@router.get("/access-requests/review")
async def review_access_request(
    request: Request,
    token: str = Query(min_length=16, max_length=256),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    req = await _find_by_token(db, token)
    if req.workspace_id != ctx.workspace_id:
        raise AppError(403, "workspace_mismatch", "请切换到该信封所在工作区后再处理审批链接")
    env = await db.get(Envelope, req.envelope_id)
    if not env or env.deleted_at is not None:
        raise AppError(404, "not_found", "信封不存在")
    approver, approver_role = await resolve_approver(db, env)
    if not approver:
        raise AppError(409, "approver_unavailable", "发起人已离职且未设置交接受让人，请先由所有者设置交接受让人")
    if approver.id != ctx.user.id:
        raise AppError(403, "approver_mismatch", f"仅指定审批人（{approver.name}）可处理此查看申请")
    data = request_dict(req, envelope_title=env.title)
    data["approver_role"] = approver_role
    return {
        "request": data,
        "can_decide": bool(req.status == "pending" and req.expires_at > utcnow()),
    }


@router.post("/access-requests/review")
async def submit_review_decision(
    payload: AccessReviewDecisionIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    req = await _find_by_token(db, payload.token)
    if req.workspace_id != ctx.workspace_id:
        raise AppError(403, "workspace_mismatch", "请切换到该信封所在工作区后再处理审批链接")
    return await _decide(db, cfg, req, ctx.user, payload.decision, payload.note, request)


@router.put("/envelopes/{env_id}/handover")
async def set_envelope_handover(
    env_id: str,
    payload: EnvelopeHandoverIn,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    env = await _load_workspace_env(db, ctx.workspace_id, env_id)
    if not (ctx.role == "owner" or env.sender_id == ctx.user.id):
        raise AppError(403, "forbidden", "仅工作区所有者或信封发起人可以设置交接受让人")
    target_id = (payload.user_id or "").strip() or None
    successor: User | None = None
    if target_id:
        if target_id == env.sender_id:
            raise AppError(422, "validation_failed", "交接受让人不能是发起人本人", [{"path": "user_id", "message": "不能选择发起人本人"}])
        membership = (
            await db.execute(
                select(Membership).where(Membership.workspace_id == ctx.workspace_id, Membership.user_id == target_id)
            )
        ).scalar_one_or_none()
        successor = await db.get(User, target_id)
        if not membership or not successor:
            raise AppError(422, "validation_failed", "交接受让人必须是当前工作区成员", [{"path": "user_id", "message": "请选择当前工作区成员"}])
        if membership.suspended_at is not None:
            raise AppError(422, "member_suspended", "交接受让人不能是已停用成员", [{"path": "user_id", "message": "请选择在职成员"}])
    old_id = env.handover_user_id
    now = utcnow()
    if successor:
        env.handover_user_id = successor.id
        env.handover_set_by = ctx.user.id
        env.handover_set_at = now
        action = "envelope.handover_set"
        meta = {"successor_user_id": successor.id, "successor_email": successor.email, "previous_user_id": old_id}
    else:
        env.handover_user_id = None
        env.handover_set_by = ctx.user.id
        env.handover_set_at = now
        action = "envelope.handover_cleared"
        meta = {"previous_user_id": old_id}
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action=action,
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta=meta,
    )
    await db.commit()
    return {"ok": True, "handover": await _handover_payload(db, env)}
