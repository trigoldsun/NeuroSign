from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from email.utils import formataddr, parseaddr
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from .errors import AppError
from .models import IntegrationSetting, utcnow
from .settings import settings
from .store_crypto import decrypt_secret, encrypt_secret

logger = logging.getLogger("qiyin.integrations")

SMTP_KEY = "smtp"
SMS_KEY = "sms"
DEFAULT_TEMPLATE_PARAM = '{"code":"##code##","min":"5"}'
_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,118}[A-Za-z0-9])?$")
_PHONE_RE = re.compile(r"^1[3-9]\d{9}$")


# ---------------------------------------------------------------------------
# Pydantic input models (strict, extra="forbid")
# ---------------------------------------------------------------------------


class SmtpSettingsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = True
    host: str = Field(default="", max_length=120)
    port: int = Field(default=465, ge=1, le=65535)
    security: Literal["ssl", "starttls", "none"] = "ssl"
    username: str = Field(default="", max_length=200)
    password: str = Field(default="", max_length=256)
    clearPassword: bool = False
    fromAddress: str = Field(default="", max_length=254)
    fromName: str = Field(default="", max_length=60)
    timeoutSeconds: int = Field(default=15, ge=5, le=60)

    @field_validator("host", "username", "password", "fromAddress", "fromName")
    @classmethod
    def _strip(cls, value: str) -> str:
        return str(value or "").strip()

    @field_validator("host")
    @classmethod
    def _host(cls, value: str) -> str:
        if value and not _HOST_RE.fullmatch(value):
            raise ValueError("SMTP 主机名只能包含字母、数字、点与连字符")
        return value

    @field_validator("fromAddress")
    @classmethod
    def _email(cls, value: str) -> str:
        if value and not _is_email(value):
            raise ValueError("发件人邮箱格式不正确")
        return value



class SmsSettingsIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = False
    accessKeyId: str = Field(default="", max_length=128)
    accessKeySecret: str = Field(default="", max_length=256)
    clearAccessKeySecret: bool = False
    signName: str = Field(default="", max_length=40)
    templateCode: str = Field(default="", max_length=40)
    templateParam: str = Field(default=DEFAULT_TEMPLATE_PARAM, max_length=300)
    schemeName: str = Field(default="", max_length=20)
    codeLength: int = Field(default=6, ge=4, le=8)
    validTimeSeconds: int = Field(default=300, ge=60, le=900)
    intervalSeconds: int = Field(default=60, ge=30, le=300)
    countryCode: str = Field(default="86", pattern=r"^\d{1,3}$")
    timeoutSeconds: int = Field(default=10, ge=3, le=30)

    @field_validator("accessKeyId", "accessKeySecret", "signName", "templateCode", "templateParam", "schemeName")
    @classmethod
    def _strip(cls, value: str) -> str:
        return str(value or "").strip()

    @field_validator("templateParam")
    @classmethod
    def _template_param(cls, value: str) -> str:
        try:
            parsed = json.loads(value)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("模板参数必须为 JSON 对象") from exc
        if not isinstance(parsed, dict) or not parsed:
            raise ValueError("模板参数必须为非空 JSON 对象")
        code = parsed.get("code")
        if not isinstance(code, str) or "##code##" not in code:
            raise ValueError('模板参数中的 code 值必须包含 "##code##"，由阿里云动态生成并核验验证码')
        return value




def validate_services_requirements(smtp: "SmtpSettingsIn", sms: "SmsSettingsIn") -> list[dict]:
    """Cross-field required checks with explicit error paths for the admin UI."""
    errors: list[dict] = []
    if smtp.enabled:
        if not smtp.host:
            errors.append({"path": "smtp.host", "message": "启用 SMTP 时必须填写服务器地址"})
        if not smtp.fromAddress:
            errors.append({"path": "smtp.fromAddress", "message": "启用 SMTP 时必须填写发件人邮箱"})
    if sms.enabled:
        if not sms.accessKeyId:
            errors.append({"path": "sms.accessKeyId", "message": "启用短信认证时必须填写 AccessKey ID"})
        if not sms.signName:
            errors.append({"path": "sms.signName", "message": "启用短信认证时必须填写短信签名"})
        if not sms.templateCode:
            errors.append({"path": "sms.templateCode", "message": "启用短信认证时必须填写模板 Code"})
    return errors

class ServicesUpdateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    smtp: SmtpSettingsIn
    sms: SmsSettingsIn


# ---------------------------------------------------------------------------
# Effective runtime configuration
# ---------------------------------------------------------------------------


@dataclass
class EffectiveSmtp:
    source: str  # database | environment
    enabled: bool
    host: str
    port: int
    security: str
    username: str
    password: str
    from_address: str
    from_name: str
    timeout_seconds: float

    @property
    def from_header(self) -> str:
        if self.from_name:
            return formataddr((self.from_name, self.from_address))
        return self.from_address


@dataclass
class EffectiveSms:
    source: str  # database | unconfigured
    enabled: bool
    usable: bool
    access_key_id: str
    access_key_secret: str
    sign_name: str
    template_code: str
    template_param: str
    scheme_name: str
    code_length: int
    valid_time_seconds: int
    interval_seconds: int
    country_code: str
    timeout_seconds: float


def _is_email(value: str) -> bool:
    from .security import is_valid_email

    return is_valid_email(value)


def normalize_phone(raw: str | None) -> str:
    value = re.sub(r"[\s\-()]", "", str(raw or ""))
    if value.startswith("+86"):
        value = value[3:]
    elif value.startswith("86") and len(value) == 13:
        value = value[2:]
    return value


def is_valid_mainland_mobile(raw: str | None) -> bool:
    return bool(_PHONE_RE.fullmatch(normalize_phone(raw)))


def mask_phone(phone: str) -> str:
    p = normalize_phone(phone)
    if len(p) < 7:
        return "***"
    return f"{p[:3]}****{p[-4:]}"


def _env_smtp() -> EffectiveSmtp:
    name, addr = parseaddr(settings.smtp_from)
    return EffectiveSmtp(
        source="environment",
        enabled=True,
        host=settings.smtp_host,
        port=int(settings.smtp_port),
        security=settings.smtp_security,
        username=settings.smtp_user or "",
        password=settings.smtp_password or "",
        from_address=addr or settings.smtp_from,
        from_name=name,
        timeout_seconds=float(settings.smtp_timeout),
    )


def _decrypt_or_empty(token: str | None, purpose: str) -> str:
    if not token:
        return ""
    try:
        return decrypt_secret(token, purpose)
    except Exception as exc:  # noqa: BLE001
        logger.warning("integration secret decrypt failed purpose=%s err=%s", purpose, exc)
        return ""


async def _get_row(db: AsyncSession, key: str) -> IntegrationSetting | None:
    return await db.get(IntegrationSetting, key)


async def load_smtp_effective(db: AsyncSession) -> EffectiveSmtp:
    """DB settings win when present & enabled; otherwise fall back to deployment env (compat)."""
    row = await _get_row(db, SMTP_KEY)
    data = row.settings if row and isinstance(row.settings, dict) else None
    if data and data.get("enabled") and data.get("host"):
        return EffectiveSmtp(
            source="database",
            enabled=True,
            host=str(data.get("host", "")),
            port=int(data.get("port", 465)),
            security=str(data.get("security", "ssl")),
            username=str(data.get("username", "")),
            password=_decrypt_or_empty(data.get("password_enc"), "smtp"),
            from_address=str(data.get("fromAddress", "")),
            from_name=str(data.get("fromName", "")),
            timeout_seconds=float(data.get("timeoutSeconds", 15)),
        )
    return _env_smtp()


async def load_sms_effective(db: AsyncSession) -> EffectiveSms:
    row = await _get_row(db, SMS_KEY)
    data = row.settings if row and isinstance(row.settings, dict) else None
    if not data:
        return EffectiveSms(
            source="unconfigured",
            enabled=False,
            usable=False,
            access_key_id="",
            access_key_secret="",
            sign_name="",
            template_code="",
            template_param=DEFAULT_TEMPLATE_PARAM,
            scheme_name="",
            code_length=6,
            valid_time_seconds=300,
            interval_seconds=60,
            country_code="86",
            timeout_seconds=10.0,
        )
    secret = _decrypt_or_empty(data.get("accessKeySecret_enc"), "sms")
    try:
        template_param = json.loads(str(data.get("templateParam", DEFAULT_TEMPLATE_PARAM)))
        param_ok = isinstance(template_param, dict) and "##code##" in str((template_param or {}).get("code", ""))
    except Exception:  # noqa: BLE001
        param_ok = False
    ak = str(data.get("accessKeyId", "")).strip()
    sign = str(data.get("signName", "")).strip()
    template = str(data.get("templateCode", "")).strip()
    enabled = bool(data.get("enabled"))
    usable = bool(enabled and ak and secret and sign and template and param_ok)
    return EffectiveSms(
        source="database",
        enabled=enabled,
        usable=usable,
        access_key_id=ak,
        access_key_secret=secret,
        sign_name=sign,
        template_code=template,
        template_param=str(data.get("templateParam", DEFAULT_TEMPLATE_PARAM)),
        scheme_name=str(data.get("schemeName", "")),
        code_length=int(data.get("codeLength", 6)),
        valid_time_seconds=int(data.get("validTimeSeconds", 300)),
        interval_seconds=int(data.get("intervalSeconds", 60)),
        country_code=str(data.get("countryCode", "86")),
        timeout_seconds=float(data.get("timeoutSeconds", 10)),
    )


# ---------------------------------------------------------------------------
# Admin payloads (secrets masked, never plaintext)
# ---------------------------------------------------------------------------


async def smtp_admin_payload(db: AsyncSession) -> dict:
    row = await _get_row(db, SMTP_KEY)
    data = row.settings if row and isinstance(row.settings, dict) else None
    if data:
        password_enc = data.get("password_enc") or ""
        active = bool(data.get("enabled") and data.get("host"))
        return {
            "enabled": bool(data.get("enabled")),
            "host": str(data.get("host", "")),
            "port": int(data.get("port", 465)),
            "security": str(data.get("security", "ssl")),
            "username": str(data.get("username", "")),
            "password": "",
            "passwordSet": bool(password_enc),
            "clearPassword": False,
            "fromAddress": str(data.get("fromAddress", "")),
            "fromName": str(data.get("fromName", "")),
            "timeoutSeconds": int(data.get("timeoutSeconds", 15)),
            "source": "database",
            "effectiveSource": "database" if active else "environment",
            "updatedBy": row.updated_by if row else None,
            "updatedAt": row.updated_at.isoformat() if row and row.updated_at else None,
        }
    env = _env_smtp()
    return {
        "enabled": True,
        "host": env.host,
        "port": env.port,
        "security": env.security,
        "username": env.username,
        "password": "",
        "passwordSet": bool(env.password),
        "clearPassword": False,
        "fromAddress": env.from_address,
        "fromName": env.from_name,
        "timeoutSeconds": int(env.timeout_seconds),
        "source": "environment",
        "effectiveSource": "environment",
        "updatedBy": None,
        "updatedAt": None,
    }


async def sms_admin_payload(db: AsyncSession) -> dict:
    row = await _get_row(db, SMS_KEY)
    data = row.settings if row and isinstance(row.settings, dict) else None
    if data:
        secret_enc = data.get("accessKeySecret_enc") or ""
        eff = await load_sms_effective(db)
        return {
            "enabled": bool(data.get("enabled")),
            "accessKeyId": str(data.get("accessKeyId", "")),
            "accessKeySecret": "",
            "accessKeySecretSet": bool(secret_enc),
            "clearAccessKeySecret": False,
            "signName": str(data.get("signName", "")),
            "templateCode": str(data.get("templateCode", "")),
            "templateParam": str(data.get("templateParam", DEFAULT_TEMPLATE_PARAM)),
            "schemeName": str(data.get("schemeName", "")),
            "codeLength": int(data.get("codeLength", 6)),
            "validTimeSeconds": int(data.get("validTimeSeconds", 300)),
            "intervalSeconds": int(data.get("intervalSeconds", 60)),
            "countryCode": str(data.get("countryCode", "86")),
            "timeoutSeconds": int(data.get("timeoutSeconds", 10)),
            "source": "database",
            "usable": eff.usable,
            "updatedBy": row.updated_by if row else None,
            "updatedAt": row.updated_at.isoformat() if row and row.updated_at else None,
        }
    return {
        "enabled": False,
        "accessKeyId": "",
        "accessKeySecret": "",
        "accessKeySecretSet": False,
        "clearAccessKeySecret": False,
        "signName": "",
        "templateCode": "",
        "templateParam": DEFAULT_TEMPLATE_PARAM,
        "schemeName": "",
        "codeLength": 6,
        "validTimeSeconds": 300,
        "intervalSeconds": 60,
        "countryCode": "86",
        "timeoutSeconds": 10,
        "source": "unconfigured",
        "usable": False,
        "updatedBy": None,
        "updatedAt": None,
    }


async def services_admin_payload(db: AsyncSession) -> dict:
    return {"smtp": await smtp_admin_payload(db), "sms": await sms_admin_payload(db)}


# ---------------------------------------------------------------------------
# Save
# ---------------------------------------------------------------------------


def _validation_errors(exc: ValidationError) -> list[dict]:
    out: list[dict] = []
    for item in exc.errors():
        loc = ".".join(str(x) for x in item.get("loc", []))
        out.append({"path": loc, "message": item.get("msg", "配置不合法")})
    return out


async def save_services(db: AsyncSession, raw: dict, user_id: str) -> dict:
    try:
        payload = ServicesUpdateIn.model_validate(raw)
    except ValidationError as exc:
        raise AppError(422, "config_invalid", "配置校验未通过", _validation_errors(exc))
    required_errors = validate_services_requirements(payload.smtp, payload.sms)
    if required_errors:
        raise AppError(422, "config_invalid", "配置校验未通过", required_errors)

    now = utcnow()
    smtp_existing_row = await _get_row(db, SMTP_KEY)
    smtp_existing = smtp_existing_row.settings if smtp_existing_row and isinstance(smtp_existing_row.settings, dict) else {}
    sms_existing_row = await _get_row(db, SMS_KEY)
    sms_existing = sms_existing_row.settings if sms_existing_row and isinstance(sms_existing_row.settings, dict) else {}

    # ---- Validate & build SMTP payload --------------------------------
    smtp = payload.smtp
    existing_password = _decrypt_or_empty(smtp_existing.get("password_enc"), "smtp")
    if smtp.clearPassword:
        effective_password = ""
    elif smtp.password:
        effective_password = smtp.password
    else:
        effective_password = existing_password
    if smtp.enabled and smtp.username and not effective_password:
        raise AppError(422, "config_invalid", "配置校验未通过", [{"path": "smtp.password", "message": "已填写 SMTP 用户名，请填写密码"}])
    if smtp.enabled and smtp.security == "none" and settings.is_production and not settings.smtp_allow_insecure:
        raise AppError(
            422,
            "config_invalid",
            "配置校验未通过",
            [{"path": "smtp.security", "message": "生产环境 SMTP 必须使用 SSL/TLS 或 STARTTLS 加密"}],
        )
    smtp_data = {
        "enabled": smtp.enabled,
        "host": smtp.host,
        "port": smtp.port,
        "security": smtp.security,
        "username": smtp.username,
        "password_enc": encrypt_secret(effective_password, "smtp") if effective_password else "",
        "fromAddress": smtp.fromAddress,
        "fromName": smtp.fromName,
        "timeoutSeconds": smtp.timeoutSeconds,
    }

    # ---- Validate & build SMS payload ---------------------------------
    sms = payload.sms
    existing_secret = _decrypt_or_empty(sms_existing.get("accessKeySecret_enc"), "sms")
    if sms.clearAccessKeySecret:
        effective_secret = ""
    elif sms.accessKeySecret:
        effective_secret = sms.accessKeySecret
    else:
        effective_secret = existing_secret
    if sms.enabled and not effective_secret:
        raise AppError(422, "config_invalid", "配置校验未通过", [{"path": "sms.accessKeySecret", "message": "启用短信认证时请填写 AccessKey Secret"}])
    sms_data = {
        "enabled": sms.enabled,
        "accessKeyId": sms.accessKeyId,
        "accessKeySecret_enc": encrypt_secret(effective_secret, "sms") if effective_secret else "",
        "signName": sms.signName,
        "templateCode": sms.templateCode,
        "templateParam": sms.templateParam,
        "schemeName": sms.schemeName,
        "codeLength": sms.codeLength,
        "validTimeSeconds": sms.validTimeSeconds,
        "intervalSeconds": sms.intervalSeconds,
        "countryCode": sms.countryCode,
        "timeoutSeconds": sms.timeoutSeconds,
    }

    # ---- Persist -------------------------------------------------------
    if smtp_existing_row is None:
        db.add(IntegrationSetting(key=SMTP_KEY, settings=smtp_data, updated_by=user_id, updated_at=now))
    else:
        smtp_existing_row.settings = smtp_data
        smtp_existing_row.updated_by = user_id
        smtp_existing_row.updated_at = now
    if sms_existing_row is None:
        db.add(IntegrationSetting(key=SMS_KEY, settings=sms_data, updated_by=user_id, updated_at=now))
    else:
        sms_existing_row.settings = sms_data
        sms_existing_row.updated_by = user_id
        sms_existing_row.updated_at = now

    await db.flush()
    return {
        "smtpEnabled": smtp.enabled,
        "smtpHost": smtp.host,
        "smtpPort": smtp.port,
        "smtpSecurity": smtp.security,
        "smsEnabled": sms.enabled,
        "smsSignName": sms.signName,
        "smsTemplateCode": sms.templateCode,
    }
