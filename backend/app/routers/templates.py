from __future__ import annotations

import copy
import csv
import io
import logging
from typing import Any

from fastapi import APIRouter, Depends, File, Query, Request, Response, UploadFile
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..access_service import can_manage_envelope
from ..config_service import load_config
from ..db import get_db
from ..envelope_service import dispatch_envelope
from ..errors import AppError
from ..models import (
    Envelope,
    EnvelopeDocument,
    EnvelopeField,
    EnvelopeRecipient,
    EnvelopeTemplate,
    new_id,
    utcnow,
)
from ..schemas import TemplateCreateIn, TemplatePatchIn, TemplateUseIn
from ..security import add_audit, require_auth, require_csrf, require_permission_ctx
from ..serializers import dt, envelope_detail
from ..storage import add_reference
from ..template_service import (
    build_template_snapshot,
    instantiate_template,
    template_recipient_slots,
    template_summary,
)
from .envelopes import _validate_for_send

logger = logging.getLogger("qiyin.templates")
router = APIRouter(prefix="/api/v1/templates", tags=["templates"])

BULK_MAX_BYTES = 1024 * 1024
BULK_MAX_ROWS = 100




def _require_templates(cfg) -> None:
    if not cfg.features.templates:
        raise AppError(404, "not_found", "模板功能未启用")


async def _load_template(db: AsyncSession, ctx, template_id: str) -> EnvelopeTemplate:
    tpl = await db.get(EnvelopeTemplate, template_id)
    if not tpl or tpl.workspace_id != ctx.workspace_id or tpl.deleted_at is not None:
        raise AppError(404, "not_found", "模板不存在")
    return tpl


def _brief(tpl: EnvelopeTemplate) -> dict[str, Any]:
    return {
        "id": tpl.id,
        "name": tpl.name,
        "description": tpl.description,
        "summary": template_summary(tpl.snapshot or {}),
        "created_by": tpl.created_by,
        "created_at": dt(tpl.created_at),
        "updated_at": dt(tpl.updated_at),
    }


def _detail(tpl: EnvelopeTemplate) -> dict[str, Any]:
    return {
        **_brief(tpl),
        "recipients": template_recipient_slots(tpl.snapshot or {}),
        "snapshot": tpl.snapshot or {},
    }


@router.post("/from-envelope/{env_id}")
async def create_template_from_envelope(
    env_id: str, payload: TemplateCreateIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "templates.manage", cfg)
    _require_templates(cfg)
    env = (
        await db.execute(
            select(Envelope).where(
                Envelope.id == env_id,
                Envelope.workspace_id == ctx.workspace_id,
                Envelope.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if not env:
        raise AppError(404, "not_found", "信封不存在")
    if not await can_manage_envelope(db, ctx, env, cfg):
        raise AppError(403, "envelope_access_denied", "你无权操作此信封")
    if env.status != "draft":
        raise AppError(409, "envelope_not_draft", "仅草稿信封可以另存为模板")
    name = payload.name.strip()[:120]
    if not name:
        raise AppError(422, "validation_failed", "模板名称不能为空", [{"path": "name", "message": "请输入模板名称"}])
    existing = (
        await db.execute(
            select(EnvelopeTemplate.id).where(
                EnvelopeTemplate.workspace_id == ctx.workspace_id,
                EnvelopeTemplate.name == name,
                EnvelopeTemplate.deleted_at.is_(None),
            )
        )
    ).first()
    if existing:
        raise AppError(409, "template_name_exists", "已有同名模板，请更换名称")
    docs = list(
        (
            await db.execute(
                select(EnvelopeDocument)
                .where(EnvelopeDocument.envelope_id == env.id)
                .order_by(EnvelopeDocument.order_index)
            )
        ).scalars().all()
    )
    recipients = list(
        (
            await db.execute(
                select(EnvelopeRecipient)
                .where(EnvelopeRecipient.envelope_id == env.id)
                .order_by(EnvelopeRecipient.routing_order, EnvelopeRecipient.created_at)
            )
        ).scalars().all()
    )
    fields = list(
        (
            await db.execute(
                select(EnvelopeField)
                .where(EnvelopeField.envelope_id == env.id)
                .order_by(EnvelopeField.tab_order, EnvelopeField.created_at)
            )
        ).scalars().all()
    )
    errors, _warnings = _validate_for_send(cfg, env, docs, recipients, fields)
    if errors:
        raise AppError(422, "template_invalid_draft", "草稿尚未满足保存模板的条件，请先补全文档、参与方与字段", errors)
    snapshot = build_template_snapshot(env, docs, recipients, fields)
    tpl = EnvelopeTemplate(
        id=new_id(),
        workspace_id=ctx.workspace_id,
        name=name,
        description=payload.description.strip()[:500],
        snapshot=snapshot,
        created_by=ctx.user.id,
    )
    db.add(tpl)
    await db.flush()
    for d in docs:
        add_reference(db, d.blob_sha256, "template_document", tpl.id)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="template.created",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="template",
        resource_id=tpl.id,
        request=request,
        meta={"from_envelope_id": env.id, "name": name},
    )
    await db.commit()
    return _detail(tpl)


@router.get("")
async def list_templates(
    request: Request,
    q: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    _require_templates(cfg)
    stmt = select(EnvelopeTemplate).where(
        EnvelopeTemplate.workspace_id == ctx.workspace_id, EnvelopeTemplate.deleted_at.is_(None)
    )
    if q and q.strip():
        stmt = stmt.where(EnvelopeTemplate.name.ilike(f"%{q.strip()}%"))
    rows = (
        await db.execute(stmt.order_by(EnvelopeTemplate.updated_at.desc()).limit(200))
    ).scalars().all()
    return {"items": [_brief(t) for t in rows]}


@router.get("/{template_id}")
async def get_template(template_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    _require_templates(cfg)
    tpl = await _load_template(db, ctx, template_id)
    return _detail(tpl)


@router.patch("/{template_id}")
async def patch_template(
    template_id: str, payload: TemplatePatchIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "templates.manage", cfg)
    _require_templates(cfg)
    tpl = await _load_template(db, ctx, template_id)
    if ctx.role not in {"owner", "admin"} and tpl.created_by != ctx.user.id:
        raise AppError(403, "forbidden", "只有创建者或管理员可以修改模板")
    if payload.name is not None:
        name = payload.name.strip()[:120]
        if not name:
            raise AppError(422, "validation_failed", "模板名称不能为空", [{"path": "name", "message": "请输入模板名称"}])
        duplicate = (
            await db.execute(
                select(EnvelopeTemplate.id).where(
                    EnvelopeTemplate.workspace_id == ctx.workspace_id,
                    EnvelopeTemplate.name == name,
                    EnvelopeTemplate.deleted_at.is_(None),
                    EnvelopeTemplate.id != tpl.id,
                )
            )
        ).first()
        if duplicate:
            raise AppError(409, "template_name_exists", "已有同名模板，请更换名称")
        tpl.name = name
    if payload.description is not None:
        tpl.description = payload.description.strip()[:500]
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="template.updated",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="template",
        resource_id=tpl.id,
        request=request,
    )
    await db.commit()
    return _detail(tpl)


@router.delete("/{template_id}")
async def delete_template(template_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "templates.manage", cfg)
    _require_templates(cfg)
    tpl = await _load_template(db, ctx, template_id)
    if ctx.role not in {"owner", "admin"} and tpl.created_by != ctx.user.id:
        raise AppError(403, "forbidden", "只有创建者或管理员可以删除模板")
    tpl.deleted_at = utcnow()
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="template.deleted",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="template",
        resource_id=tpl.id,
        request=request,
        meta={"name": tpl.name},
    )
    await db.commit()
    return {"ok": True}


@router.post("/{template_id}/use")
async def use_template(
    template_id: str, payload: TemplateUseIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "templates.manage", cfg)
    _require_templates(cfg)
    tpl = await _load_template(db, ctx, template_id)
    recipients = [
        r.model_dump(exclude_none=True) for r in payload.recipients
    ]
    env, docs, recs, fields = await instantiate_template(
        db,
        cfg,
        workspace_id=ctx.workspace_id,
        sender_id=ctx.user.id,
        snapshot=copy.deepcopy(tpl.snapshot or {}),
        recipients_in=recipients,
        title=payload.title,
    )
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="template.used",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="envelope",
        resource_id=env.id,
        request=request,
        meta={"template_id": tpl.id, "template_name": tpl.name},
    )
    await db.commit()
    detail = await envelope_detail(db, env)
    detail["template_id"] = tpl.id
    detail["template_name"] = tpl.name
    return detail


@router.get("/{template_id}/bulk-template")
async def bulk_csv_template(template_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    _require_templates(cfg)
    if not cfg.features.bulkSend:
        raise AppError(404, "not_found", "批量发送未启用")
    tpl = await _load_template(db, ctx, template_id)
    slots = template_recipient_slots(tpl.snapshot or {})
    headers = ["title"]
    sample = ["示例标题"]
    for s in slots:
        n = s["slot"]
        headers += [f"slot{n}_name", f"slot{n}_email"]
        sample += [s.get("name") or f"参与方{n}", s.get("email") or f"slot{n}@example.com"]
        if s.get("auth_method") == "access_code":
            headers.append(f"slot{n}_code")
            sample.append("Pass1234")
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(headers)
    writer.writerow(sample)
    content = "\ufeff" + buf.getvalue()
    return Response(
        content=content.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="template-{tpl.id[:8]}-bulk.csv"',
            "Cache-Control": "private, no-store",
        },
    )


def _decode_csv(raw: bytes) -> str:
    for encoding in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise AppError(422, "invalid_csv", "CSV 文件编码无法识别，请使用 UTF-8")


@router.post("/{template_id}/bulk")
async def bulk_send_template(
    template_id: str,
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "templates.manage", cfg)
    _require_templates(cfg)
    if not cfg.features.bulkSend:
        raise AppError(404, "not_found", "批量发送未启用")
    tpl = await _load_template(db, ctx, template_id)
    snapshot = copy.deepcopy(tpl.snapshot or {})
    slots = template_recipient_slots(snapshot)
    if not slots:
        raise AppError(422, "template_invalid", "模板缺少参与方槽位")
    raw = await file.read(BULK_MAX_BYTES + 1)
    if len(raw) > BULK_MAX_BYTES:
        raise AppError(413, "file_too_large", "CSV 文件不能超过 1MB")
    text = _decode_csv(raw)
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise AppError(422, "invalid_csv", "CSV 缺少表头行")
    field_map = {str(name or "").strip().lower(): name for name in reader.fieldnames if name is not None}
    required: list[str] = []
    for s in slots:
        n = s["slot"]
        required += [f"slot{n}_name", f"slot{n}_email"]
        if s.get("auth_method") == "access_code":
            required.append(f"slot{n}_code")
    missing = [c for c in required if c not in field_map]
    if missing:
        raise AppError(
            422,
            "invalid_csv",
            "CSV 表头缺少必需列",
            [{"path": "file", "message": "缺少列：" + "、".join(missing)}],
        )
    rows = [r for r in reader if any((v or "").strip() for v in r.values())]
    if not rows:
        raise AppError(422, "invalid_csv", "CSV 没有数据行")
    if len(rows) > BULK_MAX_ROWS:
        raise AppError(422, "bulk_too_large", f"单次最多批量发送 {BULK_MAX_ROWS} 行，请拆分 CSV")

    workspace_id = ctx.workspace_id
    sender_id = ctx.user.id
    actor_id = ctx.user.id
    items: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    sent = 0
    for idx, row in enumerate(rows, start=2):
        title = ((row.get(field_map["title"]) or "") if "title" in field_map else "").strip() or None
        recipients_in = []
        for s in slots:
            n = s["slot"]
            recipients_in.append(
                {
                    "slot": n,
                    "name": (row.get(field_map[f"slot{n}_name"]) or "").strip(),
                    "email": (row.get(field_map[f"slot{n}_email"]) or "").strip(),
                    "auth_method": s.get("auth_method") or "none",
                    "access_code": (row.get(field_map[f"slot{n}_code"]) or "").strip()
                    if s.get("auth_method") == "access_code"
                    else None,
                }
            )
        try:
            env, docs, recs, fields = await instantiate_template(
                db,
                cfg,
                workspace_id=workspace_id,
                sender_id=sender_id,
                snapshot=snapshot,
                recipients_in=recipients_in,
                title=title,
            )
            validation_errors, _warnings = _validate_for_send(cfg, env, docs, recs, fields)
            if validation_errors:
                await db.rollback()
                errors.append({"row": idx, "message": "；".join(e.get("message", "校验失败") for e in validation_errors[:4])})
                continue
            detail, _codes = await dispatch_envelope(
                db,
                cfg,
                env,
                docs,
                recs,
                fields,
                actor_id=actor_id,
                actor_type="user",
                request=request,
                access_codes={},
            )
            sent += 1
            items.append(
                {
                    "row": idx,
                    "envelope_id": detail["id"],
                    "title": detail["title"],
                    "status": detail["status"],
                }
            )
        except AppError as exc:
            await db.rollback()
            errors.append({"row": idx, "message": exc.detail})
        except Exception as exc:  # noqa: BLE001
            await db.rollback()
            logger.exception("bulk row failed template=%s row=%s", template_id, idx)
            errors.append({"row": idx, "message": f"处理失败：{type(exc).__name__}"})
    add_audit(
        db,
        workspace_id=workspace_id,
        action="template.bulk_sent",
        actor_type="user",
        actor_id=actor_id,
        resource_type="template",
        resource_id=template_id,
        request=request,
        meta={"total": len(rows), "sent": sent, "failed": len(errors)},
    )
    await db.commit()
    return {
        "template_id": template_id,
        "total": len(rows),
        "sent": sent,
        "failed": len(errors),
        "items": items,
        "errors": errors,
    }
