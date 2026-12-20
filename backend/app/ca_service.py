from __future__ import annotations

"""Self-built CA for evidence package signing (R4-2 / pending item 5).

Creates a local root CA and a leaf evidence signer certificate. Private keys are
encrypted with APP_ENC_KEY via AES-256-GCM (purpose-separated AAD) before being
stored in ``ca_keys``. This CA is self-built: it is NOT trusted by public trust
stores and does not constitute a licensed CA, trusted timestamp or QES.
"""

import hashlib
from datetime import datetime, timedelta, timezone
from typing import Any

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.x509.oid import NameOID
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import CaKey, new_id, utcnow
from .store_crypto import decrypt_secret, encrypt_secret

SCHEME = "RSA-PKCS1v15-SHA256"
CA_NOTE = "自建 CA（非公共信任根、非持牌 CA、非合格电子签名/可信时间戳）"
ROOT_PURPOSE = "ca-root-key-v1"
SIGNER_PURPOSE = "ca-signer-key-v1"


def _pem_cert(cert: x509.Certificate) -> str:
    return cert.public_bytes(serialization.Encoding.PEM).decode("ascii")


def _pem_key(key: rsa.RSAPrivateKey) -> str:
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")


def fingerprint(cert: x509.Certificate) -> str:
    return hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


async def _create_root(db: AsyncSession) -> CaKey:
    key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Qiyin Self-Built Evidence CA"),
            x509.NameAttribute(NameOID.COMMON_NAME, "Qiyin Self-Built Evidence Root CA"),
        ]
    )
    now = utcnow()
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    row = CaKey(
        id=new_id(),
        kind="root",
        common_name="Qiyin Self-Built Evidence Root CA",
        cert_pem=_pem_cert(cert),
        key_pem_enc=encrypt_secret(_pem_key(key), ROOT_PURPOSE),
        fingerprint_sha256=fingerprint(cert),
        serial_hex=format(cert.serial_number, "x"),
        not_before=cert.not_valid_before_utc,
        not_after=cert.not_valid_after_utc,
        active=True,
    )
    db.add(row)
    await db.flush()
    return row


async def _create_signer(db: AsyncSession, root: CaKey) -> CaKey:
    root_cert = x509.load_pem_x509_certificate(root.cert_pem.encode("ascii"))
    root_key = serialization.load_pem_private_key(
        decrypt_secret(root.key_pem_enc, ROOT_PURPOSE).encode("ascii"), password=None
    )
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Qiyin Self-Built Evidence CA"),
            x509.NameAttribute(NameOID.COMMON_NAME, "Qiyin Evidence Package Signer"),
        ]
    )
    now = utcnow()
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(root_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=1825))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=True,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(root_key.public_key()), critical=False)
        .sign(root_key, hashes.SHA256())
    )
    row = CaKey(
        id=new_id(),
        kind="signer",
        common_name="Qiyin Evidence Package Signer",
        cert_pem=_pem_cert(cert),
        key_pem_enc=encrypt_secret(_pem_key(key), SIGNER_PURPOSE),
        fingerprint_sha256=fingerprint(cert),
        serial_hex=format(cert.serial_number, "x"),
        not_before=cert.not_valid_before_utc,
        not_after=cert.not_valid_after_utc,
        active=True,
    )
    db.add(row)
    await db.flush()
    return row


async def ensure_ca(db: AsyncSession) -> tuple[CaKey, CaKey]:
    """Return (root, signer), generating missing CA material lazily."""
    root = (
        await db.execute(select(CaKey).where(CaKey.kind == "root", CaKey.active.is_(True)).order_by(CaKey.created_at.desc()))
    ).scalars().first()
    if root is None:
        root = await _create_root(db)
    signer = (
        await db.execute(
            select(CaKey)
            .where(CaKey.kind == "signer", CaKey.active.is_(True))
            .order_by(CaKey.created_at.desc())
        )
    ).scalars().first()
    now = utcnow()
    if signer is None or signer.not_after <= now + timedelta(days=30):
        for old in (
            await db.execute(select(CaKey).where(CaKey.kind == "signer", CaKey.active.is_(True)))
        ).scalars().all():
            old.active = False
        signer = await _create_signer(db, root)
    return root, signer


def _row_info(row: CaKey) -> dict[str, Any]:
    return {
        "id": row.id,
        "kind": row.kind,
        "common_name": row.common_name,
        "cert_pem": row.cert_pem,
        "fingerprint_sha256": row.fingerprint_sha256,
        "serial_hex": row.serial_hex,
        "not_before": _iso(row.not_before),
        "not_after": _iso(row.not_after),
        "created_at": _iso(row.created_at),
    }


async def ca_info(db: AsyncSession) -> dict[str, Any]:
    root, signer = await ensure_ca(db)
    return {
        "scheme": SCHEME,
        "self_built_ca": True,
        "trusted_by_public_roots": False,
        "note": CA_NOTE,
        "root": _row_info(root),
        "signer": _row_info(signer),
    }


async def signing_material(db: AsyncSession) -> dict[str, Any]:
    root, signer = await ensure_ca(db)
    key = serialization.load_pem_private_key(
        decrypt_secret(signer.key_pem_enc, SIGNER_PURPOSE).encode("ascii"), password=None
    )
    return {
        "root_cert_pem": root.cert_pem,
        "signer_cert_pem": signer.cert_pem,
        "signer_key": key,
        "root_fingerprint": root.fingerprint_sha256,
        "signer_fingerprint": signer.fingerprint_sha256,
        "scheme": SCHEME,
        "ca_note": CA_NOTE,
    }


def sign_bytes(material: dict[str, Any], data: bytes) -> bytes:
    return material["signer_key"].sign(data, padding.PKCS1v15(), hashes.SHA256())


def verify_manifest_signature(manifest_bytes: bytes, signature: bytes, root_cert_pem: bytes, signer_cert_pem: bytes) -> dict[str, Any]:
    """Verify leaf-issued-by-root chain and RSA PKCS#1 v1.5 SHA-256 signature over manifest bytes."""
    result: dict[str, Any] = {"valid": False, "reason": None}
    try:
        root = x509.load_pem_x509_certificate(root_cert_pem)
        signer = x509.load_pem_x509_certificate(signer_cert_pem)
        result["root_sha256"] = fingerprint(root)
        result["signer_sha256"] = fingerprint(signer)
        now = datetime.now(timezone.utc)
        if not (root.not_valid_before_utc <= now <= root.not_valid_after_utc):
            result["reason"] = "root_cert_expired_or_not_yet_valid"
            return result
        if not (signer.not_valid_before_utc <= now <= signer.not_valid_after_utc):
            result["reason"] = "signer_cert_expired_or_not_yet_valid"
            return result
        try:
            signer.verify_directly_issued_by(root)
        except Exception:  # noqa: BLE001
            result["reason"] = "signer_not_issued_by_root"
            return result
        bc = root.extensions.get_extension_for_class(x509.BasicConstraints).value
        if not bc.ca:
            result["reason"] = "root_not_ca"
            return result
        signer.public_key().verify(signature, manifest_bytes, padding.PKCS1v15(), hashes.SHA256())
    except Exception as exc:  # noqa: BLE001
        result["reason"] = f"signature_invalid: {type(exc).__name__}"
        return result
    result["valid"] = True
    return result
