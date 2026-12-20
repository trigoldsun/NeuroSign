from __future__ import annotations

"""Audit log hash-chain verification and export helpers (R4-E4)."""

import csv
import hashlib
import io
import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

GENESIS = "0" * 64

_VERIFY_SQL = text(
    r"""
WITH ordered AS (
  SELECT
    id,
    prev_hash,
    hash,
    meta_hash,
    encode(sha256(convert_to(COALESCE(metadata, '{}'::jsonb)::text, 'UTF8')), 'hex') AS calc_meta_hash,
    COALESCE(lag(hash) OVER (PARTITION BY workspace_id ORDER BY id), repeat('0', 64)) AS expected_prev,
    COALESCE(actor_type, 'system') AS actor_type,
    COALESCE(actor_id, '') AS actor_id,
    COALESCE(action, '') AS action,
    COALESCE(resource_type, '') AS resource_type,
    COALESCE(resource_id, '') AS resource_id,
    COALESCE(result, 'ok') AS result,
    COALESCE(ip, '') AS ip,
    COALESCE(user_agent, '') AS user_agent,
    COALESCE(request_id, '') AS request_id,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_iso,
    COALESCE(workspace_id, '') AS ws_text
  FROM audit_logs
  WHERE workspace_id IS NOT DISTINCT FROM CAST(:ws AS varchar)
)
SELECT
  id,
  prev_hash,
  hash,
  meta_hash,
  calc_meta_hash,
  expected_prev,
  encode(sha256(convert_to(
    expected_prev || E'\n' || id::text || E'\n' || ws_text || E'\n' ||
    actor_type || E'\n' || actor_id || E'\n' || action || E'\n' ||
    resource_type || E'\n' || resource_id || E'\n' || result || E'\n' ||
    ip || E'\n' || user_agent || E'\n' || request_id || E'\n' ||
    created_iso || E'\n' || calc_meta_hash
  , 'UTF8')), 'hex') AS calc_hash
FROM ordered
ORDER BY id
"""
)


def summarize_chain(rows: list[dict[str, Any]], workspace_id: str | None = None) -> dict[str, Any]:
    """Pure check over rows returned by the verification query (or equivalent fixtures)."""
    first_bad = None
    reason = None
    for row in rows:
        if row["prev_hash"] != row["expected_prev"]:
            first_bad, reason = row["id"], "prev_hash_mismatch"
            break
        if row["meta_hash"] != row["calc_meta_hash"]:
            first_bad, reason = row["id"], "meta_hash_mismatch"
            break
        if row["hash"] != row["calc_hash"]:
            first_bad, reason = row["id"], "hash_mismatch"
            break
    last = rows[-1] if rows else None
    return {
        "valid": first_bad is None,
        "workspace_id": workspace_id,
        "entries": len(rows),
        "head_hash": last["hash"] if last else None,
        "first_invalid_id": first_bad,
        "reason": reason,
        "last_entry_id": last["id"] if last else None,
    }


def anchor_dict(row: Any) -> dict[str, Any]:
    return {
        "id": row.id,
        "workspace_id": row.workspace_id,
        "anchor_seq": int(row.anchor_seq),
        "last_entry_id": int(row.last_entry_id),
        "entry_count": int(row.entry_count),
        "head_hash": row.head_hash,
        "prev_anchor_hash": row.prev_anchor_hash,
        "object_bucket": row.object_bucket,
        "object_key": row.object_key,
        "object_sha256": row.object_sha256,
        "lock_mode": row.object_lock_mode,
        "anchored_by": row.anchored_by,
        "created_at": _iso(row.created_at),
    }


async def list_anchors(db: AsyncSession, workspace_id: str | None, limit: int = 20) -> list[dict[str, Any]]:
    from .models import AuditAnchor

    chain_key = workspace_id or "__global__"
    rows = (
        await db.execute(
            select(AuditAnchor)
            .where(AuditAnchor.workspace_id == chain_key)
            .order_by(AuditAnchor.anchor_seq.desc())
            .limit(limit)
        )
    ).scalars().all()
    return [anchor_dict(r) for r in rows]


async def _check_anchors(db: AsyncSession, workspace_id: str | None, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Compare stored external anchors with the recomputed local chain prefix."""
    from .storage import get_anchor_object

    from .models import AuditAnchor

    chain_key = workspace_id or "__global__"
    anchors = (
        await db.execute(
            select(AuditAnchor)
            .where(AuditAnchor.workspace_id == chain_key)
            .order_by(AuditAnchor.anchor_seq.asc())
        )
    ).scalars().all()
    if not anchors:
        return {"anchored": False, "valid": True, "anchors_checked": 0, "latest": None, "first_invalid_anchor_id": None, "reason": None}
    by_id = {r["id"]: r for r in rows}
    bad_id = None
    bad_reason = None
    for anchor in anchors:
        row = by_id.get(anchor.last_entry_id)
        if row is None:
            bad_id, bad_reason = anchor.id, "anchor_entry_missing"
            break
        if row["calc_hash"] != anchor.head_hash:
            bad_id, bad_reason = anchor.id, "anchor_head_mismatch"
            break
        prefix_count = sum(1 for r in rows if r["id"] <= anchor.last_entry_id)
        if prefix_count != anchor.entry_count:
            bad_id, bad_reason = anchor.id, "anchor_count_mismatch"
            break
        try:
            obj = get_anchor_object(anchor.object_key)
        except Exception:  # noqa: BLE001
            bad_id, bad_reason = anchor.id, "anchor_object_missing"
            break
        if hashlib.sha256(obj).hexdigest() != anchor.object_sha256:
            bad_id, bad_reason = anchor.id, "anchor_object_tampered"
            break
        try:
            body = json.loads(obj.decode("utf-8"))
        except Exception:  # noqa: BLE001
            bad_id, bad_reason = anchor.id, "anchor_object_invalid"
            break
        if (
            body.get("workspace_id") != chain_key
            or body.get("last_entry_id") != anchor.last_entry_id
            or body.get("head_hash") != anchor.head_hash
            or body.get("entry_count") != anchor.entry_count
            or body.get("prev_anchor_hash") != anchor.prev_anchor_hash
        ):
            bad_id, bad_reason = anchor.id, "anchor_object_mismatch"
            break
    latest = anchors[-1]
    return {
        "anchored": True,
        "valid": bad_id is None,
        "anchors_checked": len(anchors),
        "latest": anchor_dict(latest),
        "first_invalid_anchor_id": bad_id,
        "reason": bad_reason,
    }


def _anchor_content(chain_key: str, anchor_seq: int, last_entry_id: int, entry_count: int, head_hash: str, prev_anchor_hash: str, anchored_at: str) -> bytes:
    body = {
        "format": "qiyin-audit-anchor-v1",
        "workspace_id": chain_key,
        "anchor_seq": anchor_seq,
        "last_entry_id": last_entry_id,
        "entry_count": entry_count,
        "head_hash": head_hash,
        "prev_anchor_hash": prev_anchor_hash,
        "anchored_at": anchored_at,
    }
    return json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


async def create_audit_anchor(
    db: AsyncSession,
    workspace_id: str | None,
    *,
    anchored_by: str | None = None,
    request: Any = None,
) -> dict[str, Any] | None:
    """Write the current chain head to the dedicated object-lock bucket and record the anchor row."""
    from .models import AuditAnchor
    from .security import add_audit
    from .storage import put_anchor_object

    chain_key = workspace_id or "__global__"
    await db.execute(text("SELECT pg_advisory_xact_lock(hashtext(:key))"), {"key": chain_key})
    if workspace_id is None:
        where = "workspace_id IS NULL"
        params: dict[str, Any] = {}
    else:
        where = "workspace_id = :ws"
        params = {"ws": workspace_id}
    last = (await db.execute(text(f"SELECT id, hash FROM audit_logs WHERE {where} ORDER BY id DESC LIMIT 1"), params)).first()
    if not last:
        return None
    latest = (
        await db.execute(
            select(AuditAnchor)
            .where(AuditAnchor.workspace_id == chain_key)
            .order_by(AuditAnchor.anchor_seq.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if latest and int(latest.last_entry_id) >= int(last.id):
        return {**anchor_dict(latest), "created": False}
    entry_count = int(
        (
            await db.execute(
                text(f"SELECT count(*) FROM audit_logs WHERE {where}"), params
            )
        ).scalar_one()
    )
    anchor_seq = int(latest.anchor_seq) + 1 if latest else 1
    prev_anchor_hash = latest.object_sha256 if latest else GENESIS
    anchored_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    content = _anchor_content(chain_key, anchor_seq, int(last.id), entry_count, last.hash, prev_anchor_hash, anchored_at)
    obj_sha = hashlib.sha256(content).hexdigest()
    object_key = f"audit-anchors/{chain_key}/{int(last.id):020d}-{last.hash[:16]}.json"
    try:
        bucket, lock_mode = put_anchor_object(object_key, content)
    except Exception as exc:  # noqa: BLE001 - anchoring unavailable should surface clearly
        raise RuntimeError(f"anchor object write failed: {exc}") from exc
    from .models import new_id

    row = AuditAnchor(
        id=new_id(),
        workspace_id=chain_key,
        anchor_seq=anchor_seq,
        last_entry_id=int(last.id),
        entry_count=entry_count,
        head_hash=last.hash,
        prev_anchor_hash=prev_anchor_hash,
        object_bucket=bucket,
        object_key=object_key,
        object_sha256=obj_sha,
        object_lock_mode=lock_mode,
        anchored_by=anchored_by,
    )
    db.add(row)
    await db.flush()
    add_audit(
        db,
        workspace_id=workspace_id,
        action="audit.anchor_written",
        actor_type="user" if anchored_by else "system",
        actor_id=anchored_by,
        resource_type="audit_anchor",
        resource_id=row.id,
        request=request,
        meta={
            "anchor_seq": anchor_seq,
            "last_entry_id": int(last.id),
            "entry_count": entry_count,
            "head_hash": last.hash,
            "object_key": object_key,
            "lock_mode": lock_mode,
        },
    )
    return {**anchor_dict(row), "created": True}


async def verify_audit_chain(db: AsyncSession, workspace_id: str | None) -> dict[str, Any]:
    result = await db.execute(_VERIFY_SQL, {"ws": workspace_id})
    rows = [dict(r._mapping) for r in result.all()]
    summary = summarize_chain(rows, workspace_id)
    local_valid = bool(summary["valid"])
    anchor_info = await _check_anchors(db, workspace_id, rows)
    summary["chain_valid"] = local_valid
    summary["anchor"] = anchor_info
    summary["valid"] = bool(local_valid and anchor_info["valid"])
    if local_valid and not anchor_info["valid"]:
        summary["reason"] = anchor_info.get("reason") or "anchor_mismatch"
        summary["first_invalid_anchor_id"] = anchor_info.get("first_invalid_anchor_id")
    summary["verified_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return summary


def _iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def entry_to_dict(row: Any) -> dict[str, Any]:
    return {
        "id": int(row.id),
        "workspace_id": row.workspace_id,
        "created_at": _iso(row.created_at),
        "actor_type": row.actor_type,
        "actor_id": row.actor_id,
        "action": row.action,
        "resource_type": row.resource_type,
        "resource_id": row.resource_id,
        "result": row.result,
        "ip": row.ip,
        "user_agent": row.user_agent,
        "request_id": row.request_id,
        "meta": row.meta or {},
        "prev_hash": row.prev_hash,
        "hash": row.hash,
    }


CSV_COLUMNS = [
    "id",
    "created_at",
    "workspace_id",
    "actor_type",
    "actor_id",
    "action",
    "resource_type",
    "resource_id",
    "result",
    "ip",
    "user_agent",
    "request_id",
    "meta",
    "prev_hash",
    "hash",
]


def build_export(entries: list[dict[str, Any]], fmt: str, manifest_base: dict[str, Any]) -> tuple[bytes, str, str, dict[str, Any]]:
    """Return (content_bytes, media_type, filename, manifest)."""
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=CSV_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        for item in entries:
            flat = dict(item)
            flat["meta"] = json.dumps(item.get("meta") or {}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            writer.writerow(flat)
        content = ("\ufeff" + buf.getvalue()).encode("utf-8")
        media_type = "text/csv; charset=utf-8"
        filename = "audit-logs.csv"
    else:
        content_entries = json.dumps(entries, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        manifest = {**manifest_base, "format": "json", "entries_sha256": hashlib.sha256(content_entries).hexdigest()}
        content = json.dumps({"manifest": manifest, "entries": entries}, ensure_ascii=False, indent=2).encode("utf-8")
        return content, "application/json; charset=utf-8", "audit-logs.json", {**manifest, "sha256": hashlib.sha256(content).hexdigest()}
    digest = hashlib.sha256(content).hexdigest()
    manifest = {**manifest_base, "format": "csv", "sha256": digest}
    return content, media_type, filename, manifest
