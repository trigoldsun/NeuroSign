from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import can_manage_envelope, can_view_envelope
from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..models import Envelope, EnvelopeComment, new_id, utcnow
from ..schemas import CommentIn, CommentPatchIn
from ..security import add_audit, require_auth, require_csrf, require_permission_ctx, require_role
from ..serializers import dt

router = APIRouter(prefix="/api/v1", tags=["comments"])


def _comment_dict(c: EnvelopeComment, current_user_id: str, can_write: bool, role: str) -> dict:
    return {
        "id": c.id,
        "envelope_id": c.envelope_id,
        "author_user_id": c.author_user_id,
        "author_name": c.author_name or "成员",
        "body": c.body,
        "resolved": c.resolved_at is not None,
        "resolved_at": dt(c.resolved_at),
        "resolved_by": c.resolved_by,
        "created_at": dt(c.created_at),
        "can_delete": can_write and (role in {"owner", "admin"} or c.author_user_id == current_user_id),
    }


async def _load_env(db: AsyncSession, workspace_id: str, env_id: str) -> Envelope:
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


@router.get("/envelopes/{env_id}/comments")
async def list_comments(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.comments:
        raise AppError(404, "not_found", "评论功能未启用")
    env = await _load_env(db, ctx.workspace_id, env_id)
    ok, _ = await can_view_envelope(db, ctx, env, cfg)
    if not ok:
        raise AppError(403, "envelope_access_denied", "你无权查看此信封的评论")
    rows = (
        await db.execute(
            select(EnvelopeComment)
            .where(EnvelopeComment.envelope_id == env.id, EnvelopeComment.workspace_id == ctx.workspace_id)
            .order_by(EnvelopeComment.created_at.asc())
        )
    ).scalars().all()
    can_write = await can_manage_envelope(db, ctx, env, cfg)
    return {
        "items": [_comment_dict(c, ctx.user.id, can_write, ctx.role) for c in rows],
        "can_write": can_write,
    }


@router.post("/envelopes/{env_id}/comments")
async def add_comment(env_id: str, payload: CommentIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.comments:
        raise AppError(404, "not_found", "评论功能未启用")
    require_permission_ctx(ctx, "envelopes.send", cfg)
    env = await _load_env(db, ctx.workspace_id, env_id)
    if not await can_manage_envelope(db, ctx, env, cfg):
        raise AppError(403, "envelope_access_denied", "你无权管理此信封的评论")
    body = payload.body.strip()
    if not body:
        raise AppError(422, "validation_failed", "评论内容不能为空", [{"path": "body", "message": "请输入评论内容"}])
    comment = EnvelopeComment(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        envelope_id=env.id,
        author_user_id=ctx.user.id,
        author_name=ctx.user.name,
        body=body[:2000],
    )
    db.add(comment)
    await db.flush()
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="envelope.comment_added",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={"comment_id": comment.id},
    )
    await db.commit()
    return _comment_dict(comment, ctx.user.id, True, ctx.role)


@router.patch("/comments/{comment_id}")
async def patch_comment(
    comment_id: str, payload: CommentPatchIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.comments:
        raise AppError(404, "not_found", "评论功能未启用")
    require_permission_ctx(ctx, "envelopes.send", cfg)
    comment = await db.get(EnvelopeComment, comment_id)
    if not comment or comment.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "评论不存在")
    env = await db.get(Envelope, comment.envelope_id)
    if not env or not await can_manage_envelope(db, ctx, env, cfg):
        raise AppError(403, "envelope_access_denied", "你无权管理此信封的评论")
    if payload.resolved:
        comment.resolved_at = utcnow()
        comment.resolved_by = ctx.user.id
    else:
        comment.resolved_at = None
        comment.resolved_by = None
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="envelope.comment_resolved" if payload.resolved else "envelope.comment_reopened",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=comment.envelope_id,
        request=request,
        meta={"comment_id": comment.id},
    )
    await db.commit()
    return _comment_dict(comment, ctx.user.id, True, ctx.role)


@router.delete("/comments/{comment_id}")
async def delete_comment(comment_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.comments:
        raise AppError(404, "not_found", "评论功能未启用")
    require_permission_ctx(ctx, "envelopes.send", cfg)
    comment = await db.get(EnvelopeComment, comment_id)
    if not comment or comment.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "评论不存在")
    env = await db.get(Envelope, comment.envelope_id)
    if not env or not await can_manage_envelope(db, ctx, env, cfg):
        raise AppError(403, "envelope_access_denied", "你无权管理此信封的评论")
    if ctx.role not in {"owner", "admin"} and comment.author_user_id != ctx.user.id:
        raise AppError(403, "forbidden", "只有作者或管理员可以删除评论")
    env_id = comment.envelope_id
    await db.delete(comment)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="envelope.comment_deleted",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env_id,
        request=request,
        meta={"comment_id": comment_id},
    )
    await db.commit()
    return {"ok": True}
