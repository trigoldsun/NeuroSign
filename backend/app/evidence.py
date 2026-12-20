from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from .models import Envelope, EnvelopeEvent

try:  # RFC 8785 JSON Canonicalization Scheme
    import rfc8785

    def canonical_json(payload: Any) -> bytes:
        out = rfc8785.dumps(payload)
        return out if isinstance(out, (bytes, bytearray)) else str(out).encode("utf-8")
except Exception:  # pragma: no cover - deterministic fallback
    def canonical_json(payload: Any) -> bytes:
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


GENESIS_HASH = "0" * 64


def now_iso(dt: datetime | None = None) -> str:
    dt = dt or datetime.now(timezone.utc)
    dt = dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def compute_event_hash(
    prev_hash: str, seq: int, event_type: str, occurred_at: str, payload: dict
) -> tuple[str, str]:
    canonical = canonical_json(payload or {})
    payload_hash = hashlib.sha256(canonical).hexdigest()
    raw = f"{prev_hash}|{seq}|{event_type}|{occurred_at}|{payload_hash}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest(), payload_hash


async def append_event(
    db: AsyncSession,
    envelope: Envelope,
    event_type: str,
    *,
    actor_type: str = "system",
    actor_id: str | None = None,
    payload: dict | None = None,
    occurred_at: str | None = None,
) -> EnvelopeEvent:
    if envelope.evidence_finalized_at is not None:
        raise RuntimeError("evidence chain is finalized; no further events may be appended")
    seq = (envelope.last_event_seq or 0) + 1
    prev_hash = envelope.evidence_head_hash or GENESIS_HASH
    ts = occurred_at or now_iso()
    payload = payload or {}
    digest, _ = compute_event_hash(prev_hash, seq, event_type, ts, payload)
    event = EnvelopeEvent(
        envelope_id=envelope.id,
        seq=seq,
        type=event_type,
        actor_type=actor_type,
        actor_id=actor_id,
        payload=payload,
        occurred_at=ts,
        prev_hash=prev_hash,
        hash=digest,
    )
    db.add(event)
    envelope.last_event_seq = seq
    envelope.evidence_head_hash = digest
    return event


def verify_chain(
    events: list[EnvelopeEvent], expected_head: str | None, require_finalized: bool = True
) -> dict:
    events = sorted(events, key=lambda e: e.seq)
    if not events:
        return {"valid": False, "first_invalid_seq": 1, "reason": "no_events", "event_count": 0, "head": None}
    prev = GENESIS_HASH
    for idx, ev in enumerate(events, start=1):
        if ev.seq != idx:
            return {
                "valid": False,
                "first_invalid_seq": idx,
                "reason": "seq_gap",
                "event_count": len(events),
                "head": events[-1].hash,
            }
        if ev.prev_hash != prev:
            return {
                "valid": False,
                "first_invalid_seq": ev.seq,
                "reason": "prev_hash_mismatch",
                "event_count": len(events),
                "head": events[-1].hash,
            }
        digest, _ = compute_event_hash(ev.prev_hash, ev.seq, ev.type, ev.occurred_at, ev.payload or {})
        if digest != ev.hash:
            return {
                "valid": False,
                "first_invalid_seq": ev.seq,
                "reason": "hash_mismatch",
                "event_count": len(events),
                "head": events[-1].hash,
            }
        prev = ev.hash
    last = events[-1]
    if require_finalized:
        if last.type != "evidence.finalized":
            return {
                "valid": False,
                "first_invalid_seq": last.seq,
                "reason": "not_finalized",
                "event_count": len(events),
                "head": last.hash,
            }
        if expected_head and last.hash != expected_head:
            return {
                "valid": False,
                "first_invalid_seq": last.seq,
                "reason": "head_mismatch",
                "event_count": len(events),
                "head": last.hash,
            }
    return {
        "valid": True,
        "first_invalid_seq": None,
        "reason": None,
        "event_count": len(events),
        "head": last.hash,
    }
