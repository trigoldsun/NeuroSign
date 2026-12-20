from __future__ import annotations

import base64
import hashlib
import logging
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import WebhookEndpoint
from .settings import settings

logger = logging.getLogger("qiyin.crypto")
_PREFIX = "v1:"


def _decode_key(raw: str) -> bytes | None:
    raw = (raw or "").strip()
    if not raw:
        return None
    try:
        key = base64.b64decode(raw, validate=True)
    except Exception:
        return None
    return key if len(key) == 32 else None


def _current_key() -> bytes:
    key = _decode_key(settings.app_enc_key)
    if key:
        return key
    # Development fallback only; production guard requires APP_ENC_KEY.
    return hashlib.sha256(("qiyin-dev-enc-v1:" + settings.secret_key).encode("utf-8")).digest()


def _key_candidates() -> list[bytes]:
    keys = [_current_key()]
    old = _decode_key(settings.app_enc_key_old)
    if old and old not in keys:
        keys.append(old)
    return keys


def _aad(purpose: str) -> bytes:
    return f"qiyin-{purpose}-secret-v1".encode("utf-8")


def encrypt_secret(plain: str, purpose: str = "webhook") -> str:
    nonce = os.urandom(12)
    ct = AESGCM(_current_key()).encrypt(nonce, plain.encode("utf-8"), _aad(purpose))
    return _PREFIX + base64.urlsafe_b64encode(nonce + ct).decode("ascii")


def decrypt_secret(token: str, purpose: str = "webhook") -> str:
    if not token or not token.startswith(_PREFIX):
        raise ValueError("unsupported secret ciphertext")
    data = base64.urlsafe_b64decode(token[len(_PREFIX):].encode("ascii"))
    nonce, ct = data[:12], data[12:]
    last_exc: Exception | None = None
    for key in _key_candidates():
        try:
            return AESGCM(key).decrypt(nonce, ct, _aad(purpose)).decode("utf-8")
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
    raise ValueError(f"cannot decrypt {purpose} secret") from last_exc


def endpoint_secret(ep: WebhookEndpoint) -> str:
    if ep.secret_enc:
        return decrypt_secret(ep.secret_enc)
    return ep.secret or ""


async def migrate_webhook_secrets(db: AsyncSession) -> int:
    """Encrypt legacy plaintext secrets and re-encrypt with the current key when rotated."""
    rows = (await db.execute(select(WebhookEndpoint))).scalars().all()
    changed = 0
    for ep in rows:
        plain = ""
        if ep.secret_enc:
            try:
                plain = decrypt_secret(ep.secret_enc)
            except Exception as exc:  # noqa: BLE001
                logger.warning("webhook secret decrypt failed endpoint=%s err=%s", ep.id, exc)
                continue
        elif ep.secret:
            plain = ep.secret
        if not plain:
            continue
        new_enc = encrypt_secret(plain)
        if ep.secret_enc != new_enc or ep.secret:
            ep.secret_enc = new_enc
            ep.secret = ""
            changed += 1
    if changed:
        await db.commit()
        logger.info("webhook secrets encrypted/re-encrypted count=%s", changed)
    return changed
