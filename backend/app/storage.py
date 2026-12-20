from __future__ import annotations

import hashlib
import io
import logging
from functools import lru_cache
from datetime import datetime, timedelta, timezone

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Blob, ObjectReference, new_id
from .settings import settings

logger = logging.getLogger("qiyin.storage")


@lru_cache(maxsize=1)
def s3_client():
    return boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        aws_access_key_id=settings.s3_access_key,
        aws_secret_access_key=settings.s3_secret_key,
        region_name=settings.s3_region,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )


def ensure_bucket() -> None:
    client = s3_client()
    try:
        client.head_bucket(Bucket=settings.s3_bucket)
    except ClientError:
        try:
            client.create_bucket(Bucket=settings.s3_bucket)
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
                raise


def _key(sha: str) -> str:
    return f"blobs/{sha[:2]}/{sha}"


async def put_blob(db: AsyncSession, data: bytes, mime: str = "application/octet-stream") -> Blob:
    sha = hashlib.sha256(data).hexdigest()
    existing = await db.get(Blob, sha)
    if existing:
        return existing
    client = s3_client()
    key = _key(sha)
    client.put_object(
        Bucket=settings.s3_bucket,
        Key=key,
        Body=data,
        ContentType=mime,
        Metadata={"sha256": sha},
    )
    blob = Blob(sha256=sha, size_bytes=len(data), mime=mime, storage_key=key)
    db.add(blob)
    await db.flush()
    return blob


async def get_blob_bytes(db: AsyncSession, sha: str) -> bytes:
    blob = await db.get(Blob, sha)
    if not blob:
        raise FileNotFoundError(sha)
    client = s3_client()
    obj = client.get_object(Bucket=settings.s3_bucket, Key=blob.storage_key)
    return obj["Body"].read()


def delete_object_by_key(key: str) -> None:
    try:
        s3_client().delete_object(Bucket=settings.s3_bucket, Key=key)
    except ClientError as exc:
        logger.warning("s3 delete failed key=%s err=%s", key, exc)


def add_reference(db: AsyncSession, blob_sha: str, owner_type: str, owner_id: str) -> None:
    db.add(ObjectReference(id=new_id(), blob_sha256=blob_sha, owner_type=owner_type, owner_id=owner_id))


async def blob_url_available(db: AsyncSession, sha: str) -> bool:
    return (await db.get(Blob, sha)) is not None


async def storage_usage(db: AsyncSession, workspace_id: str) -> dict:
    from .models import Envelope, EnvelopeArtifact, EnvelopeAttachment, EnvelopeDocument, SignatureAsset

    env_ids = list(
        (await db.execute(select(Envelope.id).where(Envelope.workspace_id == workspace_id))).scalars().all()
    )
    if not env_ids:
        return {
            "physical_bytes": 0,
            "logical_bytes": 0,
            "saved_bytes": 0,
            "object_count": 0,
            "reference_count": 0,
            "top_envelopes": [],
        }
    doc_rows = list(
        (await db.execute(select(EnvelopeDocument).where(EnvelopeDocument.envelope_id.in_(env_ids)))).scalars().all()
    )
    art_rows = list(
        (await db.execute(select(EnvelopeArtifact).where(EnvelopeArtifact.envelope_id.in_(env_ids)))).scalars().all()
    )
    asset_rows = list(
        (
            await db.execute(
                select(SignatureAsset).where(
                    SignatureAsset.envelope_id.in_(env_ids), SignatureAsset.is_active.is_(True)
                )
            )
        ).scalars().all()
    )
    att_rows = list(
        (await db.execute(select(EnvelopeAttachment).where(EnvelopeAttachment.envelope_id.in_(env_ids)))).scalars().all()
    )
    source_shas = {d.source_blob_sha256 for d in doc_rows if d.source_blob_sha256}
    referenced_shas: set[str] = (
        {d.blob_sha256 for d in doc_rows}
        | source_shas
        | {a.blob_sha256 for a in art_rows}
        | {s.blob_sha256 for s in asset_rows}
        | {a.blob_sha256 for a in att_rows}
    )
    blobs = (
        await db.execute(select(Blob).where(Blob.sha256.in_(referenced_shas)))
    ).scalars().all() if referenced_shas else []
    by_sha = {b.sha256: b for b in blobs}
    physical = sum(b.size_bytes for b in blobs)
    logical = (
        sum(d.size_bytes for d in doc_rows)
        + sum(by_sha[sha].size_bytes for sha in source_shas if sha in by_sha)
        + sum(a.size_bytes for a in art_rows)
        + sum(by_sha[s.blob_sha256].size_bytes for s in asset_rows if s.blob_sha256 in by_sha)
        + sum(a.size_bytes for a in att_rows)
    )
    saved = max(0, logical - physical)
    env_usage: dict[str, int] = {}
    for d in doc_rows:
        env_usage[d.envelope_id] = env_usage.get(d.envelope_id, 0) + d.size_bytes
    for a in art_rows:
        env_usage[a.envelope_id] = env_usage.get(a.envelope_id, 0) + a.size_bytes
    for s in asset_rows:
        if s.blob_sha256 in by_sha:
            env_usage[s.envelope_id] = env_usage.get(s.envelope_id, 0) + by_sha[s.blob_sha256].size_bytes
    for a in att_rows:
        env_usage[a.envelope_id] = env_usage.get(a.envelope_id, 0) + a.size_bytes
    envs = {e.id: e for e in (await db.execute(select(Envelope).where(Envelope.id.in_(env_ids)))).scalars().all()}
    top = sorted(env_usage.items(), key=lambda kv: kv[1], reverse=True)[:10]
    top_items = [
        {
            "envelope_id": eid,
            "title": envs[eid].title if eid in envs else "已删除信封",
            "status": envs[eid].status if eid in envs else "deleted",
            "bytes": size,
        }
        for eid, size in top
    ]
    return {
        "physical_bytes": physical,
        "logical_bytes": logical,
        "saved_bytes": saved,
        "object_count": len(blobs),
        "reference_count": len(doc_rows) + len(art_rows) + len(asset_rows) + len(att_rows),
        "top_envelopes": top_items,
    }


ANCHOR_RETENTION_DAYS = 3650


def anchor_bucket_name() -> str:
    return f"{settings.s3_bucket}-audit-anchors"


def ensure_anchor_bucket() -> str:
    """Create a dedicated object-lock bucket for audit anchors (falls back to regular bucket creation)."""
    bucket = anchor_bucket_name()
    client = s3_client()
    try:
        client.head_bucket(Bucket=bucket)
        return bucket
    except ClientError:
        pass
    try:
        client.create_bucket(Bucket=bucket, ObjectLockEnabledForBucket=True)
    except ClientError as exc:
        code = exc.response.get("Error", {}).get("Code", "")
        if code not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
            try:
                client.create_bucket(Bucket=bucket)
            except ClientError as exc2:
                code2 = exc2.response.get("Error", {}).get("Code", "")
                if code2 not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
                    raise
    return bucket


def put_anchor_object(key: str, data: bytes, *, content_type: str = "application/json") -> tuple[str, str]:
    """Write an anchor object with object-lock retention when supported.

    Returns (bucket, lock_mode) where lock_mode is GOVERNANCE or "" when the bucket lacks Object Lock.
    """
    bucket = ensure_anchor_bucket()
    client = s3_client()
    sha = hashlib.sha256(data).hexdigest()
    base = dict(Bucket=bucket, Key=key, Body=data, ContentType=content_type, Metadata={"sha256": sha})
    until = datetime.now(timezone.utc) + timedelta(days=ANCHOR_RETENTION_DAYS)
    try:
        client.put_object(**base, ObjectLockMode="GOVERNANCE", ObjectLockRetainUntilDate=until)
        return bucket, "GOVERNANCE"
    except ClientError as exc:
        logger.warning("anchor object-lock put failed key=%s err=%s; retrying without lock", key, exc)
        client.put_object(**base)
        return bucket, ""


def get_anchor_object(key: str) -> bytes:
    return s3_client().get_object(Bucket=anchor_bucket_name(), Key=key)["Body"].read()
