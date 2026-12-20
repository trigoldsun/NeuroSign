from __future__ import annotations

import asyncio
import io
import re
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Body, Depends, File, Request, Response, UploadFile
from PIL import Image
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import (
    admin_payload,
    default_config_dict,
    format_validation_errors,
    load_config,
    public_payload,
    save_config,
)
from ..db import get_db
from ..errors import AppError
from ..integration_service import (
    is_valid_mainland_mobile,
    load_sms_effective,
    load_smtp_effective,
    mask_phone,
    normalize_phone,
    save_services,
    services_admin_payload,
)
from ..mail import send_email_sync
from ..models import Blob, ConfigRevision, ObjectReference, User, new_id
from ..schemas import SmsTestIn, SmtpTestIn
from ..security import (
    add_audit,
    is_valid_email,
    require_auth,
    require_csrf,
    require_permission_ctx,
    require_step_up,
)
from ..sms_service import PROVIDER_NAME, SmsProviderError, friendly_error, send_verify_code
from ..storage import add_reference, get_blob_bytes, put_blob

router = APIRouter(prefix="/api/v1/config", tags=["config"])
LOGO_MAX_BYTES = 256 * 1024
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


@router.get("/public")
async def get_public_config(db: AsyncSession = Depends(get_db)):
    loaded = await load_config(db)
    sms_eff = await load_sms_effective(db)
    sms_on = bool(loaded.config.features.humanVerification and loaded.config.features.smsVerification and sms_eff.usable)
    return public_payload(loaded, {"smsVerification": sms_on})


@router.get("/public/brand-logo")
async def get_public_brand_logo(request: Request, db: AsyncSession = Depends(get_db)):
    loaded = await load_config(db)
    sha = loaded.config.params.brandLogoBlobSha256
    if not sha:
        raise AppError(404, "not_found", "未设置品牌 Logo")
    etag = f'"{sha}"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "public, max-age=300"})
    blob = await db.get(Blob, sha)
    if not blob:
        raise AppError(404, "not_found", "品牌 Logo 文件不存在")
    data = await get_blob_bytes(db, sha)
    return Response(
        content=data,
        media_type=blob.mime,
        headers={
            "ETag": etag,
            "Cache-Control": "public, max-age=300",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/admin/brand-logo")
async def upload_brand_logo(
    request: Request,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg)
    await require_step_up(request, ctx, db, cfg)
    if not cfg.features.brandLogo:
        raise AppError(404, "not_found", "品牌 Logo 功能未启用")
    data = await file.read(LOGO_MAX_BYTES + 1)
    if len(data) > LOGO_MAX_BYTES:
        raise AppError(413, "logo_too_large", "品牌 Logo 不能超过 256KB")
    if not data:
        raise AppError(422, "logo_invalid", "Logo 文件为空")
    filename = (file.filename or "logo.png").lower()
    if filename.endswith(".png") or data.startswith(b"\x89PNG\r\n\x1a\n"):
        ext, mime = "png", "image/png"
        if not data.startswith(b"\x89PNG\r\n\x1a\n"):
            raise AppError(422, "logo_invalid", "Logo 文件内容与 PNG 格式不匹配")
    elif filename.endswith(".webp") or (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
        ext, mime = "webp", "image/webp"
        if not (len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"):
            raise AppError(422, "logo_invalid", "Logo 文件内容与 WebP 格式不匹配")
    else:
        raise AppError(422, "logo_invalid", "仅支持 PNG 或 WebP 图片，不允许 SVG")
    if filename.endswith(".svg") or b"<svg" in data[:512].lower():
        raise AppError(422, "logo_invalid", "不允许上传 SVG")
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.verify()
        with Image.open(io.BytesIO(data)) as img:
            if img.width < 8 or img.height < 8 or img.width > 2048 or img.height > 2048:
                raise AppError(422, "logo_invalid", "Logo 尺寸需在 8–2048 像素之间")
    except AppError:
        raise
    except Exception:
        raise AppError(422, "logo_invalid", "Logo 图片无法解析或已损坏")
    blob = await put_blob(db, data, mime)
    existing_ref = (
        await db.execute(
            select(ObjectReference).where(
                ObjectReference.owner_type == "brand_logo", ObjectReference.owner_id == blob.sha256
            )
        )
    ).scalars().first()
    if not existing_ref:
        add_reference(db, blob.sha256, "brand_logo", blob.sha256)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.brand_logo_uploaded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="brand_logo",
        request=request,
        meta={"sha256": blob.sha256, "size_bytes": blob.size_bytes, "mime": mime, "format": ext},
    )
    await db.commit()
    return {"sha256": blob.sha256, "url": f"/api/v1/config/public/brand-logo?v={blob.sha256[:8]}", "size_bytes": blob.size_bytes, "mime": mime}


@router.get("/admin")
async def get_admin_config(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg_now)
    loaded = await load_config(db)
    data = admin_payload(loaded)
    rows = (
        await db.execute(select(ConfigRevision).order_by(ConfigRevision.created_at.desc()).limit(12))
    ).scalars().all()
    data["revisions"] = [
        {
            "id": r.id,
            "version": r.version,
            "changed_by": r.changed_by,
            "note": r.change_note,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in rows
    ]
    return data


@router.put("/admin")
async def update_admin_config(
    request: Request,
    payload: dict = Body(...),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    note = str(payload.get("_note", "管理界面保存")) if isinstance(payload, dict) else "管理界面保存"
    if isinstance(payload, dict):
        payload = {k: v for k, v in payload.items() if not k.startswith("_")}
        params = payload.get("params")
        if isinstance(params, dict):
            logo_sha = params.get("brandLogoBlobSha256")
            if isinstance(logo_sha, str) and HEX64_RE.fullmatch(logo_sha):
                if not await db.get(Blob, logo_sha):
                    raise AppError(
                        422,
                        "config_invalid",
                        "配置校验未通过",
                        [{"path": "params.brandLogoBlobSha256", "message": "品牌 Logo 文件不存在，请重新上传"}],
                    )
    try:
        cfg = await save_config(db, payload, ctx.user.id, note=note)
    except ValidationError as exc:
        raise AppError(422, "config_invalid", "配置校验未通过", format_validation_errors(exc))
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.updated",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="system",
        request=request,
        meta={"version": (await load_config(db)).version, "note": note},
    )
    await db.commit()
    loaded = await load_config(db)
    logo_sha = loaded.config.params.brandLogoBlobSha256
    if logo_sha:
        has_ref = (
            await db.execute(
                select(ObjectReference).where(
                    ObjectReference.owner_type == "brand_logo", ObjectReference.owner_id == logo_sha
                )
            )
        ).scalars().first()
        if not has_ref:
            add_reference(db, logo_sha, "brand_logo", logo_sha)
            await db.commit()
    return {"config": cfg.model_dump(mode="json"), "version": loaded.version}


@router.post("/admin/reset")
async def reset_admin_config(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "config.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    await save_config(db, default_config_dict(), ctx.user.id, note="恢复默认配置")
    loaded = await load_config(db)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.reset",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="system",
        request=request,
        meta={"version": loaded.version},
    )
    await db.commit()
    return admin_payload(loaded)


# ---------------------------------------------------------------------------
# Messaging integrations (SMTP + Aliyun PNVS SMS) — frontend-managed
# ---------------------------------------------------------------------------


@router.get("/admin/services")
async def get_admin_services(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "integrations.manage", cfg_now)
    return await services_admin_payload(db)


@router.put("/admin/services")
async def update_admin_services(
    request: Request,
    payload: dict = Body(...),
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "integrations.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    meta = await save_services(db, payload, ctx.user.id)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.services_updated",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="services",
        request=request,
        meta=meta,
    )
    await db.commit()
    return await services_admin_payload(db)


@router.post("/admin/services/smtp/test")
async def test_smtp_service(
    request: Request,
    payload: SmtpTestIn,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "integrations.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    to = payload.to.strip()
    if not is_valid_email(to):
        raise AppError(422, "validation_failed", "测试收件邮箱格式不正确", [{"path": "to", "message": "邮箱格式不正确"}])
    cfg = (await load_config(db)).config
    smtp = await load_smtp_effective(db)
    brand = cfg.copy.get("brand.name") or cfg.params.brandName or "契印"
    subject = cfg.copy.get("config.services.smtpTestSubject") or f"【{brand}】SMTP 配置测试邮件"
    stamp = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
    body = (
        f"这是一封来自{cfg.params.brandName or brand}的 SMTP 配置测试邮件。\n\n"
        f"发送时间：{stamp}（UTC+8）\n"
        f"SMTP 服务器：{smtp.host}:{smtp.port}（{smtp.security}）\n"
        f"配置来源：{'数据库（配置中心）' if smtp.source == 'database' else '部署环境变量'}\n\n"
        "收到此邮件说明当前 SMTP 配置可用。"
    )
    audit_meta = {
        "host": smtp.host,
        "port": smtp.port,
        "security": smtp.security,
        "source": smtp.source,
        "to_domain": to.rsplit("@", 1)[-1],
    }
    try:
        await asyncio.to_thread(send_email_sync, to, subject, body, smtp)
    except Exception as exc:  # noqa: BLE001
        detail = f"测试邮件发送失败：{type(exc).__name__}: {str(exc)[:180]}"
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="config.smtp_tested",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="config",
            resource_id="services_smtp",
            result="failed",
            request=request,
            meta={**audit_meta, "error": detail[:240]},
        )
        await db.commit()
        raise AppError(502, "smtp_test_failed", detail)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.smtp_tested",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="services_smtp",
        request=request,
        meta=audit_meta,
    )
    await db.commit()
    return {"ok": True, "to": to, "host": smtp.host, "port": smtp.port, "security": smtp.security, "source": smtp.source}


@router.post("/admin/services/sms/test")
async def test_sms_service(
    request: Request,
    payload: SmsTestIn,
    db: AsyncSession = Depends(get_db),
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg_now = (await load_config(db)).config
    require_permission_ctx(ctx, "integrations.manage", cfg_now)
    await require_step_up(request, ctx, db, cfg_now)
    phone = normalize_phone(payload.phone)
    if not is_valid_mainland_mobile(phone):
        raise AppError(
            422,
            "validation_failed",
            "手机号格式不正确（仅支持中国大陆 11 位手机号）",
            [{"path": "phone", "message": "手机号格式不正确"}],
        )
    sms = await load_sms_effective(db)
    if not sms.usable:
        raise AppError(409, "sms_not_configured", "请先保存并启用完整的阿里云号码认证服务短信配置")
    out_id = "test-" + uuid.uuid4().hex[:16]
    masked = mask_phone(phone)
    try:
        res = await asyncio.to_thread(send_verify_code, sms, phone, out_id)
    except SmsProviderError as exc:
        detail = f"测试短信发送失败：{friendly_error(exc.code, exc.message)}（{exc.code}）"
        add_audit(
            db,
            workspace_id=ctx.workspace_id,
            action="config.sms_tested",
            actor_type="user",
            actor_id=ctx.user.id,
            resource_type="config",
            resource_id="services_sms",
            result="failed",
            request=request,
            meta={"provider": PROVIDER_NAME, "phone": masked, "code": exc.code, "request_id": exc.request_id},
        )
        await db.commit()
        status = 429 if exc.code in {"FREQUENCY_FAIL", "BUSINESS_LIMIT_CONTROL"} else 502
        raise AppError(status, "sms_test_failed", detail)
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="config.sms_tested",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="config",
        resource_id="services_sms",
        request=request,
        meta={
            "provider": PROVIDER_NAME,
            "phone": masked,
            "sign_name": sms.sign_name,
            "template_code": sms.template_code,
            "request_id": res.get("requestId"),
        },
    )
    await db.commit()
    return {"ok": True, "provider": PROVIDER_NAME, "phone": masked, "requestId": res.get("requestId"), "bizId": res.get("bizId")}
