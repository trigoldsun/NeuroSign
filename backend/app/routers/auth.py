from __future__ import annotations

import asyncio
import hashlib
import random
import re
from datetime import timedelta

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import ensure_default_config, load_config
from ..db import get_db
from ..errors import AppError
from ..integration_service import (
    is_valid_mainland_mobile,
    load_sms_effective,
    mask_phone,
    normalize_phone,
)
from ..mail import queue_email
from ..models import (
    AuditLog,
    DisclosureVersion,
    HumanChallenge,
    Membership,
    PasswordResetToken,
    Session,
    SmsVerification,
    TrustedDevice,
    User,
    Workspace,
    new_id,
    utcnow,
)
from ..permissions import permission_flags
from ..schemas import (
    HumanVerifyIn,
    LoginIn,
    PasswordResetConfirmIn,
    PasswordResetRequestIn,
    PasswordResetValidateIn,
    RegisterIn,
    SmsSendIn,
    SmsVerifyIn,
    StepUpIn,
)
from ..security import (
    DEVICE_COOKIE,
    SESSION_COOKIE,
    AuthContext,
    add_audit,
    client_ip,
    create_user_session,
    hash_password,
    human_ticket,
    is_strong_password,
    issue_step_up_token,
    is_valid_email,
    random_token,
    require_auth,
    require_csrf,
    sha256_hex,
    user_agent,
    verify_human_ticket_signature,
    verify_password,
    workspace_ip_blocked,
)
from ..settings import settings
from ..sms_service import PROVIDER_NAME, SmsProviderError, check_verify_code, friendly_error, send_verify_code
from .misc_helpers import ensure_default_disclosure

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])
_DUMMY_HASH = hash_password("qiyin-dummy-password-12345")
_SMS_PHONE_HOURLY_LIMIT = 10
_SMS_IP_HOURLY_LIMIT = 30
_SMS_MAX_VERIFY_ATTEMPTS = 5
_SMS_CODE_RE = re.compile(r"^\d{4,8}$")


def me_payload(ctx: AuthContext, cfg=None) -> dict:
    from ..config_service import default_config

    role = ctx.role
    cfg = cfg or default_config()
    perms = permission_flags(role, cfg)
    perms["step_up"] = bool(cfg.features.stepUpAuth)
    return {
        "user": {
            "id": ctx.user.id,
            "name": ctx.user.name,
            "email": ctx.user.email,
            "timezone": ctx.user.timezone,
        },
        "workspace": {"id": ctx.workspace.id, "name": ctx.workspace.name},
        "role": role,
        "csrfToken": ctx.session.csrf_token,
        "permissions": perms,
    }


def _set_session_cookie(response: Response, raw: str) -> None:
    response.set_cookie(
        key=SESSION_COOKIE,
        value=raw,
        max_age=12 * 3600,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/",
    )


def _set_device_cookie(response: Response, raw: str, days: int) -> None:
    response.set_cookie(
        key=DEVICE_COOKIE,
        value=raw,
        max_age=max(1, days) * 86400,
        httponly=True,
        samesite="lax",
        secure=settings.cookie_secure,
        path="/api/v1/auth",
    )


async def _consume_human_ticket(db: AsyncSession, token: str | None) -> None:
    if not token:
        raise AppError(422, "human_verification_required", "请先完成真人验证", [{"path": "human_token", "message": "缺少真人验证"}])
    db_id = verify_human_ticket_signature(token)
    if not db_id:
        raise AppError(422, "human_verification_invalid", "真人验证已失效，请重新验证")
    row = await db.get(HumanChallenge, db_id)
    now = utcnow()
    if not row or row.consumed_at is None or row.ticket_used_at is not None or row.expires_at <= now:
        raise AppError(422, "human_verification_invalid", "真人验证已失效，请重新验证")
    row.ticket_used_at = now


async def _issue_trusted_device(
    db: AsyncSession, ctx: AuthContext, request: Request, response: Response, cfg
) -> None:
    if not cfg.features.trustedBrowser:
        return
    fp = (request.headers.get("x-device-fingerprint") or "").strip().lower()
    if len(fp) != 64:
        return
    raw = random_token(32)
    days = cfg.params.trustedDeviceDays
    dev = TrustedDevice(
        user_id=ctx.user.id,
        workspace_id=ctx.workspace.id,
        token_hash=sha256_hex(raw),
        fingerprint_hash=fp,
        label=("Chrome" if "Chrome" in user_agent(request) else "浏览器") + " · 可信设备",
        user_agent=user_agent(request),
        expires_at=utcnow() + timedelta(days=days),
    )
    db.add(dev)
    _set_device_cookie(response, raw, days)


async def _find_trusted_device(db: AsyncSession, request: Request):
    raw = request.cookies.get(DEVICE_COOKIE)
    fp = (request.headers.get("x-device-fingerprint") or "").strip().lower()
    if not raw or len(fp) != 64:
        return None
    dev = (
        await db.execute(select(TrustedDevice).where(TrustedDevice.token_hash == sha256_hex(raw)))
    ).scalar_one_or_none()
    if not dev or dev.revoked_at is not None or dev.expires_at <= utcnow():
        return None
    if dev.fingerprint_hash != fp:
        return None
    return dev


@router.get("/human-challenge")
async def human_challenge(db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.humanVerification:
        return {"id": None, "question": None, "disabled": True}
    rnd = random.SystemRandom()
    op = rnd.choice(["+", "-", "×"])
    a = rnd.randint(3, 19)
    b = rnd.randint(2, 12)
    if op == "-" and b > a:
        a, b = b, a
    answer = {"+": a + b, "-": a - b, "×": a * b}[op]
    question = f"请计算：{a} {op} {b} = ?"
    row = HumanChallenge(
        purpose="auth",
        question=question,
        answer_hash=sha256_hex(str(answer)),
        expires_at=utcnow() + timedelta(minutes=10),
    )
    db.add(row)
    await db.commit()
    return {"id": row.id, "question": question, "disabled": False}


@router.post("/human-verify")
async def human_verify(payload: HumanVerifyIn, db: AsyncSession = Depends(get_db)):
    row = await db.get(HumanChallenge, payload.id)
    now = utcnow()
    if not row or row.consumed_at is not None or row.expires_at <= now:
        raise AppError(400, "human_failed", "验证已过期，请换一题")
    if sha256_hex(payload.answer.strip()) != row.answer_hash:
        raise AppError(400, "human_failed", "答案不正确，请再试一次")
    row.consumed_at = now
    await db.commit()
    return {"token": human_ticket(row.id)}


async def _require_sms_ready(db: AsyncSession, cfg):
    if not (cfg.features.humanVerification and cfg.features.smsVerification):
        raise AppError(404, "sms_verification_disabled", "短信认证未启用")
    sms = await load_sms_effective(db)
    if not sms.usable:
        raise AppError(409, "sms_not_configured", "短信认证暂不可用，请先在配置中心「消息服务」完成阿里云号码认证服务配置")
    return sms


@router.post("/sms/send")
async def sms_send(payload: SmsSendIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    sms = await _require_sms_ready(db, cfg)
    phone = normalize_phone(payload.phone)
    if not is_valid_mainland_mobile(phone):
        raise AppError(
            422,
            "phone_invalid",
            "手机号格式不正确（仅支持中国大陆 11 位手机号）",
            [{"path": "phone", "message": "手机号格式不正确"}],
        )
    now = utcnow()
    last = (
        await db.execute(
            select(SmsVerification).where(SmsVerification.phone == phone).order_by(SmsVerification.created_at.desc()).limit(1)
        )
    ).scalars().first()
    if last and last.created_at and (now - last.created_at).total_seconds() < sms.interval_seconds:
        retry = max(1, int(sms.interval_seconds - (now - last.created_at).total_seconds()))
        raise AppError(
            429,
            "sms_rate_limited",
            f"发送过于频繁，请 {retry} 秒后再试",
            headers={"Retry-After": str(retry)},
        )
    hour_ago = now - timedelta(hours=1)
    phone_count = (
        await db.execute(
            select(func.count()).select_from(SmsVerification).where(SmsVerification.phone == phone, SmsVerification.created_at >= hour_ago)
        )
    ).scalar_one()
    if phone_count >= _SMS_PHONE_HOURLY_LIMIT:
        raise AppError(429, "sms_rate_limited", "该手机号本小时发送次数已达上限，请稍后再试", headers={"Retry-After": "600"})
    ip = client_ip(request)
    ip_count = (
        await db.execute(
            select(func.count()).select_from(SmsVerification).where(SmsVerification.ip == ip, SmsVerification.created_at >= hour_ago)
        )
    ).scalar_one()
    if ip_count >= _SMS_IP_HOURLY_LIMIT:
        raise AppError(429, "sms_rate_limited", "当前网络发送次数已达上限，请稍后再试", headers={"Retry-After": "600"})

    rec = SmsVerification(
        id=new_id(), phone=phone, purpose="human_verification", status="sending", ip=ip, user_agent=user_agent(request)
    )
    db.add(rec)
    await db.flush()
    masked = mask_phone(phone)
    try:
        res = await asyncio.to_thread(send_verify_code, sms, phone, rec.id)
    except SmsProviderError as exc:
        await db.rollback()
        friendly = friendly_error(exc.code, exc.message)
        add_audit(
            db,
            workspace_id=None,
            action="auth.sms_code_failed",
            actor_type="anonymous",
            actor_id=masked,
            result="failed",
            request=request,
            meta={"provider": PROVIDER_NAME, "code": exc.code, "message": friendly, "request_id": exc.request_id},
        )
        await db.commit()
        status = 429 if exc.code in {"FREQUENCY_FAIL", "BUSINESS_LIMIT_CONTROL"} else 502
        raise AppError(status, "sms_send_failed", f"验证码发送失败：{friendly}")
    rec.status = "sent"
    rec.provider_request_id = res.get("requestId") or None
    rec.provider_biz_id = res.get("bizId") or None
    add_audit(
        db,
        workspace_id=None,
        action="auth.sms_code_sent",
        actor_type="anonymous",
        actor_id=masked,
        request=request,
        meta={"provider": PROVIDER_NAME, "purpose": "human_verification", "request_id": res.get("requestId")},
    )
    await db.commit()
    return {
        "ok": True,
        "expiresIn": sms.valid_time_seconds,
        "intervalSeconds": sms.interval_seconds,
        "codeLength": sms.code_length,
        "requestId": res.get("requestId"),
    }


@router.post("/sms/verify")
async def sms_verify(payload: SmsVerifyIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    sms = await _require_sms_ready(db, cfg)
    phone = normalize_phone(payload.phone)
    if not is_valid_mainland_mobile(phone):
        raise AppError(
            422,
            "phone_invalid",
            "手机号格式不正确（仅支持中国大陆 11 位手机号）",
            [{"path": "phone", "message": "手机号格式不正确"}],
        )
    code = payload.code.strip()
    if not _SMS_CODE_RE.fullmatch(code):
        raise AppError(422, "sms_code_invalid_format", "验证码格式不正确", [{"path": "code", "message": "请输入短信中的数字验证码"}])
    now = utcnow()
    rec = (
        await db.execute(
            select(SmsVerification)
            .where(SmsVerification.phone == phone, SmsVerification.status == "sent")
            .order_by(SmsVerification.created_at.desc())
            .limit(1)
        )
    ).scalars().first()
    if not rec or (now - rec.created_at).total_seconds() > sms.valid_time_seconds + 30:
        raise AppError(400, "sms_code_expired", "验证码不存在或已过期，请重新获取")
    if rec.attempts >= _SMS_MAX_VERIFY_ATTEMPTS:
        raise AppError(429, "sms_too_many_attempts", "验证码尝试次数过多，请重新获取")
    rec.attempts += 1
    await db.flush()
    masked = mask_phone(phone)
    try:
        result = await asyncio.to_thread(check_verify_code, sms, phone, code, rec.id)
    except SmsProviderError as exc:
        await db.rollback()
        friendly = friendly_error(exc.code, exc.message)
        add_audit(
            db,
            workspace_id=None,
            action="auth.sms_verify_failed",
            actor_type="anonymous",
            actor_id=masked,
            result="failed",
            request=request,
            meta={"provider": PROVIDER_NAME, "code": exc.code, "message": friendly},
        )
        await db.commit()
        raise AppError(502, "sms_verify_failed", f"短信验证服务暂不可用：{friendly}")
    if not result.get("verified"):
        await db.commit()
        raise AppError(400, "sms_code_invalid", "验证码不正确或已失效，请检查后重试")
    rec.status = "verified"
    rec.verified_at = now
    challenge = HumanChallenge(
        purpose="sms",
        question=f"短信验证 {masked}",
        answer_hash=sha256_hex(f"sms:{phone}:{rec.id}"),
        consumed_at=now,
        expires_at=now + timedelta(minutes=5),
    )
    db.add(challenge)
    await db.flush()
    rec.human_challenge_id = challenge.id
    add_audit(
        db,
        workspace_id=None,
        action="auth.sms_verified",
        actor_type="anonymous",
        actor_id=masked,
        request=request,
        meta={"provider": PROVIDER_NAME, "purpose": "human_verification"},
    )
    await db.commit()
    return {"token": human_ticket(challenge.id)}


@router.post("/password-reset/request")
async def password_reset_request(payload: PasswordResetRequestIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.passwordReset:
        raise AppError(404, "password_reset_disabled", "找回密码功能未启用")
    email = payload.email.strip().lower()
    if not is_valid_email(email):
        raise AppError(422, "validation_failed", "邮箱格式不正确", [{"path": "email", "message": "邮箱格式不正确"}])
    minutes = cfg.params.passwordResetMinutes
    result = {"ok": True, "expiresIn": minutes * 60, "cooldownSeconds": 60}
    now = utcnow()
    ip = client_ip(request)
    user = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if not user:
        # Anti-enumeration: identical response whether or not the email exists.
        return result
    last = (
        await db.execute(
            select(PasswordResetToken).where(PasswordResetToken.user_id == user.id).order_by(PasswordResetToken.created_at.desc()).limit(1)
        )
    ).scalars().first()
    if last and last.created_at and (now - last.created_at).total_seconds() < 60:
        return result
    hour_ago = now - timedelta(hours=1)
    user_count = (
        await db.execute(
            select(func.count()).select_from(PasswordResetToken).where(PasswordResetToken.user_id == user.id, PasswordResetToken.created_at >= hour_ago)
        )
    ).scalar_one()
    ip_count = (
        await db.execute(
            select(func.count()).select_from(PasswordResetToken).where(PasswordResetToken.request_ip == ip, PasswordResetToken.created_at >= hour_ago)
        )
    ).scalar_one()
    membership = (
        await db.execute(select(Membership).where(Membership.user_id == user.id).order_by(Membership.created_at))
    ).scalars().first()
    ws_id = membership.workspace_id if membership else None
    if user_count >= 5 or ip_count >= 20:
        add_audit(
            db,
            workspace_id=ws_id,
            action="auth.password_reset_throttled",
            actor_type="anonymous",
            actor_id=user.id,
            result="failed",
            request=request,
            meta={"minutes": minutes},
        )
        await db.commit()
        return result
    for old in (
        await db.execute(select(PasswordResetToken).where(PasswordResetToken.user_id == user.id, PasswordResetToken.used_at.is_(None)))
    ).scalars().all():
        old.used_at = now
    raw = random_token(32)
    db.add(
        PasswordResetToken(
            user_id=user.id,
            token_hash=sha256_hex(raw),
            expires_at=now + timedelta(minutes=minutes),
            request_ip=ip,
            user_agent=user_agent(request),
        )
    )
    await db.flush()
    reset_url = f"{settings.app_base_url}/reset-password?token={raw}"
    # workspace_id intentionally left empty so workspace admins cannot read the reset link from /notifications.
    await queue_email(
        db,
        cfg,
        workspace_id="",
        envelope_id=None,
        recipient_id=None,
        to_email=user.email,
        to_name=user.name,
        template="password_reset",
        link=reset_url,
        variables={"minutes": minutes, "brandName": cfg.params.brandName, "email": user.email},
    )
    add_audit(
        db,
        workspace_id=ws_id,
        action="auth.password_reset_requested",
        actor_type="anonymous",
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
        request=request,
        meta={"minutes": minutes},
    )
    await db.commit()
    return result


@router.post("/password-reset/validate")
async def password_reset_validate(payload: PasswordResetValidateIn, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.passwordReset:
        raise AppError(404, "password_reset_disabled", "找回密码功能未启用")
    token_hash = sha256_hex(payload.token.strip())
    row = (await db.execute(select(PasswordResetToken).where(PasswordResetToken.token_hash == token_hash))).scalars().first()
    valid = bool(row and row.used_at is None and row.expires_at > utcnow())
    return {"valid": valid}


@router.post("/password-reset/confirm")
async def password_reset_confirm(payload: PasswordResetConfirmIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.passwordReset:
        raise AppError(404, "password_reset_disabled", "找回密码功能未启用")
    if not is_strong_password(payload.new_password):
        raise AppError(
            422,
            "validation_failed",
            "密码至少 10 位，且同时包含字母与数字",
            [{"path": "new_password", "message": "密码强度不足"}],
        )
    token_hash = sha256_hex(payload.token.strip())
    row = (await db.execute(select(PasswordResetToken).where(PasswordResetToken.token_hash == token_hash))).scalars().first()
    now = utcnow()
    if not row or row.used_at is not None or row.expires_at <= now:
        raise AppError(400, "password_reset_invalid", "重置链接无效或已过期，请重新申请")
    user = await db.get(User, row.user_id)
    if not user:
        raise AppError(400, "password_reset_invalid", "重置链接无效或已过期，请重新申请")
    user.password_hash = hash_password(payload.new_password)
    row.used_at = now
    await db.execute(
        update(PasswordResetToken)
        .where(PasswordResetToken.user_id == user.id, PasswordResetToken.used_at.is_(None))
        .values(used_at=now)
    )
    await db.execute(
        update(Session).where(Session.user_id == user.id, Session.revoked_at.is_(None)).values(revoked_at=now)
    )
    await db.execute(
        update(TrustedDevice)
        .where(TrustedDevice.user_id == user.id, TrustedDevice.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    membership = (
        await db.execute(select(Membership).where(Membership.user_id == user.id).order_by(Membership.created_at))
    ).scalars().first()
    add_audit(
        db,
        workspace_id=membership.workspace_id if membership else None,
        action="auth.password_reset_completed",
        actor_type="user",
        actor_id=user.id,
        resource_type="user",
        resource_id=user.id,
        request=request,
        meta={"sessions_revoked": True},
    )
    await db.commit()
    return {"ok": True}


@router.post("/register")
async def register(payload: RegisterIn, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    await ensure_default_config(db)
    cfg = (await load_config(db)).config
    email = payload.email.strip().lower()
    if not is_valid_email(email):
        raise AppError(422, "validation_failed", "邮箱格式不正确", [{"path": "email", "message": "邮箱格式不正确"}])
    if not is_strong_password(payload.password):
        raise AppError(422, "validation_failed", "密码至少 10 位，且同时包含字母与数字", [{"path": "password", "message": "密码强度不足"}])
    existing = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    if existing:
        raise AppError(409, "email_exists", "该邮箱已注册，请直接登录")
    if cfg.features.humanVerification:
        await _consume_human_ticket(db, payload.human_token)
    user = User(email=email, password_hash=hash_password(payload.password), name=payload.name.strip(), timezone="Asia/Shanghai")
    db.add(user)
    await db.flush()
    ws = Workspace(name=payload.workspace_name.strip(), settings={})
    db.add(ws)
    await db.flush()
    membership = Membership(workspace_id=ws.id, user_id=user.id, role="owner")
    db.add(membership)
    await ensure_default_disclosure(db, ws.id)
    sess, raw = await create_user_session(db, user, ws, request, "owner")
    await db.flush()
    ctx = AuthContext(user=user, workspace=ws, role="owner", session=sess)
    if payload.remember_device:
        await _issue_trusted_device(db, ctx, request, response, cfg)
    add_audit(db, workspace_id=ws.id, action="auth.registered", actor_type="user", actor_id=user.id, resource_type="workspace", resource_id=ws.id, request=request)
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(ctx, cfg)


@router.post("/login")
async def login(payload: LoginIn, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    email = payload.email.strip().lower()
    user = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
    ok = verify_password(user.password_hash, payload.password) if user else verify_password(_DUMMY_HASH, payload.password)
    if not user or not ok:
        add_audit(db, workspace_id=None, action="auth.login_failed", actor_type="anonymous", actor_id=email, result="failed", request=request)
        await db.commit()
        raise AppError(401, "invalid_credentials", "邮箱或密码不正确")
    if cfg.features.humanVerification:
        await _consume_human_ticket(db, payload.human_token)
    membership = (
        await db.execute(select(Membership).where(Membership.user_id == user.id).order_by(Membership.created_at))
    ).scalars().first()
    if not membership:
        raise AppError(403, "forbidden", "账号未加入任何工作区")
    if membership.suspended_at is not None:
        add_audit(db, workspace_id=membership.workspace_id, action="auth.login_failed", actor_type="user", actor_id=user.id, result="failed", request=request, meta={"reason": "member_suspended"})
        await db.commit()
        raise AppError(403, "member_suspended", "你的账号已被工作区停用，请联系所有者")
    ws = await db.get(Workspace, membership.workspace_id)
    if await workspace_ip_blocked(db, ws.id, client_ip(request)):
        add_audit(db, workspace_id=ws.id, action="security.ip_blocked", actor_type="user", actor_id=user.id, result="blocked", request=request)
        await db.commit()
        raise AppError(403, "ip_blocked", "当前 IP 地址不在工作区允许范围内")
    sess, raw = await create_user_session(db, user, ws, request, membership.role)
    await db.flush()
    ctx = AuthContext(user=user, workspace=ws, role=membership.role, session=sess)
    if payload.remember_device:
        await _issue_trusted_device(db, ctx, request, response, cfg)
    add_audit(db, workspace_id=ws.id, action="auth.login_succeeded", actor_type="user", actor_id=user.id, request=request)
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(ctx, cfg)


@router.get("/device-context")
async def device_context(request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.trustedBrowser:
        return {"trusted": False}
    dev = await _find_trusted_device(db, request)
    if not dev:
        return {"trusted": False}
    user = await db.get(User, dev.user_id)
    if not user:
        return {"trusted": False}
    return {"trusted": True, "name": user.name, "email": user.email, "user_id": user.id}


@router.post("/device-login")
async def device_login(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    if not cfg.features.trustedBrowser:
        raise AppError(404, "not_found", "可信浏览器未启用")
    dev = await _find_trusted_device(db, request)
    if not dev:
        raise AppError(401, "trusted_device_failed", "可信验证已失效，请使用密码登录")
    user = await db.get(User, dev.user_id)
    membership = (
        await db.execute(select(Membership).where(Membership.user_id == dev.user_id, Membership.workspace_id == dev.workspace_id))
    ).scalar_one_or_none()
    ws = await db.get(Workspace, dev.workspace_id)
    if not user or not membership or not ws:
        raise AppError(401, "trusted_device_failed", "可信验证已失效，请使用密码登录")
    if membership.suspended_at is not None:
        raise AppError(403, "member_suspended", "你的账号已被工作区停用，请联系所有者")
    if await workspace_ip_blocked(db, ws.id, client_ip(request)):
        raise AppError(403, "ip_blocked", "当前 IP 地址不在工作区允许范围内")
    sess, raw = await create_user_session(db, user, ws, request, membership.role)
    dev.last_used_at = utcnow()
    await db.flush()
    add_audit(db, workspace_id=ws.id, action="auth.trusted_login", actor_type="user", actor_id=user.id, resource_type="trusted_device", resource_id=dev.id, request=request)
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(AuthContext(user=user, workspace=ws, role=membership.role, session=sess), cfg)


@router.post("/trusted-device/enroll")
async def enroll_trusted_device(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.trustedBrowser:
        raise AppError(404, "not_found", "可信浏览器未启用")
    await _issue_trusted_device(db, ctx, request, response, cfg)
    add_audit(db, workspace_id=ctx.workspace_id, action="trusted_device.added", actor_type="user", actor_id=ctx.user.id, request=request)
    await db.commit()
    return {"ok": True}


@router.post("/logout")
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    ctx.session.revoked_at = utcnow()
    add_audit(db, workspace_id=ctx.workspace_id, action="auth.logout", actor_type="user", actor_id=ctx.user.id, request=request)
    await db.commit()
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"ok": True}


me_router = APIRouter(prefix="/api/v1", tags=["auth"])


@me_router.get("/me")
async def me(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    return me_payload(ctx, cfg)


@router.post("/step-up")
async def step_up(payload: StepUpIn, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    if not cfg.features.stepUpAuth:
        return {"ok": True, "required": False, "minutes": 0, "level": "password"}
    now = utcnow()
    since = now - timedelta(minutes=cfg.params.authLockMinutes)
    fails = (
        await db.execute(
            select(func.count())
            .select_from(AuditLog)
            .where(AuditLog.actor_id == ctx.user.id, AuditLog.action == "auth.step_up_failed", AuditLog.created_at > since)
        )
    ).scalar_one()
    if fails >= cfg.params.authMaxAttempts:
        raise AppError(423, "auth_locked", "尝试次数过多，请稍后再试")
    if not verify_password(ctx.user.password_hash, payload.password):
        add_audit(db, workspace_id=ctx.workspace_id, action="auth.step_up_failed", actor_type="user", actor_id=ctx.user.id, result="failed", resource_type="user", resource_id=ctx.user.id, request=request)
        await db.commit()
        raise AppError(400, "step_up_invalid", "密码不正确，请重试")
    raw, expires = await issue_step_up_token(db, ctx, cfg, level="password")
    add_audit(db, workspace_id=ctx.workspace_id, action="auth.step_up_succeeded", actor_type="user", actor_id=ctx.user.id, resource_type="session", resource_id=ctx.session.id, request=request, meta={"expires_at": expires.isoformat(), "level": "password", "method": "password"})
    await db.commit()
    return {"ok": True, "required": True, "token": raw, "expires_at": expires.isoformat(), "minutes": cfg.params.stepUpMinutes, "level": "password"}
