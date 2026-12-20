from __future__ import annotations

"""Operational reporting (R4-F1) and compliance ledger (R4-F3) computations."""

import csv
import hashlib
import io
import json
import statistics
from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from typing import Any

TERMINAL = {"completed", "declined", "voided"}
IN_PROGRESS = {"sent", "delivered", "correcting"}
STATUS_ORDER = ["draft", "sent", "delivered", "correcting", "completed", "declined", "voided", "expired"]

DEFINITIONS = {
    "cohort": "期内创建：created_at 落在 [from 00:00:00Z, to+1d 00:00:00Z) 且未删除的信封（含后续被留存清理的信封）。",
    "completion_rate": "完成率 = 期内创建且当前状态为 completed 的信封数 ÷ 期内创建数。",
    "decline_rate": "拒绝率 = 期内创建且当前状态为 declined 的信封数 ÷ 期内创建数。",
    "void_rate": "作废率 = 期内创建且当前状态为 voided 的信封数 ÷ 期内创建数。",
    "avg_completion_seconds": "平均/中位完成时长：完成时间落在统计区间内、且 sent_at 非空且 completed_at > sent_at 的已完成信封的 (completed_at - sent_at) 秒数。",
    "daily": "按日趋势：created 按创建日（UTC）计数；completed/declined/voided 分别按 completed_at / declined_at / voided_at 的 UTC 日计数。",
    "by_initiator": "按发起人：基于期内创建队列，按 sender_id 分组，仅统计当前用户可见的信封。",
}


def parse_day(value: str | None, *, name: str = "date") -> date | None:
    if value is None or not str(value).strip():
        return None
    try:
        return datetime.strptime(str(value).strip(), "%Y-%m-%d").date()
    except ValueError as exc:
        raise ValueError(f"{name} 日期格式应为 YYYY-MM-DD") from exc


def resolve_range(from_date: str | None, to_date: str | None, now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(timezone.utc).date()
    end = parse_day(to_date, name="to") or today
    start = parse_day(from_date, name="from") or (end - timedelta(days=29))
    if start > end:
        raise ValueError("开始日期不能晚于结束日期")
    days = (end - start).days + 1
    if days > 366:
        raise ValueError("统计区间最长 366 天")
    start_dt = datetime.combine(start, time.min, tzinfo=timezone.utc)
    end_dt_excl = datetime.combine(end + timedelta(days=1), time.min, tzinfo=timezone.utc)
    return {
        "from_day": start,
        "to_day": end,
        "from_dt": start_dt,
        "to_dt_excl": end_dt_excl,
        "days": days,
        "from": start.isoformat(),
        "to": end.isoformat(),
    }


def _utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _iso(dt: datetime | None) -> str | None:
    v = _utc(dt)
    return v.strftime("%Y-%m-%dT%H:%M:%S.") + f"{v.microsecond // 1000:03d}Z" if v else None


def completion_seconds(env: Any) -> int | None:
    completed = _utc(getattr(env, "completed_at", None))
    sent = _utc(getattr(env, "sent_at", None))
    if completed is None or sent is None or completed <= sent:
        return None
    return int((completed - sent).total_seconds())


def _rate(part: int, whole: int) -> float | None:
    if whole <= 0:
        return None
    return round(part / whole, 4)


def compute_overview(
    envs: list[Any],
    rng: dict[str, Any],
    user_names: dict[str, str],
) -> dict[str, Any]:
    from_dt: datetime = rng["from_dt"]
    to_excl: datetime = rng["to_dt_excl"]
    from_day: date = rng["from_day"]
    to_day: date = rng["to_day"]

    cohort = []
    for env in envs:
        created = _utc(getattr(env, "created_at", None))
        if created is None or getattr(env, "deleted_at", None) is not None:
            continue
        if from_dt <= created < to_excl:
            cohort.append(env)

    status_counts = {s: 0 for s in STATUS_ORDER}
    purged_in_cohort = 0
    for env in cohort:
        status = getattr(env, "status", "draft")
        status_counts[status] = status_counts.get(status, 0) + 1
        if getattr(env, "purged_at", None) is not None:
            purged_in_cohort += 1
    cohort_size = len(cohort)
    completed = status_counts.get("completed", 0)
    declined = status_counts.get("declined", 0)
    voided = status_counts.get("voided", 0)
    draft = status_counts.get("draft", 0)
    in_progress = sum(status_counts.get(s, 0) for s in IN_PROGRESS)

    daily_map: dict[str, dict[str, int]] = {}
    cursor = from_day
    while cursor <= to_day:
        daily_map[cursor.isoformat()] = {"date": cursor.isoformat(), "created": 0, "completed": 0, "declined": 0, "voided": 0}
        cursor += timedelta(days=1)

    durations: list[int] = []
    for env in envs:
        if getattr(env, "deleted_at", None) is not None:
            continue
        created_dt = _utc(getattr(env, "created_at", None))
        if created_dt and from_dt <= created_dt < to_excl:
            key = created_dt.date().isoformat()
            if key in daily_map:
                daily_map[key]["created"] += 1
        comp = _utc(getattr(env, "completed_at", None))
        if comp and getattr(env, "status", "") == "completed" and from_dt <= comp < to_excl:
            key = comp.date().isoformat()
            if key in daily_map:
                daily_map[key]["completed"] += 1
            secs = completion_seconds(env)
            if secs is not None:
                durations.append(secs)
        dec = _utc(getattr(env, "declined_at", None))
        if dec is None and getattr(env, "status", "") == "declined":
            dec = _utc(getattr(env, "updated_at", None))
        if dec and getattr(env, "status", "") == "declined" and from_dt <= dec < to_excl:
            key = dec.date().isoformat()
            if key in daily_map:
                daily_map[key]["declined"] += 1
        void = _utc(getattr(env, "voided_at", None))
        if void and getattr(env, "status", "") == "voided" and from_dt <= void < to_excl:
            key = void.date().isoformat()
            if key in daily_map:
                daily_map[key]["voided"] += 1

    by_init: dict[str, dict[str, Any]] = {}
    for env in cohort:
        sender_id = getattr(env, "sender_id", "") or "unknown"
        row = by_init.setdefault(
            sender_id,
            {
                "user_id": sender_id,
                "name": user_names.get(sender_id, "未知用户"),
                "created": 0,
                "completed": 0,
                "declined": 0,
                "voided": 0,
                "in_progress": 0,
                "_durations": [],
            },
        )
        row["created"] += 1
        st = getattr(env, "status", "draft")
        if st == "completed":
            row["completed"] += 1
            secs = completion_seconds(env)
            if secs is not None:
                row["_durations"].append(secs)
        elif st == "declined":
            row["declined"] += 1
        elif st == "voided":
            row["voided"] += 1
        elif st in IN_PROGRESS:
            row["in_progress"] += 1
    by_initiator = []
    for row in sorted(by_init.values(), key=lambda r: (-r["created"], r["name"])):
        ds = row.pop("_durations")
        row["completion_rate"] = _rate(row["completed"], row["created"])
        row["avg_completion_seconds"] = int(round(sum(ds) / len(ds))) if ds else None
        by_initiator.append(row)

    return {
        "period": {"from": rng["from"], "to": rng["to"], "timezone": "UTC", "days": rng["days"]},
        "generated_at": _iso(datetime.now(timezone.utc)),
        "totals": {
            "created": cohort_size,
            "draft": draft,
            "in_progress": in_progress,
            "completed": completed,
            "declined": declined,
            "voided": voided,
            "purged_in_cohort": purged_in_cohort,
        },
        "kpis": {
            "completion_rate": _rate(completed, cohort_size),
            "decline_rate": _rate(declined, cohort_size),
            "void_rate": _rate(voided, cohort_size),
            "avg_completion_seconds": int(round(sum(durations) / len(durations))) if durations else None,
            "median_completion_seconds": int(round(statistics.median(durations))) if durations else None,
            "completion_time_sample": len(durations),
        },
        "daily": [daily_map[k] for k in sorted(daily_map)],
        "by_initiator": by_initiator,
        "definitions": DEFINITIONS,
    }


def _s(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, datetime):
        return _iso(value) or ""
    return str(value)


LEDGER_COLUMNS = [
    "envelope_id",
    "title",
    "status",
    "purged",
    "created_at",
    "sent_at",
    "completed_at",
    "declined_at",
    "voided_at",
    "expires_at",
    "sender_name",
    "sender_email",
    "action_recipients",
    "completed_recipients",
    "participants",
    "auth_methods",
    "legal_hold",
    "evidence_head_hash",
    "evidence_finalized_at",
    "retention_purge_after",
    "artifact_combined_sha256",
    "artifact_certificate_sha256",
    "disclosure_sha256",
]


def build_ledger(rows: list[dict[str, Any]], fmt: str, manifest_base: dict[str, Any]) -> tuple[bytes, str, str, dict[str, Any]]:
    if fmt == "json":
        entries_bytes = json.dumps(rows, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
        manifest = {**manifest_base, "format": "json", "entries_sha256": hashlib.sha256(entries_bytes).hexdigest()}
        content = json.dumps({"manifest": manifest, "rows": rows}, ensure_ascii=False, indent=2, default=str).encode("utf-8")
        return content, "application/json; charset=utf-8", "envelope-ledger.json", {**manifest, "sha256": hashlib.sha256(content).hexdigest()}
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=LEDGER_COLUMNS, extrasaction="ignore")
    writer.writeheader()
    for row in rows:
        writer.writerow({k: _s(row.get(k)) for k in LEDGER_COLUMNS})
    content = ("\ufeff" + buf.getvalue()).encode("utf-8")
    manifest = {**manifest_base, "format": "csv", "sha256": hashlib.sha256(content).hexdigest()}
    return content, "text/csv; charset=utf-8", "envelope-ledger.csv", manifest
