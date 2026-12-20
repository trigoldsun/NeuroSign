from __future__ import annotations

import hashlib
import secrets
from datetime import datetime, timedelta, timezone

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .config_service import AppConfig
from .evidence import append_event, canonical_json, now_iso
from .mail import queue_email
from .models import (
    Envelope,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeRecipient,
    Job,
    SigningSession,
    SigningToken,
    User,
    new_id,
    utcnow,
)
from .routing import ACTION_ROLES, NON_ACTION_ROLES, compute_routing_mode, next_action_order
from .security import add_audit, make_signing_token, sha256_hex, token_entry_url, verify_password
from .serializers import envelope_detail

CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def generate_verification_code() -> str:
    return "".join(secrets.choice(CODE_ALPHABET) for _ in range(10))


def _fmt_dt(dt: datetime | None) -> str:
    if not dt:
        return "—"
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


async def ensure_active_token(db: AsyncSession, env: Envelope, recipient: EnvelopeRecipient) -> SigningToken:
    now = utcnow()
    existing = (
        await db.execute(
            select(SigningToken)
            .where(
                SigningToken.recipient_id == recipient.id,
                SigningToken.revoked_at.is_(None),
                SigningToken.expires_at > now,
            )
            .order_by(SigningToken.created_at.desc())
        )
    ).scalars().first()
    if existing:
        return existing
    token_id = new_id()
    raw = make_signing_token(token_id)
    expires = env.expires_at or (now + timedelta(days=env.expire_days or 30))
    token = SigningToken(
        id=token_id,
        envelope_id=env.id,
        recipient_id=recipient.id,
        token_hash=sha256_hex(raw),
        expires_at=expires,
    )
    db.add(token)
    await db.flush()
    return token


async def revoke_recipient_tokens(db: AsyncSession, recipient_id: str) -> None:
    now = utcnow()
    await db.execute(
        update(SigningToken)
        .where(SigningToken.recipient_id == recipient_id, SigningToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    await db.execute(
        update(SigningSession)
        .where(SigningSession.recipient_id == recipient_id, SigningSession.revoked_at.is_(None))
        .values(revoked_at=now)
    )


async def queue_recipient_email(
    db: AsyncSession,
    cfg: AppConfig,
    env: Envelope,
    recipient: EnvelopeRecipient,
    template: str,
    *,
    sender_name: str | None = None,
    extra: dict | None = None,
) -> None:
    if sender_name is None:
        sender = await db.get(User, env.sender_id)
        sender_name = sender.name if sender else "发件人"
    token = await ensure_active_token(db, env, recipient)
    link = token_entry_url(token.id)
    variables = {
        "senderName": sender_name,
        "title": env.title,
        "expiresAt": _fmt_dt(env.expires_at),
        "completedAt": _fmt_dt(env.completed_at),
        "time": _fmt_dt(env.completed_at or env.voided_at or utcnow()),
    }
    if extra:
        variables.update(extra)
    await queue_email(
        db,
        cfg,
        workspace_id=env.workspace_id,
        envelope_id=env.id,
        recipient_id=recipient.id,
        to_email=recipient.email,
        to_name=recipient.name,
        template=template,
        link=link,
        variables=variables,
    )
    recipient.last_notified_at = utcnow()


async def _send_cc_before(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient], order: int, sender_name: str
) -> None:
    cc_list = sorted(
        [r for r in recipients if r.role in NON_ACTION_ROLES and r.status == "pending" and r.routing_order < order],
        key=lambda r: (r.routing_order, r.created_at),
    )
    for c in cc_list:
        c.status = "sent"
        await append_event(
            db,
            env,
            "recipient.copy_sent",
            payload={"recipient_id": c.id, "routing_order": c.routing_order, "stage": "current"},
        )
        await queue_recipient_email(db, cfg, env, c, "copy", sender_name=sender_name)


async def _activate_group(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient], order: int, sender_name: str
) -> None:
    for c in sorted(
        [r for r in recipients if r.role in NON_ACTION_ROLES and r.status == "pending" and r.routing_order == order],
        key=lambda r: r.created_at,
    ):
        c.status = "sent"
        await append_event(
            db,
            env,
            "recipient.copy_sent",
            payload={"recipient_id": c.id, "routing_order": order, "stage": "current"},
        )
        await queue_recipient_email(db, cfg, env, c, "copy", sender_name=sender_name)
    for r in sorted(
        [
            x
            for x in recipients
            if x.role in ACTION_ROLES and x.status == "pending" and x.routing_order == order
        ],
        key=lambda x: x.created_at,
    ):
        r.status = "sent"
        await append_event(
            db,
            env,
            "recipient.invited",
            actor_type="sender",
            actor_id=env.sender_id,
            payload={"recipient_id": r.id, "role": r.role, "routing_order": r.routing_order, "auth_method": r.auth_method},
        )
        await queue_recipient_email(db, cfg, env, r, "invitation", sender_name=sender_name)


async def start_routing(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient], sender_name: str
) -> None:
    order = next_action_order(recipients)
    if order is None:
        return
    await _send_cc_before(db, cfg, env, recipients, order, sender_name)
    await _activate_group(db, cfg, env, recipients, order, sender_name)
    await refresh_delivered(db, env, recipients)


async def refresh_delivered(
    db: AsyncSession, env: Envelope, recipients: list[EnvelopeRecipient], now: datetime | None = None
) -> None:
    now = now or utcnow()
    if env.status not in ("sent", "delivered"):
        return
    actions = [r for r in recipients if r.role in ACTION_ROLES and r.status != "cancelled"]
    all_viewed = bool(actions) and all(r.status in ("viewed", "completed") for r in actions)
    if all_viewed:
        first_delivery = env.delivered_at is None
        if first_delivery:
            env.delivered_at = now
            await append_event(db, env, "envelope.delivered", payload={"delivered_at": now_iso(now)})
        env.status = "delivered"
    elif env.status == "delivered":
        env.status = "sent"


async def complete_envelope(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient], now: datetime
) -> None:
    for c in recipients:
        if c.role in NON_ACTION_ROLES and c.status not in ("completed", "cancelled"):
            c.status = "completed"
            c.completed_at = now
    env.status = "completed"
    env.completed_at = now
    env.resume_status = None
    env.correction_started_at = None
    env.next_reminder_at = None
    code = generate_verification_code()
    env.verification_code = code
    env.verification_code_hash = sha256_hex(code)
    env.version += 1
    await append_event(
        db,
        env,
        "envelope.completed",
        payload={
            "completed_at": now_iso(now),
            "completed_recipient_count": sum(1 for r in recipients if r.status == "completed"),
        },
    )
    await append_event(
        db,
        env,
        "evidence.finalized",
        payload={"event_count_before": env.last_event_seq, "finalized_at": now_iso(now)},
    )
    env.evidence_finalized_at = now
    db.add(Job(kind="generate_artifacts", payload={"envelope_id": env.id}, status="queued"))


async def advance_after_completion(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient], sender_name: str
) -> str:
    now = utcnow()
    order = next_action_order(recipients)
    if order is None:
        await complete_envelope(db, cfg, env, recipients, now)
        return "completed"
    await _send_cc_before(db, cfg, env, recipients, order, sender_name)
    await _activate_group(db, cfg, env, recipients, order, sender_name)
    await refresh_delivered(db, env, recipients, now)
    return env.status


async def enqueue_completion_notifications(
    db: AsyncSession, cfg: AppConfig, env: Envelope, recipients: list[EnvelopeRecipient]
) -> None:
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    for r in recipients:
        if r.status != "completed":
            continue
        token = await ensure_active_token(db, env, r)
        link = token_entry_url(token.id)
        await queue_email(
            db,
            cfg,
            workspace_id=env.workspace_id,
            envelope_id=env.id,
            recipient_id=r.id,
            to_email=r.email,
            to_name=r.name,
            template="completed",
            link=link,
            variables={
                "senderName": sender_name,
                "title": env.title,
                "expiresAt": _fmt_dt(env.expires_at),
                "completedAt": _fmt_dt(env.completed_at),
                "time": _fmt_dt(env.completed_at),
            },
        )
    if sender:
        from .settings import settings

        link = f"{settings.app_base_url}/app/envelopes/{env.id}"
        await queue_email(
            db,
            cfg,
            workspace_id=env.workspace_id,
            envelope_id=env.id,
            recipient_id=None,
            to_email=sender.email,
            to_name=sender.name,
            template="completed",
            link=link,
            variables={
                "senderName": sender.name,
                "title": env.title,
                "expiresAt": _fmt_dt(env.expires_at),
                "completedAt": _fmt_dt(env.completed_at),
                "time": _fmt_dt(env.completed_at),
            },
        )



async def dispatch_envelope(
    db: AsyncSession,
    cfg: AppConfig,
    env: Envelope,
    docs: list[EnvelopeDocument],
    recipients: list[EnvelopeRecipient],
    fields: list[EnvelopeField],
    *,
    actor_id: str,
    actor_type: str = "sender",
    request=None,
    access_codes: dict[str, str] | None = None,
) -> tuple[dict, list[dict]]:
    """Freeze and send an already validated draft envelope. Commits the transaction."""
    access_codes = access_codes or {}
    now = utcnow()
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    env.sent_at = now
    env.expires_at = now + timedelta(days=env.expire_days)
    env.status = "sent"
    env.routing_mode = compute_routing_mode(recipients)
    env.reminder_count = 0
    if not cfg.features.autoReminders:
        env.reminder_enabled = False
    if env.reminder_enabled:
        env.next_reminder_at = env.sent_at + timedelta(days=env.first_reminder_days)
    else:
        env.next_reminder_at = None
    snapshot_payload = {
        "documents": [{"id": d.id, "sha256": d.blob_sha256, "order": d.order_index, "pages": d.page_count} for d in docs],
        "recipients": [
            {"id": r.id, "role": r.role, "email": r.email, "routing_order": r.routing_order, "auth_method": r.auth_method}
            for r in recipients
        ],
        "fields": [
            {
                "id": f.id, "document_id": f.document_id, "recipient_id": f.recipient_id, "type": f.type,
                "page": f.page_number, "x": f.x, "y": f.y, "width": f.width, "height": f.height,
                "required": f.required, "readonly": f.readonly, "default_value": f.default_value,
                "validation": f.validation, "options": f.options, "label": f.label,
            }
            for f in fields
        ],
        "disclosure_version_id": env.disclosure_version_id,
        "disclosure_sha256": env.disclosure_sha256,
        "email_subject": env.email_subject,
        "email_message": env.email_message,
    }
    env.snapshot_hash = hashlib.sha256(canonical_json(snapshot_payload)).hexdigest()
    env.version += 1
    await append_event(
        db,
        env,
        "envelope.sent",
        actor_type=actor_type,
        actor_id=actor_id,
        payload={
            "sent_at": now_iso(now),
            "expires_at": _fmt_dt(env.expires_at),
            "routing_mode": env.routing_mode,
            "snapshot_hash": env.snapshot_hash,
            "disclosure": {"version_id": env.disclosure_version_id, "sha256": env.disclosure_sha256},
            "document_count": len(docs),
            "recipient_count": len(recipients),
        },
    )
    await start_routing(db, cfg, env, recipients, sender_name)
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="envelope.sent",
        actor_type=actor_type,
        actor_id=actor_id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
    )
    await db.commit()
    detail = await envelope_detail(db, env)
    codes: list[dict] = []
    for r in recipients:
        if r.auth_method == "access_code":
            plain = access_codes.get(r.id)
            if plain and r.access_code_hash and verify_password(r.access_code_hash, plain):
                codes.append({"recipient_id": r.id, "name": r.name, "email": r.email, "code": plain})
    return detail, codes
