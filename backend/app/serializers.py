from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import (
    Envelope,
    EnvelopeArtifact,
    EnvelopeAttachment,
    EnvelopeDocument,
    EnvelopeEvent,
    EnvelopeField,
    EnvelopeReadingAttachment,
    EnvelopeRecipient,
    Notification,
    User,
)
from .routing import next_action_order
from .routers.misc_helpers import fmt_iso


def dt(value: datetime | None) -> str | None:
    return fmt_iso(value)


def doc_dict(d: EnvelopeDocument) -> dict:
    return {
        "id": d.id,
        "display_name": d.display_name,
        "order_index": d.order_index,
        "page_count": d.page_count,
        "page_sizes": d.page_sizes or [],
        "size_bytes": d.size_bytes,
        "sha256": d.blob_sha256 if d.conversion_status == "ready" else None,
        "conversion_status": d.conversion_status or "ready",
        "conversion_error": d.conversion_error,
        "source_filename": d.source_filename,
        "source_mime": d.source_mime,
        "source_sha256": d.source_blob_sha256,
        "created_at": dt(d.created_at),
    }


def recipient_dict(r: EnvelopeRecipient) -> dict:
    return {
        "id": r.id,
        "role": r.role,
        "name": r.name,
        "email": r.email,
        "routing_order": r.routing_order,
        "status": r.status,
        "auth_method": r.auth_method,
        "has_access_code": bool(r.access_code_hash),
        "auth_locked_until": dt(r.auth_locked_until),
        "last_notified_at": dt(r.last_notified_at),
        "viewed_at": dt(r.viewed_at),
        "completed_at": dt(r.completed_at),
        "declined_at": dt(r.declined_at),
        "decline_reason": r.decline_reason,
        "approval_decision": r.approval_decision,
        "approval_comment": r.approval_comment,
        "created_at": dt(r.created_at),
    }


def field_dict(f: EnvelopeField) -> dict:
    return {
        "id": f.id,
        "document_id": f.document_id,
        "recipient_id": f.recipient_id,
        "type": f.type,
        "page_number": f.page_number,
        "x": f.x,
        "y": f.y,
        "width": f.width,
        "height": f.height,
        "required": f.required,
        "readonly": f.readonly,
        "label": f.label,
        "placeholder": f.placeholder,
        "default_value": f.default_value,
        "validation": f.validation or {},
        "options": f.options or [],
        "group_key": f.group_key,
        "tab_order": f.tab_order,
        "date_format": getattr(f, "date_format", None) or "YYYY-MM-DD HH:mm:ss UTC",
        "signature_style": getattr(f, "signature_style", None) or "standard",
    }


def event_dict(ev: EnvelopeEvent) -> dict:
    return {
        "id": ev.id,
        "seq": ev.seq,
        "type": ev.type,
        "actor_type": ev.actor_type,
        "actor_id": ev.actor_id,
        "payload": ev.payload or {},
        "occurred_at": ev.occurred_at,
        "prev_hash": ev.prev_hash,
        "hash": ev.hash,
    }


def artifact_dict(a: EnvelopeArtifact) -> dict:
    return {
        "kind": a.kind,
        "filename": a.filename,
        "size_bytes": a.size_bytes,
        "sha256": a.blob_sha256,
        "created_at": dt(a.created_at),
        "download_url": f"/api/v1/envelopes/{{envelope_id}}/artifacts/{a.kind}",
    }


def attachment_dict(a: EnvelopeAttachment, env_id: str | None = None) -> dict:
    return {
        "id": a.id,
        "envelope_id": a.envelope_id,
        "field_id": a.field_id,
        "recipient_id": a.recipient_id,
        "original_name": a.original_name,
        "mime": a.mime,
        "size_bytes": a.size_bytes,
        "sha256": a.blob_sha256,
        "scan_status": a.scan_status,
        "scan_detail": a.scan_detail,
        "scanned_at": dt(a.scanned_at),
        "uploaded_at": dt(a.updated_at or a.created_at),
        "download_url": f"/api/v1/envelopes/{env_id or a.envelope_id}/attachments/{a.id}",
    }


def reading_attachment_dict(a: EnvelopeReadingAttachment, env_id: str | None = None) -> dict:
    eid = env_id or a.envelope_id
    return {
        "id": a.id,
        "envelope_id": a.envelope_id,
        "original_name": a.original_name,
        "filename": a.original_name,
        "mime": a.mime,
        "size_bytes": a.size_bytes,
        "sha256": a.blob_sha256,
        "scan_status": a.scan_status,
        "scan_detail": a.scan_detail,
        "uploaded_at": dt(a.created_at),
        "view_url": f"/api/v1/envelopes/{eid}/reading-attachments/{a.id}/file",
        "download_url": f"/api/v1/envelopes/{eid}/reading-attachments/{a.id}/file?download=1",
    }


def notification_dict(n: Notification) -> dict:
    return {
        "id": n.id,
        "to_email": n.to_email,
        "to_name": n.to_name,
        "template": n.template,
        "subject": n.subject,
        "body_text": n.body_text,
        "link": n.link,
        "status": n.status,
        "error": n.error,
        "envelope_id": n.envelope_id,
        "created_at": dt(n.created_at),
        "sent_at": dt(n.sent_at),
    }


async def envelope_brief(db: AsyncSession, env: Envelope, sender: User | None = None) -> dict:
    if sender is None:
        sender = await db.get(User, env.sender_id) if env.sender_id else None
    recipients = (
        await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id).order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at))
    ).scalars().all()
    docs = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id).order_by(EnvelopeDocument.order_index))
    ).scalars().all()
    current_order = next_action_order(recipients)
    display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
    return {
        "id": env.id,
        "title": env.title,
        "status": env.status,
        "display_status": display_status,
        "routing_mode": env.routing_mode,
        "current_order": current_order,
        "sender": {"id": sender.id, "name": sender.name, "email": sender.email} if sender else None,
        "recipient_count": len(recipients),
        "document_count": len(docs),
        "completed_count": sum(1 for r in recipients if r.status == "completed"),
        "recipients_preview": [
            {"id": r.id, "name": r.name, "email": r.email, "role": r.role, "status": r.status, "routing_order": r.routing_order}
            for r in recipients
        ],
        "created_at": dt(env.created_at),
        "updated_at": dt(env.updated_at),
        "sent_at": dt(env.sent_at),
        "completed_at": dt(env.completed_at),
        "expires_at": dt(env.expires_at),
        "legal_hold": bool(env.legal_hold),
        "version": env.version,
    }


async def envelope_detail(db: AsyncSession, env: Envelope, *, include_events: bool = True, include_code: bool = True) -> dict:
    sender = await db.get(User, env.sender_id)
    recipients = (
        await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id).order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at))
    ).scalars().all()
    docs = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id).order_by(EnvelopeDocument.order_index))
    ).scalars().all()
    fields = (
        await db.execute(select(EnvelopeField).where(EnvelopeField.envelope_id == env.id).order_by(EnvelopeField.tab_order, EnvelopeField.created_at))
    ).scalars().all()
    artifacts = (
        await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))
    ).scalars().all()
    attachments = (
        await db.execute(
            select(EnvelopeAttachment).where(EnvelopeAttachment.envelope_id == env.id).order_by(EnvelopeAttachment.created_at)
        )
    ).scalars().all()
    reading_attachments = (
        await db.execute(
            select(EnvelopeReadingAttachment)
            .where(EnvelopeReadingAttachment.envelope_id == env.id)
            .order_by(EnvelopeReadingAttachment.created_at)
        )
    ).scalars().all()
    current_order = next_action_order(recipients)
    display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
    handover = None
    if getattr(env, "handover_user_id", None):
        hu = await db.get(User, env.handover_user_id)
        handover = {
            "user_id": env.handover_user_id,
            "name": hu.name if hu else "",
            "email": hu.email if hu else "",
            "set_by": env.handover_set_by,
            "set_at": dt(env.handover_set_at),
        }
    data: dict[str, Any] = {
        "id": env.id,
        "title": env.title,
        "email_subject": env.email_subject,
        "email_message": env.email_message,
        "status": env.status,
        "display_status": display_status,
        "resume_status": env.resume_status,
        "routing_mode": env.routing_mode,
        "expire_days": env.expire_days,
        "reminder_enabled": env.reminder_enabled,
        "first_reminder_days": env.first_reminder_days,
        "reminder_interval_days": env.reminder_interval_days,
        "max_reminders": env.max_reminders,
        "reminder_count": env.reminder_count,
        "next_reminder_at": dt(env.next_reminder_at),
        "expires_at": dt(env.expires_at),
        "sent_at": dt(env.sent_at),
        "delivered_at": dt(env.delivered_at),
        "completed_at": dt(env.completed_at),
        "voided_at": dt(env.voided_at),
        "void_reason_code": env.void_reason_code,
        "void_reason": env.void_reason,
        "decline_reason": env.decline_reason,
        "declined_by_recipient_id": env.declined_by_recipient_id,
        "correction_started_at": dt(env.correction_started_at),
        "snapshot_hash": env.snapshot_hash,
        "evidence_head_hash": env.evidence_head_hash,
        "evidence_finalized_at": dt(env.evidence_finalized_at),
        "legal_hold": bool(env.legal_hold),
        "legal_hold_reason": env.legal_hold_reason,
        "legal_hold_set_at": dt(env.legal_hold_set_at),
        "legal_hold_set_by": env.legal_hold_set_by,
        "verification_code": env.verification_code if (include_code and env.evidence_finalized_at) else None,
        "sender": {"id": sender.id, "name": sender.name, "email": sender.email} if sender else None,
        "handover": handover,
        "current_order": current_order,
        "documents": [doc_dict(d) for d in docs],
        "recipients": [recipient_dict(r) for r in recipients],
        "fields": [field_dict(f) for f in fields],
        "artifacts": [
            {**artifact_dict(a), "download_url": f"/api/v1/envelopes/{env.id}/artifacts/{a.kind}"} for a in artifacts
        ],
        "attachments": [attachment_dict(a, env.id) for a in attachments],
        "reading_attachments": [reading_attachment_dict(a, env.id) for a in reading_attachments],
        "created_at": dt(env.created_at),
        "updated_at": dt(env.updated_at),
        "version": env.version,
    }
    if include_events:
        events = (
            await db.execute(select(EnvelopeEvent).where(EnvelopeEvent.envelope_id == env.id).order_by(EnvelopeEvent.seq))
        ).scalars().all()
        data["events"] = [event_dict(e) for e in events]
    return data
