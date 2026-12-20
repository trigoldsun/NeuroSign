from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import re
import secrets
from datetime import timedelta
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Query, Request, Response, UploadFile
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import load_config
from ..db import get_db
from ..envelope_service import (
    advance_after_completion,
    ensure_active_token,
    queue_recipient_email,
    refresh_delivered,
    revoke_recipient_tokens,
)
from ..field_formats import (
    DEFAULT_DATE_FORMAT,
    DEFAULT_SIGNATURE_STYLE,
    format_date_value,
    format_signature_time,
    normalize_date_format,
    normalize_signature_style,
    signature_reason,
    signature_reference_id,
)
from ..errors import AppError
from ..evidence import append_event, now_iso
from ..mail import queue_email
from ..models import (
    DisclosureVersion,
    EmbeddedSession,
    Envelope,
    EnvelopeArtifact,
    EnvelopeAttachment,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeReadingAttachment,
    EnvelopeRecipient,
    FieldValue,
    Job,
    ObjectReference,
    OtpCode,
    SignatureAsset,
    SigningSession,
    SigningToken,
    User,
    Workspace,
    new_id,
    utcnow,
)
from ..pdf_service import PdfError, process_signature_image, render_typed_signature
from ..routing import ACTION_ROLES, NON_ACTION_ROLES, next_action_order
from ..schemas import (
    AccessCodeIn,
    CompleteIn,
    ConsentIn,
    ContextPatchIn,
    DeclineIn,
    OtpSendIn,
    OtpVerifyIn,
    SignatureAdoptIn,
    ValuesIn,
)
from ..security import (
    SIGN_COOKIE,
    SigningContext,
    add_audit,
    client_ip,
    constant_eq,
    is_valid_email,
    parse_signing_token,
    random_token,
    require_sign_csrf,
    require_signing_session,
    sha256_hex,
    sign_text,
    user_agent,
)
from ..settings import settings
from ..storage import add_reference, get_blob_bytes, put_blob
from .misc_helpers import fmt_iso, is_valid_timezone, local_date_str

router = APIRouter(prefix="/api/v1/signing", tags=["signing"])

logger = logging.getLogger("qiyin.signing")

INTENT_VERSION = "intent-v1"
INTENT_TEXT = (
    "我确认已审阅本信封的全部文档，并有意以电子签名签署或确认本文件；"
    "我理解在适用法律允许的范围内，我的电子签名与手写签名具有同等法律效力。"
)
INTENT_TEXT_SHA256 = hashlib.sha256(INTENT_TEXT.encode("utf-8")).hexdigest()


def _set_sign_cookie(response: Response, raw: str, max_age: int) -> None:
    response.set_cookie(
        key=SIGN_COOKIE,
        value=raw,
        max_age=max(60, max_age),
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/api/v1/signing",
    )


async def _all_recipients(db: AsyncSession, env_id: str) -> list[EnvelopeRecipient]:
    return list(
        (
            await db.execute(
                select(EnvelopeRecipient)
                .where(EnvelopeRecipient.envelope_id == env_id)
                .order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at)
            )
        ).scalars().all()
    )


def _current_order(rs: list[EnvelopeRecipient]) -> int | None:
    return next_action_order(rs)


def _compute_stage(env: Envelope, recipient: EnvelopeRecipient, rs: list[EnvelopeRecipient]) -> str:
    if env.status == "declined":
        return "declined" if recipient.status == "declined" else "terminal"
    if env.status == "voided":
        return "terminal"
    if env.status == "correcting":
        return "correcting"
    if env.status == "completed":
        return "completed" if recipient.status == "completed" else "terminal"
    if env.status in {"sent", "delivered"}:
        if recipient.status in {"cancelled", "declined"}:
            return "terminal"
        if recipient.role in NON_ACTION_ROLES:
            if recipient.status in {"sent", "viewed"}:
                return "cc_current"
            if recipient.status == "pending":
                return "waiting"
            return "completed" if recipient.status == "completed" and env.status == "completed" else "waiting"
        if recipient.status == "completed":
            return "completed_waiting"
        if recipient.status == "pending":
            return "waiting"
        if recipient.routing_order != _current_order(rs):
            return "waiting"
        return "active"
    return "waiting"


async def _other_lock_until(db: AsyncSession, recipient_id: str, my_session_id: str):
    from datetime import datetime, timezone

    now = utcnow()
    rows = (
        await db.execute(
            select(SigningSession).where(
                SigningSession.recipient_id == recipient_id,
                SigningSession.id != my_session_id,
                SigningSession.revoked_at.is_(None),
                SigningSession.lock_expires_at.is_not(None),
            )
        )
    ).scalars().all()
    untils = [s.lock_expires_at for s in rows if s.lock_expires_at and s.lock_expires_at > now]
    return max(untils) if untils else None


async def _context_payload(db: AsyncSession, cfg, sctx: SigningContext) -> dict:
    env, recipient, session = sctx.envelope, sctx.recipient, sctx.session
    rs = await _all_recipients(db, env.id)
    stage = _compute_stage(env, recipient, rs)
    docs = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id).order_by(EnvelopeDocument.order_index))
    ).scalars().all()
    is_cc = recipient.role in NON_ACTION_ROLES
    auth_required = recipient.auth_method != "none"
    auth_ok = (not auth_required) or bool(session.auth_passed_at)
    consent_required = not is_cc
    consent_ok = (not consent_required) or bool(session.consented_at)
    other_lock = await _other_lock_until(db, recipient.id, session.id) if stage == "active" else None
    held_by_me = bool(session.lock_expires_at and session.lock_expires_at > utcnow())
    can_edit = stage == "active" and session.mode == "edit" and auth_ok and consent_ok and other_lock is None
    show_docs = False
    if stage == "active":
        show_docs = auth_ok and consent_ok
    elif stage in {"completed", "completed_waiting"}:
        # Completed participants cannot open envelope files directly; certified delivery viewers are appointed by the sender.
        show_docs = auth_ok and recipient.role == "certified_delivery"
    elif stage == "cc_current":
        show_docs = auth_ok
    fields_out: list[dict] = []
    values: dict = {}
    signatures: dict = {}
    disc = await db.get(DisclosureVersion, env.disclosure_version_id) if env.disclosure_version_id else None
    if disc is None:
        from .misc_helpers import ensure_default_disclosure

        disc = await ensure_default_disclosure(db, env.workspace_id)
    eff_disc_id = env.disclosure_version_id or disc.id
    eff_disc_sha = env.disclosure_sha256 or disc.body_sha256
    disclosure = {
        "version_id": eff_disc_id,
        "body": disc.body if disc else "",
        "body_sha256": eff_disc_sha,
    }
    artifacts: list[dict] = []
    artifacts_restricted = bool(stage == "completed" and recipient.role != "certified_delivery")
    if show_docs and not is_cc:
        fields = (
            await db.execute(
                select(EnvelopeField).where(EnvelopeField.envelope_id == env.id, EnvelopeField.recipient_id == recipient.id).order_by(EnvelopeField.tab_order, EnvelopeField.created_at)
            )
        ).scalars().all()
        field_ids = [f.id for f in fields]
        vals = {}
        if field_ids:
            vals = {
                v.field_id: (v.value or {}).get("v")
                for v in (
                    await db.execute(select(FieldValue).where(FieldValue.field_id.in_(field_ids)))
                ).scalars().all()
            }
        for f in fields:
            v = vals.get(f.id)
            if v is None and f.default_value not in (None, ""):
                v = f.default_value
                if f.type == "checkbox":
                    v = str(v).strip().lower() in {"1", "true", "yes", "on"}
            if v is not None:
                values[f.id] = v
            field_payload = {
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
                "tab_order": f.tab_order,
                "date_format": getattr(f, "date_format", None) or DEFAULT_DATE_FORMAT,
                "signature_style": getattr(f, "signature_style", None) or DEFAULT_SIGNATURE_STYLE,
            }
            if f.type == "date":
                field_payload["date_preview"] = format_date_value(
                    getattr(f, "date_format", None) or DEFAULT_DATE_FORMAT, utcnow(), session.timezone
                )
            fields_out.append(field_payload)
        assets = (
            await db.execute(
                select(SignatureAsset).where(
                    SignatureAsset.envelope_id == env.id,
                    SignatureAsset.recipient_id == recipient.id,
                    SignatureAsset.is_active.is_(True),
                )
            )
        ).scalars().all()
        for a in assets:
            signatures[a.kind] = {
                "asset_id": a.id,
                "kind": a.kind,
                "method": a.method,
                "sha256": a.blob_sha256,
                "url": f"/api/v1/signing/signature/{a.kind}",
            }
    if stage == "completed" and recipient.role == "certified_delivery":
        arts = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))).scalars().all()
        artifacts = [
            {
                "kind": a.kind,
                "filename": a.filename,
                "size_bytes": a.size_bytes,
                "sha256": a.blob_sha256,
                "url": f"/api/v1/signing/artifacts/{a.kind}",
            }
            for a in arts
        ]
    attachments_map: dict[str, dict] = {}
    pending_attachments: dict[str, dict] = {}
    rejected_attachments: dict[str, dict] = {}
    att_rows = (
        await db.execute(
            select(EnvelopeAttachment).where(
                EnvelopeAttachment.envelope_id == env.id,
                EnvelopeAttachment.recipient_id == recipient.id,
            )
        )
    ).scalars().all()
    for a in att_rows:
        base = {
            "field_id": a.field_id,
            "original_name": a.original_name,
            "size_bytes": a.size_bytes,
            "scan_status": a.scan_status,
        }
        if a.scan_status == "clean":
            attachments_map[a.field_id] = {
                **base,
                "mime": a.mime,
                "sha256": a.blob_sha256,
                "url": f"/api/v1/signing/fields/{a.field_id}/attachment",
            }
        elif a.scan_status in {"pending", "scanning"}:
            pending_attachments[a.field_id] = base
        else:
            rejected_attachments[a.field_id] = {**base, "detail": a.scan_detail or "未通过安全扫描"}
    reading_attachments_payload: list[dict] = []
    if show_docs and recipient.role in ACTION_ROLES:
        ra_rows = (
            await db.execute(
                select(EnvelopeReadingAttachment)
                .where(
                    EnvelopeReadingAttachment.envelope_id == env.id,
                    EnvelopeReadingAttachment.scan_status == "clean",
                )
                .order_by(EnvelopeReadingAttachment.created_at)
            )
        ).scalars().all()
        reading_attachments_payload = [
            {
                "id": a.id,
                "original_name": a.original_name,
                "filename": a.original_name,
                "mime": a.mime,
                "size_bytes": a.size_bytes,
                "sha256": a.blob_sha256,
                "url": f"/api/v1/signing/reading-attachments/{a.id}",
            }
            for a in ra_rows
        ]
    prior_fields: list[dict] = []
    if show_docs:
        prior_rs = [x for x in rs if x.id != recipient.id and x.role in ACTION_ROLES and x.status == "completed"]
        if prior_rs:
            prior_ids = [x.id for x in prior_rs]
            prior_field_rows = (
                await db.execute(
                    select(EnvelopeField)
                    .where(EnvelopeField.envelope_id == env.id, EnvelopeField.recipient_id.in_(prior_ids))
                    .order_by(EnvelopeField.tab_order, EnvelopeField.created_at)
                )
            ).scalars().all()
            prior_field_ids = [f.id for f in prior_field_rows]
            prior_vals = (
                {
                    v.field_id: (v.value or {}).get("v")
                    for v in (
                        await db.execute(select(FieldValue).where(FieldValue.field_id.in_(prior_field_ids)))
                    ).scalars().all()
                }
                if prior_field_ids
                else {}
            )
            prior_assets = (
                await db.execute(
                    select(SignatureAsset).where(
                        SignatureAsset.envelope_id == env.id,
                        SignatureAsset.recipient_id.in_(prior_ids),
                        SignatureAsset.is_active.is_(True),
                    )
                )
            ).scalars().all()
            prior_asset_map = {(a.recipient_id, a.kind): a for a in prior_assets}
            prior_rec_map = {x.id: x for x in prior_rs}
            for f in prior_field_rows:
                rec = prior_rec_map.get(f.recipient_id)
                if not rec:
                    continue
                value = prior_vals.get(f.id)
                if value is None and f.default_value not in (None, ""):
                    value = f.default_value
                    if f.type == "checkbox":
                        value = str(value).strip().lower() in {"1", "true", "yes", "on"}
                signature = None
                if f.type in {"signature", "initial"}:
                    asset = prior_asset_map.get((f.recipient_id, f.type))
                    if asset:
                        signature = {
                            "url": f"/api/v1/signing/prior-signatures/{asset.id}",
                            "asset_id": asset.id,
                            "method": asset.method,
                            "recipient_name": rec.name,
                            "recipient_email": rec.email,
                            "recipient_role": rec.role,
                            "reason": signature_reason(rec.role),
                            "time_text": format_signature_time(rec.completed_at),
                            "signature_id": signature_reference_id(env.id, rec.id),
                        }
                prior_fields.append(
                    {
                        "id": f.id,
                        "document_id": f.document_id,
                        "recipient_id": f.recipient_id,
                        "type": f.type,
                        "page_number": f.page_number,
                        "x": f.x,
                        "y": f.y,
                        "width": f.width,
                        "height": f.height,
                        "label": f.label,
                        "date_format": getattr(f, "date_format", None) or DEFAULT_DATE_FORMAT,
                        "signature_style": getattr(f, "signature_style", None) or DEFAULT_SIGNATURE_STYLE,
                        "value": value,
                        "signature": signature,
                    }
                )
    sender = await db.get(User, env.sender_id)
    display_status = "expired" if env.status == "voided" and env.void_reason_code == "expired" else env.status
    return {
        "envelope": {
            "id": env.id,
            "title": env.title,
            "status": env.status,
            "display_status": display_status,
            "expires_at": fmt_iso(env.expires_at),
            "completed_at": fmt_iso(env.completed_at),
            "voided_at": fmt_iso(env.voided_at),
            "void_reason": env.void_reason,
            "decline_reason": env.decline_reason,
            "sender_name": sender.name if sender else "",
            "sender_email": sender.email if sender else "",
        },
        "recipient": {
            "id": recipient.id,
            "name": recipient.name,
            "email": recipient.email,
            "role": recipient.role,
            "routing_order": recipient.routing_order,
            "status": recipient.status,
            "auth_method": recipient.auth_method,
            "approval_decision": recipient.approval_decision,
            "approval_comment": recipient.approval_comment,
            "signature_id": signature_reference_id(env.id, recipient.id),
            "signing_reason": signature_reason(recipient.role),
            "auth_locked_until": fmt_iso(recipient.auth_locked_until),
        },
        "stage": stage,
        "auth": {
            "method": recipient.auth_method,
            "required": auth_required,
            "passed": auth_ok,
            "otp_available": cfg.features.emailOtp,
            "access_code_available": cfg.features.accessCode,
        },
        "consent": {
            "required": consent_required,
            "accepted": consent_ok,
            "version_id": eff_disc_id,
            "body": disclosure["body"],
            "body_sha256": eff_disc_sha,
        },
        "intent": {
            "required": bool(cfg.features.signingIntent),
            "version": INTENT_VERSION,
            "text": INTENT_TEXT,
            "text_sha256": INTENT_TEXT_SHA256,
        },
        "disclosure": disclosure,
        "documents": [
            {
                "id": d.id,
                "display_name": d.display_name,
                "page_count": d.page_count,
                "page_sizes": d.page_sizes or [],
                "size_bytes": d.size_bytes,
            }
            for d in docs
        ] if show_docs else [],
        "fields": fields_out,
        "prior_fields": prior_fields,
        "values": values,
        "signatures": signatures,
        "attachments": attachments_map,
        "reading_attachments": reading_attachments_payload,
        "pending_attachments": pending_attachments,
        "rejected_attachments": rejected_attachments,
        "server_date": local_date_str(session.timezone),
        "timezone": session.timezone,
        "artifacts": artifacts,
        "artifacts_restricted": artifacts_restricted,
        "can_edit": can_edit,
        "lock": {
            "held_by_me": held_by_me,
            "locked_by_other_until": fmt_iso(other_lock),
        },
        "mode": session.mode,
        "sign_csrf": session.csrf_token,
        "server_time": fmt_iso(utcnow()),
    }


def _new_signing_session(token_id: str, env: Envelope, recipient: EnvelopeRecipient, stage: str, expires_limit) -> tuple[SigningSession, str, object]:
    mode = "edit" if stage == "active" and recipient.role in ACTION_ROLES else "readonly"
    raw_session = random_token(32)
    now = utcnow()
    expires = min(now + timedelta(hours=12), expires_limit)
    sess = SigningSession(
        token_id=token_id,
        envelope_id=env.id,
        recipient_id=recipient.id,
        mode=mode,
        session_token_hash=sha256_hex(raw_session),
        csrf_token=random_token(24),
        timezone="Asia/Shanghai",
        expires_at=expires,
        last_seen_at=now,
    )
    return sess, raw_session, expires


@router.get("/enter/{raw_token}")
async def enter_signing(raw_token: str, request: Request, db: AsyncSession = Depends(get_db)):
    token_id = parse_signing_token(raw_token)
    token = await db.get(SigningToken, token_id) if token_id else None
    if not token or token.revoked_at is not None or token.expires_at <= utcnow():
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    if sha256_hex(raw_token) != token.token_hash:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    env = await db.get(Envelope, token.envelope_id)
    recipient = await db.get(EnvelopeRecipient, token.recipient_id)
    if not env or not recipient or env.deleted_at is not None:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    rs = await _all_recipients(db, env.id)
    stage = _compute_stage(env, recipient, rs)
    sess, raw_session, expires = _new_signing_session(token.id, env, recipient, stage, token.expires_at)
    db.add(sess)
    token.last_used_at = utcnow()
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="signing.link_opened",
        actor_type="recipient",
        actor_id=recipient.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": recipient.id,
            "recipient_name": recipient.name,
            "recipient_email": recipient.email,
            "role": recipient.role,
            "stage": stage,
            "actor_name": recipient.name,
            "actor_email": recipient.email,
        },
    )
    await db.commit()
    resp = Response(status_code=302, headers={"Location": "/sign", "Cache-Control": "no-store"})
    _set_sign_cookie(resp, raw_session, int((expires - utcnow()).total_seconds()))
    return resp


@router.get("/embed/{raw_token}")
async def enter_embedded_signing(raw_token: str, request: Request, db: AsyncSession = Depends(get_db)):
    """One-time top-level embedded signing entry; establishes the same origin-bound signing session."""
    row = (
        await db.execute(
            select(EmbeddedSession).where(EmbeddedSession.token_hash == sha256_hex(raw_token)).with_for_update()
        )
    ).scalar_one_or_none()
    now = utcnow()
    if not row or row.consumed_at is not None or row.expires_at <= now:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    env = await db.get(Envelope, row.envelope_id)
    recipient = await db.get(EnvelopeRecipient, row.recipient_id)
    if not env or not recipient or env.deleted_at is not None:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    rs = await _all_recipients(db, env.id)
    stage = _compute_stage(env, recipient, rs)
    if stage != "active" or recipient.role not in ACTION_ROLES:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    cfg = (await load_config(db)).config
    if not cfg.features.embeddedSigning:
        return Response(status_code=302, headers={"Location": "/sign?error=invalid"})
    token = await ensure_active_token(db, env, recipient)
    row.consumed_at = now
    sess, raw_session, expires = _new_signing_session(token.id, env, recipient, stage, row.expires_at)
    db.add(sess)
    add_audit(
        db,
        workspace_id=row.workspace_id,
        action="embedded.session_consumed",
        actor_type="recipient",
        actor_id=recipient.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "embedded_session_id": row.id,
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": recipient.id,
            "recipient_name": recipient.name,
            "recipient_email": recipient.email,
            "actor_name": recipient.name,
            "actor_email": recipient.email,
        },
    )
    await db.commit()
    resp = Response(status_code=302, headers={"Location": "/sign", "Cache-Control": "no-store"})
    _set_sign_cookie(resp, raw_session, int((expires - utcnow()).total_seconds()))
    return resp


@router.get("/context")
async def signing_context(
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    sctx = await require_signing_session(request, db)
    cfg = (await load_config(db)).config
    sctx.session.last_seen_at = utcnow()
    await db.commit()
    return await _context_payload(db, cfg, sctx)


@router.post("/timezone")
async def set_timezone(payload: ContextPatchIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    if payload.timezone and is_valid_timezone(payload.timezone):
        sctx.session.timezone = payload.timezone
        await db.commit()
    return {"ok": True, "timezone": sctx.session.timezone}


def _require_stage_active(sctx: SigningContext, stage: str) -> None:
    if stage == "correcting":
        raise AppError(423, "envelope_correcting", "发件人正在更正，请稍后再试")
    if stage in {"terminal", "declined"}:
        raise AppError(409, "envelope_terminal", "签署流程已结束")
    if stage == "waiting":
        raise AppError(409, "not_your_turn", "尚未轮到你处理，请等待通知")
    if stage not in {"active"}:
        raise AppError(409, "envelope_invalid_state", "当前状态无法执行此操作")


async def _get_active_stage(db: AsyncSession, sctx: SigningContext) -> str:
    rs = await _all_recipients(db, sctx.envelope.id)
    return _compute_stage(sctx.envelope, sctx.recipient, rs)


@router.post("/auth/access-code")
async def verify_access_code(payload: AccessCodeIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    r = sctx.recipient
    if r.auth_method != "access_code":
        raise AppError(400, "auth_not_required", "当前无需访问码验证")
    now = utcnow()
    if r.auth_locked_until and r.auth_locked_until > now:
        raise AppError(423, "auth_locked", "尝试次数过多，已暂时锁定", headers={"Retry-After": str(int((r.auth_locked_until - now).total_seconds()))})
    max_attempts = cfg.params.authMaxAttempts
    ok = bool(r.access_code_hash) and _verify_secret(r.access_code_hash, payload.code.strip())
    if ok:
        r.auth_fail_count = 0
        r.auth_locked_until = None
        sctx.session.auth_passed_at = now
        sctx.session.auth_method = "access_code"
        await append_event(db, sctx.envelope, "recipient.auth_passed", actor_type="recipient", actor_id=r.id, payload={"recipient_id": r.id, "method": "access_code"})
        add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_passed", actor_type="recipient", actor_id=r.id, resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "access_code"})
        await db.commit()
        return {"ok": True}
    r.auth_fail_count += 1
    remaining = max(0, max_attempts - r.auth_fail_count)
    await append_event(db, sctx.envelope, "recipient.auth_failed", actor_type="recipient", actor_id=r.id, payload={"recipient_id": r.id, "method": "access_code", "attempt": r.auth_fail_count, "ip": client_ip(request), "user_agent": user_agent(request)})
    add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_failed", actor_type="recipient", actor_id=r.id, result="failed", resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "access_code", "attempt": r.auth_fail_count, "remaining": remaining})
    if remaining <= 0:
        r.auth_locked_until = now + timedelta(minutes=cfg.params.authLockMinutes)
        await append_event(db, sctx.envelope, "recipient.auth_locked", payload={"recipient_id": r.id, "locked_until": fmt_iso(r.auth_locked_until)})
        add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_locked", actor_type="recipient", actor_id=r.id, result="failed", resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "access_code", "locked_until": fmt_iso(r.auth_locked_until)})
        await db.commit()
        raise AppError(423, "auth_locked", "尝试次数过多，已暂时锁定", errors=[{"path": "code", "message": "访问码错误次数过多"}], headers={"Retry-After": str(cfg.params.authLockMinutes * 60)})
    await db.commit()
    raise AppError(400, "access_code_invalid", "访问码不正确", errors=[{"path": "code", "message": f"访问码不正确，还可尝试 {remaining} 次"}], headers={"X-Attempts-Remaining": str(remaining)})


def _verify_secret(stored_hash: str, raw: str) -> bool:
    from ..security import verify_password

    return verify_password(stored_hash, raw)


@router.post("/auth/otp/send")
async def send_otp(request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    if not cfg.features.emailOtp:
        raise AppError(403, "feature_disabled", "邮箱验证码当前已关闭")
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    r = sctx.recipient
    if r.auth_method != "email_otp":
        raise AppError(400, "auth_not_required", "当前无需邮箱验证码")
    now = utcnow()
    if r.auth_locked_until and r.auth_locked_until > now:
        raise AppError(423, "auth_locked", "尝试次数过多，已暂时锁定", headers={"Retry-After": str(int((r.auth_locked_until - now).total_seconds()))})
    if r.auth_locked_until and r.auth_locked_until <= now:
        r.auth_locked_until = None
        r.auth_fail_count = 0
    latest = (
        await db.execute(select(OtpCode).where(OtpCode.recipient_id == r.id).order_by(OtpCode.created_at.desc()))
    ).scalars().first()
    if latest and (now - latest.created_at).total_seconds() < 60:
        wait = 60 - int((now - latest.created_at).total_seconds())
        raise AppError(429, "rate_limited", f"发送过于频繁，请 {wait} 秒后再试", headers={"Retry-After": str(wait)})
    await db.execute(update(OtpCode).where(OtpCode.recipient_id == r.id, OtpCode.consumed_at.is_(None)).values(consumed_at=now))
    code = f"{secrets.randbelow(1000000):06d}"
    ttl = cfg.params.otpTtlMinutes
    row = OtpCode(
        recipient_id=r.id,
        code_hash=_otp_hash(r.id, code),
        expires_at=now + timedelta(minutes=ttl),
    )
    db.add(row)
    env = sctx.envelope
    sender = await db.get(User, env.sender_id)
    await queue_email(
        db,
        cfg,
        workspace_id=env.workspace_id,
        envelope_id=env.id,
        recipient_id=r.id,
        to_email=r.email,
        to_name=r.name,
        template="otp",
        link="",
        variables={"senderName": sender.name if sender else "", "title": env.title, "recipientName": r.name, "code": code, "minutes": ttl, "expiresAt": fmt_iso(env.expires_at) or "—"},
    )
    await db.commit()
    return {"ok": True, "expires_in": ttl * 60, "message": "验证码已发送到你的邮箱"}


def _otp_hash(recipient_id: str, code: str) -> str:
    return hmac.new(settings.secret_key.encode("utf-8"), f"otp:{recipient_id}:{code}".encode("utf-8"), hashlib.sha256).hexdigest()


@router.post("/auth/otp/verify")
async def verify_otp(payload: OtpVerifyIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    r = sctx.recipient
    if r.auth_method != "email_otp":
        raise AppError(400, "auth_not_required", "当前无需邮箱验证码")
    now = utcnow()
    if r.auth_locked_until and r.auth_locked_until > now:
        raise AppError(423, "auth_locked", "尝试次数过多，已暂时锁定", headers={"Retry-After": str(int((r.auth_locked_until - now).total_seconds()))})
    otp = (
        await db.execute(
            select(OtpCode)
            .where(OtpCode.recipient_id == r.id, OtpCode.consumed_at.is_(None))
            .order_by(OtpCode.created_at.desc())
        )
    ).scalars().first()
    if not otp or otp.expires_at <= now:
        raise AppError(400, "otp_expired", "验证码已失效，请重新发送")
    max_attempts = cfg.params.authMaxAttempts
    if otp.attempts >= max_attempts:
        raise AppError(423, "auth_locked", "验证码错误次数过多，请重新发送")
    if not constant_eq(_otp_hash(r.id, payload.code.strip()), otp.code_hash):
        otp.attempts += 1
        r.auth_fail_count += 1
        await append_event(db, sctx.envelope, "recipient.auth_failed", actor_type="recipient", actor_id=r.id, payload={"recipient_id": r.id, "method": "email_otp", "attempt": r.auth_fail_count, "ip": client_ip(request), "user_agent": user_agent(request)})
        remaining = max(0, max_attempts - max(otp.attempts, r.auth_fail_count))
        add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_failed", actor_type="recipient", actor_id=r.id, result="failed", resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "email_otp", "attempt": r.auth_fail_count, "otp_attempt": otp.attempts, "remaining": remaining})
        if otp.attempts >= max_attempts or r.auth_fail_count >= max_attempts:
            r.auth_locked_until = now + timedelta(minutes=cfg.params.authLockMinutes)
            await append_event(db, sctx.envelope, "recipient.auth_locked", payload={"recipient_id": r.id, "locked_until": fmt_iso(r.auth_locked_until)})
            add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_locked", actor_type="recipient", actor_id=r.id, result="failed", resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "email_otp", "locked_until": fmt_iso(r.auth_locked_until)})
            await db.commit()
            raise AppError(423, "auth_locked", "尝试次数过多，已暂时锁定", errors=[{"path": "code", "message": "验证码错误次数过多，请重新发送"}], headers={"Retry-After": str(cfg.params.authLockMinutes * 60)})
        await db.commit()
        raise AppError(400, "otp_invalid", "验证码不正确", errors=[{"path": "code", "message": f"验证码不正确，还可尝试 {remaining} 次"}], headers={"X-Attempts-Remaining": str(remaining)})
    otp.consumed_at = now
    r.auth_fail_count = 0
    r.auth_locked_until = None
    sctx.session.auth_passed_at = now
    sctx.session.auth_method = "email_otp"
    await append_event(db, sctx.envelope, "recipient.auth_passed", actor_type="recipient", actor_id=r.id, payload={"recipient_id": r.id, "method": "email_otp"})
    add_audit(db, workspace_id=sctx.envelope.workspace_id, action="signing.auth_passed", actor_type="recipient", actor_id=r.id, resource_type="envelope", resource_id=sctx.envelope.id, request=request, meta={"recipient_id": r.id, "method": "email_otp"})
    await db.commit()
    return {"ok": True}


@router.post("/consent")
async def post_consent(payload: ConsentIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    r = sctx.recipient
    env = sctx.envelope
    if r.role in NON_ACTION_ROLES:
        return {"ok": True}
    if not payload.accepted:
        add_audit(db, workspace_id=env.workspace_id, action="signing.consent_declined", actor_type="recipient", actor_id=r.id, resource_type="envelope", resource_id=env.id, request=request)
        await db.commit()
        return {"ok": True, "accepted": False}
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    disclosure_backfilled = False
    if not env.disclosure_version_id or not env.disclosure_sha256:
        from .misc_helpers import ensure_default_disclosure

        active = await ensure_default_disclosure(db, env.workspace_id)
        env.disclosure_version_id = active.id
        env.disclosure_sha256 = active.body_sha256
        disclosure_backfilled = True
    if payload.version_id != env.disclosure_version_id:
        raise AppError(409, "disclosure_version_mismatch", "披露声明版本已变化，请刷新后重试", [{"path": "version_id", "message": "披露声明版本不一致"}])
    if payload.body_sha256 and not constant_eq(payload.body_sha256, env.disclosure_sha256):
        raise AppError(409, "disclosure_hash_mismatch", "披露声明内容校验不一致，请刷新后重试")
    disc = await db.get(DisclosureVersion, env.disclosure_version_id)
    now = utcnow()
    ip = client_ip(request)
    ua = user_agent(request)
    sctx.session.consented_at = now
    sctx.session.disclosure_version_id = env.disclosure_version_id
    sctx.session.consent_ip = ip
    sctx.session.consent_user_agent = ua
    await append_event(
        db,
        env,
        "recipient.consent_accepted",
        actor_type="recipient",
        actor_id=r.id,
        payload={
            "recipient_id": r.id,
            "disclosure_version_id": env.disclosure_version_id,
            "disclosure_version": disc.version if disc else None,
            "body_sha256": env.disclosure_sha256,
            "consented_at": now_iso(now),
            "ip": ip,
            "user_agent": ua,
            "disclosure_backfilled": disclosure_backfilled,
        },
    )
    add_audit(db, workspace_id=env.workspace_id, action="signing.consent_accepted", actor_type="recipient", actor_id=r.id, resource_type="envelope", resource_id=env.id, request=request, meta={"recipient_id": r.id, "disclosure_version_id": env.disclosure_version_id, "body_sha256": env.disclosure_sha256})
    await db.commit()
    return {"ok": True, "accepted": True}


@router.post("/viewed")
async def mark_viewed(request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    stage = await _get_active_stage(db, sctx)
    r = sctx.recipient
    env = sctx.envelope
    if r.role == "certified_delivery":
        if stage not in {"cc_current", "completed", "completed_waiting"}:
            _require_stage_active(sctx, stage)
        if r.auth_method != "none" and not sctx.session.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
        if stage == "cc_current" and r.status == "sent" and env.status in {"sent", "delivered"}:
            now = utcnow()
            r.status = "viewed"
            r.viewed_at = now
            await append_event(
                db,
                env,
                "recipient.delivery_viewed",
                actor_type="recipient",
                actor_id=r.id,
                payload={"recipient_id": r.id, "ip": client_ip(request), "user_agent": user_agent(request)},
            )
        add_audit(
            db,
            workspace_id=env.workspace_id,
            action="envelope.viewed",
            actor_type="recipient",
            actor_id=r.id,
            resource_type="envelope",
            resource_id=env.id,
            request=request,
            meta={
                "envelope_id": env.id,
                "envelope_title": env.title,
                "recipient_id": r.id,
                "recipient_name": r.name,
                "recipient_email": r.email,
                "role": r.role,
                "stage": stage,
                "actor_name": r.name,
                "actor_email": r.email,
            },
        )
        await db.commit()
        return {"ok": True, "status": r.status}
    if r.role in NON_ACTION_ROLES:
        # CC recipients: viewing the envelope is audited and marks them viewed while active.
        if stage not in {"cc_current", "completed_waiting", "completed"}:
            _require_stage_active(sctx, stage)
        if r.auth_method != "none" and not sctx.session.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
        if stage == "cc_current" and r.status == "sent" and env.status in {"sent", "delivered"}:
            now = utcnow()
            r.status = "viewed"
            r.viewed_at = now
            await append_event(
                db,
                env,
                "recipient.viewed",
                actor_type="recipient",
                actor_id=r.id,
                payload={"recipient_id": r.id, "role": r.role, "ip": client_ip(request), "user_agent": user_agent(request)},
            )
        add_audit(
            db,
            workspace_id=env.workspace_id,
            action="envelope.viewed",
            actor_type="recipient",
            actor_id=r.id,
            resource_type="envelope",
            resource_id=env.id,
            request=request,
            meta={
                "envelope_id": env.id,
                "envelope_title": env.title,
                "recipient_id": r.id,
                "recipient_name": r.name,
                "recipient_email": r.email,
                "role": r.role,
                "stage": stage,
                "actor_name": r.name,
                "actor_email": r.email,
            },
        )
        await db.commit()
        return {"ok": True, "status": r.status}
    if stage not in {"active", "completed_waiting"}:
        _require_stage_active(sctx, stage)
    if (r.auth_method != "none" and not sctx.session.auth_passed_at) or not sctx.session.consented_at:
        raise AppError(403, "consent_required", "请先完成访问验证并同意披露声明")
    if r.status == "sent" and env.status in {"sent", "delivered"}:
        now = utcnow()
        r.status = "viewed"
        r.viewed_at = now
        rs = await _all_recipients(db, env.id)
        await append_event(
            db,
            env,
            "recipient.viewed",
            actor_type="recipient",
            actor_id=r.id,
            payload={"recipient_id": r.id, "ip": client_ip(request), "user_agent": user_agent(request)},
        )
        await refresh_delivered(db, env, rs, now)
        env.version += 1
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="envelope.viewed",
        actor_type="recipient",
        actor_id=r.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": r.id,
            "recipient_name": r.name,
            "recipient_email": r.email,
            "role": r.role,
            "stage": stage,
            "actor_name": r.name,
            "actor_email": r.email,
        },
    )
    await db.commit()
    return {"ok": True, "status": r.status}


@router.post("/lock")
async def acquire_lock(request: Request, takeover: bool = False, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    r = sctx.recipient
    if sctx.session.mode != "edit" or r.role not in ACTION_ROLES:
        raise AppError(409, "readonly_mode", "当前为只读访问")
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sctx.session.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    now = utcnow()
    other = await _other_lock_until(db, r.id, sctx.session.id)
    if other is not None:
        if not takeover:
            raise AppError(423, "recipient_lock_held", "当前在其他窗口填写中", headers={"X-Lock-Until": fmt_iso(other) or ""})
        await db.execute(
            update(SigningSession)
            .where(SigningSession.recipient_id == r.id, SigningSession.id != sctx.session.id, SigningSession.revoked_at.is_(None))
            .values(lock_expires_at=None)
        )
        other = None
    sctx.session.lock_expires_at = now + timedelta(minutes=cfg.params.signingLockMinutes)
    await db.commit()
    return {"ok": True, "lock_expires_at": fmt_iso(sctx.session.lock_expires_at)}


@router.post("/lock/heartbeat")
async def heartbeat_lock(request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    now = utcnow()
    if not sctx.session.lock_expires_at or sctx.session.lock_expires_at <= now:
        raise AppError(423, "recipient_lock_held", "编辑锁已失效，请重新获取")
    sctx.session.lock_expires_at = now + timedelta(minutes=cfg.params.signingLockMinutes)
    await db.commit()
    return {"ok": True, "lock_expires_at": fmt_iso(sctx.session.lock_expires_at)}


@router.post("/lock/release")
async def release_lock(request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    sctx.session.lock_expires_at = None
    await db.commit()
    return {"ok": True}


def _validate_value(field: EnvelopeField, value) -> str | None:
    ftype = field.type
    if ftype == "attachment":
        return None
    required = field.required
    if ftype == "checkbox":
        if required and not bool(value):
            return "请勾选此项"
        return None
    if ftype == "date":
        return None
    if value is None or (isinstance(value, str) and value.strip() == ""):
        return "此字段为必填项" if required else None
    if ftype == "email":
        if not is_valid_email(str(value).strip()):
            return "请输入有效的邮箱地址"
        if len(str(value)) > 254:
            return "邮箱过长"
        return None
    if ftype == "number":
        try:
            num = float(value)
        except Exception:
            return "请输入数字"
        validation = field.validation or {}
        if validation.get("min") is not None and num < float(validation["min"]):
            return f"不能小于 {validation['min']}"
        if validation.get("max") is not None and num > float(validation["max"]):
            return f"不能大于 {validation['max']}"
        return None
    if ftype in {"radio", "dropdown"}:
        if field.options and str(value) not in field.options:
            return "请选择有效选项"
        return None
    if ftype == "text":
        text = str(value)
        validation = field.validation or {}
        max_len = validation.get("maxLength") or 0
        if max_len and len(text) > int(max_len):
            return f"不能超过 {int(max_len)} 个字符"
        pattern = validation.get("pattern") or ""
        if pattern:
            try:
                if not re.fullmatch(pattern, text):
                    return "格式不符合要求"
            except re.error:
                pass
        return None
    return None


async def _save_value(db: AsyncSession, env_id: str, field: EnvelopeField, recipient_id: str, value, now) -> None:
    existing = (await db.execute(select(FieldValue).where(FieldValue.field_id == field.id))).scalar_one_or_none()
    stored = {"v": value}
    if existing:
        existing.value = stored
        existing.recipient_id = recipient_id
        existing.updated_at = now
    else:
        db.add(FieldValue(envelope_id=env_id, field_id=field.id, recipient_id=recipient_id, value=stored, filled_at=now, updated_at=now))


async def _active_assets(db: AsyncSession, env_id: str, recipient_id: str) -> dict[str, SignatureAsset]:
    rows = (
        await db.execute(
            select(SignatureAsset).where(
                SignatureAsset.envelope_id == env_id,
                SignatureAsset.recipient_id == recipient_id,
                SignatureAsset.is_active.is_(True),
            )
        )
    ).scalars().all()
    return {a.kind: a for a in rows}


@router.post("/signature-adoptions")
async def adopt_signature(payload: SignatureAdoptIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    env, r = sctx.envelope, sctx.recipient
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    if sctx.session.mode != "edit" or r.role not in ACTION_ROLES:
        raise AppError(409, "readonly_mode", "当前无法采用签名")
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sctx.session.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    if not payload.image_data:
        raise AppError(422, "invalid_signature_image", "请提供签名图像")
    try:
        header, b64 = payload.image_data.split(",", 1) if "," in payload.image_data else ("", payload.image_data)
        data = base64.b64decode(b64, validate=True)
    except Exception:
        raise AppError(422, "invalid_signature_image", "签名图像格式无效")
    if len(data) > 2 * 1024 * 1024:
        raise AppError(413, "signature_too_large", "签名图片不能超过 2MB")
    try:
        png, width, height = process_signature_image(data)
    except PdfError:
        raise AppError(422, "invalid_signature_image", "签名图片无效或尺寸过大")
    blob = await put_blob(db, png, "image/png")
    await db.execute(
        update(SignatureAsset)
        .where(
            SignatureAsset.envelope_id == env.id,
            SignatureAsset.recipient_id == r.id,
            SignatureAsset.kind == payload.kind,
            SignatureAsset.is_active.is_(True),
        )
        .values(is_active=False)
    )
    asset = SignatureAsset(
        envelope_id=env.id,
        recipient_id=r.id,
        kind=payload.kind,
        method=payload.method,
        blob_sha256=blob.sha256,
        width=width,
        height=height,
        is_active=True,
    )
    db.add(asset)
    await db.flush()
    add_reference(db, blob.sha256, "signature_asset", asset.id)
    await append_event(
        db,
        env,
        "recipient.signature_adopted",
        actor_type="recipient",
        actor_id=r.id,
        payload={"recipient_id": r.id, "kind": payload.kind, "method": payload.method, "asset_id": asset.id, "asset_sha256": blob.sha256},
    )
    env.version += 1
    await db.commit()
    return {
        "kind": payload.kind,
        "asset_id": asset.id,
        "method": payload.method,
        "sha256": blob.sha256,
        "url": f"/api/v1/signing/signature/{payload.kind}",
    }


@router.get("/signature/{kind}")
async def get_signature(kind: str, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    if kind not in {"signature", "initial"}:
        raise AppError(404, "not_found", "签名不存在")
    assets = await _active_assets(db, sctx.envelope.id, sctx.recipient.id)
    asset = assets.get(kind)
    if not asset:
        raise AppError(404, "not_found", "尚未采用签名")
    data = await get_blob_bytes(db, asset.blob_sha256)
    return Response(content=data, media_type="image/png", headers={"Cache-Control": "private, no-store"})


@router.get("/prior-signatures/{asset_id}")
async def get_prior_signature(asset_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    """Serve an active signature asset from the same envelope for prior-signer previews."""
    sctx = await require_signing_session(request, db)
    stage = await _get_active_stage(db, sctx)
    if stage not in {"active", "completed_waiting", "completed", "cc_current"}:
        raise AppError(403, "forbidden", "当前不可查看前序签名")
    asset = await db.get(SignatureAsset, asset_id)
    if (
        not asset
        or asset.envelope_id != sctx.envelope.id
        or asset.recipient_id == sctx.recipient.id
        or asset.kind not in {"signature", "initial"}
        or not asset.is_active
    ):
        raise AppError(404, "not_found", "签名不存在")
    data = await get_blob_bytes(db, asset.blob_sha256)
    return Response(content=data, media_type="image/png", headers={"Cache-Control": "private, no-store"})


@router.patch("/values")
async def save_values(payload: ValuesIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    env, r = sctx.envelope, sctx.recipient
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    if sctx.session.mode != "edit" or r.role not in ACTION_ROLES:
        raise AppError(409, "readonly_mode", "当前无法保存填写内容")
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sctx.session.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    now = utcnow()
    if not sctx.session.lock_expires_at or sctx.session.lock_expires_at <= now:
        raise AppError(423, "recipient_lock_held", "编辑锁已失效，请重新获取")
    fields = (
        await db.execute(select(EnvelopeField).where(EnvelopeField.envelope_id == env.id, EnvelopeField.recipient_id == r.id))
    ).scalars().all()
    fmap = {f.id: f for f in fields}
    errors: list[dict] = []
    to_save: list[tuple[EnvelopeField, object]] = []
    for fid, value in (payload.values or {}).items():
        f = fmap.get(fid)
        if not f:
            errors.append({"path": f"values.{fid}", "message": "字段不存在或不属于当前参与方"})
            continue
        if f.readonly or f.type in {"signature", "initial", "date", "attachment"}:
            continue
        err = _validate_value(f, value)
        if err and value not in (None, ""):
            errors.append({"path": fid, "message": err})
            continue
        to_save.append((f, value))
    if errors:
        raise AppError(422, "validation_failed", "部分字段格式不正确", errors)
    if payload.timezone and is_valid_timezone(payload.timezone):
        sctx.session.timezone = payload.timezone
    for f, value in to_save:
        await _save_value(db, env.id, f, r.id, value, now)
    await append_event(
        db,
        env,
        "recipient.finish_later",
        actor_type="recipient",
        actor_id=r.id,
        payload={"recipient_id": r.id, "saved_count": len(to_save)},
    )
    sctx.session.lock_expires_at = None
    env.version += 1
    await db.commit()
    return {"ok": True, "saved_count": len(to_save)}


@router.post("/complete")
async def complete_signing(payload: CompleteIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    env, r, sess = sctx.envelope, sctx.recipient, sctx.session
    # Serialize completion per envelope/recipient: a double click or retry must not write
    # duplicate completion events, notifications or artifact jobs.
    await db.refresh(env, with_for_update=True)
    await db.refresh(r, with_for_update=True)
    if r.status == "completed":
        return {
            "ok": True,
            "recipient_status": "completed",
            "envelope_status": env.status,
            "stage_after": await _get_active_stage(db, sctx),
        }
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    if sess.mode != "edit" or r.role not in ACTION_ROLES:
        raise AppError(409, "readonly_mode", "当前无法提交签署")
    if r.auth_method != "none" and not sess.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sess.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    if cfg.features.signingIntent and not payload.intent_confirmed:
        raise AppError(422, "intent_required", "请先勾选签署意图确认", [{"path": "intent_confirmed", "message": "需要确认签署意图"}])
    now = utcnow()
    if not sess.lock_expires_at or sess.lock_expires_at <= now:
        raise AppError(423, "recipient_lock_held", "编辑锁已失效，请重新获取")
    other = await _other_lock_until(db, r.id, sess.id)
    if other is not None:
        raise AppError(423, "recipient_lock_held", "当前在其他窗口填写中")
    fields = list(
        (
            await db.execute(
                select(EnvelopeField)
                .where(EnvelopeField.envelope_id == env.id, EnvelopeField.recipient_id == r.id)
                .order_by(EnvelopeField.tab_order, EnvelopeField.created_at)
            )
        ).scalars().all()
    )
    fmap = {f.id: f for f in fields}
    if payload.timezone and is_valid_timezone(payload.timezone):
        sess.timezone = payload.timezone
    existing_vals = {
        v.field_id: (v.value or {}).get("v")
        for v in (
            await db.execute(select(FieldValue).where(FieldValue.field_id.in_([f.id for f in fields])))
        ).scalars().all()
    } if fields else {}
    merged: dict[str, object] = dict(existing_vals)
    for f in fields:
        if f.type not in {"signature", "initial"} and f.readonly and f.id not in merged and f.default_value not in (None, ""):
            merged[f.id] = f.default_value
    for fid, value in (payload.values or {}).items():
        if fid not in fmap:
            raise AppError(422, "validation_failed", "包含无效字段", [{"path": f"values.{fid}", "message": "字段不存在或不属于当前参与方"}])
        f = fmap[fid]
        if f.readonly or f.type in {"signature", "initial", "date", "attachment"}:
            continue
        merged[fid] = value
    assets = await _active_assets(db, env.id, r.id)
    attachments = {
        a.field_id: a
        for a in (
            await db.execute(
                select(EnvelopeAttachment).where(
                    EnvelopeAttachment.envelope_id == env.id,
                    EnvelopeAttachment.recipient_id == r.id,
                )
            )
        ).scalars().all()
    }
    errors: list[dict] = []
    for f in fields:
        # Handwritten / adopted signatures are optional: when a signature or initial
        # field has no active asset yet, completion auto-generates an electronic
        # signature record (identity verification + confirm is sufficient).
        if f.type in {"signature", "initial"}:
            continue
        if f.type == "date":
            merged[f.id] = format_date_value(getattr(f, "date_format", None) or DEFAULT_DATE_FORMAT, now, sess.timezone)
            continue
        if f.type == "attachment":
            att = attachments.get(f.id)
            if att is None:
                if f.required:
                    errors.append({"path": f.id, "message": "请上传附件"})
            elif att.scan_status == "pending" or att.scan_status == "scanning":
                errors.append({"path": f.id, "message": "附件正在安全扫描，请稍候再完成"})
            elif att.scan_status != "clean":
                errors.append({"path": f.id, "message": "附件未通过安全扫描，请更换文件"})
            continue
        value = merged.get(f.id)
        if f.type == "checkbox" and value is None:
            value = False
        err = _validate_value(f, value)
        if err:
            errors.append({"path": f.id, "message": err})
    if errors:
        raise AppError(422, "validation_failed", "还有必填项未正确完成", errors)
    auto_signatures: dict[str, str] = {}
    for f in fields:
        if f.type not in {"signature", "initial"} or f.type in assets:
            continue
        try:
            png = render_typed_signature(r.name or r.email)
            blob = await put_blob(db, png, "image/png")
        except Exception as exc:  # noqa: BLE001
            logger.error("auto signature generation failed envelope=%s recipient=%s err=%s", env.id, r.id, exc)
            raise AppError(500, "signature_generation_failed", "自动生成电子签名失败，请设置手写签名后重试") from exc
        asset = SignatureAsset(
            envelope_id=env.id,
            recipient_id=r.id,
            kind=f.type,
            method="confirmed",
            blob_sha256=blob.sha256,
            width=880,
            height=280,
            is_active=True,
        )
        db.add(asset)
        await db.flush()
        add_reference(db, blob.sha256, "signature_asset", asset.id)
        assets[f.type] = asset
        auto_signatures[f.type] = asset.id
    if auto_signatures:
        await append_event(
            db,
            env,
            "recipient.signature_generated",
            actor_type="recipient",
            actor_id=r.id,
            payload={
                "recipient_id": r.id,
                "role": r.role,
                "assets": auto_signatures,
                "method": "confirmed",
                "auth_method": r.auth_method,
                "auth_verified": bool(sess.auth_passed_at),
            },
        )
        add_audit(
            db,
            workspace_id=env.workspace_id,
            action="signing.signature_generated",
            actor_type="recipient",
            actor_id=r.id,
            resource_type="envelope",
            resource_id=env.id,
            request=request,
            meta={
                "recipient_id": r.id,
                "recipient_name": r.name,
                "role": r.role,
                "assets": auto_signatures,
                "method": "confirmed",
                "auth_method": r.auth_method,
                "auth_verified": bool(sess.auth_passed_at),
            },
        )
    for f in fields:
        if f.type in {"signature", "initial", "attachment"}:
            continue
        await _save_value(db, env.id, f, r.id, merged.get(f.id), now)
    approval = None
    if r.role == "approver":
        r.approval_decision = "approved"
        r.approval_comment = (payload.approval_comment or "").strip()[:1000] or None
        approval = {"decision": "approved", "comment": r.approval_comment}
    if r.viewed_at is None:
        r.viewed_at = now
    r.status = "completed"
    r.completed_at = now
    r.auth_locked_until = None
    await db.execute(
        update(SigningSession)
        .where(SigningSession.recipient_id == r.id, SigningSession.revoked_at.is_(None))
        .values(lock_expires_at=None)
    )
    if cfg.features.signingIntent:
        await append_event(
            db,
            env,
            "recipient.intent_recorded",
            actor_type="recipient",
            actor_id=r.id,
            payload={
                "recipient_id": r.id,
                "role": r.role,
                "intent_version": INTENT_VERSION,
                "intent_text_sha256": INTENT_TEXT_SHA256,
                "confirmed_at": now_iso(now),
                "timezone": sess.timezone,
                "ip": client_ip(request),
                "user_agent": user_agent(request),
                "consent_version_id": sess.disclosure_version_id,
            },
        )
    await append_event(
        db,
        env,
        "recipient.completed",
        actor_type="recipient",
        actor_id=r.id,
        payload={
            "recipient_id": r.id,
            "role": r.role,
            "field_count": len(fields),
            "signature_asset_ids": {k: a.id for k, a in assets.items()},
            **({"auto_signatures": auto_signatures} if auto_signatures else {}),
            **({"approval": approval} if approval else {}),
        },
    )
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="signing.completed",
        actor_type="recipient",
        actor_id=r.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "recipient_id": r.id,
            "recipient_name": r.name,
            "role": r.role,
            "field_count": len(fields),
            "auto_signatures": sorted(auto_signatures),
            "approval_decision": "approved" if r.role == "approver" else None,
            "ip": client_ip(request),
        },
    )
    env.version += 1
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    stage_after = await advance_after_completion(db, cfg, env, await _all_recipients(db, env.id), sender_name)
    await db.commit()
    return {"ok": True, "recipient_status": "completed", "envelope_status": env.status, "stage_after": stage_after}


@router.post("/decline")
async def decline_signing(payload: DeclineIn, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    env, r, sess = sctx.envelope, sctx.recipient, sctx.session
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    if r.role not in ACTION_ROLES:
        raise AppError(403, "forbidden", "抄送人不能拒绝签署")
    if r.auth_method != "none" and not sess.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sess.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    reason = payload.reason.strip()
    if len(reason) < 10:
        raise AppError(422, "validation_failed", "拒绝原因至少 10 个字", [{"path": "reason", "message": "拒绝原因至少 10 个字"}])
    now = utcnow()
    r.status = "declined"
    r.declined_at = now
    r.decline_reason = reason
    if r.role == "approver":
        r.approval_decision = "denied"
    rs = await _all_recipients(db, env.id)
    for other in rs:
        if other.id != r.id and other.status in {"pending", "sent", "viewed"}:
            other.status = "cancelled"
            await revoke_recipient_tokens(db, other.id)
    env.status = "declined"
    env.declined_at = now
    env.decline_reason = reason
    env.declined_by_recipient_id = r.id
    env.next_reminder_at = None
    env.resume_status = None
    env.correction_started_at = None
    env.version += 1
    await append_event(db, env, "recipient.declined", actor_type="recipient", actor_id=r.id, payload={"recipient_id": r.id, "role": r.role, "reason": reason})
    await append_event(db, env, "envelope.declined", actor_type="system", payload={"declined_by_recipient_id": r.id, "decliner_name": r.name, "reason": reason})
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    # Notify sender
    if sender:
        await queue_email(
            db, cfg,
            workspace_id=env.workspace_id, envelope_id=env.id, recipient_id=None,
            to_email=sender.email, to_name=sender.name, template="declined",
            link=f"{settings.app_base_url}/app/envelopes/{env.id}",
            variables={"senderName": sender.name, "title": env.title, "recipientName": sender.name, "declinerName": r.name, "reason": reason, "time": now_iso(now), "expiresAt": fmt_iso(env.expires_at) or "—"},
        )
    for other in rs:
        if other.id != r.id and other.status == "completed":
            await queue_email(
                db, cfg,
                workspace_id=env.workspace_id, envelope_id=env.id, recipient_id=other.id,
                to_email=other.email, to_name=other.name, template="declined_participant",
                link="",
                variables={"senderName": sender_name, "title": env.title, "recipientName": other.name, "declinerName": r.name, "reason": reason, "time": now_iso(now), "expiresAt": fmt_iso(env.expires_at) or "—"},
            )
    add_audit(db, workspace_id=env.workspace_id, action="envelope.declined", actor_type="recipient", actor_id=r.id, resource_type="envelope", resource_id=env.id, request=request, meta={"reason": reason})
    await db.commit()
    return {"ok": True, "stage": "declined"}


ATTACHMENT_TYPES: dict[str, str] = {
    "pdf": "application/pdf",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "txt": "text/plain",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


def _match_magic(ext: str, data: bytes) -> bool:
    if ext == "pdf":
        return data.startswith(b"%PDF-")
    if ext == "png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in {"jpg", "jpeg"}:
        return data.startswith(b"\xff\xd8\xff")
    if ext == "webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    if ext == "docx":
        return data.startswith(b"PK\x03\x04")
    if ext == "txt":
        return b"\x00" not in data[:4096]
    return False


@router.post("/fields/{field_id}/attachment")
async def upload_attachment(
    field_id: str,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    sctx = await require_signing_session(request, db)
    require_sign_csrf(request, sctx)
    cfg = (await load_config(db)).config
    if not cfg.features.attachments:
        raise AppError(404, "not_found", "附件功能未启用")
    env, r, sess = sctx.envelope, sctx.recipient, sctx.session
    stage = await _get_active_stage(db, sctx)
    _require_stage_active(sctx, stage)
    if sess.mode != "edit" or r.role not in ACTION_ROLES:
        raise AppError(409, "readonly_mode", "当前无法上传附件")
    if r.auth_method != "none" and not sess.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    if not sess.consented_at:
        raise AppError(403, "consent_required", "请先同意披露声明")
    field = (
        await db.execute(
            select(EnvelopeField).where(
                EnvelopeField.id == field_id,
                EnvelopeField.envelope_id == env.id,
                EnvelopeField.recipient_id == r.id,
            )
        )
    ).scalar_one_or_none()
    if not field:
        raise AppError(404, "not_found", "字段不存在或不属于当前参与方")
    if field.type != "attachment":
        raise AppError(422, "invalid_field_type", "该字段不是附件字段")
    max_bytes = cfg.params.maxAttachmentMb * 1024 * 1024
    data = await file.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise AppError(413, "attachment_too_large", f"附件不能超过 {cfg.params.maxAttachmentMb}MB")
    if not data:
        raise AppError(422, "attachment_empty", "附件内容为空")
    filename = (file.filename or "attachment").replace("\r", "").replace("\n", "").strip()[:240] or "attachment"
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in ATTACHMENT_TYPES:
        raise AppError(422, "attachment_type_invalid", "不支持的附件类型，仅允许 PDF、PNG、JPG、WEBP、TXT、DOCX")
    if not _match_magic(ext, data):
        raise AppError(422, "attachment_type_invalid", "附件内容与扩展名不匹配或文件已损坏")
    mime = ATTACHMENT_TYPES[ext]
    blob = await put_blob(db, data, mime)
    existing = (
        await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.field_id == field.id))
    ).scalar_one_or_none()
    now = utcnow()
    scan_enabled = bool(cfg.features.attachmentScanning)
    if existing:
        if existing.blob_sha256 != blob.sha256:
            await db.execute(
                delete(ObjectReference).where(
                    ObjectReference.owner_type == "envelope_attachment",
                    ObjectReference.owner_id == existing.id,
                )
            )
        existing.original_name = filename
        existing.mime = mime
        existing.blob_sha256 = blob.sha256
        existing.size_bytes = len(data)
        existing.scan_status = "pending" if scan_enabled else "clean"
        existing.scan_detail = None
        existing.scanned_at = None if scan_enabled else now
        existing.updated_at = now
        att = existing
    else:
        att = EnvelopeAttachment(
            id=new_id(),
            workspace_id=env.workspace_id,
            envelope_id=env.id,
            field_id=field.id,
            recipient_id=r.id,
            original_name=filename,
            mime=mime,
            blob_sha256=blob.sha256,
            size_bytes=len(data),
            scan_status="pending" if scan_enabled else "clean",
            scanned_at=None if scan_enabled else now,
        )
        db.add(att)
        await db.flush()
    add_reference(db, blob.sha256, "envelope_attachment", att.id)
    if scan_enabled:
        db.add(Job(kind="scan_attachment", payload={"attachment_id": att.id, "envelope_id": env.id, "blob_sha256": blob.sha256}, status="queued"))
        add_audit(
            db,
            workspace_id=env.workspace_id,
            action="attachment.uploaded",
            actor_type="recipient",
            actor_id=r.id,
            resource_type="attachment",
            resource_id=att.id,
            request=request,
            meta={"field_id": field.id, "filename": filename, "size_bytes": len(data), "sha256": blob.sha256, "scan_status": "pending"},
        )
    else:
        await append_event(
            db,
            env,
            "recipient.attachment_uploaded",
            actor_type="recipient",
            actor_id=r.id,
            payload={
                "recipient_id": r.id,
                "field_id": field.id,
                "filename": filename,
                "mime": mime,
                "size_bytes": len(data),
                "sha256": blob.sha256,
                "scan": "disabled",
            },
        )
    env.version += 1
    await db.commit()
    return {
        "ok": True,
        "field_id": field.id,
        "original_name": att.original_name,
        "mime": att.mime,
        "size_bytes": att.size_bytes,
        "sha256": att.blob_sha256,
        "scan_status": att.scan_status,
        "url": f"/api/v1/signing/fields/{field.id}/attachment" if att.scan_status == "clean" else None,
    }


@router.get("/fields/{field_id}/attachment")
async def download_attachment(field_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    env, r = sctx.envelope, sctx.recipient
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    field = (
        await db.execute(
            select(EnvelopeField).where(
                EnvelopeField.id == field_id,
                EnvelopeField.envelope_id == env.id,
                EnvelopeField.recipient_id == r.id,
            )
        )
    ).scalar_one_or_none()
    if not field or field.type != "attachment":
        raise AppError(404, "not_found", "附件不存在")
    att = (
        await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.field_id == field.id))
    ).scalar_one_or_none()
    if not att:
        raise AppError(404, "not_found", "尚未上传附件")
    if att.scan_status != "clean":
        if att.scan_status in {"pending", "scanning"}:
            raise AppError(409, "attachment_scanning", "附件正在安全扫描，请稍候")
        raise AppError(403, "attachment_rejected", "附件未通过安全扫描")
    data = await get_blob_bytes(db, att.blob_sha256)
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="attachment.downloaded",
        actor_type="recipient",
        actor_id=r.id,
        resource_type="attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": r.id,
            "recipient_name": r.name,
            "recipient_email": r.email,
            "filename": att.original_name,
            "mime": att.mime,
            "sha256": att.blob_sha256,
            "field_id": field.id,
            "download": True,
            "actor_name": r.name,
            "actor_email": r.email,
        },
    )
    await db.commit()
    return Response(
        content=data,
        media_type=att.mime,
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(att.original_name)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/documents/{doc_id}/file")
async def signing_document_file(doc_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    env, r, sess = sctx.envelope, sctx.recipient, sctx.session
    stage = await _get_active_stage(db, sctx)
    is_cc = r.role in NON_ACTION_ROLES
    if stage == "active":
        if r.auth_method != "none" and not sess.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
        if not is_cc and not sess.consented_at:
            raise AppError(403, "consent_required", "请先同意披露声明")
    elif stage in {"completed", "completed_waiting"}:
        if r.auth_method != "none" and not sess.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
        if r.role != "certified_delivery":
            raise AppError(
                403,
                "access_request_required",
                "已完成信封的文件需在控制台提交查看申请，由发起人或交接受让人同意后查看。",
            )
    elif stage == "cc_current":
        if r.auth_method != "none" and not sess.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
    else:
        _require_stage_active(sctx, stage)
    doc = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.id == doc_id, EnvelopeDocument.envelope_id == env.id))
    ).scalar_one_or_none()
    if not doc:
        raise AppError(404, "not_found", "文档不存在")
    if doc.conversion_status != "ready":
        raise AppError(409, "document_not_ready", "文档正在转换或转换失败")
    data = await get_blob_bytes(db, doc.blob_sha256)
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="document.viewed",
        actor_type="recipient",
        actor_id=r.id,
        resource_type="document",
        resource_id=doc.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": r.id,
            "recipient_name": r.name,
            "recipient_email": r.email,
            "role": r.role,
            "document_id": doc.id,
            "document_name": doc.display_name,
            "filename": doc.display_name,
            "sha256": doc.blob_sha256,
            "stage": stage,
            "download": False,
            "actor_name": r.name,
            "actor_email": r.email,
        },
    )
    await db.commit()
    return Response(
        content=data,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"inline; filename*=UTF-8''{quote(doc.display_name)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/reading-attachments/{attachment_id}")
async def signing_reading_attachment(
    attachment_id: str,
    request: Request,
    download: bool = Query(default=False),
    db: AsyncSession = Depends(get_db),
):
    sctx = await require_signing_session(request, db)
    env, r, sess = sctx.envelope, sctx.recipient, sctx.session
    cfg = (await load_config(db)).config
    if not cfg.features.readingAttachments:
        raise AppError(404, "not_found", "阅读附件功能未启用")
    stage = await _get_active_stage(db, sctx)
    if stage == "active":
        if r.auth_method != "none" and not sess.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
        if r.role in ACTION_ROLES and not sess.consented_at:
            raise AppError(403, "consent_required", "请先同意披露声明")
    elif stage == "cc_current":
        if r.auth_method != "none" and not sess.auth_passed_at:
            raise AppError(403, "auth_required", "请先完成访问验证")
    else:
        raise AppError(
            403,
            "access_request_required",
            "已完成信封的文件需在控制台提交查看申请，由发起人或交接受让人同意后查看。",
        )
    att = (
        await db.execute(
            select(EnvelopeReadingAttachment).where(
                EnvelopeReadingAttachment.id == attachment_id,
                EnvelopeReadingAttachment.envelope_id == env.id,
                EnvelopeReadingAttachment.scan_status == "clean",
            )
        )
    ).scalar_one_or_none()
    if not att:
        raise AppError(404, "not_found", "阅读附件不存在")
    data = await get_blob_bytes(db, att.blob_sha256)
    disposition = "attachment" if download or att.mime not in {"application/pdf", "image/png", "image/jpeg", "image/webp", "text/plain"} else "inline"
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="reading_attachment.downloaded" if download else "reading_attachment.viewed",
        actor_type="recipient",
        actor_id=r.id,
        resource_type="reading_attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": r.id,
            "recipient_name": r.name,
            "recipient_email": r.email,
            "role": r.role,
            "attachment_id": att.id,
            "filename": att.original_name,
            "mime": att.mime,
            "sha256": att.blob_sha256,
            "size_bytes": att.size_bytes,
            "download": bool(download),
            "disposition": disposition,
            "stage": stage,
            "actor_name": r.name,
            "actor_email": r.email,
        },
    )
    await db.commit()
    return Response(
        content=data,
        media_type=att.mime,
        headers={
            "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(att.original_name)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/artifacts/{kind}")
async def signing_artifact(kind: str, request: Request, db: AsyncSession = Depends(get_db)):
    sctx = await require_signing_session(request, db)
    if kind not in {"combined_pdf", "certificate_pdf"}:
        raise AppError(404, "not_found", "产物不存在")
    env, r = sctx.envelope, sctx.recipient
    stage = await _get_active_stage(db, sctx)
    if stage != "completed" or r.status != "completed":
        raise AppError(409, "artifact_not_ready", "最终副本尚未生成")
    if r.role != "certified_delivery":
        raise AppError(
            403,
            "access_request_required",
            "已完成信封的文件需在控制台提交查看申请，由发起人或交接受让人同意后查看。",
        )
    if r.auth_method != "none" and not sctx.session.auth_passed_at:
        raise AppError(403, "auth_required", "请先完成访问验证")
    art = (
        await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id, EnvelopeArtifact.kind == kind))
    ).scalar_one_or_none()
    if not art:
        raise AppError(409, "artifact_not_ready", "副本正在生成，请稍候刷新")
    data = await get_blob_bytes(db, art.blob_sha256)
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="artifact.downloaded",
        actor_type="recipient",
        actor_id=r.id,
        resource_type=f"artifact:{kind}",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "recipient_id": r.id,
            "recipient_name": r.name,
            "recipient_email": r.email,
            "role": r.role,
            "kind": kind,
            "filename": art.filename,
            "sha256": art.blob_sha256,
            "size_bytes": art.size_bytes,
            "download": True,
            "actor_name": r.name,
            "actor_email": r.email,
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
