from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import time
from datetime import timedelta

from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .field_formats import (
    DEFAULT_DATE_FORMAT,
    DEFAULT_SIGNATURE_STYLE,
    format_signature_time,
    signature_reason,
    signature_reference_id,
)
from .audit_service import create_audit_anchor
from .config_service import load_config
from .ca_service import signing_material
from .conversion_service import convert_docx_via_gotenberg
from .db import AsyncSessionLocal, init_db
from .envelope_service import (
    enqueue_completion_notifications,
    queue_recipient_email,
    revoke_recipient_tokens,
)
from .evidence import append_event, now_iso
from .integration_service import load_smtp_effective
from .mail import queue_email, send_email_sync
from .models import (
    AuditLog,
    ObjectReference,
    DisclosureVersion,
    Envelope,
    EnvelopeArtifact,
    EnvelopeAttachment,
    EnvelopeDocument,
    EnvelopeEvent,
    EnvelopeField,
    EnvelopeRecipient,
    FieldValue,
    Job,
    Notification,
    SignatureAsset,
    User,
    Workspace,
    utcnow,
)
from .pdf_service import PdfError, build_certificate_pdf, build_combined_pdf, normalize_pdf
from .pdf_signing import PdfSignError, append_pdf_pages, sign_pdf, verify_pdf_signature
from .retention_service import is_purge_eligible, purge_envelope_content
from .routing import ACTION_ROLES, next_action_order
from .serializers import dt, event_dict, recipient_dict
from .settings import assert_runtime_settings, settings
from .scan_service import scan_bytes
from .security import add_audit
from .storage import add_reference, ensure_bucket, get_blob_bytes, put_blob
from .storage import s3_client
from .webhook_service import deliver_webhooks, enqueue_webhooks

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
logger = logging.getLogger("qiyin.worker")


async def deliver_notifications(db: AsyncSession) -> None:
    rows = (
        await db.execute(
            select(Notification).where(Notification.status == "queued").order_by(Notification.created_at).limit(20)
        )
    ).scalars().all()
    if not rows:
        return
    try:
        smtp_cfg = await load_smtp_effective(db)
    except Exception as exc:  # noqa: BLE001
        logger.warning("load smtp settings failed, fallback to env: %s", exc)
        smtp_cfg = None
    for n in rows:
        ok = False
        last_err = None
        for attempt in range(3):
            try:
                await asyncio.to_thread(send_email_sync, n.to_email, n.subject, n.body_text, smtp_cfg, n.id)
                ok = True
                break
            except Exception as exc:  # noqa: BLE001
                last_err = f"{type(exc).__name__}: {exc}"
                await asyncio.sleep(0.4 * (attempt + 1))
        n.attempts += 1
        if ok:
            n.status = "sent"
            n.sent_at = utcnow()
            n.error = None
        else:
            n.status = "failed"
            n.error = (last_err or "smtp failed")[:500]
            db.add(
                AuditLog(
                    workspace_id=n.workspace_id,
                    actor_type="system",
                    action="notification.failed",
                    resource_type="notification",
                    resource_id=n.id,
                    result="failed",
                    meta={"template": n.template, "envelope_id": n.envelope_id, "error": n.error},
                )
            )
        await db.commit()


def _safe_filename(title: str, env_id: str, suffix: str) -> str:
    clean = re.sub(r"[\\/:*?\"<>|\r\n\t]", "", title or "信封").strip()[:40] or "信封"
    return f"{clean}-{env_id[:8]}-{suffix}.pdf"


async def generate_artifacts(db: AsyncSession, env_id: str, force: bool = False) -> None:
    env = (await db.execute(select(Envelope).where(Envelope.id == env_id).with_for_update())).scalar_one_or_none()
    if not env or env.status != "completed" or env.evidence_finalized_at is None or env.purged_at is not None:
        return
    cfg = (await load_config(db)).config
    existing = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))).scalars().all()
    existing_kinds = {a.kind for a in existing}
    if force and existing:
        # Regenerate legacy artifacts (e.g. before certificate merge / PDF digital signature).
        await db.execute(
            delete(ObjectReference).where(
                ObjectReference.owner_type == "envelope_artifact",
                ObjectReference.owner_id.in_([a.id for a in existing]),
            )
        )
        for a in existing:
            await db.delete(a)
        await db.flush()
        existing = []
        existing_kinds = set()
    if len(existing_kinds) >= 2:
        # Ensure completion notifications were enqueued (idempotent by template+envelope)
        already_notified = (
            await db.execute(
                select(func.count()).select_from(Notification).where(Notification.envelope_id == env.id, Notification.template == "completed")
            )
        ).scalar_one()
        if already_notified == 0:
            rs = (
                await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id))
            ).scalars().all()
            await enqueue_completion_notifications(db, cfg, env, list(rs))
            await db.commit()
        return
    docs = list((await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id).order_by(EnvelopeDocument.order_index))).scalars().all())
    fields = list((await db.execute(select(EnvelopeField).where(EnvelopeField.envelope_id == env.id).order_by(EnvelopeField.tab_order))).scalars().all())
    recipients = list((await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id).order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at))).scalars().all())
    events = list((await db.execute(select(EnvelopeEvent).where(EnvelopeEvent.envelope_id == env.id).order_by(EnvelopeEvent.seq))).scalars().all())
    attachment_rows = list(
        (await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.envelope_id == env.id).order_by(EnvelopeAttachment.created_at))).scalars().all()
    )
    sender = await db.get(User, env.sender_id)
    ws = await db.get(Workspace, env.workspace_id)
    disclosure = await db.get(DisclosureVersion, env.disclosure_version_id) if env.disclosure_version_id else None

    docs_data: list[dict] = []
    for d in docs:
        docs_data.append(
            {"id": d.id, "display_name": d.display_name, "blob_sha256": d.blob_sha256, "page_count": d.page_count, "bytes": await get_blob_bytes(db, d.blob_sha256)}
        )
    values = {
        v.field_id: (v.value or {}).get("v")
        for v in (await db.execute(select(FieldValue).where(FieldValue.envelope_id == env.id))).scalars().all()
    }
    for f in fields:
        if f.id not in values and f.default_value not in (None, ""):
            val = f.default_value
            if f.type == "checkbox":
                val = str(val).strip().lower() in {"1", "true", "yes", "on"}
            values[f.id] = val
    fields_dicts = [
        {
            "id": f.id, "document_id": f.document_id, "recipient_id": f.recipient_id, "type": f.type,
            "page_number": f.page_number, "x": f.x, "y": f.y, "width": f.width, "height": f.height,
            "date_format": getattr(f, "date_format", None) or DEFAULT_DATE_FORMAT,
            "signature_style": getattr(f, "signature_style", None) or DEFAULT_SIGNATURE_STYLE,
        }
        for f in fields
    ]
    rec_map = {r.id: r for r in recipients}
    active_assets = list(
        (await db.execute(select(SignatureAsset).where(SignatureAsset.envelope_id == env.id, SignatureAsset.is_active.is_(True)))).scalars().all()
    )
    assets: dict[tuple[str, str], dict] = {}
    for a in active_assets:
        raw = await get_blob_bytes(db, a.blob_sha256)
        rec = rec_map.get(a.recipient_id)
        assets[(a.recipient_id, a.kind)] = {
            "bytes": raw,
            "sha256": a.blob_sha256,
            "method": a.method,
            "asset_id": a.id,
            "name": rec.name if rec else "",
            "email": rec.email if rec else "",
            "reason": signature_reason(rec.role if rec else "signer"),
            "time": format_signature_time((rec.completed_at if rec and rec.completed_at else env.completed_at)),
            "ref_id": signature_reference_id(env.id, a.recipient_id),
        }

    # 1) Signed document body (all documents + flattened fields, before certificate pages)
    signed_docs_bytes = build_combined_pdf(docs_data, fields_dicts, values, assets, env.id)
    signed_docs_sha = hashlib.sha256(signed_docs_bytes).hexdigest()

    envelope_dict = {
        "id": env.id,
        "title": env.title,
        "status": env.status,
        "sent_at": env.sent_at,
        "completed_at": env.completed_at,
        "voided_at": env.voided_at,
        "expires_at": env.expires_at,
        "decline_reason": env.decline_reason,
        "void_reason": env.void_reason,
        "void_reason_code": env.void_reason_code,
        "routing_mode": env.routing_mode,
        "snapshot_hash": env.snapshot_hash,
        "evidence_head_hash": env.evidence_head_hash,
        "evidence_finalized_at": env.evidence_finalized_at,
        "disclosure_version_id": env.disclosure_version_id,
        "disclosure_sha256": env.disclosure_sha256,
        "sender_email": sender.email if sender else "",
    }
    field_labels = {f.id: f.label for f in fields}
    rec_names = {r.id: r.name for r in recipients}
    cert_attachments = [
        {
            "recipient_name": rec_names.get(a.recipient_id, "—"),
            "field_label": field_labels.get(a.field_id, "附件"),
            "original_name": a.original_name,
            "mime": a.mime,
            "size_bytes": a.size_bytes,
            "sha256": a.blob_sha256,
            "uploaded_at": dt(a.updated_at or a.created_at),
        }
        for a in attachment_rows
        if a.scan_status == "clean"
    ]
    cert_bytes = build_certificate_pdf(
        envelope=envelope_dict,
        docs=[{"display_name": d.display_name, "page_count": d.page_count, "blob_sha256": d.blob_sha256} for d in docs],
        recipients=[recipient_dict(r) for r in recipients],
        events=[event_dict(e) for e in events],
        seller_name=sender.name if sender else "发件人",
        workspace_name=ws.name if ws else "",
        disclosure_body=disclosure.body if disclosure else "",
        verification_code=env.verification_code or "",
        combined_sha256=signed_docs_sha,
        attachments=cert_attachments,
    )
    # 2) Merge certificate pages after the signed documents, then apply the self-built CA
    # PDF digital signature (adbe.pkcs7.detached) over the complete merged file.
    merged_unsigned = append_pdf_pages(signed_docs_bytes, cert_bytes)
    ca_material = await signing_material(db)
    try:
        final_signed_bytes = sign_pdf(
            merged_unsigned,
            ca_material,
            signer_name="Qiyin Self-Built Evidence CA",
            reason="信封完成证据签名（自建 CA，非公共信任）",
        )
    except PdfSignError as exc:
        logger.warning("pdf digital signature failed envelope=%s err=%s; keeping merged unsigned pdf", env.id, exc)
        final_signed_bytes = merged_unsigned
    sig_info = verify_pdf_signature(final_signed_bytes)
    combined_blob = await put_blob(db, final_signed_bytes, "application/pdf")
    cert_blob = await put_blob(db, cert_bytes, "application/pdf")
    if "certificate_pdf" not in existing_kinds:
        cert = EnvelopeArtifact(
            envelope_id=env.id,
            kind="certificate_pdf",
            blob_sha256=cert_blob.sha256,
            size_bytes=cert_blob.size_bytes,
            filename=_safe_filename(env.title, env.id, "certificate"),
        )
        db.add(cert)
        await db.flush()
        add_reference(db, cert_blob.sha256, "envelope_artifact", cert.id)
    if "combined_pdf" not in existing_kinds:
        art = EnvelopeArtifact(
            envelope_id=env.id,
            kind="combined_pdf",
            blob_sha256=combined_blob.sha256,
            size_bytes=combined_blob.size_bytes,
            filename=_safe_filename(env.title, env.id, "signed"),
        )
        db.add(art)
        await db.flush()
        add_reference(db, combined_blob.sha256, "envelope_artifact", art.id)

    db.add(
        AuditLog(
            workspace_id=env.workspace_id,
            actor_type="system",
            action="artifact.generated",
            resource_type="envelope",
            resource_id=env.id,
            result="ok",
            meta={
                "combined_sha256": combined_blob.sha256,
                "certificate_sha256": cert_blob.sha256,
                "signed_docs_sha256": signed_docs_sha,
                "regenerated": force,
                "pdf_signature": {
                    "present": bool(sig_info.get("present")),
                    "valid": bool(sig_info.get("valid")),
                    "subfilter": sig_info.get("subfilter"),
                    "signer_fingerprint": ca_material.get("signer_fingerprint"),
                    "root_fingerprint": ca_material.get("root_fingerprint"),
                    "self_built_ca": True,
                },
            },
        )
    )
    already_notified = (
        await db.execute(select(func.count()).select_from(Notification).where(Notification.envelope_id == env.id, Notification.template == "completed"))
    ).scalar_one()
    if already_notified == 0:
        await enqueue_completion_notifications(db, cfg, env, recipients)
    await db.commit()
    logger.info("artifacts generated envelope=%s", env.id)


async def _scan_attachment_job(db: AsyncSession, payload: dict) -> None:
    att_id = str(payload.get("attachment_id") or "")
    att = (await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.id == att_id).with_for_update())).scalar_one_or_none()
    if not att or att.scan_status not in {"pending", "scanning"}:
        return
    if payload.get("blob_sha256") and att.blob_sha256 != payload.get("blob_sha256"):
        return  # replaced by a newer upload
    env = (await db.execute(select(Envelope).where(Envelope.id == att.envelope_id).with_for_update())).scalar_one_or_none()
    if not env:
        return
    data = await get_blob_bytes(db, att.blob_sha256)
    status, detail = await scan_bytes(data)
    now = utcnow()
    att.scanned_at = now
    att.updated_at = now
    if status == "clean":
        att.scan_status = "clean"
        att.scan_detail = None
        await append_event(
            db,
            env,
            "recipient.attachment_uploaded",
            actor_type="recipient",
            actor_id=att.recipient_id,
            payload={
                "recipient_id": att.recipient_id,
                "field_id": att.field_id,
                "filename": att.original_name,
                "mime": att.mime,
                "size_bytes": att.size_bytes,
                "sha256": att.blob_sha256,
                "scan": "clean",
            },
        )
        add_audit(db, workspace_id=att.workspace_id, action="attachment.clean", actor_type="system", resource_type="attachment", resource_id=att.id, meta={"sha256": att.blob_sha256})
    else:
        att.scan_status = "infected"
        att.scan_detail = detail[:300] if detail else "malware detected"
        await append_event(
            db,
            env,
            "recipient.attachment_rejected",
            actor_type="recipient",
            actor_id=att.recipient_id,
            payload={
                "recipient_id": att.recipient_id,
                "field_id": att.field_id,
                "filename": att.original_name,
                "size_bytes": att.size_bytes,
                "sha256": att.blob_sha256,
                "reason": "malware_detected",
                "detail": att.scan_detail,
            },
        )
        add_audit(db, workspace_id=att.workspace_id, action="attachment.infected", actor_type="system", resource_type="attachment", resource_id=att.id, result="failed", meta={"detail": att.scan_detail})
    env.version += 1
    await db.commit()


async def _convert_document_job(db: AsyncSession, payload: dict) -> None:
    doc_id = str(payload.get("document_id") or "")
    doc = (await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.id == doc_id).with_for_update())).scalar_one_or_none()
    if not doc or doc.conversion_status != "converting":
        return
    if not doc.source_blob_sha256:
        raise RuntimeError("缺少源文件")
    if payload.get("blob_sha256") and payload.get("blob_sha256") != doc.source_blob_sha256:
        return
    cfg = (await load_config(db)).config
    data = await get_blob_bytes(db, doc.source_blob_sha256)
    pdf_bytes = await convert_docx_via_gotenberg(data, doc.source_filename or "document.docx", timeout=float(cfg.params.conversionTimeoutSeconds))
    try:
        normalized, page_count, page_sizes = normalize_pdf(pdf_bytes)
    except PdfError as exc:
        raise RuntimeError(f"转换产物无效：{exc}") from exc
    blob = await put_blob(db, normalized, "application/pdf")
    doc.blob_sha256 = blob.sha256
    doc.page_count = page_count
    doc.page_sizes = page_sizes
    doc.size_bytes = blob.size_bytes
    doc.conversion_status = "ready"
    doc.conversion_error = None
    add_reference(db, blob.sha256, "envelope_document", doc.id)
    env = await db.get(Envelope, doc.envelope_id)
    if env:
        # Background document conversion must NOT bump the draft optimistic-lock version:
        # it is not a user edit, and bumping it made every in-flight draft PATCH 409.
        add_audit(db, workspace_id=env.workspace_id, action="document.converted", actor_type="system", resource_type="document", resource_id=doc.id, meta={"pdf_sha256": blob.sha256, "pages": page_count})
    await db.commit()
    logger.info("document converted id=%s pages=%s", doc.id, page_count)


async def _finalize_failed_job(db: AsyncSession, job: Job, payload: dict, error: str) -> None:
    kind = job.kind
    now = utcnow()
    if kind == "scan_attachment":
        att = await db.get(EnvelopeAttachment, str(payload.get("attachment_id") or ""))
        if att and att.scan_status in {"pending", "scanning"}:
            att.scan_status = "error"
            att.scan_detail = "扫描服务暂不可用"
            att.scanned_at = now
            att.updated_at = now
            env = (await db.execute(select(Envelope).where(Envelope.id == att.envelope_id).with_for_update())).scalar_one_or_none()
            if env:
                await append_event(
                    db,
                    env,
                    "recipient.attachment_rejected",
                    actor_type="recipient",
                    actor_id=att.recipient_id,
                    payload={
                        "recipient_id": att.recipient_id,
                        "field_id": att.field_id,
                        "filename": att.original_name,
                        "sha256": att.blob_sha256,
                        "reason": "scan_unavailable",
                    },
                )
                env.version += 1
            add_audit(db, workspace_id=att.workspace_id, action="attachment.scan_failed", actor_type="system", resource_type="attachment", resource_id=att.id, result="failed", meta={"error": error[:200]})
    elif kind == "convert_document":
        doc = await db.get(EnvelopeDocument, str(payload.get("document_id") or ""))
        if doc and doc.conversion_status == "converting":
            doc.conversion_status = "failed"
            doc.conversion_error = "文档转换失败，请稍后重试或重新上传"
            env = await db.get(Envelope, doc.envelope_id)
            add_audit(db, workspace_id=env.workspace_id if env else None, action="document.conversion_failed", actor_type="system", resource_type="document", resource_id=doc.id, result="failed", meta={"error": error[:200]})
    else:
        db.add(
            AuditLog(
                workspace_id=None,
                actor_type="system",
                action="artifact.failed",
                resource_type="envelope",
                resource_id=(payload or {}).get("envelope_id"),
                result="failed",
                meta={"error": error},
            )
        )


async def process_retention_sweep(db: AsyncSession) -> int:
    """Automatic retention purge of eligible terminal envelopes (R4-2)."""
    cfg = (await load_config(db)).config
    if not cfg.features.retentionPolicy:
        return 0
    days = int(cfg.params.retentionDays or 0)
    if days <= 0:
        return 0
    from sqlalchemy import and_, or_

    now = utcnow()
    cutoff = now - timedelta(days=days)
    rows = (
        await db.execute(
            select(Envelope)
            .where(
                Envelope.deleted_at.is_(None),
                Envelope.purged_at.is_(None),
                Envelope.legal_hold.is_(False),
                or_(
                    and_(Envelope.status == "completed", Envelope.completed_at.is_not(None), Envelope.completed_at <= cutoff),
                    and_(Envelope.status == "voided", Envelope.voided_at.is_not(None), Envelope.voided_at <= cutoff),
                    and_(
                        Envelope.status == "declined",
                        or_(
                            and_(Envelope.declined_at.is_not(None), Envelope.declined_at <= cutoff),
                            and_(Envelope.declined_at.is_(None), Envelope.updated_at <= cutoff),
                        ),
                    ),
                ),
            )
            .order_by(Envelope.updated_at.asc())
            .limit(100)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    eligible = [e for e in rows if is_purge_eligible(e, now, days)]
    if not eligible:
        return 0
    by_ws: dict[str, list[Envelope]] = {}
    for env in eligible:
        by_ws.setdefault(env.workspace_id, []).append(env)
    total_purged = 0
    for ws_id, envs in by_ws.items():
        purged_ids: list[str] = []
        totals = {"documents": 0, "recipients": 0, "fields": 0, "attachments": 0, "artifacts": 0, "signatures": 0, "blobs_removed": 0, "blob_bytes": 0}
        for env in envs:
            info = await purge_envelope_content(db, env, now, reason="retention_auto")
            for key in totals:
                totals[key] += int(info.get(key, 0))
            purged_ids.append(env.id)
            total_purged += 1
        add_audit(
            db,
            workspace_id=ws_id,
            action="retention.purged",
            actor_type="system",
            actor_id=None,
            resource_type="retention",
            resource_id=ws_id,
            meta={
                "auto": True,
                "reason": "retention_auto",
                "retention_days": days,
                "purged_count": len(purged_ids),
                "envelope_ids": purged_ids[:50],
                "totals": totals,
            },
        )
    await db.commit()
    if total_purged:
        logger.info("retention auto purge count=%s", total_purged)
    return total_purged


async def process_audit_anchor_sweep() -> int:
    """Periodically write audit chain heads to the external object-lock anchor store."""
    async with AsyncSessionLocal() as db:
        ws_rows = (await db.execute(select(Envelope.workspace_id).distinct())).scalars().all()
        audit_ws = (
            await db.execute(select(AuditLog.workspace_id).where(AuditLog.workspace_id.is_not(None)).distinct())
        ).scalars().all()
        workspaces = sorted({w for w in list(ws_rows) + list(audit_ws) if w})
    created = 0
    for ws_id in workspaces:
        try:
            async with AsyncSessionLocal() as db:
                result = await create_audit_anchor(db, ws_id, anchored_by=None)
                await db.commit()
                if result and result.get("created"):
                    created += 1
        except Exception as exc:  # noqa: BLE001
            logger.warning("audit anchor sweep failed workspace=%s err=%s", ws_id, exc)
    if created:
        logger.info("audit anchor sweep created=%s", created)
    return created


async def process_jobs(db: AsyncSession) -> None:
    # Requeue jobs orphaned by a worker restart (stale running lock)
    stale = utcnow() - timedelta(seconds=30)
    await db.execute(
        update(Job)
        .where(Job.status == "running", Job.locked_at.is_not(None), Job.locked_at < stale)
        .values(status="queued", locked_at=None, run_at=utcnow())
    )
    await db.commit()
    rows = (
        await db.execute(
            select(Job)
            .where(Job.status == "queued", Job.run_at <= utcnow())
            .order_by(Job.id)
            .limit(5)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    for job in rows:
        job_id = job.id
        job_kind = job.kind
        job_env = (job.payload or {}).get("envelope_id")
        job.status = "running"
        job.locked_at = utcnow()
        job.attempts += 1
        await db.commit()
        try:
            payload = dict(job.payload or {})
            if job_kind == "generate_artifacts":
                await generate_artifacts(db, job_env, force=bool(payload.get("force")))
            elif job_kind == "scan_attachment":
                await _scan_attachment_job(db, payload)
            elif job_kind == "convert_document":
                await _convert_document_job(db, payload)
            job = await db.get(Job, job_id)
            if job:
                job.status = "done"
                job.finished_at = utcnow()
                job.last_error = None
                await db.commit()
        except Exception as exc:  # noqa: BLE001
            await db.rollback()
            logger.exception("job failed id=%s kind=%s", job_id, job_kind)
            job = await db.get(Job, job_id)
            if job:
                payload = dict(job.payload or {})
                job.last_error = f"{type(exc).__name__}: {exc}"[:800]
                job.locked_at = None
                if job.attempts >= 5:
                    job.status = "failed"
                    job.finished_at = utcnow()
                    await _finalize_failed_job(db, job, payload, job.last_error)
                else:
                    job.status = "queued"
                    job.run_at = utcnow() + timedelta(seconds=15 * job.attempts)
                await db.commit()


async def process_reminders(db: AsyncSession) -> None:
    now = utcnow()
    rows = (
        await db.execute(
            select(Envelope)
            .where(
                Envelope.status.in_(["sent", "delivered"]),
                Envelope.reminder_enabled.is_(True),
                Envelope.next_reminder_at.is_not(None),
                Envelope.next_reminder_at <= now,
                Envelope.reminder_count < Envelope.max_reminders,
                Envelope.expires_at > now,
                Envelope.deleted_at.is_(None),
            )
            .limit(10)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    if not rows:
        return
    cfg = (await load_config(db)).config
    if not cfg.features.autoReminders:
        return
    for env in rows:
        rs = list((await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id))).scalars().all())
        order = next_action_order(rs)
        cands = [r for r in rs if r.role in ACTION_ROLES and r.status in {"sent", "viewed"} and r.routing_order == order]
        if not cands:
            env.next_reminder_at = now + timedelta(days=max(1, env.reminder_interval_days or 1))
            continue
        sender = await db.get(User, env.sender_id)
        sender_name = sender.name if sender else "发件人"
        for r in cands:
            await queue_recipient_email(db, cfg, env, r, "reminder", sender_name=sender_name)
        env.reminder_count += 1
        env.next_reminder_at = None
        if env.reminder_count < env.max_reminders and env.reminder_interval_days > 0:
            nxt = now + timedelta(days=env.reminder_interval_days)
            if env.expires_at and nxt < env.expires_at:
                env.next_reminder_at = nxt
        await append_event(
            db,
            env,
            "envelope.reminder_sent",
            payload={"recipient_ids": [r.id for r in cands], "reminder_count": env.reminder_count, "max_reminders": env.max_reminders},
        )
        env.version += 1
    await db.commit()


async def _queue_expired(db: AsyncSession, cfg, env: Envelope, rs: list[EnvelopeRecipient]) -> None:
    now = utcnow()
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    targets = list(rs)
    if sender:
        targets.append(None)  # type: ignore[arg-type]
    for r in targets:
        if r is None:
            await queue_email(
                db, cfg, workspace_id=env.workspace_id, envelope_id=env.id, recipient_id=None,
                to_email=sender.email, to_name=sender.name, template="expired", link="",
                variables={"title": env.title, "recipientName": sender.name, "time": now_iso(now), "senderName": sender_name, "expiresAt": dt(env.expires_at) or "—"},
            )
        elif r.status != "cancelled":
            await queue_email(
                db, cfg, workspace_id=env.workspace_id, envelope_id=env.id, recipient_id=r.id,
                to_email=r.email, to_name=r.name, template="expired", link="",
                variables={"title": env.title, "recipientName": r.name, "time": now_iso(now), "senderName": sender_name, "expiresAt": dt(env.expires_at) or "—"},
            )


async def process_expirations(db: AsyncSession) -> None:
    now = utcnow()
    rows = (
        await db.execute(
            select(Envelope)
            .where(
                Envelope.status.in_(["sent", "delivered", "correcting"]),
                Envelope.expires_at.is_not(None),
                Envelope.expires_at <= now,
                Envelope.deleted_at.is_(None),
            )
            .limit(10)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    if not rows:
        return
    cfg = (await load_config(db)).config
    for env in rows:
        prev = env.status
        rs = list((await db.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id))).scalars().all())
        for r in rs:
            if r.status in {"pending", "sent", "viewed"}:
                r.status = "cancelled"
                await revoke_recipient_tokens(db, r.id)
        env.status = "voided"
        env.void_reason_code = "expired"
        env.void_reason = "签署请求已到期"
        env.voided_at = now
        env.next_reminder_at = None
        env.resume_status = None
        env.correction_started_at = None
        env.version += 1
        await append_event(db, env, "envelope.expired", payload={"expired_at": now_iso(now), "previous_status": prev})
        await _queue_expired(db, cfg, env, rs)
    await db.commit()


async def process_correction_timeouts(db: AsyncSession) -> None:
    now = utcnow()
    rows = (
        await db.execute(
            select(Envelope)
            .where(Envelope.status == "correcting", Envelope.correction_started_at.is_not(None), Envelope.correction_started_at <= now - timedelta(minutes=30))
            .limit(10)
            .with_for_update(skip_locked=True)
        )
    ).scalars().all()
    for env in rows:
        env.status = env.resume_status or "sent"
        env.resume_status = None
        env.correction_started_at = None
        env.version += 1
        await append_event(db, env, "envelope.correction_cancelled", payload={"reason": "timeout"})
    if rows:
        await db.commit()


async def main_loop() -> None:
    assert_runtime_settings()
    await init_db()
    ensure_bucket()
    logger.info("qiyin worker started env=%s smtp_security=%s", settings.app_env, settings.smtp_security)
    last_retention = 0.0
    last_anchor = 0.0
    while True:
        try:
            now_mono = time.monotonic()
            if now_mono - last_retention >= 1800:
                last_retention = now_mono
                try:
                    async with AsyncSessionLocal() as db:
                        await process_retention_sweep(db)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("retention sweep failed: %s", exc)
            if now_mono - last_anchor >= 300:
                last_anchor = now_mono
                try:
                    await process_audit_anchor_sweep()
                except Exception as exc:  # noqa: BLE001
                    logger.warning("audit anchor sweep failed: %s", exc)
            async with AsyncSessionLocal() as db:
                await deliver_notifications(db)
            async with AsyncSessionLocal() as db:
                await process_jobs(db)
            async with AsyncSessionLocal() as db:
                await process_reminders(db)
            async with AsyncSessionLocal() as db:
                await process_expirations(db)
            async with AsyncSessionLocal() as db:
                await process_correction_timeouts(db)
            async with AsyncSessionLocal() as db:
                await enqueue_webhooks(db)
            async with AsyncSessionLocal() as db:
                await deliver_webhooks(db)
        except Exception:  # noqa: BLE001
            logger.exception("worker loop error")
        await asyncio.sleep(settings.worker_poll_seconds)


if __name__ == "__main__":
    asyncio.run(main_loop())
