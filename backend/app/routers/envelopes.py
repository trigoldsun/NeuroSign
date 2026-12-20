from __future__ import annotations

import re
import uuid
from datetime import timedelta

from fastapi import APIRouter, Body, Depends, File, Form, Query, Request, Response, UploadFile
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import load_config
from ..db import get_db
from ..envelope_service import (
    advance_after_completion,
    complete_envelope,
    dispatch_envelope,
    ensure_active_token,
    queue_recipient_email,
    refresh_delivered,
    revoke_recipient_tokens,
    start_routing,
)
from ..access_service import can_manage_envelope, can_view_envelope, visibility_clause
from ..errors import AppError
from ..evidence import append_event, canonical_json, now_iso
from ..evidence_package import build_package
from ..mail import queue_email
from ..models import (
    AuditLog,
    Envelope,
    EnvelopeArtifact,
    EnvelopeAttachment,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeReadingAttachment,
    EnvelopeRecipient,
    Job,
    ObjectReference,
    SignatureAsset,
    SigningToken,
    User,
    Workspace,
    new_id,
    utcnow,
)
from ..pdf_service import PdfError, normalize_pdf
from ..pdf_signing import verify_pdf_signature
from ..conversion_service import IMAGE_TYPES, SUPPORTED_UPLOAD_EXTS, convert_image_to_pdf, detect_ext, match_upload_magic
from ..routing import ACTION_ROLES, NON_ACTION_ROLES, ROLE_LABELS, compute_routing_mode, next_action_order
from ..schemas import (
    CorrectionIn,
    EnvelopeCreateIn,
    EnvelopePatchIn,
    FieldIn,
    LegalHoldIn,
    RecipientIn,
    ResendIn,
    SendIn,
    VoidIn,
)
from ..security import (
    add_audit,
    hash_password,
    is_valid_email,
    require_auth,
    require_csrf,
    require_permission_ctx,
    require_role,
    require_step_up,
    sha256_hex,
    verify_password,
)
from ..serializers import (
    doc_dict,
    dt,
    envelope_brief,
    envelope_detail,
    event_dict,
    field_dict,
    reading_attachment_dict,
    recipient_dict,
)
from ..scan_service import scan_bytes
from ..storage import add_reference, get_blob_bytes, put_blob
from ..config_service import ALLOWED_FIELD_TYPES
from .misc_helpers import ensure_default_disclosure
from ..field_formats import (
    DATE_FORMAT_VALUES,
    DEFAULT_DATE_FORMAT,
    DEFAULT_SIGNATURE_STYLE,
    SIGNATURE_STYLE_VALUES,
    normalize_date_format,
    normalize_signature_style,
)

router = APIRouter(prefix="/api/v1/envelopes", tags=["envelopes"])

CODE_RE = re.compile(r"^[A-Za-z0-9]{6,12}$")


def _is_uuid(value: str | None) -> bool:
    if not value:
        return False
    try:
        uuid.UUID(value)
        return True
    except Exception:
        return False


async def _load_env(db: AsyncSession, ctx, env_id: str, *, lock: bool = False) -> Envelope:
    stmt = select(Envelope).where(
        Envelope.id == env_id,
        Envelope.workspace_id == ctx.workspace_id,
        Envelope.deleted_at.is_(None),
    )
    if lock:
        stmt = stmt.with_for_update()
    env = (await db.execute(stmt)).scalar_one_or_none()
    if not env:
        raise AppError(404, "not_found", "信封不存在")
    return env


def _require_sender(ctx, cfg) -> None:
    require_permission_ctx(ctx, "envelopes.send", cfg)


async def _require_view(db: AsyncSession, ctx, env: Envelope, cfg) -> None:
    ok, _mode = await can_view_envelope(db, ctx, env, cfg)
    if not ok:
        raise AppError(
            403,
            "envelope_access_denied",
            "你无权查看此信封。如你曾参与签署，可在控制台提交查看申请，由发起人（或交接受让人）审批后查看。",
        )


async def _require_manage(db: AsyncSession, ctx, env: Envelope, cfg) -> None:
    if not await can_manage_envelope(db, ctx, env, cfg):
        raise AppError(403, "envelope_access_denied", "你无权管理此信封；仅发起人、交接受让人或工作区所有者可操作。")


async def _load_children(db: AsyncSession, env_id: str):
    docs = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env_id).order_by(EnvelopeDocument.order_index))
    ).scalars().all()
    recipients = (
        await db.execute(
            select(EnvelopeRecipient)
            .where(EnvelopeRecipient.envelope_id == env_id)
            .order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at)
        )
    ).scalars().all()
    fields = (
        await db.execute(select(EnvelopeField).where(EnvelopeField.envelope_id == env_id).order_by(EnvelopeField.tab_order, EnvelopeField.created_at))
    ).scalars().all()
    return list(docs), list(recipients), list(fields)


def _preferred_tz(value: str | None) -> str | None:
    if not value:
        return None
    try:
        from zoneinfo import ZoneInfo

        ZoneInfo(value)
        return value
    except Exception:
        return None


@router.post("")
async def create_envelope(payload: EnvelopeCreateIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    loaded = await load_config(db)
    cfg = loaded.config
    _require_sender(ctx, cfg)
    if not cfg.features.pdfUpload:
        raise AppError(403, "feature_disabled", "上传 PDF 功能当前已关闭")
    p = cfg.params
    title = (payload.title or "").strip()[:150]
    disclosure = await ensure_default_disclosure(db, ctx.workspace_id)
    env = Envelope(
        workspace_id=ctx.workspace_id,
        sender_id=ctx.user.id,
        title=title,
        email_subject=(f"请签署《{title}》"[:150] if title else ""),
        email_message="你好，请查收并完成签署。",
        status="draft",
        routing_mode="parallel",
        expire_days=p.defaultExpireDays,
        reminder_enabled=bool(p.defaultReminderEnabled and cfg.features.autoReminders),
        first_reminder_days=p.defaultFirstReminderDays,
        reminder_interval_days=p.defaultReminderIntervalDays,
        max_reminders=p.defaultMaxReminders,
        disclosure_version_id=disclosure.id,
        disclosure_sha256=disclosure.body_sha256,
    )
    db.add(env)
    await db.flush()
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.created", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request)
    await db.commit()
    return await envelope_detail(db, env)


@router.get("")
async def list_envelopes(
    request: Request,
    status: str | None = Query(default=None),
    q: str | None = Query(default=None),
    page: int = Query(default=1, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    page_size = min(page_size or cfg.params.listPageSize, 100)
    stmt = select(Envelope).where(Envelope.workspace_id == ctx.workspace_id, Envelope.deleted_at.is_(None))
    vis = visibility_clause(ctx.user.id, ctx.role, cfg)
    if vis is not None:
        stmt = stmt.where(vis)
    if status and status not in {"all", ""}:
        if status == "active":
            stmt = stmt.where(Envelope.status.in_(["sent", "delivered", "correcting"]))
        elif status == "expired":
            stmt = stmt.where(Envelope.status == "voided", Envelope.void_reason_code == "expired")
        else:
            stmt = stmt.where(Envelope.status == status)
    if q and q.strip():
        term = f"%{q.strip()}%"
        sub = select(EnvelopeRecipient.envelope_id).where(EnvelopeRecipient.email.ilike(term))
        stmt = stmt.where(or_(Envelope.title.ilike(term), Envelope.id.ilike(term), Envelope.id.in_(sub)))
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (
        await db.execute(stmt.order_by(Envelope.updated_at.desc()).offset((page - 1) * page_size).limit(page_size))
    ).scalars().all()
    items = []
    for env in rows:
        items.append(await envelope_brief(db, env))
    return {"items": items, "total": total, "page": page, "page_size": page_size, "pages": max(1, (total + page_size - 1) // page_size)}


@router.get("/{env_id}")
async def get_envelope(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    detail = await envelope_detail(db, env)
    # Throttle repeated view audits (artifact polling / refresh loops) to one per actor per minute.
    recent_view = (
        await db.execute(
            select(AuditLog.id)
            .where(
                AuditLog.workspace_id == ctx.workspace_id,
                AuditLog.action == "envelope.viewed",
                AuditLog.actor_type == "user",
                AuditLog.actor_id == ctx.user.id,
                AuditLog.resource_type == "envelope",
                AuditLog.resource_id == env.id,
                AuditLog.created_at >= utcnow() - timedelta(seconds=60),
            )
            .limit(1)
        )
    ).first()
    if recent_view is None:
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="envelope.viewed",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="envelope",
            resource_id=env.id,
            request=request,
            meta={
                "envelope_id": env.id,
                "envelope_title": env.title,
                "status": env.status,
                "role": ctx.role,
                "actor_name": ctx.user.name,
                "actor_email": ctx.user.email,
            },
        )
    await db.commit()
    return detail


def _clean_recipients(
    recipients_in: list[RecipientIn], old_code_hashes: dict[str, str | None] | None = None
) -> tuple[list[EnvelopeRecipient], list[dict]]:
    old_code_hashes = old_code_hashes or {}
    errors: list[dict] = []
    out: list[EnvelopeRecipient] = []
    seen: set[tuple[str, str, int]] = set()
    seen_ids: set[str] = set()
    for idx, r in enumerate(recipients_in):
        prefix = f"recipients.{idx}"
        rid = r.id if _is_uuid(r.id) and r.id not in seen_ids else new_id()
        seen_ids.add(rid)
        name = r.name.strip()
        email = r.email.strip().lower()
        if not name:
            errors.append({"path": f"{prefix}.name", "message": "姓名不能为空"})
        if not is_valid_email(email):
            errors.append({"path": f"{prefix}.email", "message": "邮箱格式不正确"})
        if not (1 <= r.routing_order <= 999):
            errors.append({"path": f"{prefix}.routing_order", "message": "顺序号需在 1–999 之间"})
        key = (r.role, email, r.routing_order)
        if key in seen:
            errors.append({"path": f"{prefix}.routing_order", "message": "同一顺序、同一角色下不能重复添加相同邮箱"})
        seen.add(key)
        code_hash: str | None = None
        if r.auth_method == "access_code":
            code_hash = old_code_hashes.get(rid)
            if r.access_code:
                if not CODE_RE.match(r.access_code):
                    errors.append({"path": f"{prefix}.access_code", "message": "访问码需为 6–12 位字母或数字"})
                else:
                    code_hash = hash_password(r.access_code)
            elif not code_hash:
                errors.append({"path": f"{prefix}.access_code", "message": "请设置 6–12 位访问码"})
        out.append(
            EnvelopeRecipient(
                id=rid,
                role=r.role,
                name=name or "未命名",
                email=email,
                routing_order=r.routing_order,
                auth_method=r.auth_method,
                access_code_hash=code_hash,
                status="pending",
            )
        )
    return out, errors


def _clean_fields(
    fields_in: list[FieldIn],
    docs: list[EnvelopeDocument],
    recipients: list[EnvelopeRecipient],
    cfg,
) -> tuple[list[EnvelopeField], list[dict]]:
    errors: list[dict] = []
    doc_map = {d.id: d for d in docs}
    rec_map = {r.id: r for r in recipients}
    out: list[EnvelopeField] = []
    seen_ids: set[str] = set()
    defs = cfg.fieldDefinitions
    for idx, f in enumerate(fields_in):
        prefix = f"fields.{idx}"
        fid = f.id if _is_uuid(f.id) and f.id not in seen_ids else new_id()
        seen_ids.add(fid)
        if f.type not in ALLOWED_FIELD_TYPES:
            errors.append({"path": f"{prefix}.type", "message": "未知字段类型"})
            continue
        if f.type == "attachment" and not cfg.features.attachments:
            errors.append({"path": f"{prefix}.type", "message": "附件字段当前已关闭"})
            continue
        doc = doc_map.get(f.document_id)
        if not doc:
            errors.append({"path": f"{prefix}.document_id", "message": "字段必须位于本信封的文档上"})
            continue
        rec = rec_map.get(f.recipient_id)
        if not rec:
            errors.append({"path": f"{prefix}.recipient_id", "message": "字段所属的参与方不存在，请先保存参与方后再放置字段"})
            continue
        if rec.role in NON_ACTION_ROLES:
            errors.append({"path": f"{prefix}.recipient_id", "message": "抄送人或需查看方不能分配字段"})
            continue
        if not (1 <= f.page_number <= doc.page_count):
            errors.append({"path": f"{prefix}.page_number", "message": "页码超出文档范围"})
        for key in ("x", "y", "width", "height"):
            val = getattr(f, key)
            if val < 0 or val > 1:
                errors.append({"path": f"{prefix}.{key}", "message": "坐标必须位于页面内（0–1）"})
        if f.width < 0.015 or f.height < 0.015:
            errors.append({"path": f"{prefix}.width", "message": "字段尺寸过小"})
        if f.x + f.width > 1.0001:
            errors.append({"path": f"{prefix}.width", "message": "字段超出页面边界"})
        elif f.y + f.height > 1.0001:
            errors.append({"path": f"{prefix}.height", "message": "字段超出页面边界"})
        options = [str(o).strip() for o in f.options if str(o).strip()]
        if f.type in {"radio", "dropdown"} and not options:
            options = list(defs[f.type].options) if f.type in defs else []
            if not options:
                errors.append({"path": f"{prefix}.options", "message": "单选/下拉字段至少需要一个选项"})
        validation = dict(f.validation or {})
        if "maxLength" in validation and validation["maxLength"] not in (None, ""):
            try:
                validation["maxLength"] = max(0, min(2000, int(validation["maxLength"])))
            except Exception:
                errors.append({"path": f"{prefix}.validation.maxLength", "message": "最大长度必须为数字"})
        pattern = str(validation.get("pattern") or "")
        if len(pattern) > 200:
            errors.append({"path": f"{prefix}.validation.pattern", "message": "正则长度不能超过 200"})
        if pattern:
            try:
                re.compile(pattern)
            except re.error:
                errors.append({"path": f"{prefix}.validation.pattern", "message": "正则表达式无效"})
        for bound_key in ("min", "max"):
            v = validation.get(bound_key)
            if v in (None, ""):
                validation[bound_key] = None
            else:
                try:
                    validation[bound_key] = float(v)
                except Exception:
                    errors.append({"path": f"{prefix}.validation.{bound_key}", "message": "需为数字"})
        if validation.get("min") is not None and validation.get("max") is not None and validation["min"] > validation["max"]:
            errors.append({"path": f"{prefix}.validation", "message": "最小值不能大于最大值"})
        required = True if f.type in {"signature", "initial", "date"} else bool(f.required)
        readonly = False if f.type in {"signature", "initial", "date"} else bool(f.readonly)
        label = (f.label or defs[f.type].label if f.type in defs else f.label or "字段")[:60]
        date_format = DEFAULT_DATE_FORMAT
        if f.type == "date":
            if f.date_format:
                if f.date_format not in DATE_FORMAT_VALUES:
                    errors.append({"path": f"{prefix}.date_format", "message": "日期格式不在可选范围内"})
                else:
                    date_format = f.date_format
            elif "date" in defs:
                date_format = normalize_date_format(getattr(defs["date"], "dateFormat", None))
        signature_style = DEFAULT_SIGNATURE_STYLE
        if f.type == "signature":
            if f.signature_style:
                if f.signature_style not in SIGNATURE_STYLE_VALUES:
                    errors.append({"path": f"{prefix}.signature_style", "message": "签名样式不在可选范围内"})
                else:
                    signature_style = f.signature_style
            elif "signature" in defs:
                signature_style = normalize_signature_style(getattr(defs["signature"], "signatureStyle", None))
        out.append(
            EnvelopeField(
                id=fid,
                document_id=doc.id,
                recipient_id=rec.id,
                type=f.type,
                page_number=f.page_number,
                x=round(f.x, 6),
                y=round(f.y, 6),
                width=round(f.width, 6),
                height=round(f.height, 6),
                required=required,
                readonly=readonly,
                label=label,
                placeholder=(f.placeholder or "")[:80],
                default_value=f.default_value,
                validation=validation,
                options=options,
                group_key=f.group_key,
                tab_order=int(f.tab_order or idx + 1),
                date_format=date_format,
                signature_style=signature_style,
            )
        )
    return out, errors


@router.patch("/{env_id}")
async def patch_envelope(env_id: str, payload: EnvelopePatchIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能直接修改草稿内容")
    if payload.version is not None and payload.version != env.version:
        raise AppError(409, "version_conflict", "信封已在其他页面更新，请刷新后再试")
    docs, old_rs, old_fields = await _load_children(db, env.id)
    if payload.title is not None:
        title = payload.title.strip()
        if not title:
            raise AppError(422, "validation_failed", "标题不能为空", [{"path": "title", "message": "标题不能为空"}])
        env.title = title[:150]
    if payload.email_subject is not None:
        env.email_subject = payload.email_subject.strip()[:150]
    if payload.email_message is not None:
        env.email_message = payload.email_message[:2000]
    if payload.expire_days is not None:
        env.expire_days = payload.expire_days
    if payload.reminder_enabled is not None:
        env.reminder_enabled = payload.reminder_enabled
    if payload.first_reminder_days is not None:
        env.first_reminder_days = payload.first_reminder_days
    if payload.reminder_interval_days is not None:
        env.reminder_interval_days = payload.reminder_interval_days
    if payload.max_reminders is not None:
        env.max_reminders = payload.max_reminders
    old_hashes = {r.id: r.access_code_hash for r in old_rs}
    new_recipients: list[EnvelopeRecipient] | None = None
    new_fields: list[EnvelopeField] | None = None
    if payload.recipients is not None:
        new_recipients, errors = _clean_recipients(payload.recipients, old_hashes)
        if errors:
            raise AppError(422, "validation_failed", "收件人信息校验未通过", errors)
    if payload.fields is not None:
        recs_for_fields = new_recipients if new_recipients is not None else old_rs
        new_fields, errors = _clean_fields(payload.fields, docs, recs_for_fields, cfg)
        if errors:
            raise AppError(422, "validation_failed", "草稿字段校验未通过", errors)
    if new_fields is not None:
        await db.execute(delete(EnvelopeField).where(EnvelopeField.envelope_id == env.id))
        await db.flush()
    preserved_fields: list[dict] = []
    if new_recipients is not None:
        if new_fields is None:
            keep_ids = {r.id for r in new_recipients}
            for f in old_fields:
                if f.recipient_id in keep_ids:
                    preserved_fields.append(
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
                            "required": f.required,
                            "readonly": f.readonly,
                            "label": f.label,
                            "placeholder": f.placeholder,
                            "default_value": f.default_value,
                            "validation": dict(f.validation or {}),
                            "options": list(f.options or []),
                            "group_key": f.group_key,
                            "tab_order": f.tab_order,
                            "date_format": f.date_format,
                            "signature_style": f.signature_style,
                        }
                    )
        await db.execute(delete(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env.id))
        await db.flush()
        for r in new_recipients:
            r.envelope_id = env.id
            r.status = "pending"
            db.add(r)
        await db.flush()
        # Recipient rows were replaced; recreate preserved fields (cascade deleted them) with the same ownership.
        for item in preserved_fields:
            data = dict(item)
            field_id = data.pop("id")
            db.add(EnvelopeField(id=field_id, envelope_id=env.id, **data))
        if preserved_fields:
            await db.flush()
    if new_fields is not None:
        for f in new_fields:
            f.envelope_id = env.id
            db.add(f)
        await db.flush()
    env.version += 1
    await db.commit()
    env = await _load_env(db, ctx, env_id)
    return await envelope_detail(db, env)


@router.delete("/{env_id}")
async def delete_draft(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_invalid_state", "只有草稿可以删除")
    from ..models import ObjectReference

    docs, _, _ = await _load_children(db, env.id)
    for d in docs:
        await db.execute(delete(ObjectReference).where(ObjectReference.owner_type == "envelope_document", ObjectReference.owner_id == d.id))
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.draft_deleted", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request)
    await db.delete(env)
    await db.commit()
    return {"ok": True}


@router.post("/{env_id}/documents")
async def upload_document(
    env_id: str,
    request: Request,
    file: UploadFile = File(...),
    display_name: str | None = Form(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    if not cfg.features.pdfUpload:
        raise AppError(403, "feature_disabled", "上传 PDF 功能当前已关闭")
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能修改文档")
    docs = (await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id))).scalars().all()
    max_docs = cfg.params.maxDocuments
    if len(docs) >= max_docs:
        raise AppError(422, "too_many_documents", f"最多上传 {max_docs} 份文档")
    max_bytes = int(cfg.params.maxUploadMb * 1024 * 1024)
    data = await file.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise AppError(413, "file_too_large", f"单份文档不能超过 {cfg.params.maxUploadMb:g} MB")
    if not data:
        raise AppError(422, "invalid_pdf", "文件为空")
    raw_name = (display_name or file.filename or "未命名文档.pdf").replace("\\", "/").split("/")[-1]
    clean_raw = re.sub(r"[\x00-\x1f\x7f]", "", raw_name).strip()[:200] or "未命名文档.pdf"
    ext = detect_ext(clean_raw)
    if ext not in SUPPORTED_UPLOAD_EXTS:
        raise AppError(422, "invalid_document_type", "仅支持 PDF、DOCX、PNG、JPG、WEBP 文档")
    if ext == "docx" and not cfg.features.documentConversion:
        raise AppError(422, "conversion_disabled", "DOCX 转换功能当前已关闭")
    if ext in IMAGE_TYPES and not cfg.features.documentConversion:
        raise AppError(422, "conversion_disabled", "图片转 PDF 功能当前已关闭")
    if not match_upload_magic(ext, data):
        raise AppError(422, "invalid_document", "文件内容与扩展名不匹配或文件已损坏")
    base_name = clean_raw.rsplit(".", 1)[0] if "." in clean_raw else clean_raw
    pdf_name = re.sub(r"[\x00-\x1f\x7f]", "", base_name).strip()[:196] + ".pdf"
    order_index = max((d.order_index for d in docs), default=0) + 1
    now = utcnow()
    source_sha: str | None = None
    source_mime: str | None = None
    conversion_status = "ready"
    conversion_error: str | None = None
    if ext == "pdf":
        try:
            normalized, page_count, page_sizes = normalize_pdf(data)
        except PdfError as exc:
            wording = {
                "pdf_password_protected": "暂不支持带密码的 PDF，请先解除保护",
                "pdf_page_count": "文档页数需在 1–500 页之间",
                "not_a_pdf": "请上传有效的 PDF 文件",
            }.get(str(exc), "PDF 解析失败，请确认文件未损坏")
            raise AppError(422, "invalid_pdf", wording)
        blob = await put_blob(db, normalized, "application/pdf")
    elif ext in IMAGE_TYPES:
        try:
            normalized, page_count, page_sizes = convert_image_to_pdf(data, ext)
        except PdfError as exc:
            raise AppError(422, "image_convert_failed", "图片解析失败，请确认文件未损坏或尺寸过大")
        source_blob = await put_blob(db, data, IMAGE_TYPES[ext])
        source_sha = source_blob.sha256
        source_mime = IMAGE_TYPES[ext]
        blob = await put_blob(db, normalized, "application/pdf")
    else:
        source_blob = await put_blob(db, data, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        source_sha = source_blob.sha256
        source_mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        normalized, page_count, page_sizes = data, 1, []
        conversion_status = "converting"
        blob = source_blob
    if conversion_status == "ready":
        doc = EnvelopeDocument(
            envelope_id=env.id,
            blob_sha256=blob.sha256,
            display_name=pdf_name or "未命名文档.pdf",
            order_index=order_index,
            page_count=page_count,
            page_sizes=page_sizes,
            size_bytes=blob.size_bytes,
            source_blob_sha256=source_sha,
            source_filename=clean_raw if source_sha else None,
            source_mime=source_mime,
            conversion_status="ready",
        )
        db.add(doc)
        await db.flush()
        add_reference(db, blob.sha256, "envelope_document", doc.id)
        if source_sha:
            add_reference(db, source_sha, "envelope_document_source", doc.id)
    else:
        doc = EnvelopeDocument(
            envelope_id=env.id,
            blob_sha256=source_sha or "",
            display_name=pdf_name or "未命名文档.pdf",
            order_index=order_index,
            page_count=1,
            page_sizes=[],
            size_bytes=len(data),
            source_blob_sha256=source_sha,
            source_filename=clean_raw,
            source_mime=source_mime,
            conversion_status="converting",
            conversion_error=None,
        )
        db.add(doc)
        await db.flush()
        add_reference(db, source_sha or "", "envelope_document_source", doc.id)
        db.add(
            Job(
                kind="convert_document",
                payload={"document_id": doc.id, "envelope_id": env.id, "blob_sha256": source_sha},
                status="queued",
            )
        )
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="document.uploaded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={"document_id": doc.id, "filename": clean_raw, "conversion_status": doc.conversion_status},
    )
    env.version += 1
    await db.commit()
    await db.refresh(doc)
    return {"document": doc_dict(doc), "version": env.version}


@router.delete("/{env_id}/documents/{doc_id}")
async def delete_document(env_id: str, doc_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能修改文档")
    doc = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.id == doc_id, EnvelopeDocument.envelope_id == env.id))
    ).scalar_one_or_none()
    if not doc:
        raise AppError(404, "not_found", "文档不存在")
    await db.execute(delete(EnvelopeField).where(EnvelopeField.document_id == doc.id))
    from ..models import ObjectReference

    await db.execute(
        delete(ObjectReference).where(
            ObjectReference.owner_type.in_(["envelope_document", "envelope_document_source"]),
            ObjectReference.owner_id == doc.id,
        )
    )
    await db.delete(doc)
    env.version += 1
    await db.commit()
    return {"ok": True, "version": env.version}


@router.post("/{env_id}/documents/reorder")
async def reorder_documents(env_id: str, request: Request, payload: dict = Body(...), db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能调整文档顺序")
    ids = payload.get("document_ids")
    if not isinstance(ids, list):
        raise AppError(422, "validation_failed", "document_ids 必须为数组")
    docs = list((await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id == env.id))).scalars().all())
    if set(ids) != {d.id for d in docs} or len(ids) != len(docs):
        raise AppError(422, "validation_failed", "文档列表已变化，请刷新后重试")
    doc_map = {d.id: d for d in docs}
    for idx, did in enumerate(ids, start=1):
        doc_map[did].order_index = idx
    env.version += 1
    await db.commit()
    return {"ok": True, "version": env.version}


@router.post("/{env_id}/documents/{doc_id}/retry-conversion")
async def retry_document_conversion(env_id: str, doc_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    if not cfg.features.documentConversion:
        raise AppError(403, "feature_disabled", "文档转换功能当前已关闭")
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能重新转换文档")
    doc = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.id == doc_id, EnvelopeDocument.envelope_id == env.id))
    ).scalar_one_or_none()
    if not doc:
        raise AppError(404, "not_found", "文档不存在")
    if doc.conversion_status != "failed":
        raise AppError(409, "conversion_not_failed", "仅转换失败的文档可以重试")
    if not doc.source_blob_sha256:
        raise AppError(409, "conversion_unavailable", "缺少源文件，无法重试，请重新上传")
    doc.conversion_status = "converting"
    doc.conversion_error = None
    db.add(
        Job(
            kind="convert_document",
            payload={"document_id": doc.id, "envelope_id": env.id, "blob_sha256": doc.source_blob_sha256},
            status="queued",
        )
    )
    env.version += 1
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="document.conversion_retried",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="document",
        resource_id=doc.id,
        request=request,
    )
    await db.commit()
    await db.refresh(doc)
    return {"document": doc_dict(doc), "version": env.version}


@router.get("/{env_id}/documents/{doc_id}/file")
async def get_document_file(
    env_id: str,
    doc_id: str,
    request: Request,
    download: bool = Query(default=False),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    doc = (
        await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.id == doc_id, EnvelopeDocument.envelope_id == env.id))
    ).scalar_one_or_none()
    if not doc:
        raise AppError(404, "not_found", "文档不存在")
    if doc.conversion_status != "ready":
        if doc.conversion_status == "failed":
            raise AppError(409, "document_conversion_failed", "文档转换失败，请重试或重新上传")
        raise AppError(409, "document_converting", "文档正在转换为 PDF，请稍候")
    data = await get_blob_bytes(db, doc.blob_sha256)
    disposition = "attachment" if download else "inline"
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="document.downloaded" if download else "document.viewed",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="document",
        resource_id=doc.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "document_id": doc.id,
            "document_name": doc.display_name,
            "filename": doc.display_name,
            "sha256": doc.blob_sha256,
            "size_bytes": len(data),
            "download": bool(download),
            "disposition": disposition,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    from urllib.parse import quote

    headers = {
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(doc.display_name)}",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    }
    return Response(content=data, media_type="application/pdf", headers=headers)


def _identity_policy_errors(cfg, recipients) -> list[dict]:
    """R4-D2: enforce the workspace minimum verification level for action participants."""
    errors: list[dict] = []
    if not cfg.features.identityPolicy:
        return errors
    level = int(cfg.params.signerAuthMinLevel or 0)
    if level <= 0:
        return errors
    for idx, r in enumerate(recipients):
        if r.role not in ACTION_ROLES:
            continue
        if level >= 2 and r.auth_method != "email_otp":
            errors.append({"path": f"recipients.{idx}.auth_method", "message": f"当前核验策略要求行动参与方使用邮箱验证码（{r.name}）"})
        elif level == 1 and r.auth_method == "none":
            errors.append({"path": f"recipients.{idx}.auth_method", "message": f"当前核验策略要求行动参与方至少启用访问码或邮箱验证码（{r.name}）"})
    return errors


def _validate_for_send(cfg, env: Envelope, docs: list[EnvelopeDocument], recipients: list[EnvelopeRecipient], fields: list[EnvelopeField]) -> tuple[list[dict], list[dict]]:
    errors: list[dict] = []
    warnings: list[dict] = []
    p = cfg.params
    if not docs:
        errors.append({"path": "documents", "message": "至少上传一份 PDF 文档"})
    if len(docs) > p.maxDocuments:
        errors.append({"path": "documents", "message": f"最多上传 {p.maxDocuments} 份文档"})
    for idx, d in enumerate(docs):
        if d.conversion_status == "converting":
            errors.append({"path": f"documents.{idx}", "message": "有文档正在转换为 PDF，请稍候"})
        elif d.conversion_status == "failed":
            errors.append({"path": f"documents.{idx}", "message": "有文档转换失败，请重试或重新上传"})
    if not env.title.strip():
        errors.append({"path": "title", "message": "信封名称不能为空，请先填写信封名称"})
    if not env.email_subject.strip():
        errors.append({"path": "email_subject", "message": "邮件主题不能为空"})
    if not (1 <= env.expire_days <= 999):
        errors.append({"path": "expire_days", "message": "有效天数需在 1–999 之间"})
    if cfg.features.autoReminders and env.reminder_enabled:
        if env.first_reminder_days >= env.expire_days:
            errors.append({"path": "first_reminder_days", "message": "首次提醒天数必须小于有效天数"})
        if env.reminder_interval_days < 0:
            errors.append({"path": "reminder_interval_days", "message": "提醒间隔不能为负数"})
        if env.max_reminders < 1:
            errors.append({"path": "max_reminders", "message": "最多提醒次数至少为 1"})
    action = [r for r in recipients if r.role in ACTION_ROLES]
    if not action:
        errors.append({"path": "recipients", "message": "至少添加一位参与方（签署人、审阅人或审批人）"})
    if any(r.role == "approver" for r in recipients) and not cfg.features.approverRole:
        errors.append({"path": "recipients", "message": "审批人角色当前已关闭"})
    if any(r.role == "certified_delivery" for r in recipients) and not cfg.features.certifiedDelivery:
        errors.append({"path": "recipients", "message": "需查看（送达证明）角色当前已关闭"})
    for idx, r in enumerate(recipients):
        if not is_valid_email(r.email):
            errors.append({"path": f"recipients.{idx}.email", "message": f"{r.name} 的邮箱格式不正确"})
        if r.auth_method == "access_code":
            if not cfg.features.accessCode:
                errors.append({"path": f"recipients.{idx}.auth_method", "message": "访问码验证当前已关闭"})
            if not r.access_code_hash:
                errors.append({"path": f"recipients.{idx}.access_code", "message": f"{r.name} 尚未设置访问码"})
        if r.auth_method == "email_otp" and not cfg.features.emailOtp:
            errors.append({"path": f"recipients.{idx}.auth_method", "message": "邮箱验证码验证当前已关闭"})
    errors.extend(_identity_policy_errors(cfg, recipients))
    doc_map = {d.id: d for d in docs}
    rec_map = {r.id: r for r in recipients}
    signature_by_rec: dict[str, int] = {}
    pages: dict[tuple[str, int], list[EnvelopeField]] = {}
    for idx, f in enumerate(fields):
        doc = doc_map.get(f.document_id)
        rec = rec_map.get(f.recipient_id)
        if not doc or not rec:
            errors.append({"path": f"fields.{idx}", "message": "字段归属无效，请删除后重新放置"})
            continue
        if rec.role in NON_ACTION_ROLES:
            errors.append({"path": f"fields.{idx}", "message": "抄送人或需查看方不能拥有字段"})
        if f.type not in ALLOWED_FIELD_TYPES:
            errors.append({"path": f"fields.{idx}", "message": "字段类型无效"})
        if f.type == "attachment" and not cfg.features.attachments:
            errors.append({"path": f"fields.{idx}", "message": "附件字段当前已关闭"})
        if not (1 <= f.page_number <= doc.page_count):
            errors.append({"path": f"fields.{idx}.page_number", "message": "字段页码超出文档范围"})
        if f.x < 0 or f.y < 0 or f.x + f.width > 1.0001 or f.y + f.height > 1.0001:
            errors.append({"path": f"fields.{idx}", "message": "字段超出页面边界"})
        if f.type in {"radio", "dropdown"} and not f.options:
            errors.append({"path": f"fields.{idx}.options", "message": "单选/下拉字段需要至少一个选项"})
        if f.type == "signature":
            signature_by_rec[f.recipient_id] = signature_by_rec.get(f.recipient_id, 0) + 1
        pages.setdefault((f.document_id, f.page_number), []).append(f)
    # Unified per-participant rule: every signing party (signer / reviewer / approver)
    # must own at least one signature field in the document. CC / certified delivery are exempt.
    for idx, r in enumerate(recipients):
        if r.role in ACTION_ROLES and signature_by_rec.get(r.id, 0) == 0:
            label = ROLE_LABELS.get(r.role, r.role)
            errors.append({"path": f"recipients.{idx}.fields", "message": f"请为{label} {r.name} 至少放置一个签名字段"})
    overlap_count = 0
    for key, items in pages.items():
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                a, b = items[i], items[j]
                ix = min(a.x + a.width, b.x + b.width) - max(a.x, b.x)
                iy = min(a.y + a.height, b.y + b.height) - max(a.y, b.y)
                if ix > 0.005 and iy > 0.005:
                    overlap_count += 1
    if overlap_count:
        warnings.append({"path": "fields", "message": f"检测到 {overlap_count} 处字段重叠，可能影响阅读或填写"})
    return errors, warnings


@router.post("/{env_id}/send")
async def send_envelope(env_id: str, payload: SendIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_invalid_state", "只有草稿可以发送")
    if payload.version is not None and payload.version != env.version:
        raise AppError(409, "version_conflict", "信封已更新，请刷新后重试")
    docs, recipients, fields = await _load_children(db, env.id)
    errors, warnings = _validate_for_send(cfg, env, docs, recipients, fields)
    if errors:
        raise AppError(422, "validation_failed", "发送前检查未通过", errors)
    if warnings and not payload.acknowledge_warnings:
        raise AppError(422, "warnings_unacknowledged", "存在提醒项，请确认后发送", warnings)
    detail, codes = await dispatch_envelope(
        db,
        cfg,
        env,
        docs,
        recipients,
        fields,
        actor_id=ctx.user.id,
        request=request,
        access_codes=payload.access_codes,
    )
    detail["access_codes"] = codes
    return detail


@router.post("/{env_id}/resend")
async def resend_envelope(env_id: str, payload: ResendIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status not in {"sent", "delivered"}:
        raise AppError(409, "envelope_invalid_state", "当前状态不能重发邀请")
    _, recipients, _ = await _load_children(db, env.id)
    order = next_action_order(recipients)
    candidates = [r for r in recipients if r.status in {"sent", "viewed"} and r.role in ACTION_ROLES and r.routing_order == order]
    if payload.recipient_ids:
        wanted = set(payload.recipient_ids)
        candidates = [r for r in candidates if r.id in wanted]
    now = utcnow()
    sent_to: list[str] = []
    sent_ids: list[str] = []
    too_soon: list[str] = []
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    for r in candidates:
        if r.last_notified_at and (now - r.last_notified_at).total_seconds() < 60:
            too_soon.append(r.email)
            continue
        await queue_recipient_email(db, cfg, env, r, "invitation", sender_name=sender_name)
        sent_to.append(r.email)
        sent_ids.append(r.id)
    if not sent_to:
        if too_soon:
            raise AppError(429, "resend_too_soon", "60 秒内已发送过，请稍后再试")
        raise AppError(409, "no_recipient_to_resend", "当前没有可重发的收件人")
    await append_event(
        db,
        env,
        "envelope.resent",
        actor_type="sender",
        actor_id=ctx.user.id,
        payload={"recipient_ids": sent_ids, "source": "manual"},
    )
    env.version += 1
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.resent", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request)
    await db.commit()
    detail = await envelope_detail(db, env)
    detail["resent_to"] = sent_to
    detail["skipped_too_soon"] = too_soon
    return detail


async def _queue_terminal_notifications(
    db: AsyncSession, cfg, env: Envelope, recipients: list[EnvelopeRecipient], template: str, extra: dict
) -> None:
    sender = await db.get(User, env.sender_id)
    sender_name = sender.name if sender else "发件人"
    for r in recipients:
        if r.status == "declined":
            continue
        await queue_email(
            db,
            cfg,
            workspace_id=env.workspace_id,
            envelope_id=env.id,
            recipient_id=r.id,
            to_email=r.email,
            to_name=r.name,
            template=template,
            link="",
            variables={
                "senderName": sender_name,
                "title": env.title,
                "expiresAt": dt(env.expires_at) or "—",
                "time": now_iso(),
                **extra,
            },
        )


@router.post("/{env_id}/void")
async def void_envelope(env_id: str, payload: VoidIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status not in {"sent", "delivered", "correcting"}:
        raise AppError(409, "envelope_invalid_state", "当前状态不能作废")
    reason = payload.reason.strip()
    if len(reason) < 10:
        raise AppError(422, "validation_failed", "作废原因至少 10 个字", [{"path": "reason", "message": "作废原因至少 10 个字"}])
    _, recipients, _ = await _load_children(db, env.id)
    now = utcnow()
    for r in recipients:
        if r.status not in {"completed", "declined", "cancelled"}:
            r.status = "cancelled"
            await revoke_recipient_tokens(db, r.id)
    env.status = "voided"
    env.void_reason_code = "sender_voided"
    env.void_reason = reason
    env.voided_at = now
    env.resume_status = None
    env.correction_started_at = None
    env.next_reminder_at = None
    env.version += 1
    await append_event(
        db,
        env,
        "envelope.voided",
        actor_type="sender",
        actor_id=ctx.user.id,
        payload={"reason_code": "sender_voided", "reason": reason},
    )
    await _queue_terminal_notifications(db, cfg, env, recipients, "voided", {"reason": reason})
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.voided", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request)
    await db.commit()
    return await envelope_detail(db, env)


@router.post("/{env_id}/correction/start")
async def correction_start(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status not in {"sent", "delivered"}:
        raise AppError(409, "envelope_invalid_state", "当前状态不能发起更正")
    env.resume_status = env.status
    env.status = "correcting"
    env.correction_started_at = utcnow()
    env.version += 1
    await append_event(db, env, "envelope.correction_started", actor_type="sender", actor_id=ctx.user.id, payload={"resume_status": env.resume_status})
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.correction_started", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request)
    await db.commit()
    return await envelope_detail(db, env)


@router.post("/{env_id}/correction/cancel")
async def correction_cancel(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "correcting":
        raise AppError(409, "envelope_invalid_state", "信封当前不在更正状态")
    resume = env.resume_status or "sent"
    env.status = resume
    env.resume_status = None
    env.correction_started_at = None
    env.version += 1
    await append_event(db, env, "envelope.correction_cancelled", actor_type="sender", actor_id=ctx.user.id, payload={"reason": "manual"})
    await db.commit()
    return await envelope_detail(db, env)


@router.put("/{env_id}/correction")
async def correction_save(env_id: str, payload: CorrectionIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "correcting":
        raise AppError(409, "envelope_invalid_state", "信封当前不在更正状态")
    if payload.version is not None and payload.version != env.version:
        raise AppError(409, "version_conflict", "信封已更新，请刷新后重试")
    docs, old_rs, fields = await _load_children(db, env.id)
    old_map = {r.id: r for r in old_rs}
    incoming_ids = {r.id for r in payload.recipients if r.id}
    errors: list[dict] = []
    # Completed / declined recipients are immutable and must be preserved
    for r in old_rs:
        if r.status in {"completed", "declined"}:
            inc = next((x for x in payload.recipients if x.id == r.id), None)
            if not inc:
                errors.append({"path": "recipients", "message": f"已完成或已拒绝的参与方 {r.name} 不可移除"})
            elif (
                inc.role != r.role
                or inc.name.strip() != r.name
                or inc.email.strip().lower() != r.email
                or inc.routing_order != r.routing_order
                or inc.auth_method != r.auth_method
            ):
                errors.append({"path": f"recipients.{inc.id}", "message": f"已完成或已拒绝的参与方 {r.name} 不可修改"})
    for idx, inc in enumerate(payload.recipients):
        if inc.id and inc.id in old_map:
            old = old_map[inc.id]
            if old.status in {"completed", "declined", "cancelled"}:
                continue
            if inc.role != old.role:
                errors.append({"path": f"recipients.{idx}.role", "message": "更正时不可修改已有参与方的角色"})
        else:
            if inc.role == "signer":
                errors.append({"path": f"recipients.{idx}.role", "message": "更正中不支持新增签署人；如需新增请作废并新建信封"})
            elif inc.role == "approver" and not cfg.features.approverRole:
                errors.append({"path": f"recipients.{idx}.role", "message": "审批人角色当前已关闭"})
            elif inc.role == "certified_delivery" and not cfg.features.certifiedDelivery:
                errors.append({"path": f"recipients.{idx}.role", "message": "需查看（送达证明）角色当前已关闭"})
    if errors:
        raise AppError(422, "validation_failed", "更正内容校验未通过", errors)

    old_hashes = {r.id: r.access_code_hash for r in old_rs}
    cleaned, errors = _clean_recipients(payload.recipients, old_hashes)
    if errors:
        raise AppError(422, "validation_failed", "更正内容校验未通过", errors)
    # enforce same role for existing editable recipients
    for c in cleaned:
        old = old_map.get(c.id)
        if old and old.status in {"pending", "sent", "viewed"} and c.role != old.role:
            raise AppError(422, "validation_failed", "更正时不可修改已有参与方的角色", [{"path": "recipients", "message": "不可修改角色"}])
    action = [r for r in cleaned if r.role in ACTION_ROLES]
    if not action:
        raise AppError(
            422,
            "validation_failed",
            "更正后至少保留一位参与方（签署人、审阅人或审批人）",
            [{"path": "recipients", "message": "至少保留一位参与方（签署人、审阅人或审批人）"}],
        )
    policy_errors = _identity_policy_errors(cfg, cleaned)
    if policy_errors:
        raise AppError(422, "validation_failed", "更正内容不符合身份核验策略", policy_errors)
    # Per-participant field gate must also hold after correction (e.g. after removing recipients/fields).
    cleaned_ids = {c.id for c in cleaned}
    removed_ids = {old.id for old in old_rs if old.status not in {"completed", "declined", "cancelled"} and old.id not in cleaned_ids}
    remaining_fields = [f for f in fields if f.recipient_id not in removed_ids]
    field_errors: list[dict] = []
    for idx, r in enumerate(cleaned):
        if r.role in ACTION_ROLES and not any(f.recipient_id == r.id and f.type == "signature" for f in remaining_fields):
            label = ROLE_LABELS.get(r.role, r.role)
            field_errors.append({"path": f"recipients.{idx}.fields", "message": f"请为{label} {r.name} 至少保留一个签名字段"})
    if field_errors:
        raise AppError(422, "validation_failed", "更正内容字段校验未通过", field_errors)

    now = utcnow()
    new_map = {c.id: c for c in cleaned}
    changes: list[dict] = []
    credential_changed: set[str] = set()
    # Removed editable recipients
    for old in old_rs:
        if old.status in {"completed", "declined", "cancelled"}:
            continue
        if old.id not in new_map:
            old.status = "cancelled"
            await revoke_recipient_tokens(db, old.id)
            fields_to_delete = [f for f in fields if f.recipient_id == old.id]
            for f in fields_to_delete:
                await db.delete(f)
            changes.append({"recipient_id": old.id, "action": "removed", "before": {"name": old.name, "email": old.email, "role": old.role}})
    # Delete fields of removed recipients first
    await db.flush()
    # Apply editable recipients. final_rs holds the real ORM rows used for routing below.
    final_rs: list[EnvelopeRecipient] = []
    for inc in cleaned:
        old = old_map.get(inc.id)
        if old is None:
            inc.envelope_id = env.id
            inc.status = "pending"
            db.add(inc)
            final_rs.append(inc)
            changes.append({"recipient_id": inc.id, "action": "added", "after": {"name": inc.name, "email": inc.email, "role": inc.role, "routing_order": inc.routing_order}})
            continue
        if old.status in {"completed", "declined", "cancelled"}:
            final_rs.append(old)
            continue
        before = {"name": old.name, "email": old.email, "routing_order": old.routing_order, "auth_method": old.auth_method}
        after = {"name": inc.name, "email": inc.email, "routing_order": inc.routing_order, "auth_method": inc.auth_method}
        cred_changed = (
            old.email != inc.email
            or old.auth_method != inc.auth_method
            or (inc.access_code_hash is not None and old.access_code_hash != inc.access_code_hash)
            or (old.auth_method == "access_code" and inc.auth_method == "access_code" and inc.access_code_hash != old.access_code_hash and inc.access_code_hash is not None)
        )
        if before != after or cred_changed:
            old.name = inc.name
            old.email = inc.email
            old.routing_order = inc.routing_order
            old.auth_method = inc.auth_method
            old.access_code_hash = inc.access_code_hash
            changes.append({"recipient_id": old.id, "action": "updated", "before": before, "after": after})
        if cred_changed:
            credential_changed.add(old.id)
            await revoke_recipient_tokens(db, old.id)
            old.status = "pending"
            old.viewed_at = None
            old.auth_fail_count = 0
            old.auth_locked_until = None
            old.last_notified_at = None
            old.completed_at = None
        final_rs.append(old)
    await db.flush()
    all_rs = final_rs
    # Update fields count check: all fields still belong to existing recipients
    env.status = "sent"
    env.correction_started_at = None
    env.resume_status = None
    env.version += 1
    if env.reminder_enabled and env.expires_at and env.expires_at > now:
        env.reminder_count = 0
        env.next_reminder_at = now + timedelta(days=env.first_reminder_days)
        if env.next_reminder_at >= env.expires_at:
            env.next_reminder_at = None
    await append_event(
        db,
        env,
        "envelope.corrected",
        actor_type="sender",
        actor_id=ctx.user.id,
        payload={"changes": changes, "added_recipient_ids": [c["recipient_id"] for c in changes if c["action"] == "added"]},
    )
    # Recompute routing from current pending/active state
    target = next_action_order(all_rs)
    if target is None:
        await complete_envelope(db, cfg, env, all_rs, now)
    else:
        from ..envelope_service import _activate_group, _send_cc_before

        sender = await db.get(User, env.sender_id)
        sender_name = sender.name if sender else "发件人"
        # Any active unfinished recipient whose order is after target becomes pending again
        for r in all_rs:
            if r.role in ACTION_ROLES and r.status in {"sent", "viewed"} and r.routing_order > target:
                r.status = "pending"
        await _send_cc_before(db, cfg, env, all_rs, target, sender_name)
        await _activate_group(db, cfg, env, all_rs, target, sender_name)
        await refresh_delivered(db, env, all_rs, now)
    add_audit(db, workspace_id=ctx.workspace_id, action="envelope.corrected", actor_type="user", actor_id=ctx.user.id, resource_type="envelope", resource_id=env.id, request=request, meta={"changes": len(changes)})
    await db.commit()
    return await envelope_detail(db, env)


READING_ATTACHMENT_TYPES: dict[str, str] = {
    "pdf": "application/pdf",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "txt": "text/plain",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


def _match_reading_magic(ext: str, data: bytes) -> bool:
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


@router.post("/{env_id}/reading-attachments")
async def upload_reading_attachment(
    env_id: str,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    if not cfg.features.readingAttachments:
        raise AppError(404, "not_found", "阅读附件功能未启用")
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能修改阅读附件")
    existing = (
        await db.execute(select(EnvelopeReadingAttachment).where(EnvelopeReadingAttachment.envelope_id == env.id))
    ).scalars().all()
    max_count = int(cfg.params.maxReadingAttachments or 10)
    if len(existing) >= max_count:
        raise AppError(422, "too_many_reading_attachments", f"最多上传 {max_count} 个阅读附件")
    max_bytes = int(cfg.params.maxReadingAttachmentMb or 10) * 1024 * 1024
    data = await file.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise AppError(413, "attachment_too_large", f"单个阅读附件不能超过 {cfg.params.maxReadingAttachmentMb}MB")
    if not data:
        raise AppError(422, "attachment_empty", "附件内容为空")
    raw_name = (file.filename or "attachment").replace("\\", "/").split("/")[-1]
    clean_name = re.sub(r"[\x00-\x1f\x7f]", "", raw_name).strip()[:240] or "attachment"
    ext = clean_name.rsplit(".", 1)[-1].lower() if "." in clean_name else ""
    if ext not in READING_ATTACHMENT_TYPES:
        raise AppError(422, "attachment_type_invalid", "不支持的阅读附件类型，仅允许 PDF、DOCX、PNG、JPG、WEBP、TXT")
    if not _match_reading_magic(ext, data):
        raise AppError(422, "attachment_type_invalid", "附件内容与扩展名不匹配或文件已损坏")
    if cfg.features.attachmentScanning:
        try:
            scan_status, detail = await scan_bytes(data)
        except Exception:  # noqa: BLE001
            raise AppError(503, "scan_unavailable", "附件安全扫描服务暂不可用，请稍后重试")
        if scan_status != "clean":
            raise AppError(422, "attachment_infected", "阅读附件未通过安全扫描，已拒绝上传")
    mime = READING_ATTACHMENT_TYPES[ext]
    blob = await put_blob(db, data, mime)
    now = utcnow()
    att = EnvelopeReadingAttachment(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        envelope_id=env.id,
        blob_sha256=blob.sha256,
        original_name=clean_name,
        mime=mime,
        size_bytes=len(data),
        scan_status="clean",
        scan_detail=None,
        scanned_at=now if cfg.features.attachmentScanning else None,
        uploaded_by=ctx.user.id,
    )
    db.add(att)
    await db.flush()
    add_reference(db, blob.sha256, "envelope_reading_attachment", att.id)
    env.version += 1
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="reading_attachment.uploaded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="reading_attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "attachment_id": att.id,
            "filename": att.original_name,
            "mime": att.mime,
            "size_bytes": att.size_bytes,
            "sha256": att.blob_sha256,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    return {"attachment": reading_attachment_dict(att, env.id), "version": env.version}


@router.delete("/{env_id}/reading-attachments/{attachment_id}")
async def delete_reading_attachment(
    env_id: str,
    attachment_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "信封已发送，不能删除阅读附件")
    att = (
        await db.execute(
            select(EnvelopeReadingAttachment).where(
                EnvelopeReadingAttachment.id == attachment_id,
                EnvelopeReadingAttachment.envelope_id == env.id,
                EnvelopeReadingAttachment.workspace_id == ctx.workspace_id,
            )
        )
    ).scalar_one_or_none()
    if not att:
        raise AppError(404, "not_found", "阅读附件不存在")
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="reading_attachment.deleted",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="reading_attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "attachment_id": att.id,
            "filename": att.original_name,
            "sha256": att.blob_sha256,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.execute(
        delete(ObjectReference).where(
            ObjectReference.owner_type == "envelope_reading_attachment",
            ObjectReference.owner_id == att.id,
        )
    )
    await db.delete(att)
    env.version += 1
    await db.commit()
    return {"ok": True, "version": env.version}


@router.get("/{env_id}/reading-attachments/{attachment_id}/file")
async def download_reading_attachment(
    env_id: str,
    attachment_id: str,
    request: Request,
    download: bool = Query(default=False),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.readingAttachments:
        raise AppError(404, "not_found", "阅读附件功能未启用")
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    att = (
        await db.execute(
            select(EnvelopeReadingAttachment).where(
                EnvelopeReadingAttachment.id == attachment_id,
                EnvelopeReadingAttachment.envelope_id == env.id,
                EnvelopeReadingAttachment.workspace_id == ctx.workspace_id,
            )
        )
    ).scalar_one_or_none()
    if not att:
        raise AppError(404, "not_found", "阅读附件不存在")
    if att.scan_status != "clean":
        raise AppError(403, "attachment_rejected", "阅读附件未通过安全扫描")
    data = await get_blob_bytes(db, att.blob_sha256)
    disposition = "attachment" if download or att.mime not in {"application/pdf", "image/png", "image/jpeg", "image/webp", "text/plain"} else "inline"
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="reading_attachment.downloaded" if download else "reading_attachment.viewed",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="reading_attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "attachment_id": att.id,
            "filename": att.original_name,
            "mime": att.mime,
            "sha256": att.blob_sha256,
            "size_bytes": att.size_bytes,
            "download": bool(download),
            "disposition": disposition,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    from urllib.parse import quote

    return Response(
        content=data,
        media_type=att.mime,
        headers={
            "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(att.original_name)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/{env_id}/attachments/{attachment_id}")
async def download_envelope_attachment(
    env_id: str, attachment_id: str, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    att = (
        await db.execute(
            select(EnvelopeAttachment).where(
                EnvelopeAttachment.id == attachment_id,
                EnvelopeAttachment.envelope_id == env.id,
                EnvelopeAttachment.workspace_id == ctx.workspace_id,
            )
        )
    ).scalar_one_or_none()
    if not att:
        raise AppError(404, "not_found", "附件不存在")
    if att.scan_status != "clean":
        if att.scan_status in {"pending", "scanning"}:
            raise AppError(409, "attachment_scanning", "附件正在安全扫描，请稍候")
        raise AppError(403, "attachment_rejected", "附件未通过安全扫描")
    data = await get_blob_bytes(db, att.blob_sha256)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="attachment.downloaded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="attachment",
        resource_id=att.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "attachment_id": att.id,
            "field_id": att.field_id,
            "filename": att.original_name,
            "mime": att.mime,
            "sha256": att.blob_sha256,
            "size_bytes": att.size_bytes,
            "download": True,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    from urllib.parse import quote

    return Response(
        content=data,
        media_type=att.mime,
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(att.original_name)}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/{env_id}/artifacts/{kind}")
async def download_artifact(env_id: str, kind: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    if kind not in {"combined_pdf", "certificate_pdf"}:
        raise AppError(404, "not_found", "产物不存在")
    cfg = (await load_config(db)).config
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    artifact = (
        await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id, EnvelopeArtifact.kind == kind))
    ).scalar_one_or_none()
    if not artifact:
        if env.status == "completed":
            raise AppError(409, "artifact_not_ready", "副本正在生成，请稍候刷新")
        raise AppError(404, "not_found", "信封尚未完成，暂无副本")
    data = await get_blob_bytes(db, artifact.blob_sha256)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="artifact.downloaded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type=f"artifact:{kind}",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "kind": kind,
            "filename": artifact.filename,
            "sha256": artifact.blob_sha256,
            "size_bytes": artifact.size_bytes,
            "download": True,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    from urllib.parse import quote

    headers = {
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(artifact.filename)}",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    }
    return Response(content=data, media_type="application/pdf", headers=headers)


@router.post("/{env_id}/artifacts/retry")
async def retry_artifacts(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_sender(ctx, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    await require_step_up(request, ctx, db, cfg)
    if env.purged_at is not None:
        raise AppError(409, "envelope_purged", "信封内容已按留存策略清理，无法重建产物")
    if env.status != "completed":
        raise AppError(409, "envelope_invalid_state", "只有已完成的信封可以重试生成副本")
    arts = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))).scalars().all()
    legacy = False
    if len(arts) >= 2:
        combined = next((a for a in arts if a.kind == "combined_pdf"), None)
        if combined:
            try:
                raw = await get_blob_bytes(db, combined.blob_sha256)
                legacy = not bool(verify_pdf_signature(raw).get("valid"))
            except Exception:  # noqa: BLE001
                legacy = False
        if not legacy:
            return {"queued": False, "message": "产物已存在"}
    db.add(Job(kind="generate_artifacts", payload={"envelope_id": env.id, "force": legacy}, status="queued"))
    add_audit(
        db,
        workspace_id=env.workspace_id,
        action="artifact.regenerate_requested",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={"force": legacy, "envelope_title": env.title},
    )
    await db.commit()
    return {"queued": True, "regenerate": legacy}


@router.post("/{env_id}/legal-hold")
async def set_legal_hold(env_id: str, payload: LegalHoldIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "retention.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    reason = payload.reason.strip()
    if len(reason) < 3:
        raise AppError(422, "validation_failed", "请填写保全原因", [{"path": "reason", "message": "至少 3 个字符"}])
    now = utcnow()
    env.legal_hold = True
    env.legal_hold_reason = reason
    env.legal_hold_set_at = now
    env.legal_hold_set_by = ctx.user.id
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="envelope.legal_hold_set",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={"reason": reason},
    )
    await db.commit()
    return {
        "ok": True,
        "legal_hold": True,
        "legal_hold_reason": env.legal_hold_reason,
        "legal_hold_set_at": dt(env.legal_hold_set_at),
        "legal_hold_set_by": env.legal_hold_set_by,
    }


@router.delete("/{env_id}/legal-hold")
async def clear_legal_hold(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "retention.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    env = await _load_env(db, ctx, env_id, lock=True)
    await _require_manage(db, ctx, env, cfg)
    if env.legal_hold:
        previous_reason = env.legal_hold_reason
        env.legal_hold = False
        env.legal_hold_reason = None
        env.legal_hold_set_at = None
        env.legal_hold_set_by = None
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="envelope.legal_hold_cleared",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="envelope",
            resource_id=env.id,
            request=request,
            meta={"previous_reason": previous_reason},
        )
        await db.commit()
    return {"ok": True, "legal_hold": False}


@router.get("/{env_id}/evidence-package")
async def export_evidence_package(env_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    if not cfg.features.evidencePackage:
        raise AppError(404, "not_found", "独立证据包功能未启用")
    env = await _load_env(db, ctx, env_id)
    await _require_view(db, ctx, env, cfg)
    from ..models import EnvelopeEvent

    events = (
        await db.execute(select(EnvelopeEvent).where(EnvelopeEvent.envelope_id == env.id).order_by(EnvelopeEvent.seq))
    ).scalars().all()
    sender = await db.get(User, env.sender_id)
    artifacts: dict[str, bytes] = {}
    rows = (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id == env.id))).scalars().all()
    name_map = {"combined_pdf": "combined.pdf", "certificate_pdf": "certificate.pdf"}
    for art in rows:
        fname = name_map.get(art.kind)
        if not fname:
            continue
        try:
            artifacts[fname] = await get_blob_bytes(db, art.blob_sha256)
        except Exception:  # noqa: BLE001 - artifact blob may be unavailable
            continue
    from ..ca_service import signing_material
    from ..evidence_package import verify_package_bytes as _verify_pkg  # noqa: F401

    ca_material = await signing_material(db)
    package = build_package(
        envelope=env,
        sender_name=sender.name if sender else None,
        sender_email=sender.email if sender else None,
        events=list(events),
        generated_by={"user_id": ctx.user.id, "name": ctx.user.name, "email": ctx.user.email},
        artifacts=artifacts,
        ca=ca_material,
    )
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="evidence.package_exported",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={
            "envelope_id": env.id,
            "envelope_title": env.title,
            "event_count": len(events),
            "files": sorted(artifacts.keys()),
            "size_bytes": len(package),
            "sha256": sha256_hex(package),
            "download": True,
            "actor_name": ctx.user.name,
            "actor_email": ctx.user.email,
        },
    )
    await db.commit()
    import json as _json
    from ..evidence import verify_chain as _verify_chain

    chain = _verify_chain(list(events), env.evidence_head_hash if env.evidence_finalized_at else None, require_finalized=env.evidence_finalized_at is not None)
    headers = {
        "Content-Disposition": f'attachment; filename="evidence-package-{env.id[:8]}.zip"',
        "X-Package-Sha256": sha256_hex(package),
        "X-Chain-Valid": "true" if chain["valid"] else "false",
        "X-Package-Signature": str(ca_material["scheme"]),
        "X-CA-Root-Fingerprint": str(ca_material["root_fingerprint"]),
        "X-CA-Self-Built": "true",
        "Cache-Control": "no-store",
    }
    return Response(content=package, media_type="application/zip", headers=headers)
