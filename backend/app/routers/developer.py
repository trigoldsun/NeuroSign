from __future__ import annotations

import asyncio
import secrets
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from urllib.parse import quote

from ..access_service import visibility_clause
from ..config_service import load_config
from ..db import get_db
from ..envelope_service import dispatch_envelope
from ..errors import AppError
from ..models import (
    ApiKey,
    EmbeddedSession,
    Envelope,
    EnvelopeRecipient,
    Membership,
    User,
    EnvelopeArtifact,
    EnvelopeEvent,
    EnvelopeTemplate,
    Workspace,
    WebhookDelivery,
    WebhookEndpoint,
    new_id,
    utcnow,
)
from ..schemas import ApiKeyCreateIn, EmbeddedSigningIn, PublicTemplateUseIn, WebhookCreateIn
from ..security import (
    add_audit,
    constant_eq,
    require_auth,
    require_csrf,
    require_permission_ctx,
    require_step_up,
    sha256_hex,
)
from ..routing import ACTION_ROLES, next_action_order
from ..serializers import dt, envelope_brief, envelope_detail
from ..settings import settings
from ..storage import get_blob_bytes
from ..template_service import instantiate_template
from ..store_crypto import encrypt_secret, endpoint_secret
from ..webhook_service import WEBHOOK_EVENTS, sign_webhook, validate_webhook_url
from .envelopes import _validate_for_send

router = APIRouter(prefix="/api/v1", tags=["developer"])
public_router = APIRouter(prefix="/api/v1/public", tags=["public-api"])
_RATE_LOCK = asyncio.Lock()
_RATE_BUCKETS: dict[tuple[str, int], int] = {}


def _api_key_dict(k: ApiKey) -> dict[str, Any]:
    return {
        "id": k.id,
        "name": k.name,
        "prefix": k.prefix,
        "scopes": k.scopes or [],
        "created_at": dt(k.created_at),
        "last_used_at": dt(k.last_used_at),
        "revoked_at": dt(k.revoked_at),
    }


def _webhook_dict(ep: WebhookEndpoint) -> dict[str, Any]:
    return {
        "id": ep.id,
        "name": ep.name,
        "url": ep.url,
        "events": ep.events or [],
        "active": bool(ep.active and ep.revoked_at is None),
        "created_at": dt(ep.created_at),
        "updated_at": dt(ep.updated_at),
        "revoked_at": dt(ep.revoked_at),
    }


def _delivery_dict(d: WebhookDelivery) -> dict[str, Any]:
    return {
        "id": d.id,
        "endpoint_id": d.endpoint_id,
        "envelope_id": d.envelope_id,
        "event_id": d.event_id,
        "event_type": d.event_type,
        "status": d.status,
        "attempts": d.attempts,
        "last_status_code": d.last_status_code,
        "last_error": d.last_error,
        "created_at": dt(d.created_at),
        "next_attempt_at": dt(d.next_attempt_at),
        "delivered_at": dt(d.delivered_at),
    }


@router.get("/api-keys")
async def list_api_keys(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    if not cfg.features.apiKeys:
        raise AppError(404, "not_found", "API Key 功能未启用")
    rows = (
        await db.execute(
            select(ApiKey).where(ApiKey.workspace_id == ctx.workspace_id).order_by(ApiKey.created_at.desc()).limit(100)
        )
    ).scalars().all()
    return {"items": [_api_key_dict(k) for k in rows]}


@router.post("/api-keys")
async def create_api_key(payload: ApiKeyCreateIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.apiKeys:
        raise AppError(404, "not_found", "API Key 功能未启用")
    name = payload.name.strip()[:80]
    if not name:
        raise AppError(422, "validation_failed", "名称不能为空", [{"path": "name", "message": "请输入 API Key 名称"}])
    raw = "qk_" + secrets.token_urlsafe(32)
    key = ApiKey(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        name=name,
        prefix=raw[:12],
        key_hash=sha256_hex(raw),
        scopes=["read", "send"],
        created_by=ctx.user.id,
    )
    db.add(key)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="api_key.created",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="api_key",
        resource_id=key.id,
        request=request,
        meta={"name": name, "prefix": key.prefix},
    )
    await db.commit()
    return {**_api_key_dict(key), "api_key": raw, "note": "请立即保存；密钥仅展示一次。"}


@router.delete("/api-keys/{key_id}")
async def revoke_api_key(key_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.apiKeys:
        raise AppError(404, "not_found", "API Key 功能未启用")
    key = await db.get(ApiKey, key_id)
    if not key or key.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "API Key 不存在")
    if key.revoked_at is None:
        key.revoked_at = utcnow()
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="api_key.revoked",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="api_key",
            resource_id=key.id,
            request=request,
            meta={"name": key.name, "prefix": key.prefix},
        )
        await db.commit()
    return {"ok": True}


@router.get("/webhooks")
async def list_webhooks(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    if not cfg.features.webhooks:
        raise AppError(404, "not_found", "Webhook 功能未启用")
    rows = (
        await db.execute(
            select(WebhookEndpoint)
            .where(WebhookEndpoint.workspace_id == ctx.workspace_id)
            .order_by(WebhookEndpoint.created_at.desc())
            .limit(100)
        )
    ).scalars().all()
    return {"items": [_webhook_dict(ep) for ep in rows], "available_events": WEBHOOK_EVENTS}


@router.post("/webhooks")
async def create_webhook(payload: WebhookCreateIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.webhooks:
        raise AppError(404, "not_found", "Webhook 功能未启用")
    name = payload.name.strip()[:80]
    if not name:
        raise AppError(422, "validation_failed", "名称不能为空", [{"path": "name", "message": "请输入端点名称"}])
    try:
        url = validate_webhook_url(payload.url)
    except ValueError as exc:
        raise AppError(422, "validation_failed", str(exc), [{"path": "url", "message": str(exc)}])
    events = sorted({str(e).strip() for e in payload.events if str(e).strip()})
    invalid = [e for e in events if e not in WEBHOOK_EVENTS]
    if not events or invalid:
        raise AppError(
            422,
            "validation_failed",
            "事件订阅无效",
            [{"path": "events", "message": "仅支持：" + "、".join(WEBHOOK_EVENTS)}],
        )
    max_event_id = (await db.execute(select(func.max(EnvelopeEvent.id)))).scalar() or 0
    secret = "whsec_" + secrets.token_urlsafe(24)
    ep = WebhookEndpoint(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        name=name,
        url=url,
        secret="",
        secret_enc=encrypt_secret(secret),
        events=events,
        active=True,
        last_event_id=int(max_event_id),
        created_by=ctx.user.id,
    )
    db.add(ep)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="webhook.created",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="webhook",
        resource_id=ep.id,
        request=request,
        meta={"name": name, "url": url, "events": events},
    )
    await db.commit()
    return {**_webhook_dict(ep), "secret": secret, "note": "签名密钥仅展示一次；请妥善保存。"}


@router.delete("/webhooks/{endpoint_id}")
async def revoke_webhook(endpoint_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.webhooks:
        raise AppError(404, "not_found", "Webhook 功能未启用")
    ep = await db.get(WebhookEndpoint, endpoint_id)
    if not ep or ep.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "Webhook 不存在")
    if ep.revoked_at is None:
        ep.revoked_at = utcnow()
        ep.active = False
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="webhook.revoked",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="webhook",
            resource_id=ep.id,
            request=request,
            meta={"name": ep.name},
        )
        await db.commit()
    return {"ok": True}


@router.post("/webhooks/{endpoint_id}/test")
async def test_webhook(endpoint_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.webhooks:
        raise AppError(404, "not_found", "Webhook 功能未启用")
    ep = await db.get(WebhookEndpoint, endpoint_id)
    if not ep or ep.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "Webhook 不存在")
    if not ep.active or ep.revoked_at is not None:
        raise AppError(409, "webhook_inactive", "Webhook 已撤销，无法发送测试")
    now = utcnow()
    event_id = -int(now.timestamp() * 1000)
    delivery = WebhookDelivery(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        endpoint_id=ep.id,
        envelope_id=None,
        event_id=event_id,
        event_type="webhook.test",
        payload={
            "id": f"evt_test_{abs(event_id)}",
            "workspace_id": ctx.workspace_id,
            "type": "webhook.test",
            "occurred_at": dt(now),
            "data": {"message": "Qiyin webhook signature test", "endpoint_id": ep.id},
        },
        status="queued",
        next_attempt_at=now,
    )
    db.add(delivery)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="webhook.test_queued",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="webhook",
        resource_id=ep.id,
        request=request,
        meta={"delivery_id": delivery.id},
    )
    await db.commit()
    return {"ok": True, "delivery_id": delivery.id, "event_type": "webhook.test"}


@router.get("/webhooks/{endpoint_id}/deliveries")
async def list_webhook_deliveries(
    endpoint_id: str,
    request: Request,
    limit: int = Query(default=30, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "developer.manage", cfg)
    if not cfg.features.webhooks:
        raise AppError(404, "not_found", "Webhook 功能未启用")
    ep = await db.get(WebhookEndpoint, endpoint_id)
    if not ep or ep.workspace_id != ctx.workspace_id:
        raise AppError(404, "not_found", "Webhook 不存在")
    rows = (
        await db.execute(
            select(WebhookDelivery)
            .where(WebhookDelivery.endpoint_id == ep.id)
            .order_by(WebhookDelivery.created_at.desc())
            .limit(limit)
        )
    ).scalars().all()
    return {"items": [_delivery_dict(d) for d in rows]}


@router.post("/dev/webhook-sink")
async def demo_webhook_sink(request: Request, db: AsyncSession = Depends(get_db)):
    """Local demo receiver: verifies HMAC signature and returns 200. Never available in production."""
    cfg = (await load_config(db)).config
    if not settings.demo_mode or settings.is_production or not cfg.features.webhooks:
        raise AppError(404, "not_found", "演示接收端未启用")
    raw = await request.body()
    endpoint_id = request.headers.get("x-qiyin-endpoint") or ""
    ts = request.headers.get("x-qiyin-timestamp") or ""
    provided = (request.headers.get("x-qiyin-signature") or "").removeprefix("sha256=")
    ep = await db.get(WebhookEndpoint, endpoint_id) if endpoint_id else None
    if not ep:
        raise AppError(404, "not_found", "Webhook 端点不存在")
    try:
        secret = endpoint_secret(ep)
    except Exception:
        raise AppError(401, "invalid_signature", "Webhook 签名校验失败")
    expected = sign_webhook(secret, ts, raw.decode("utf-8"))
    if not ts or not provided or not constant_eq(expected, provided):
        raise AppError(401, "invalid_signature", "Webhook 签名校验失败")
    return {"ok": True, "event": request.headers.get("x-qiyin-event"), "delivery": request.headers.get("x-qiyin-delivery")}


async def _authenticate_api_key(request: Request, db: AsyncSession, scope: str) -> ApiKey:
    cfg = (await load_config(db)).config
    if not cfg.features.apiKeys:
        raise AppError(404, "not_found", "API Key 功能未启用")
    raw = (request.headers.get("x-api-key") or "").strip()
    if not raw:
        auth = request.headers.get("authorization") or ""
        if auth.lower().startswith("bearer "):
            raw = auth[7:].strip()
    if not raw:
        raise AppError(401, "api_key_required", "请提供 X-API-Key 或 Bearer API Key")
    key = (
        await db.execute(select(ApiKey).where(ApiKey.key_hash == sha256_hex(raw), ApiKey.revoked_at.is_(None)))
    ).scalar_one_or_none()
    if not key:
        raise AppError(401, "invalid_api_key", "API Key 无效或已撤销")
    if scope not in (key.scopes or []):
        raise AppError(403, "insufficient_scope", "API Key 缺少所需权限")
    now = utcnow()
    limit = cfg.params.publicApiRateLimitPerMinute
    window = int(now.timestamp() // 60)
    async with _RATE_LOCK:
        if len(_RATE_BUCKETS) > 4096:
            for wk in [k for k in _RATE_BUCKETS if k[1] < window - 2]:
                _RATE_BUCKETS.pop(wk, None)
        bucket_key = (key.id, window)
        used = _RATE_BUCKETS.get(bucket_key, 0) + 1
        if used > limit:
            _RATE_BUCKETS[bucket_key] = used
        else:
            _RATE_BUCKETS[bucket_key] = used
    if used > limit:
        add_audit(
            db,
            workspace_id=key.workspace_id,
            action="api_key.rate_limited",
            actor_type="api_key",
            actor_id=key.id,
            resource_type="api_key",
            resource_id=key.id,
            result="blocked",
            meta={"limit": limit, "window": window},
        )
        await db.commit()
        retry_after = max(1, 60 - int(now.timestamp()) % 60)
        raise AppError(
            429,
            "rate_limited",
            f"公共 API 请求过于频繁，每分钟最多 {limit} 次",
            headers={"Retry-After": str(retry_after)},
        )
    key.last_used_at = now
    await db.commit()
    return key


async def require_read_key(request: Request, db: AsyncSession = Depends(get_db)) -> ApiKey:
    return await _authenticate_api_key(request, db, "read")


async def require_send_key(request: Request, db: AsyncSession = Depends(get_db)) -> ApiKey:
    return await _authenticate_api_key(request, db, "send")


async def _api_key_visibility(db: AsyncSession, key: ApiKey, cfg):
    """API keys act for their creator; non-owner/auditor creators only see visible envelopes."""
    if not cfg.features.envelopeAccessControl:
        return None
    if not key.created_by:
        return visibility_clause("__none__", "sender", cfg)
    membership = (
        await db.execute(
            select(Membership).where(Membership.workspace_id == key.workspace_id, Membership.user_id == key.created_by)
        )
    ).scalar_one_or_none()
    role = membership.role if membership else "sender"
    return visibility_clause(key.created_by, role, cfg)


async def _public_workspace(db: AsyncSession, key: ApiKey) -> Workspace:
    ws = await db.get(Workspace, key.workspace_id)
    if not ws:
        raise AppError(404, "not_found", "工作区不存在")
    return ws


@public_router.get("/me")
async def public_me(key: ApiKey = Depends(require_read_key), db: AsyncSession = Depends(get_db)):
    ws = await _public_workspace(db, key)
    return {
        "workspace": {"id": ws.id, "name": ws.name},
        "api_key": {"id": key.id, "name": key.name, "prefix": key.prefix, "scopes": key.scopes or []},
    }


@public_router.get("/envelopes")
async def public_list_envelopes(
    key: ApiKey = Depends(require_read_key),
    status: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    cfg = (await load_config(db)).config
    stmt = select(Envelope).where(Envelope.workspace_id == key.workspace_id, Envelope.deleted_at.is_(None))
    vis = await _api_key_visibility(db, key, cfg)
    if vis is not None:
        stmt = stmt.where(vis)
    if status and status not in {"all", ""}:
        if status == "active":
            stmt = stmt.where(Envelope.status.in_(["sent", "delivered", "correcting"]))
        else:
            stmt = stmt.where(Envelope.status == status)
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (
        await db.execute(stmt.order_by(Envelope.updated_at.desc()).offset((page - 1) * page_size).limit(page_size))
    ).scalars().all()
    items = [await envelope_brief(db, env) for env in rows]
    return {"items": items, "total": total, "page": page, "page_size": page_size, "pages": max(1, (total + page_size - 1) // page_size)}


async def _public_env(db: AsyncSession, key: ApiKey, env_id: str) -> Envelope:
    cfg = (await load_config(db)).config
    stmt = select(Envelope).where(
        Envelope.id == env_id,
        Envelope.workspace_id == key.workspace_id,
        Envelope.deleted_at.is_(None),
    )
    vis = await _api_key_visibility(db, key, cfg)
    if vis is not None:
        stmt = stmt.where(vis)
    env = (await db.execute(stmt)).scalar_one_or_none()
    if not env:
        raise AppError(404, "not_found", "信封不存在")
    return env


@public_router.get("/envelopes/{env_id}")
async def public_get_envelope(env_id: str, request: Request, key: ApiKey = Depends(require_read_key), db: AsyncSession = Depends(get_db)):
    env = await _public_env(db, key, env_id)
    data = await envelope_detail(db, env, include_events=True, include_code=False)
    add_audit(
        db,
        workspace_id=key.workspace_id,
        action="envelope.viewed",
        actor_type="api_key",
        actor_id=key.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "actor_name": f"API Key：{key.name}",
            "actor_email": f"{key.prefix}…",
        },
    )
    await db.commit()
    return data


@public_router.get("/envelopes/{env_id}/artifacts/{kind}")
async def public_download_artifact(
    env_id: str, kind: str, key: ApiKey = Depends(require_read_key), db: AsyncSession = Depends(get_db)
):
    if kind not in {"combined_pdf", "certificate_pdf"}:
        raise AppError(404, "not_found", "产物不存在")
    env = await _public_env(db, key, env_id)
    art = (
        await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id, EnvelopeArtifact.kind == kind))
    ).scalar_one_or_none()
    if not art:
        if env.status == "completed":
            raise AppError(409, "artifact_not_ready", "副本正在生成，请稍候重试")
        raise AppError(404, "not_found", "信封尚未完成，暂无副本")
    data = await get_blob_bytes(db, art.blob_sha256)
    add_audit(
        db,
        workspace_id=key.workspace_id,
        action="artifact.downloaded",
        actor_type="api_key",
        actor_id=key.id,
        resource_type=f"artifact:{kind}",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "kind": kind,
            "filename": art.filename,
            "sha256": art.blob_sha256,
            "size_bytes": art.size_bytes,
            "download": True,
            "actor_name": f"API Key：{key.name}",
            "actor_email": f"{key.prefix}…",
        },
    )
    await db.commit()
    return Response(
        content=data,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(art.filename)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@public_router.post("/envelopes/from-template/{template_id}")
async def public_create_from_template(
    template_id: str,
    payload: PublicTemplateUseIn,
    key: ApiKey = Depends(require_send_key),
    db: AsyncSession = Depends(get_db),
):
    cfg = (await load_config(db)).config
    if not cfg.features.templates:
        raise AppError(404, "not_found", "模板功能未启用")
    tpl = await db.get(EnvelopeTemplate, template_id)
    if not tpl or tpl.workspace_id != key.workspace_id or tpl.deleted_at is not None:
        raise AppError(404, "not_found", "模板不存在")
    recipients = [r.model_dump(exclude_none=True) for r in payload.recipients]
    env, docs, recs, fields = await instantiate_template(
        db,
        cfg,
        workspace_id=key.workspace_id,
        sender_id=key.created_by or "",
        snapshot=dict(tpl.snapshot or {}),
        recipients_in=recipients,
        title=payload.title,
    )
    detail: dict[str, Any]
    if payload.send:
        errors, _warnings = _validate_for_send(cfg, env, docs, recs, fields)
        if errors:
            await db.rollback()
            raise AppError(422, "validation_failed", "发送前检查未通过", errors)
        detail, _codes = await dispatch_envelope(
            db,
            cfg,
            env,
            docs,
            recs,
            fields,
            actor_id=key.id,
            actor_type="api_key",
            access_codes={},
        )
    else:
        add_audit(
            db,
            workspace_id=key.workspace_id,
            action="envelope.created",
            actor_type="api_key",
            actor_id=key.id,
            resource_type="envelope",
            resource_id=env.id,
            meta={"template_id": tpl.id},
        )
        await db.commit()
        detail = await envelope_detail(db, env, include_events=False, include_code=False)
    return {"sent": bool(payload.send), "template_id": tpl.id, "envelope": detail}


@public_router.post("/envelopes/{env_id}/recipients/{recipient_id}/embedded-signing")
async def create_embedded_signing(
    env_id: str,
    recipient_id: str,
    key: ApiKey = Depends(require_send_key),
    payload: EmbeddedSigningIn | None = None,
    db: AsyncSession = Depends(get_db),
):
    cfg = (await load_config(db)).config
    if not cfg.features.embeddedSigning:
        raise AppError(404, "not_found", "嵌入式签署功能未启用")
    env = await _public_env(db, key, env_id)
    if env.status not in {"sent", "delivered"}:
        raise AppError(409, "envelope_invalid_state", "仅已发送且进行中的信封可创建嵌入签署会话")
    rs = list(
        (
            await db.execute(
                select(EnvelopeRecipient)
                .where(EnvelopeRecipient.envelope_id == env.id)
                .order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at)
            )
        ).scalars().all()
    )
    rec = next((r for r in rs if r.id == recipient_id), None)
    if not rec:
        raise AppError(404, "not_found", "收件人不存在")
    if rec.role not in ACTION_ROLES:
        raise AppError(409, "recipient_not_signer", "仅签署人或审批人可创建嵌入签署会话")
    if rec.status not in {"sent", "viewed"} or rec.routing_order != next_action_order(rs):
        raise AppError(409, "recipient_not_active", "当前参与方尚未轮到或已完成")
    minutes = payload.expires_minutes if payload and payload.expires_minutes else cfg.params.embeddedSessionMinutes
    now = utcnow()
    expires = now + timedelta(minutes=minutes)
    raw = secrets.token_urlsafe(32)
    row = EmbeddedSession(
        id=new_id(),
        workspace_id=key.workspace_id,
        envelope_id=env.id,
        recipient_id=rec.id,
        api_key_id=key.id,
        token_hash=sha256_hex(raw),
        expires_at=expires,
    )
    db.add(row)
    add_audit(
        db,
        workspace_id=key.workspace_id,
        action="embedded.session_created",
        actor_type="api_key",
        actor_id=key.id,
        resource_type="envelope",
        resource_id=env.id,
        meta={"recipient_id": rec.id, "expires_at": dt(expires), "presentation": "top_level"},
    )
    await db.commit()
    return {
        "url": f"{settings.app_base_url}/api/v1/signing/embed/{raw}",
        "expires_at": dt(expires),
        "expires_in_seconds": minutes * 60,
        "envelope_id": env.id,
        "recipient_id": rec.id,
        "one_time": True,
        "presentation": "top_level",
    }
