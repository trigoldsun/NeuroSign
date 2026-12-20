from __future__ import annotations

import base64

from fastapi import APIRouter, Depends, Request, Response
from fido2.utils import websafe_decode, websafe_encode
from fido2.webauthn import AuthenticationResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..config_service import load_config
from ..db import get_db
from ..errors import AppError
from ..models import (
    Membership,
    Session,
    User,
    WebAuthnChallenge,
    WebAuthnCredential,
    Workspace,
    new_id,
    utcnow,
)
from ..schemas import WebAuthnLoginOptionsIn, WebAuthnLoginVerifyIn, WebAuthnRegisterVerifyIn
from ..security import (
    AuthContext,
    add_audit,
    client_ip,
    constant_eq,
    create_user_session,
    hash_password,
    issue_step_up_token,
    require_auth,
    require_csrf,
    sha256_hex,
    user_agent,
    workspace_ip_blocked,
)
from ..settings import settings
from ..webauthn_service import (
    authenticate_begin_options,
    build_server,
    credential_from_row,
    descriptor_from_row,
    register_begin_options,
    rp_config,
    to_plain,
)
from .auth import _set_session_cookie, me_payload

router = APIRouter(prefix="/api/v1", tags=["webauthn"])
_CHALLENGE_TTL_SECONDS = 300
_DUMMY_HASH = hash_password("qiyin-webauthn-dummy-2026")


def _require_webauthn(cfg) -> None:
    if not cfg.features.webauthn:
        raise AppError(404, "not_found", "通行密钥功能未启用")


def _cred_dict(c: WebAuthnCredential) -> dict:
    return {
        "id": c.id,
        "name": c.name,
        "transports": c.transports or [],
        "aaguid": c.aaguid,
        "sign_count": c.sign_count,
        "created_at": c.created_at.isoformat() if c.created_at else None,
        "last_used_at": c.last_used_at.isoformat() if c.last_used_at else None,
    }


async def _create_challenge(db: AsyncSession, kind: str, state: dict, user_id: str | None) -> WebAuthnChallenge:
    from datetime import timedelta

    now = utcnow()
    row = WebAuthnChallenge(
        id=new_id(),
        kind=kind,
        user_id=user_id,
        state=state,
        expires_at=now + timedelta(seconds=_CHALLENGE_TTL_SECONDS),
    )
    db.add(row)
    await db.flush()
    return row


async def _load_challenge(db: AsyncSession, challenge_id: str, kind: str) -> WebAuthnChallenge:
    row = (
        await db.execute(select(WebAuthnChallenge).where(WebAuthnChallenge.id == challenge_id).with_for_update())
    ).scalar_one_or_none()
    now = utcnow()
    if not row or row.kind != kind or row.used_at is not None or row.expires_at <= now:
        raise AppError(400, "webauthn_challenge_invalid", "验证挑战无效或已过期，请重试")
    return row


@router.get("/me/webauthn/credentials")
async def list_my_credentials(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    rows = (
        await db.execute(
            select(WebAuthnCredential)
            .where(WebAuthnCredential.user_id == ctx.user.id, WebAuthnCredential.revoked_at.is_(None))
            .order_by(WebAuthnCredential.created_at)
        )
    ).scalars().all()
    rp_id, _rp_name, _origin = rp_config(cfg)
    return {"items": [_cred_dict(c) for c in rows], "rp_id": rp_id}


@router.post("/auth/webauthn/register/options")
async def webauthn_register_options(request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    existing = list(
        (
            await db.execute(
                select(WebAuthnCredential).where(
                    WebAuthnCredential.user_id == ctx.user.id, WebAuthnCredential.revoked_at.is_(None)
                )
            )
        ).scalars().all()
    )
    if len(existing) >= 10:
        raise AppError(409, "webauthn_limit", "最多注册 10 个通行密钥，请先移除不再使用的。")
    server = build_server(cfg)
    options, state = register_begin_options(server, ctx.user.id, ctx.user.email, ctx.user.name, existing)
    challenge = await _create_challenge(db, "register", state, ctx.user.id)
    add_audit(db, workspace_id=ctx.workspace_id, action="webauthn.register_started", actor_type="user", actor_id=ctx.user.id, resource_type="webauthn", request=request)
    await db.commit()
    return {"challenge_id": challenge.id, "options": options, "rp_id": rp_config(cfg)[0]}


@router.post("/auth/webauthn/register/verify")
async def webauthn_register_verify(
    payload: WebAuthnRegisterVerifyIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    challenge = await _load_challenge(db, payload.challenge_id, "register")
    if challenge.user_id != ctx.user.id:
        raise AppError(400, "webauthn_challenge_invalid", "验证挑战与当前用户不匹配")
    server = build_server(cfg)
    try:
        auth_data = server.register_complete(challenge.state, payload.credential)
    except Exception as exc:  # noqa: BLE001
        challenge.used_at = utcnow()
        add_audit(db, workspace_id=ctx.workspace_id, action="webauthn.register_failed", actor_type="user", actor_id=ctx.user.id, result="failed", request=request, meta={"error": str(exc)[:160]})
        await db.commit()
        raise AppError(400, "webauthn_failed", "通行密钥注册验证失败，请重试")
    cred_data = auth_data.credential_data
    if cred_data is None:
        raise AppError(400, "webauthn_failed", "注册响应缺少凭证数据")
    credential_id = websafe_encode(cred_data.credential_id)
    duplicate = (
        await db.execute(select(WebAuthnCredential).where(WebAuthnCredential.credential_id == credential_id))
    ).scalar_one_or_none()
    if duplicate and duplicate.revoked_at is None:
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(409, "webauthn_duplicate", "该通行密钥已注册")
    name = (payload.name or "通行密钥").strip()[:80] or "通行密钥"
    transports = []
    try:
        raw_transports = (payload.credential.get("response") or {}).get("transports") or []
        if isinstance(raw_transports, list):
            transports = [str(t)[:20] for t in raw_transports if isinstance(t, str)][:8]
    except Exception:  # noqa: BLE001
        transports = []
    if duplicate and duplicate.revoked_at is not None:
        row = duplicate
        row.revoked_at = None
        row.user_id = ctx.user.id
        row.credential_data = base64.b64encode(bytes(cred_data)).decode("ascii")
        row.name = name
        row.transports = transports
        row.aaguid = bytes(cred_data.aaguid).hex()
        row.sign_count = int(auth_data.counter or 0)
        row.last_used_at = None
    else:
        row = WebAuthnCredential(
            id=new_id(),
            user_id=ctx.user.id,
            credential_id=credential_id,
            credential_data=base64.b64encode(bytes(cred_data)).decode("ascii"),
            name=name,
            transports=transports,
            aaguid=bytes(cred_data.aaguid).hex(),
            sign_count=int(auth_data.counter or 0),
        )
        db.add(row)
    challenge.used_at = utcnow()
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="webauthn.registered",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="webauthn",
        resource_id=row.id,
        request=request,
        meta={"name": name, "aaguid": row.aaguid},
    )
    await db.commit()
    await db.refresh(row)
    return {"ok": True, "credential": _cred_dict(row)}


@router.delete("/me/webauthn/credentials/{cred_id}")
async def revoke_my_credential(cred_id: str, request: Request, db: AsyncSession = Depends(get_db)):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    row = await db.get(WebAuthnCredential, cred_id)
    if not row or row.user_id != ctx.user.id or row.revoked_at is not None:
        raise AppError(404, "not_found", "通行密钥不存在")
    row.revoked_at = utcnow()
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="webauthn.revoked",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="webauthn",
        resource_id=row.id,
        request=request,
        meta={"name": row.name},
    )
    await db.commit()
    return {"ok": True}


@router.post("/auth/webauthn/login/options")
async def webauthn_login_options(payload: WebAuthnLoginOptionsIn, request: Request, db: AsyncSession = Depends(get_db)):
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    email = (payload.email or "").strip().lower()
    user = None
    creds: list[WebAuthnCredential] = []
    if email:
        user = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if user:
            creds = list(
                (
                    await db.execute(
                        select(WebAuthnCredential).where(
                            WebAuthnCredential.user_id == user.id, WebAuthnCredential.revoked_at.is_(None)
                        )
                    )
                ).scalars().all()
            )
        if not user or not creds:
            # Avoid confirming account existence; fail with generic message.
            raise AppError(400, "webauthn_unavailable", "该账号未注册通行密钥，请使用密码登录")
    server = build_server(cfg)
    options, state = authenticate_begin_options(server, creds)
    challenge = await _create_challenge(db, "login", state, user.id if user else None)
    await db.commit()
    return {"challenge_id": challenge.id, "options": options, "rp_id": rp_config(cfg)[0]}


@router.post("/auth/webauthn/login/verify")
async def webauthn_login_verify(
    payload: WebAuthnLoginVerifyIn, request: Request, response: Response, db: AsyncSession = Depends(get_db)
):
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    challenge = await _load_challenge(db, payload.challenge_id, "login")
    cred_id = payload.credential.get("rawId") or payload.credential.get("id") or ""
    try:
        cred_b64 = str(cred_id)
        credential_id = websafe_encode(websafe_decode(cred_b64))
    except Exception:  # noqa: BLE001
        raise AppError(400, "webauthn_failed", "通行密钥凭据格式无效")
    row = (
        await db.execute(
            select(WebAuthnCredential).where(
                WebAuthnCredential.credential_id == credential_id, WebAuthnCredential.revoked_at.is_(None)
            )
        )
    ).scalar_one_or_none()
    if not row or (challenge.user_id and row.user_id != challenge.user_id):
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥验证失败")
    try:
        auth_resp = AuthenticationResponse.from_dict(payload.credential)
        new_counter = int(auth_resp.response.authenticator_data.counter or 0)
    except Exception:  # noqa: BLE001
        new_counter = 0
    server = build_server(cfg)
    try:
        server.authenticate_complete(challenge.state, [credential_from_row(row)], payload.credential)
    except Exception as exc:  # noqa: BLE001
        challenge.used_at = utcnow()
        add_audit(db, workspace_id=None, action="auth.webauthn_failed", actor_type="anonymous", actor_id=row.user_id, result="failed", request=request, meta={"error": str(exc)[:160]})
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥验证失败，请重试或使用密码登录")
    if row.sign_count and new_counter and new_counter <= row.sign_count:
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥计数器异常，凭证可能已被复制")
    row.sign_count = max(row.sign_count, new_counter)
    row.last_used_at = utcnow()
    challenge.used_at = utcnow()
    user = await db.get(User, row.user_id)
    if not user:
        await db.commit()
        raise AppError(401, "webauthn_failed", "账号不存在")
    membership = (
        await db.execute(select(Membership).where(Membership.user_id == user.id).order_by(Membership.created_at))
    ).scalars().first()
    if not membership:
        await db.commit()
        raise AppError(403, "forbidden", "账号未加入任何工作区")
    if membership.suspended_at is not None:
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
    add_audit(
        db,
        workspace_id=ws.id,
        action="auth.webauthn_login",
        actor_type="user",
        actor_id=user.id,
        resource_type="webauthn",
        resource_id=row.id,
        request=request,
    )
    await db.commit()
    _set_session_cookie(response, raw)
    return me_payload(ctx, cfg)


@router.post("/auth/step-up/webauthn/options")
async def step_up_webauthn_options(request: Request, db: AsyncSession = Depends(get_db)):
    """Begin a passkey assertion for high-assurance (strong) step-up re-authentication."""
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    if not cfg.features.stepUpAuth:
        raise AppError(404, "not_found", "敏感操作再认证未启用")
    creds = (
        await db.execute(
            select(WebAuthnCredential)
            .where(WebAuthnCredential.user_id == ctx.user.id, WebAuthnCredential.revoked_at.is_(None))
            .order_by(WebAuthnCredential.created_at)
        )
    ).scalars().all()
    if not creds:
        raise AppError(409, "passkey_not_registered", "尚未注册通行密钥。请先前往「设置 → 通行密钥」注册后再执行该操作。")
    server = build_server(cfg)
    options, state = authenticate_begin_options(server, list(creds))
    challenge = await _create_challenge(db, "step_up", state, ctx.user.id)
    await db.commit()
    return {"challenge_id": challenge.id, "options": options, "rp_id": rp_config(cfg)[0]}


@router.post("/auth/step-up/webauthn/verify")
async def step_up_webauthn_verify(
    payload: WebAuthnLoginVerifyIn, request: Request, db: AsyncSession = Depends(get_db)
):
    ctx = await require_auth(request, db)
    require_csrf(request, ctx)
    cfg = (await load_config(db)).config
    _require_webauthn(cfg)
    if not cfg.features.stepUpAuth:
        raise AppError(404, "not_found", "敏感操作再认证未启用")
    challenge = await _load_challenge(db, payload.challenge_id, "step_up")
    if challenge.user_id != ctx.user.id:
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(400, "webauthn_challenge_invalid", "验证挑战与当前用户不匹配")
    cred_id = payload.credential.get("rawId") or payload.credential.get("id") or ""
    try:
        credential_id = websafe_encode(websafe_decode(str(cred_id)))
    except Exception:  # noqa: BLE001
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(400, "webauthn_failed", "通行密钥凭据格式无效")
    row = (
        await db.execute(
            select(WebAuthnCredential).where(
                WebAuthnCredential.credential_id == credential_id,
                WebAuthnCredential.user_id == ctx.user.id,
                WebAuthnCredential.revoked_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if row is None:
        challenge.used_at = utcnow()
        add_audit(db, workspace_id=ctx.workspace_id, action="auth.step_up_webauthn_failed", actor_type="user", actor_id=ctx.user.id, result="failed", request=request)
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥验证失败，请重试")
    try:
        auth_resp = AuthenticationResponse.from_dict(payload.credential)
        new_counter = int(auth_resp.response.authenticator_data.counter or 0)
    except Exception:  # noqa: BLE001
        new_counter = 0
    server = build_server(cfg)
    try:
        server.authenticate_complete(challenge.state, [credential_from_row(row)], payload.credential)
    except Exception:  # noqa: BLE001
        challenge.used_at = utcnow()
        add_audit(db, workspace_id=ctx.workspace_id, action="auth.step_up_webauthn_failed", actor_type="user", actor_id=ctx.user.id, result="failed", resource_type="webauthn", resource_id=row.id, request=request)
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥验证失败，请重试")
    if row.sign_count and new_counter and new_counter <= row.sign_count:
        challenge.used_at = utcnow()
        await db.commit()
        raise AppError(401, "webauthn_failed", "通行密钥计数器异常，凭证可能已被复制")
    row.sign_count = max(row.sign_count, new_counter)
    row.last_used_at = utcnow()
    challenge.used_at = utcnow()
    raw, expires = await issue_step_up_token(db, ctx, cfg, level="strong")
    add_audit(
        db,
        workspace_id=ctx.workspace_id,
        action="auth.step_up_succeeded",
        actor_type="user",
        actor_id=ctx.user.id,
        resource_type="session",
        resource_id=ctx.session.id,
        request=request,
        meta={"expires_at": expires.isoformat(), "level": "strong", "method": "passkey", "credential_id": row.id},
    )
    await db.commit()
    return {"ok": True, "required": True, "token": raw, "expires_at": expires.isoformat(), "minutes": cfg.params.stepUpMinutes, "level": "strong", "method": "passkey"}
