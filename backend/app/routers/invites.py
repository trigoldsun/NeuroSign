from __future__ import annotations

import logging
from datetime import timedelta

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..mail import queue_email
from ..models import Membership, User, Workspace, WorkspaceInvite, new_id, utcnow
from ..schemas import InviteAcceptIn, InviteAcceptNewIn, InviteCreateIn, SwitchWorkspaceIn
from ..security import (
    AuthContext,
    SESSION_COOKIE,
    add_audit,
    client_ip,
    create_user_session,
    hash_password,
    is_strong_password,
    is_valid_email,
    random_token,
    require_auth,
    require_csrf,
    require_permission_ctx,
    require_role,
    require_step_up,
    sha256_hex,
    workspace_ip_blocked,
)
from ..serializers import dt
from ..settings import settings
from .auth import me_payload

logger = logging.getLogger("qiyin.invites")
router = APIRouter(prefix="/api/v1", tags=["invites"])

INVITE_TTL_DAYS = 7


def _set_session_cookie(response: Response, raw: str) -> None:
    response.set_cookie(
        key=SESSION_COOKIE,
        value=raw,
        max_age=12 * 3600,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )


def _invite_dict(inv: WorkspaceInvite, *, invite_url: str | None = None) -> dict:
    now = utcnow()
    if inv.accepted_at:
        state = "accepted"
    elif inv.revoked_at:
        state = "revoked"
    elif inv.expires_at <= now:
        state = "expired"
    else:
        state = "pending"
    out = {
        "id": inv.id,
        "email": inv.email,
        "role": inv.role,
        "status": state,
        "expires_at": dt(inv.expires_at),
        "accepted_at": dt(inv.accepted_at),
        "created_at": dt(inv.created_at),
    }
    if invite_url:
        out["invite_url"] = invite_url
    return out


@router.get("/invites")
async def list_invites(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg_now)
    rows = (
        await db.execute(
            select(WorkspaceInvite)
            .where(WorkspaceInvite.workspace_id == ctx.workspace_id)
            .order_by(WorkspaceInvite.created_at.desc())
            .limit(100)
        )
    ).scalars().all()
    return {"items": [_invite_dict(inv) for inv in rows]}


@router.post("/invites")
async def create_invite(payload: InviteCreateIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    if payload.role == "owner" and ctx.role != "owner":
        raise AppError(403, "forbidden", "只有所有者可以授予所有者角色")
    email = payload.email.strip().lower()
    if not is_valid_email(email):
        raise AppError(422, "validation_failed", "邮箱格式不正确", [{"path": "email", "message": "邮箱格式不正确"}])

    existing_member = (
        await db.execute(
            select(Membership)
            .join(User, User.id == Membership.user_id)
            .where(Membership.workspace_id == ctx.workspace_id, User.email == email)
        )
    ).scalar_one_or_none()
    if existing_member:
        raise AppError(409, "already_member", "该邮箱已是当前工作区成员")
    for old in (
        await db.execute(
            select(WorkspaceInvite).where(
                WorkspaceInvite.workspace_id == ctx.workspace_id,
                WorkspaceInvite.email == email,
                WorkspaceInvite.accepted_at.is_(None),
                WorkspaceInvite.revoked_at.is_(None),
            )
        )
    ).scalars().all():
        old.revoked_at = utcnow()

    cfg = (await load_config(db)).config
    raw_token = random_token(32)
    now = utcnow()
    inv = WorkspaceInvite(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        email=email,
        role=payload.role,
        token_hash=sha256_hex(raw_token),
        invited_by=ctx.user.id,
        expires_at=now + timedelta(days=INVITE_TTL_DAYS),
    )
    db.add(inv)
    await db.flush()
    invite_url = f"{settings.app_base_url}/accept-invite?token={raw_token}"
    await queue_email(
        db,
        cfg,
        workspace_id=ctx.workspace_id,
        envelope_id=None,
        recipient_id=None,
        to_email=email,
        to_name=email.split("@", 1)[0],
        template="member_invite",
        link=invite_url,
        variables={
            "workspaceName": ctx.workspace.name,
            "inviterName": ctx.user.name,
            "role": payload.role,
            "recipientName": email.split("@", 1)[0],
            "expiresAt": dt(inv.expires_at) or "—",
        },
    )
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="invite.created",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="workspace_invite",
        resource_id=inv.id,
        request=request,
        meta={"email": email, "role": payload.role},
    )
    await db.commit()
    return _invite_dict(inv, invite_url=invite_url)


@router.delete("/invites/{invite_id}")
async def revoke_invite(invite_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "members.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    inv = await db.get(WorkspaceInvite, invite_id)
    if not inv or inv.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "邀请不存在")
    if inv.accepted_at:
        raise AppError(409, "invite_already_accepted", "邀请已被接受，无法撤销")
    if inv.revoked_at is None:
        inv.revoked_at = utcnow()
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="invite.revoked",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="workspace_invite",
            resource_id=inv.id,
            request=request,
            meta={"email": inv.email},
        )
        await db.commit()
    return {"ok": True}


@router.post("/invites/accept")
async def accept_invite(payload: InviteAcceptIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    token_hash = sha256_hex(payload.token.strip())
    inv = (
        await db.execute(select(WorkspaceInvite).where(WorkspaceInvite.token_hash == token_hash))
    ).scalar_one_or_none()
    now = utcnow()
    if not inv or inv.revoked_at is not None:
        raise AppError(404, "invite_invalid", "邀请链接无效或已撤销")
    if inv.accepted_at is not None:
        raise AppError(409, "invite_used", "该邀请已被使用")
    if inv.expires_at <= now:
        raise AppError(410, "invite_expired", "邀请已过期，请联系管理员重新邀请")
    if ctx.user.email.lower() != inv.email.lower():
        raise AppError(403, "invite_email_mismatch", "请使用被邀请邮箱对应的账号接受邀请")
    existing = (
        await db.execute(
            select(Membership).where(Membership.workspace_id == inv.workspace_id, Membership.user_id == ctx.user.id)
        )
    ).scalar_one_or_none()
    if existing:
        raise AppError(409, "already_member", "你已经是该工作区成员")
    ws = await db.get(Workspace, inv.workspace_id)
    if not ws:
        raise AppError(404, "workspace_not_found", "目标工作区不存在")
    db.add(Membership(workspace_id=inv.workspace_id, user_id=ctx.user.id, role=inv.role))
    inv.accepted_at = now
    add_audit(
        db,
        workspace_id=inv.workspace_id,
        action="invite.accepted",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="workspace_invite",
        resource_id=inv.id,
        request=request,
        meta={"email": inv.email, "role": inv.role},
    )
    await db.commit()
    return {"ok": True, "workspace": {"id": ws.id, "name": ws.name}, "role": inv.role}


@router.post("/invites/accept-new")
async def accept_invite_new(payload: InviteAcceptNewIn, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    """First-time invitee: set name + password, join the inviting workspace directly (no personal workspace)."""
    name = payload.name.strip()
    if not name:
        raise AppError(422, "validation_failed", "请填写姓名", [{"path": "name", "message": "请填写姓名"}])
    if not is_strong_password(payload.password):
        raise AppError(
            422,
            "validation_failed",
            "密码至少 10 位，且同时包含字母与数字",
            [{"path": "password", "message": "密码强度不足"}],
        )
    token_hash = sha256_hex(payload.token.strip())
    inv = (await db.execute(select(WorkspaceInvite).where(WorkspaceInvite.token_hash == token_hash))).scalar_one_or_none()
    now = utcnow()
    if not inv or inv.revoked_at is not None:
        raise AppError(404, "invite_invalid", "邀请链接无效或已撤销")
    if inv.accepted_at is not None:
        raise AppError(409, "invite_used", "该邀请已被使用")
    if inv.expires_at <= now:
        raise AppError(410, "invite_expired", "邀请已过期，请联系管理员重新邀请")
    email = inv.email.strip().lower()
    existing = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if existing:
        raise AppError(409, "invite_account_exists", "该邮箱已有账号，请选择「已有账号」登录后接受邀请")
    ws = await db.get(Workspace, inv.workspace_id)
    if not ws:
        raise AppError(404, "workspace_not_found", "目标工作区不存在")
    user = User(email=email, password_hash=hash_password(payload.password), name=name, timezone="Asia/Shanghai")
    db.add(user)
    await db.flush()
    db.add(Membership(workspace_id=ws.id, user_id=user.id, role=inv.role))
    inv.accepted_at = now
    sess, raw = await create_user_session(db, user, ws, request, inv.role)
    await db.flush()
    ctx = AuthContext(user=user, workspace=ws, role=inv.role, session=sess)
    add_audit(
        db,
        workspace_id=ws.id,
        action="invite.accepted",
        actor_type="user",
        actor_id=user.id,
        resource_type="workspace_invite",
        resource_id=inv.id,
        request=request,
        meta={"email": email, "role": inv.role, "new_user": True},
    )
    add_audit(
        db,
        workspace_id=ws.id,
        action="auth.registered",
        actor_type="user",
        actor_id=user.id,
        resource_type="workspace",
        resource_id=ws.id,
        request=request,
        meta={"via": "invite"},
    )
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(ctx, (await load_config(db)).config)


@router.get("/me/workspaces")
async def my_workspaces(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    rows = (
        await db.execute(
            select(Membership, Workspace)
            .join(Workspace, Workspace.id == Membership.workspace_id)
            .where(Membership.user_id == ctx.user.id, Membership.suspended_at.is_(None))
            .order_by(Membership.created_at)
        )
    ).all()
    return {
        "items": [
            {
                "id": ws.id,
                "name": ws.name,
                "role": m.role,
                "is_current": ws.id == ctx.workspace_id,
            }
            for m, ws in rows
        ]
    }


@router.post("/me/switch-workspace")
async def switch_workspace(payload: SwitchWorkspaceIn, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    membership = (
        await db.execute(
            select(Membership).where(
                Membership.user_id == ctx.user.id, Membership.workspace_id == payload.workspace_id
            )
        )
    ).scalar_one_or_none()
    if not membership:
        raise AppError(403, "forbidden", "你不是该工作区成员")
    if membership.suspended_at is not None:
        raise AppError(403, "member_suspended", "你在该工作区已被停用，请联系所有者")
    ws = await db.get(Workspace, payload.workspace_id)
    if not ws:
        raise AppError(404, "workspace_not_found", "工作区不存在")
    if await workspace_ip_blocked(db, ws.id, client_ip(request)):
        raise AppError(403, "ip_blocked", "当前 IP 地址不在目标工作区允许范围内")
    if ws.id == ctx.workspace_id:
        return me_payload(ctx, (await load_config(db)).config)
    old_session_id = ctx.session.id
    sess, raw = await create_user_session(db, ctx.user, ws, request, membership.role)
    await db.flush()
    old = await db.get(type(ctx.session), old_session_id)
    if old and old.revoked_at is None:
        old.revoked_at = utcnow()
    add_audit(
        db,
        workspace_id=ws.id,
        action="workspace.switched",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="workspace",
        resource_id=ws.id,
        request=request,
        meta={"from_workspace_id": ctx.workspace_id},
    )
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(AuthContext(user=ctx.user, workspace=ws, role=membership.role, session=sess), (await load_config(db)).config)
