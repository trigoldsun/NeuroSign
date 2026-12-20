from __future__ import annotations

import copy
import re
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from .config_service import AppConfig
from .errors import AppError
from .models import (
    Envelope,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeRecipient,
    new_id,
    utcnow,
)
from .routers.misc_helpers import ensure_default_disclosure
from .security import hash_password, is_valid_email
from .storage import add_reference
from .field_formats import normalize_date_format, normalize_signature_style

CODE_RE = re.compile(r"^[A-Za-z0-9]{6,12}$")


def build_template_snapshot(
    env: Envelope,
    docs: list[EnvelopeDocument],
    recipients: list[EnvelopeRecipient],
    fields: list[EnvelopeField],
) -> dict[str, Any]:
    doc_slots = {d.id: i for i, d in enumerate(docs)}
    rec_slots = {r.id: i + 1 for i, r in enumerate(recipients)}
    return {
        "version": 1,
        "title": env.title,
        "email_subject": env.email_subject,
        "email_message": env.email_message,
        "routing_mode": env.routing_mode,
        "expire_days": env.expire_days,
        "reminder_enabled": bool(env.reminder_enabled),
        "first_reminder_days": env.first_reminder_days,
        "reminder_interval_days": env.reminder_interval_days,
        "max_reminders": env.max_reminders,
        "documents": [
            {
                "slot": i,
                "display_name": d.display_name,
                "blob_sha256": d.blob_sha256,
                "order_index": d.order_index,
                "page_count": d.page_count,
                "page_sizes": copy.deepcopy(d.page_sizes or []),
                "size_bytes": d.size_bytes,
            }
            for i, d in enumerate(docs)
        ],
        "recipients": [
            {
                "slot": i + 1,
                "role": r.role,
                "name": r.name,
                "email": r.email,
                "routing_order": r.routing_order,
                "auth_method": r.auth_method,
            }
            for i, r in enumerate(recipients)
        ],
        "fields": [
            {
                "document_slot": doc_slots.get(f.document_id),
                "recipient_slot": rec_slots.get(f.recipient_id),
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
                "validation": copy.deepcopy(f.validation or {}),
                "options": copy.deepcopy(f.options or []),
                "group_key": f.group_key,
                "tab_order": f.tab_order,
                "date_format": getattr(f, "date_format", None) or "YYYY-MM-DD HH:mm:ss UTC",
                "signature_style": getattr(f, "signature_style", None) or "standard",
            }
            for f in fields
        ],
    }


def template_summary(snapshot: dict[str, Any]) -> dict[str, int]:
    return {
        "document_count": len(snapshot.get("documents") or []),
        "recipient_count": len(snapshot.get("recipients") or []),
        "field_count": len(snapshot.get("fields") or []),
    }


def template_recipient_slots(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for r in snapshot.get("recipients") or []:
        out.append(
            {
                "slot": int(r.get("slot") or len(out) + 1),
                "role": r.get("role") or "signer",
                "name": r.get("name") or "",
                "email": r.get("email") or "",
                "routing_order": int(r.get("routing_order") or 1),
                "auth_method": r.get("auth_method") or "none",
            }
        )
    return out


async def instantiate_template(
    db: AsyncSession,
    cfg: AppConfig,
    *,
    workspace_id: str,
    sender_id: str,
    snapshot: dict[str, Any],
    recipients_in: list[dict[str, Any]] | None = None,
    access_codes: dict[str, str] | None = None,
    title: str | None = None,
) -> tuple[Envelope, list[EnvelopeDocument], list[EnvelopeRecipient], list[EnvelopeField]]:
    """Create a draft envelope from a template snapshot without committing."""
    errors: list[dict[str, str]] = []
    tpl_docs = list(snapshot.get("documents") or [])
    tpl_recs = template_recipient_slots(snapshot)
    tpl_fields = list(snapshot.get("fields") or [])
    if not tpl_docs:
        errors.append({"path": "template.documents", "message": "模板缺少文档，请重新保存模板"})
    if not tpl_recs:
        errors.append({"path": "template.recipients", "message": "模板缺少参与方，请重新保存模板"})

    by_slot: dict[int, dict[str, Any]] = {}
    for idx, item in enumerate(recipients_in or []):
        try:
            slot = int(item.get("slot"))
        except Exception:
            errors.append({"path": f"recipients.{idx}.slot", "message": "参与方槽位无效"})
            continue
        if slot in by_slot:
            errors.append({"path": f"recipients.{idx}.slot", "message": f"槽位 {slot} 重复"})
        by_slot[slot] = item
    valid_slots = {int(r["slot"]) for r in tpl_recs}
    for slot in by_slot:
        if slot not in valid_slots:
            errors.append({"path": "recipients", "message": f"模板不存在槽位 {slot}"})

    codes = access_codes or {}
    cleaned_recs: list[dict[str, Any]] = []
    old_title = str(snapshot.get("title") or "")
    new_title = (title or old_title or "未命名信封").strip()[:150] or "未命名信封"
    for idx, tpl_r in enumerate(tpl_recs):
        slot = int(tpl_r["slot"])
        given = by_slot.get(slot, {})
        name = str(given.get("name") if given.get("name") is not None else tpl_r.get("name") or "").strip()[:60]
        email = str(given.get("email") if given.get("email") is not None else tpl_r.get("email") or "").strip().lower()[:254]
        role = str(tpl_r.get("role") or "signer")
        auth_method = str(given.get("auth_method") or tpl_r.get("auth_method") or "none")
        if role not in {"signer", "approver", "reviewer", "cc", "certified_delivery"}:
            errors.append({"path": f"recipients.{idx}.role", "message": "模板角色无效"})
        if role == "approver" and not cfg.features.approverRole:
            errors.append({"path": f"recipients.{idx}.role", "message": "审批人角色当前已关闭"})
        if role == "certified_delivery" and not cfg.features.certifiedDelivery:
            errors.append({"path": f"recipients.{idx}.role", "message": "需查看（送达证明）角色当前已关闭"})
        if not name:
            errors.append({"path": f"recipients.{idx}.name", "message": f"请填写槽位 {slot} 的姓名"})
        if not is_valid_email(email):
            errors.append({"path": f"recipients.{idx}.email", "message": f"请填写槽位 {slot} 的有效邮箱"})
        if auth_method not in {"none", "access_code", "email_otp"}:
            errors.append({"path": f"recipients.{idx}.auth_method", "message": "访问验证方式无效"})
        code_hash = None
        if auth_method == "access_code":
            if not cfg.features.accessCode:
                errors.append({"path": f"recipients.{idx}.auth_method", "message": "访问码验证当前已关闭"})
            code = str(given.get("access_code") or codes.get(str(slot)) or codes.get(slot) or "").strip()
            if not CODE_RE.match(code):
                errors.append({"path": f"recipients.{idx}.access_code", "message": f"槽位 {slot} 的访问码需为 6–12 位字母或数字"})
            else:
                code_hash = hash_password(code)
        if auth_method == "email_otp" and not cfg.features.emailOtp:
            errors.append({"path": f"recipients.{idx}.auth_method", "message": "邮箱验证码验证当前已关闭"})
        routing_order = int(tpl_r.get("routing_order") or 1)
        if not (1 <= routing_order <= 999):
            routing_order = 1
        cleaned_recs.append(
            {
                "slot": slot,
                "name": name,
                "email": email,
                "role": role,
                "routing_order": routing_order,
                "auth_method": auth_method,
                "access_code_hash": code_hash,
            }
        )
    if errors:
        raise AppError(422, "validation_failed", "模板使用参数校验未通过", errors)

    disclosure = await ensure_default_disclosure(db, workspace_id)
    expire_days = int(snapshot.get("expire_days") or cfg.params.defaultExpireDays)
    expire_days = max(1, min(999, expire_days))
    reminder_enabled = bool(snapshot.get("reminder_enabled", cfg.params.defaultReminderEnabled)) and cfg.features.autoReminders
    first_days = max(1, min(int(snapshot.get("first_reminder_days") or cfg.params.defaultFirstReminderDays), max(1, expire_days - 1)))
    interval_days = max(0, int(snapshot.get("reminder_interval_days") if snapshot.get("reminder_interval_days") is not None else cfg.params.defaultReminderIntervalDays))
    max_reminders = max(1, min(999, int(snapshot.get("max_reminders") or cfg.params.defaultMaxReminders)))

    subject = str(snapshot.get("email_subject") or f"请签署《{new_title}》")[:150]
    if old_title and new_title != old_title and old_title in subject:
        subject = subject.replace(old_title, new_title)[:150]
    if not subject.strip():
        subject = f"请签署《{new_title}》"[:150]
    env = Envelope(
        id=new_id(),
        workspace_id=workspace_id,
        sender_id=sender_id,
        title=new_title,
        email_subject=subject,
        email_message=str(snapshot.get("email_message") or "你好，请查收并完成签署。")[:2000],
        status="draft",
        routing_mode=str(snapshot.get("routing_mode") or "parallel")[:16],
        expire_days=expire_days,
        reminder_enabled=reminder_enabled,
        first_reminder_days=first_days,
        reminder_interval_days=interval_days,
        max_reminders=max_reminders,
        disclosure_version_id=disclosure.id,
        disclosure_sha256=disclosure.body_sha256,
    )
    db.add(env)
    await db.flush()

    doc_map: dict[int, EnvelopeDocument] = {}
    docs: list[EnvelopeDocument] = []
    for idx, d in enumerate(tpl_docs):
        slot = int(d.get("slot") if d.get("slot") is not None else idx)
        doc = EnvelopeDocument(
            id=new_id(),
            envelope_id=env.id,
            blob_sha256=str(d.get("blob_sha256") or ""),
            display_name=str(d.get("display_name") or "document.pdf")[:200],
            order_index=int(d.get("order_index") if d.get("order_index") is not None else idx),
            page_count=max(1, int(d.get("page_count") or 1)),
            page_sizes=copy.deepcopy(d.get("page_sizes") or []),
            size_bytes=int(d.get("size_bytes") or 0),
        )
        db.add(doc)
        doc_map[slot] = doc
        docs.append(doc)
        if doc.blob_sha256:
            add_reference(db, doc.blob_sha256, "envelope_document", doc.id)
    await db.flush()

    rec_map: dict[int, EnvelopeRecipient] = {}
    recipients: list[EnvelopeRecipient] = []
    for item in cleaned_recs:
        rec = EnvelopeRecipient(
            id=new_id(),
            envelope_id=env.id,
            role=item["role"],
            name=item["name"],
            email=item["email"],
            routing_order=item["routing_order"],
            status="pending",
            auth_method=item["auth_method"],
            access_code_hash=item["access_code_hash"],
        )
        db.add(rec)
        rec_map[item["slot"]] = rec
        recipients.append(rec)
    await db.flush()

    fields: list[EnvelopeField] = []
    for f in tpl_fields:
        doc = doc_map.get(int(f.get("document_slot")) if f.get("document_slot") is not None else -1)
        rec = rec_map.get(int(f.get("recipient_slot")) if f.get("recipient_slot") is not None else -1)
        if not doc or not rec:
            continue
        field = EnvelopeField(
            id=new_id(),
            envelope_id=env.id,
            document_id=doc.id,
            recipient_id=rec.id,
            type=str(f.get("type") or "text")[:16],
            page_number=max(1, int(f.get("page_number") or 1)),
            x=float(f.get("x") or 0.1),
            y=float(f.get("y") or 0.1),
            width=float(f.get("width") or 0.2),
            height=float(f.get("height") or 0.04),
            required=bool(f.get("required")),
            readonly=bool(f.get("readonly")),
            label=str(f.get("label") or "字段")[:60],
            placeholder=str(f.get("placeholder") or "")[:80],
            default_value=f.get("default_value"),
            validation=copy.deepcopy(f.get("validation") or {}),
            options=copy.deepcopy(f.get("options") or []),
            group_key=f.get("group_key"),
            tab_order=int(f.get("tab_order") or 0),
            date_format=normalize_date_format(f.get("date_format")),
            signature_style=normalize_signature_style(f.get("signature_style")),
        )
        db.add(field)
        fields.append(field)
    await db.flush()
    return env, docs, recipients, fields
