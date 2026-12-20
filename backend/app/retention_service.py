from __future__ import annotations

"""Retention policy helpers and envelope content purge (R4-E2)."""

from datetime import datetime, timedelta

from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import (
    Blob,
    Envelope,
    EnvelopeAccessRequest,
    EnvelopeArtifact,
    EnvelopeAttachment,
    EnvelopeComment,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeReadingAttachment,
    EnvelopeRecipient,
    FieldValue,
    Job,
    Notification,
    ObjectReference,
    OtpCode,
    SignatureAsset,
    SigningSession,
    SigningToken,
)
from .storage import delete_object_by_key

TERMINAL_STATUSES = ("completed", "declined", "voided")
PURGED_TITLE = "[已按留存策略清除]"


def terminal_at(env: Envelope) -> datetime | None:
    if env.status == "completed":
        return env.completed_at
    if env.status == "voided":
        return env.voided_at
    if env.status == "declined":
        return env.declined_at or env.updated_at
    return None


def retention_purge_after(env: Envelope, retention_days: int) -> datetime | None:
    if retention_days <= 0:
        return None
    base = terminal_at(env)
    if base is None:
        return None
    return base + timedelta(days=retention_days)


def is_purge_eligible(env: Envelope, now: datetime, retention_days: int) -> bool:
    if retention_days <= 0:
        return False
    if env.deleted_at is not None or env.purged_at is not None or env.legal_hold:
        return False
    if env.status not in TERMINAL_STATUSES:
        return False
    due = retention_purge_after(env, retention_days)
    return due is not None and due <= now


async def purge_envelope_content(db: AsyncSession, env: Envelope, now: datetime, reason: str = "retention_expired") -> dict[str, int]:
    """Delete payload content of one terminal envelope, keeping the envelope placeholder, evidence chain and audits."""
    env_id = env.id
    doc_rows = (await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env_id))).scalars().all()
    art_rows = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env_id))).scalars().all()
    asset_rows = (await db.execute(select(SignatureAsset).where(SignatureAsset.envelope_id == env_id))).scalars().all()
    att_rows = (await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.envelope_id == env_id))).scalars().all()
    reading_rows = (await db.execute(select(EnvelopeReadingAttachment).where(EnvelopeReadingAttachment.envelope_id == env_id))).scalars().all()
    field_rows = (await db.execute(select(EnvelopeField).where(EnvelopeField.envelope_id == env_id))).scalars().all()
    rec_rows = (await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env_id))).scalars().all()

    doc_ids = [d.id for d in doc_rows]
    art_ids = [a.id for a in art_rows]
    asset_ids = [a.id for a in asset_rows]
    att_ids = [a.id for a in att_rows]
    reading_ids = [a.id for a in reading_rows]
    rec_ids = [r.id for r in rec_rows]
    blob_shas: set[str] = set()
    for d in doc_rows:
        blob_shas.add(d.blob_sha256)
        if d.source_blob_sha256:
            blob_shas.add(d.source_blob_sha256)
    blob_shas.update(a.blob_sha256 for a in art_rows)
    blob_shas.update(a.blob_sha256 for a in asset_rows)
    blob_shas.update(a.blob_sha256 for a in att_rows)
    blob_shas.update(a.blob_sha256 for a in reading_rows)

    ref_filters = []
    if doc_ids:
        ref_filters.append((ObjectReference.owner_type.in_(["envelope_document", "envelope_document_source"])) & (ObjectReference.owner_id.in_(doc_ids)))
    if art_ids:
        ref_filters.append((ObjectReference.owner_type == "envelope_artifact") & (ObjectReference.owner_id.in_(art_ids)))
    if asset_ids:
        ref_filters.append((ObjectReference.owner_type == "signature_asset") & (ObjectReference.owner_id.in_(asset_ids)))
    if att_ids:
        ref_filters.append((ObjectReference.owner_type == "envelope_attachment") & (ObjectReference.owner_id.in_(att_ids)))
    if reading_ids:
        ref_filters.append((ObjectReference.owner_type == "envelope_reading_attachment") & (ObjectReference.owner_id.in_(reading_ids)))
    if ref_filters:
        await db.execute(delete(ObjectReference).where(or_(*ref_filters)))

    if rec_ids:
        await db.execute(delete(OtpCode).where(OtpCode.recipient_id.in_(rec_ids)))
    await db.execute(delete(SigningSession).where(SigningSession.envelope_id == env_id))
    await db.execute(delete(SigningToken).where(SigningToken.envelope_id == env_id))
    await db.execute(delete(FieldValue).where(FieldValue.envelope_id == env_id))
    await db.execute(delete(EnvelopeAttachment).where(EnvelopeAttachment.envelope_id == env_id))
    await db.execute(delete(EnvelopeReadingAttachment).where(EnvelopeReadingAttachment.envelope_id == env_id))
    await db.execute(delete(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env_id))
    await db.execute(delete(SignatureAsset).where(SignatureAsset.envelope_id == env_id))
    await db.execute(delete(EnvelopeField).where(EnvelopeField.envelope_id == env_id))
    await db.execute(delete(EnvelopeComment).where(EnvelopeComment.envelope_id == env_id))
    await db.execute(delete(EnvelopeAccessRequest).where(EnvelopeAccessRequest.envelope_id == env_id))
    await db.execute(delete(Notification).where(Notification.envelope_id == env_id))
    await db.execute(delete(Job).where(Job.payload["envelope_id"].astext == env_id))
    await db.execute(delete(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env_id))
    await db.execute(delete(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env_id))
    await db.flush()

    blobs_removed = 0
    blob_bytes = 0
    for sha in blob_shas:
        remaining = (
            await db.execute(select(func.count()).select_from(ObjectReference).where(ObjectReference.blob_sha256 == sha))
        ).scalar_one()
        if remaining == 0:
            blob = await db.get(Blob, sha)
            if blob:
                delete_object_by_key(blob.storage_key)
                blob_bytes += int(blob.size_bytes or 0)
                await db.delete(blob)
                blobs_removed += 1

    env.title = PURGED_TITLE
    env.email_subject = ""
    env.email_message = ""
    env.decline_reason = None
    env.void_reason = None
    env.reminder_enabled = False
    env.next_reminder_at = None
    env.purged_at = now
    env.purge_reason = reason
    env.correction_started_at = None
    env.resume_status = None
    env.version += 1
    return {
        "documents": len(doc_rows),
        "recipients": len(rec_rows),
        "fields": len(field_rows),
        "attachments": len(att_rows),
        "artifacts": len(art_rows),
        "signatures": len(asset_rows),
        "blobs_removed": blobs_removed,
        "blob_bytes": blob_bytes,
    }

