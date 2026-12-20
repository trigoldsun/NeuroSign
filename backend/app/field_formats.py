"""Field value formats & signature stamp metadata shared by signing and PDF rendering."""

from __future__ import annotations

import hashlib
import re
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

DATE_FORMAT_OPTIONS: list[tuple[str, str]] = [
    ("YYYY-MM-DD HH:mm:ss UTC", "完整 UTC 时间（年-月-日 时:分:秒 UTC）"),
    ("YYYY年MM月DD日 HH:mm:ss", "中文年月日 时:分:秒"),
    ("YYYY年MM月DD日", "中文年月日"),
    ("YYYY-MM-DD HH:mm:ss", "年-月-日 时:分:秒（签署时区）"),
    ("YYYY-MM-DD HH:mm", "年-月-日 时:分"),
    ("YYYY-MM-DD", "年-月-日"),
    ("YYYY/MM/DD HH:mm:ss", "斜线日期 时:分:秒"),
    ("YYYY/MM/DD", "斜线日期"),
    ("MM/DD/YYYY", "月/日/年"),
    ("DD/MM/YYYY", "日/月/年"),
]
DATE_FORMAT_VALUES = {value for value, _ in DATE_FORMAT_OPTIONS}
DEFAULT_DATE_FORMAT = "YYYY-MM-DD HH:mm:ss UTC"

SIGNATURE_STYLE_OPTIONS: list[tuple[str, str]] = [
    ("standard", "普通模块签名（ElectronicSigned by / 签名 / 邮箱 / ID）"),
    ("detailed", "详细模块签名（签名者名称 / 邮箱 / 签名原因 / 签名时间 / ID）"),
]
SIGNATURE_STYLE_VALUES = {value for value, _ in SIGNATURE_STYLE_OPTIONS}
DEFAULT_SIGNATURE_STYLE = "standard"

SIGNATURE_REASON_BY_ROLE = {
    "signer": "我批准此文档",
    "approver": "我批准此文档",
    "reviewer": "我已审阅此文档",
}
DEFAULT_SIGNATURE_REASON = "我批准此文档"

_TOKEN_RE = re.compile(r"YYYY|MM|DD|HH|mm|ss")


def normalize_date_format(value: str | None, fallback: str = DEFAULT_DATE_FORMAT) -> str:
    return value if value in DATE_FORMAT_VALUES else fallback


def normalize_signature_style(value: str | None, fallback: str = DEFAULT_SIGNATURE_STYLE) -> str:
    return value if value in SIGNATURE_STYLE_VALUES else fallback


def format_date_value(fmt: str | None, dt: datetime | None = None, tz_name: str | None = None) -> str:
    """Render a date field value. Formats containing UTC render UTC; others use signer timezone."""
    fmt = normalize_date_format(fmt)
    moment = dt or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    if "UTC" in fmt:
        local = moment.astimezone(timezone.utc)
    else:
        try:
            local = moment.astimezone(ZoneInfo(tz_name)) if tz_name else moment.astimezone(ZoneInfo("Asia/Shanghai"))
        except Exception:  # noqa: BLE001
            local = moment.astimezone(timezone.utc)
    tokens = {
        "YYYY": f"{local.year:04d}",
        "MM": f"{local.month:02d}",
        "DD": f"{local.day:02d}",
        "HH": f"{local.hour:02d}",
        "mm": f"{local.minute:02d}",
        "ss": f"{local.second:02d}",
    }
    return _TOKEN_RE.sub(lambda m: tokens[m.group(0)], fmt)


def signature_reference_id(envelope_id: str, recipient_id: str) -> str:
    """Deterministic DocuSign-style 32-char uppercase hex reference ID."""
    digest = hashlib.sha256(f"qiyin-signature:{envelope_id}:{recipient_id}".encode("utf-8")).hexdigest()
    return digest[:32].upper()


def signature_reason(role: str) -> str:
    return SIGNATURE_REASON_BY_ROLE.get(role, DEFAULT_SIGNATURE_REASON)


def format_signature_time(dt: datetime | None = None) -> str:
    moment = dt or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).strftime("%Y/%m/%d | %H:%M UTC")


def shorten_text(text: str, limit: int) -> str:
    value = str(text or "").strip()
    if len(value) <= limit:
        return value
    return value[: max(1, limit - 1)] + "…"


def field_def_payload() -> dict:
    return {
        "dateFormats": [{"value": v, "label": l} for v, l in DATE_FORMAT_OPTIONS],
        "defaultDateFormat": DEFAULT_DATE_FORMAT,
        "signatureStyles": [{"value": v, "label": l} for v, l in SIGNATURE_STYLE_OPTIONS],
        "defaultSignatureStyle": DEFAULT_SIGNATURE_STYLE,
    }
