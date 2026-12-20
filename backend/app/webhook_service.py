from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import logging
import socket
from datetime import timedelta
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .evidence import canonical_json
from .models import Envelope, EnvelopeEvent, WebhookDelivery, WebhookEndpoint, utcnow
from .settings import settings
from .store_crypto import endpoint_secret

logger = logging.getLogger("qiyin.webhooks")

WEBHOOK_EVENTS = [
    "envelope.sent",
    "envelope.completed",
    "envelope.declined",
    "envelope.voided",
    "envelope.expired",
    "envelope.corrected",
    "recipient.completed",
]
MAX_ATTEMPTS = 5


def validate_webhook_url(url: str) -> str:
    value = (url or "").strip()
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("Webhook URL 需为 http/https 且包含主机名")
    if parsed.username or parsed.password:
        raise ValueError("Webhook URL 不允许包含用户名或密码")
    if len(value) > 500:
        raise ValueError("Webhook URL 过长")
    host = parsed.hostname.lower()
    if settings.is_production:
        if parsed.scheme != "https":
            raise ValueError("生产环境 Webhook URL 必须使用 HTTPS")
        if host in {"localhost", "0.0.0.0", "::1"} or host.endswith(".local"):
            raise ValueError("生产环境不允许回环或本地 Webhook 地址")
        try:
            infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
        except OSError:
            raise ValueError("Webhook 主机名无法解析")
        for info in infos:
            addr = ipaddress.ip_address(info[4][0])
            if addr.is_private or addr.is_loopback or addr.is_link_local or addr.is_reserved or addr.is_multicast:
                raise ValueError("生产环境不允许内网或保留网段 Webhook 地址")
    return value


def sign_webhook(secret: str, timestamp: str, body: str) -> str:
    return hmac.new(secret.encode("utf-8"), f"{timestamp}.{body}".encode("utf-8"), hashlib.sha256).hexdigest()


def _post_webhook(url: str, body: str, headers: dict[str, str]) -> tuple[int | None, str | None]:
    try:
        resp = httpx.post(
            url,
            content=body.encode("utf-8"),
            headers=headers,
            timeout=8.0,
            follow_redirects=False,
        )
        if 200 <= resp.status_code < 300:
            return resp.status_code, None
        return resp.status_code, (resp.text or f"HTTP {resp.status_code}")[:300]
    except Exception as exc:  # noqa: BLE001
        return None, f"{type(exc).__name__}: {exc}"[:500]


async def enqueue_webhooks(db: AsyncSession) -> None:
    endpoints = (
        await db.execute(
            select(WebhookEndpoint)
            .where(WebhookEndpoint.active.is_(True), WebhookEndpoint.revoked_at.is_(None))
            .order_by(WebhookEndpoint.created_at)
            .limit(50)
        )
    ).scalars().all()
    for ep in endpoints:
        subscribed = set(ep.events or [])
        if not subscribed:
            ep.last_event_id = ep.last_event_id or 0
            continue
        events = (
            await db.execute(
                select(EnvelopeEvent)
                .join(Envelope, Envelope.id == EnvelopeEvent.envelope_id)
                .where(Envelope.workspace_id == ep.workspace_id, EnvelopeEvent.id > (ep.last_event_id or 0))
                .order_by(EnvelopeEvent.id)
                .limit(100)
            )
        ).scalars().all()
        if not events:
            continue
        for ev in events:
            if ev.type not in subscribed:
                continue
            payload = {
                "id": f"evt_{ev.id}",
                "workspace_id": ep.workspace_id,
                "envelope_id": ev.envelope_id,
                "type": ev.type,
                "seq": ev.seq,
                "occurred_at": ev.occurred_at,
                "actor_type": ev.actor_type,
                "actor_id": ev.actor_id,
                "data": ev.payload or {},
            }
            db.add(
                WebhookDelivery(
                    workspace_id=ep.workspace_id,
                    endpoint_id=ep.id,
                    envelope_id=ev.envelope_id,
                    event_id=ev.id,
                    event_type=ev.type,
                    payload=payload,
                    status="queued",
                    next_attempt_at=utcnow(),
                )
            )
        ep.last_event_id = max(ev.id for ev in events)
    await db.commit()


async def deliver_webhooks(db: AsyncSession) -> None:
    now = utcnow()
    rows = (
        await db.execute(
            select(WebhookDelivery)
            .where(WebhookDelivery.status == "queued", WebhookDelivery.next_attempt_at <= now)
            .order_by(WebhookDelivery.created_at)
            .limit(10)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    if not rows:
        return
    for delivery in rows:
        endpoint = await db.get(WebhookEndpoint, delivery.endpoint_id)
        if not endpoint or not endpoint.active or endpoint.revoked_at is not None:
            delivery.status = "failed"
            delivery.last_error = "endpoint inactive or revoked"
            continue
        body = canonical_json(delivery.payload).decode("utf-8")
        ts = str(int(utcnow().timestamp()))
        try:
            secret = endpoint_secret(endpoint)
        except Exception as exc:  # noqa: BLE001
            delivery.status = "failed"
            delivery.last_error = f"secret_unavailable: {type(exc).__name__}"
            await db.commit()
            continue
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "Qiyin-Webhook/1.0",
            "X-Qiyin-Endpoint": endpoint.id,
            "X-Qiyin-Event": delivery.event_type,
            "X-Qiyin-Delivery": delivery.id,
            "X-Qiyin-Timestamp": ts,
            "X-Qiyin-Signature": "sha256=" + sign_webhook(secret, ts, body),
        }
        status_code, error = await asyncio.to_thread(_post_webhook, endpoint.url, body, headers)
        delivery.attempts += 1
        delivery.last_status_code = status_code
        delivery.last_error = error
        now2 = utcnow()
        if status_code is not None and 200 <= status_code < 300:
            delivery.status = "delivered"
            delivery.delivered_at = now2
            delivery.last_error = None
        elif status_code is not None and 400 <= status_code < 500 and status_code not in {408, 429}:
            delivery.status = "failed"
        elif delivery.attempts >= MAX_ATTEMPTS:
            delivery.status = "failed"
        else:
            delivery.next_attempt_at = now2 + timedelta(seconds=min(3600, 15 * (2 ** (delivery.attempts - 1))))
    await db.commit()
    if rows:
        logger.info("webhook deliveries processed=%s", len(rows))
