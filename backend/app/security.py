from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from fastapi import Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .errors import AppError
from .models import (
    AuditLog,
    Envelope,
    EnvelopeRecipient,
    IpRule,
    Membership,
    Session,
    SigningSession,
    SigningToken,
    StepUpToken,
    TrustedDevice,
    User,
    Workspace,
    utcnow,
)
from .settings import settings

_hasher = PasswordHasher(time_cost=3, memory_cost=65536, parallelism=4, hash_len=32, salt_len=16)

SESSION_COOKIE = "qiyin_session"
SIGN_COOKIE = "qiyin_sign"
DEVICE_COOKIE = "qiyin_device"

ROLE_RANK = {"auditor": 1, "sender": 2, "admin": 3, "owner": 4}


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password_hash: str, password: str) -> bool:
    try:
        return _hasher.verify(password_hash, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def is_strong_password(password: str) -> bool:
    """Account password policy: at least 10 chars with both letters and digits."""
    value = password or ""
    return len(value) >= 10 and any(ch.isalpha() for ch in value) and any(ch.isdigit() for ch in value)


def sha256_hex(data: str | bytes) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def random_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def new_token_pair() -> tuple[str, str]:
    raw = random_token(32)
    return raw, sha256_hex(raw)


def sign_text(purpose: str, value: str) -> str:
    return hmac.new(
        settings.secret_key.encode("utf-8"), f"{purpose}:{value}".encode("utf-8"), hashlib.sha256
    ).hexdigest()


def constant_eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def make_signing_token(token_id: str) -> str:
    id_bytes = uuid.UUID(token_id).bytes
    sig = hmac.new(settings.secret_key.encode("utf-8"), b"sign:" + id_bytes, hashlib.sha256).digest()[:16]
    return base64.urlsafe_b64encode(id_bytes + sig).decode("ascii").rstrip("=")


def parse_signing_token(raw: str) -> str | None:
    try:
        padded = raw + "=" * (-len(raw) % 4)
        data = base64.urlsafe_b64decode(padded.encode("ascii"))
        if len(data) != 32:
            return None
        id_bytes, sig = data[:16], data[16:]
        expected = hmac.new(settings.secret_key.encode("utf-8"), b"sign:" + id_bytes, hashlib.sha256).digest()[:16]
        if not hmac.compare_digest(sig, expected):
            return None
        return str(uuid.UUID(bytes=id_bytes))
    except Exception:
        return None


def token_entry_url(token_id: str) -> str:
    return f"{settings.app_base_url}/api/v1/signing/enter/{make_signing_token(token_id)}"


def client_ip(request: Request) -> str:
    real = request.headers.get("x-real-ip")
    if real:
        return real.strip()
    if request.client:
        return request.client.host
    return "127.0.0.1"


def user_agent(request: Request) -> str:
    return (request.headers.get("user-agent") or "")[:300]


def is_valid_email(email: str) -> bool:
    import re

    if not email or len(email) > 254:
        return False
    return bool(re.match(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$", email))


def is_valid_cidr(value: str) -> bool:
    try:
        ipaddress.ip_network(value.strip(), strict=False)
        return True
    except ValueError:
        return False


def ip_allowed(rules: list[IpRule], ip_str: str) -> bool:
    if not rules:
        return True
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    allow_rules = [r for r in rules if r.effect == "allow"]
    deny_rules = [r for r in rules if r.effect == "deny"]
    for rule in deny_rules:
        try:
            if addr in ipaddress.ip_network(rule.cidr, strict=False):
                return False
        except ValueError:
            continue
    if allow_rules:
        for rule in allow_rules:
            try:
                if addr in ipaddress.ip_network(rule.cidr, strict=False):
                    return True
            except ValueError:
                continue
        return False
    return True


async def workspace_ip_blocked(db: AsyncSession, workspace_id: str, ip_str: str) -> bool:
    rules = (await db.execute(select(IpRule).where(IpRule.workspace_id == workspace_id))).scalars().all()
    return not ip_allowed(list(rules), ip_str)


def add_audit(
    db: AsyncSession,
    *,
    workspace_id: str | None,
    action: str,
    actor_type: str = "user",
    actor_id: str | None = None,
    resource_type: str = "",
    resource_id: str | None = None,
    result: str = "ok",
    request: Request | None = None,
    meta: dict[str, Any] | None = None,
) -> None:
    db.add(
        AuditLog(
            workspace_id=workspace_id,
            actor_type=actor_type,
            actor_id=actor_id,
            action=action,
            resource_type=resource_type,
            resource_id=resource_id,
            result=result,
            ip=client_ip(request) if request else None,
            user_agent=user_agent(request) if request else None,
            request_id=getattr(request.state, "request_id", None) if request else None,
            meta=meta or {},
        )
    )


@dataclass
class AuthContext:
    user: User
    workspace: Workspace
    role: str
    session: Session

    @property
    def workspace_id(self) -> str:
        return self.workspace.id


async def get_current_user_optional(request: Request, db: AsyncSession) -> AuthContext | None:
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        return None
    token_hash = sha256_hex(raw)
    row = (
        await db.execute(
            select(Session, User, Workspace, Membership)
            .join(User, User.id == Session.user_id)
            .join(Workspace, Workspace.id == Session.workspace_id)
            .join(Membership, (Membership.user_id == User.id) & (Membership.workspace_id == Workspace.id))
            .where(Session.token_hash == token_hash)
        )
    ).first()
    if not row:
        return None
    sess, user, workspace, membership = row
    now = utcnow()
    if sess.revoked_at is not None or sess.expires_at <= now:
        return None
    if membership.suspended_at is not None:
        raise AppError(403, "member_suspended", "你的账号已被工作区停用，请联系所有者")
    ip_ok = not await workspace_ip_blocked(db, workspace.id, client_ip(request))
    if not ip_ok:
        raise AppError(403, "ip_blocked", "当前 IP 地址不在工作区允许范围内")
    request.state.workspace_id = workspace.id
    return AuthContext(user=user, workspace=workspace, role=membership.role, session=sess)


async def require_auth(request: Request, db: AsyncSession) -> AuthContext:
    ctx = await get_current_user_optional(request, db)
    if ctx is None:
        raise AppError(401, "unauthenticated", "请先登录")
    return ctx


def require_csrf(request: Request, ctx: AuthContext) -> None:
    header = request.headers.get("x-csrf-token", "")
    if not header or not constant_eq(header, ctx.session.csrf_token):
        raise AppError(403, "csrf_failed", "请求校验失败，请刷新页面后重试")


def require_role(ctx: AuthContext, roles: set[str]) -> None:
    if ctx.role not in roles:
        raise AppError(403, "forbidden", "你的角色无权执行此操作")


def require_permission_ctx(ctx: AuthContext, permission: str, cfg) -> None:
    from .permissions import require_permission

    require_permission(ctx, permission, cfg)


STEP_UP_HEADER = "x-step-up-token"


async def issue_step_up_token(db: AsyncSession, ctx: AuthContext, cfg, level: str = "password") -> tuple[str, datetime]:
    raw = random_token(32)
    now = utcnow()
    expires = now + timedelta(minutes=cfg.params.stepUpMinutes)
    db.add(
        StepUpToken(
            user_id=ctx.user.id,
            session_id=ctx.session.id,
            token_hash=sha256_hex(raw),
            level=level if level in {"password", "strong"} else "password",
            expires_at=expires,
        )
    )
    await db.flush()
    return raw, expires


async def find_step_up_token(request: Request, ctx: AuthContext, db: AsyncSession) -> StepUpToken | None:
    raw = (request.headers.get(STEP_UP_HEADER) or "").strip()
    if not raw:
        return None
    return (
        await db.execute(
            select(StepUpToken).where(
                StepUpToken.token_hash == sha256_hex(raw),
                StepUpToken.user_id == ctx.user.id,
                StepUpToken.session_id == ctx.session.id,
                StepUpToken.revoked_at.is_(None),
                StepUpToken.expires_at > utcnow(),
            )
        )
    ).scalar_one_or_none()


async def has_valid_step_up(request: Request, ctx: AuthContext, db: AsyncSession) -> bool:
    return await find_step_up_token(request, ctx, db) is not None


async def require_step_up(request: Request, ctx: AuthContext, db: AsyncSession, cfg, level: str = "password") -> None:
    """Require a password step-up token, or level='strong' (passkey) for high-risk operations."""
    if not cfg.features.stepUpAuth:
        return
    token = await find_step_up_token(request, ctx, db)
    if token is None:
        raise AppError(403, "step_up_required", "该操作需要重新验证身份，请输入当前账号密码确认。")
    if level == "strong" and token.level != "strong":
        if not cfg.features.webauthn:
            raise AppError(403, "step_up_strong_unavailable", "通行密钥功能未启用，无法完成高风险操作再认证。")
        raise AppError(403, "step_up_strong_required", "该操作属于高风险操作，请使用已注册的通行密钥（Passkey）完成再认证。")


def can_manage_envelopes(ctx: AuthContext, envelope: Envelope, sender_scope: str = "workspace") -> bool:
    if ctx.role in {"owner", "admin"}:
        return True
    if ctx.role == "sender":
        return sender_scope == "workspace" or envelope.sender_id == ctx.user.id
    return False


@dataclass
class SigningContext:
    envelope: Envelope
    recipient: EnvelopeRecipient
    token: SigningToken
    session: SigningSession


async def require_signing_session(request: Request, db: AsyncSession) -> SigningContext:
    raw = request.cookies.get(SIGN_COOKIE)
    if not raw:
        raise AppError(401, "signing_session_missing", "请从邮件中的签署链接进入")
    sess = (
        await db.execute(select(SigningSession).where(SigningSession.session_token_hash == sha256_hex(raw)))
    ).scalar_one_or_none()
    if not sess or sess.revoked_at is not None or sess.expires_at <= utcnow():
        raise AppError(401, "signing_session_expired", "签署会话已过期，请重新打开邮件链接")
    token = await db.get(SigningToken, sess.token_id)
    recipient = await db.get(EnvelopeRecipient, sess.recipient_id)
    envelope = await db.get(Envelope, sess.envelope_id)
    if not token or token.revoked_at is not None or token.expires_at <= utcnow():
        raise AppError(401, "signing_token_revoked", "签署链接已失效")
    if not recipient or not envelope:
        raise AppError(404, "not_found", "签署信息不存在")
    return SigningContext(envelope=envelope, recipient=recipient, token=token, session=sess)


def require_sign_csrf(request: Request, sctx: SigningContext) -> None:
    header = request.headers.get("x-sign-csrf", "")
    if not header or not constant_eq(header, sctx.session.csrf_token):
        raise AppError(403, "csrf_failed", "请求校验失败，请刷新页面后重试")


async def create_user_session(
    db: AsyncSession, user: User, workspace: Workspace, request: Request, role: str
) -> tuple[Session, str]:
    raw, token_hash = new_token_pair()
    expires = utcnow() + timedelta(hours=12)
    sess = Session(
        user_id=user.id,
        workspace_id=workspace.id,
        token_hash=token_hash,
        csrf_token=random_token(24),
        ip=client_ip(request),
        user_agent=user_agent(request),
        expires_at=expires,
    )
    db.add(sess)
    await db.flush()
    return sess, raw


def human_ticket(db_id: str) -> str:
    return f"{db_id}.{sign_text('human', db_id)[:32]}"


def verify_human_ticket_signature(token: str) -> str | None:
    if not token or "." not in token:
        return None
    db_id, sig = token.rsplit(".", 1)
    if not constant_eq(sig, sign_text("human", db_id)[:32]):
        return None
    return db_id
