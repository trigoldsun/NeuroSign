from __future__ import annotations

import copy
import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .field_formats import (
    DATE_FORMAT_VALUES,
    DEFAULT_DATE_FORMAT,
    DEFAULT_SIGNATURE_STYLE,
    SIGNATURE_STYLE_VALUES,
    field_def_payload,
)
from .models import ConfigRevision, SystemConfig, new_id
from .permissions import (
    CONFIGURABLE_ROLES,
    DEFAULT_PERMISSIONS,
    PERMISSION_CATALOG,
    PERMISSION_KEYS,
    ROLE_LABELS,
)
from .settings import settings

logger = logging.getLogger("qiyin.config")

ALLOWED_FIELD_TYPES = ["signature", "initial", "date", "text", "email", "number", "checkbox", "radio", "dropdown", "attachment"]
FIELD_LOCKED_REQUIRED = {"signature", "initial", "date"}
FIELD_LOCKED_NOT_READONLY = {"signature", "initial", "date"}
TONES = {"muted", "indigo", "teal", "amber", "seal", "danger"}


def deep_merge(base: Any, override: Any) -> Any:
    """Dicts merge recursively; lists and scalars are replaced by override."""
    if isinstance(base, dict) and isinstance(override, dict):
        out = copy.deepcopy(base)
        for key, value in override.items():
            if key in out and isinstance(out[key], dict) and isinstance(value, dict):
                out[key] = deep_merge(out[key], value)
            else:
                out[key] = copy.deepcopy(value)
        return out
    return copy.deepcopy(override)


def _default_config_path() -> Path:
    p = Path(settings.default_config_path)
    if p.exists():
        return p
    fallback = Path(__file__).resolve().parent.parent / "config" / "default-config.json"
    return fallback


def load_default_raw() -> dict:
    with open(_default_config_path(), "r", encoding="utf-8") as fh:
        return json.load(fh)


class Features(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pdfUpload: bool = True
    approverRole: bool = True
    accessCode: bool = True
    emailOtp: bool = True
    autoReminders: bool = True
    evidenceVerify: bool = True
    auditLog: bool = True
    storageManagement: bool = True
    ipRules: bool = True
    trustedBrowser: bool = True
    humanVerification: bool = True
    smsVerification: bool = True
    passwordReset: bool = True
    demoInbox: bool = True
    templates: bool = True
    bulkSend: bool = True
    comments: bool = True
    certifiedDelivery: bool = True
    attachments: bool = True
    readingAttachments: bool = True
    apiKeys: bool = True
    webhooks: bool = True
    embeddedSigning: bool = True
    documentConversion: bool = True
    webauthn: bool = True
    attachmentScanning: bool = True
    brandLogo: bool = True
    envelopeAccessControl: bool = True
    permissionMatrix: bool = True
    stepUpAuth: bool = True
    identityPolicy: bool = True
    retentionPolicy: bool = True
    signingIntent: bool = True
    evidencePackage: bool = True
    reports: bool = True


class Params(BaseModel):
    model_config = ConfigDict(extra="forbid")
    brandName: str = Field(default="契印", min_length=1, max_length=20)
    brandLatin: str = Field(default="QIYIN", min_length=1, max_length=30)
    brandTagline: str = Field(default="每一笔签署，都有据可查。", min_length=1, max_length=60)
    brandAccentColor: str = Field(default="#B53A2D", pattern=r"^#[0-9A-Fa-f]{6}$")
    brandAccentDeep: str = Field(default="#8A2A20", pattern=r"^#[0-9A-Fa-f]{6}$")
    brandMark: str = Field(default="契", min_length=1, max_length=2)
    brandSecondaryColor: str = Field(default="#1F3A4D", pattern=r"^#[0-9A-Fa-f]{6}$")
    brandAuxColor: str = Field(default="#2F6B5E", pattern=r"^#[0-9A-Fa-f]{6}$")
    brandWordmark: str = Field(default="", max_length=24)
    brandLogoBlobSha256: str = Field(default="", pattern=r"^(?:[0-9a-f]{64})?$")
    defaultExpireDays: int = Field(default=120, ge=1, le=999)
    maxUploadMb: float = Field(default=25, ge=1, le=100)
    maxDocuments: int = Field(default=20, ge=1, le=50)
    maxAttachmentMb: int = Field(default=10, ge=1, le=50)
    maxReadingAttachments: int = Field(default=10, ge=1, le=50)
    maxReadingAttachmentMb: int = Field(default=10, ge=1, le=50)
    defaultReminderEnabled: bool = True
    defaultFirstReminderDays: int = Field(default=3, ge=1, le=999)
    defaultReminderIntervalDays: int = Field(default=3, ge=0, le=999)
    defaultMaxReminders: int = Field(default=3, ge=1, le=999)
    authMaxAttempts: int = Field(default=5, ge=3, le=10)
    authLockMinutes: int = Field(default=15, ge=5, le=60)
    otpTtlMinutes: int = Field(default=10, ge=5, le=30)
    passwordResetMinutes: int = Field(default=30, ge=5, le=120)
    trustedDeviceDays: int = Field(default=30, ge=1, le=90)
    signingLockMinutes: int = Field(default=30, ge=5, le=120)
    listPageSize: int = Field(default=20, ge=5, le=100)
    embeddedSessionMinutes: int = Field(default=15, ge=1, le=60)
    publicApiRateLimitPerMinute: int = Field(default=60, ge=1, le=600)
    conversionTimeoutSeconds: int = Field(default=60, ge=5, le=300)
    accessRequestExpireHours: int = Field(default=168, ge=1, le=720)
    accessGrantHours: int = Field(default=72, ge=1, le=720)
    stepUpMinutes: int = Field(default=10, ge=1, le=60)
    signerAuthMinLevel: int = Field(default=0, ge=0, le=2)
    retentionDays: int = Field(default=3650, ge=0, le=3650)
    footerNote: str = Field(default="电子签署 · 证据留存", max_length=120)

    @model_validator(mode="after")
    def check_reminders(self) -> "Params":
        if self.defaultFirstReminderDays >= self.defaultExpireDays:
            raise ValueError("defaultFirstReminderDays 必须小于 defaultExpireDays")
        return self


class ValidationDef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    maxLength: int = Field(default=0, ge=0, le=2000)
    pattern: str = Field(default="", max_length=200)
    min: float | None = None
    max: float | None = None

    @model_validator(mode="after")
    def check_minmax(self) -> "ValidationDef":
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError("validation.min 不能大于 validation.max")
        return self


def _default_validation() -> dict:
    return {"maxLength": 0, "pattern": "", "min": None, "max": None}


class FieldDef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=20)
    description: str = Field(default="", max_length=80)
    enabled: bool = True
    hidden: bool = False
    order: int = Field(default=10, ge=1, le=999)
    defaultRequired: bool = False
    defaultReadonly: bool = False
    defaultWidth: float = Field(default=0.2, ge=0.02, le=1.0)
    defaultHeight: float = Field(default=0.04, ge=0.02, le=1.0)
    options: list[str] = Field(default_factory=list, max_length=50)
    validation: ValidationDef = Field(default_factory=ValidationDef)
    dateFormat: str = Field(default=DEFAULT_DATE_FORMAT)
    signatureStyle: str = Field(default=DEFAULT_SIGNATURE_STYLE)

    @field_validator("dateFormat")
    @classmethod
    def check_date_format(cls, value: str) -> str:
        if value not in DATE_FORMAT_VALUES:
            raise ValueError("未知日期格式")
        return value

    @field_validator("signatureStyle")
    @classmethod
    def check_signature_style(cls, value: str) -> str:
        if value not in SIGNATURE_STYLE_VALUES:
            raise ValueError("未知签名样式")
        return value

    @field_validator("options")
    @classmethod
    def clean_options(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            text = str(item).strip()
            if not text:
                raise ValueError("选项不能为空")
            if len(text) > 60:
                raise ValueError("单个选项不能超过 60 字")
            if text in cleaned:
                raise ValueError(f"选项重复：{text}")
            cleaned.append(text)
        return cleaned


class RuleWhen(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    feature: str | None = None
    param: str | None = None
    status: str | None = None
    equals: Any = True

    @model_validator(mode="after")
    def check_one(self) -> "RuleWhen":
        if sum(v is not None for v in (self.feature, self.param, self.status)) != 1:
            raise ValueError("when 必须且只能指定 feature、param、status 之一")
        return self


class RuleEffect(BaseModel):
    model_config = ConfigDict(extra="forbid")
    hide: list[str] = Field(default_factory=list, max_length=40)

    @field_validator("hide")
    @classmethod
    def clean_hide(cls, value: list[str]) -> list[str]:
        return [str(v).strip() for v in value if str(v).strip()]


class DisplayRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=60, pattern=r"^[a-zA-Z0-9_-]+$")
    target: Literal["authMethods", "recipientRoles", "nav", "section"]
    when: RuleWhen
    effect: RuleEffect


class StatusStyle(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(min_length=1, max_length=20)
    description: str = Field(default="", max_length=120)
    tone: Literal["muted", "indigo", "teal", "amber", "seal", "danger"] = "muted"


class DataMappings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    envelopeStatus: dict[str, StatusStyle]
    recipientStatus: dict[str, StatusStyle]
    roles: dict[str, str]
    authMethods: dict[str, str]
    events: dict[str, str]

    @field_validator("roles", "authMethods", "events")
    @classmethod
    def non_empty_strings(cls, value: dict[str, str]) -> dict[str, str]:
        for k, v in value.items():
            if not str(k).strip():
                raise ValueError("映射键不能为空")
            if not isinstance(v, str) or len(v) > 80:
                raise ValueError(f"映射值不合法：{k}")
        return value


class PermissionsConfig(BaseModel):
    """Role -> permission keys for non-owner workspace roles (owner is implicit all)."""

    model_config = ConfigDict(extra="forbid")
    admin: list[str] = Field(default_factory=lambda: list(DEFAULT_PERMISSIONS["admin"]))
    sender: list[str] = Field(default_factory=lambda: list(DEFAULT_PERMISSIONS["sender"]))
    auditor: list[str] = Field(default_factory=lambda: list(DEFAULT_PERMISSIONS["auditor"]))

    @field_validator("admin", "sender", "auditor")
    @classmethod
    def check_permissions(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            key = str(item).strip()
            if key not in PERMISSION_KEYS:
                raise ValueError(f"未知权限点：{item}")
            if key in cleaned:
                raise ValueError(f"权限点重复：{key}")
            cleaned.append(key)
        return cleaned


class AppConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    features: Features = Field(default_factory=Features)
    params: Params = Field(default_factory=Params)
    permissions: PermissionsConfig = Field(default_factory=PermissionsConfig)
    copy: dict[str, str] = Field(default_factory=dict)
    fieldDefinitions: dict[str, FieldDef] = Field(default_factory=dict)
    displayRules: list[DisplayRule] = Field(default_factory=list)
    dataMappings: DataMappings

    @field_validator("fieldDefinitions")
    @classmethod
    def check_field_defs(cls, value: dict[str, FieldDef]) -> dict[str, FieldDef]:
        unknown = [k for k in value if k not in ALLOWED_FIELD_TYPES]
        if unknown:
            raise ValueError(f"未知字段类型：{', '.join(unknown)}")
        missing = [k for k in ALLOWED_FIELD_TYPES if k not in value]
        if missing:
            raise ValueError(f"缺少字段定义：{', '.join(missing)}")
        for key in ("radio", "dropdown"):
            if not value[key].options:
                raise ValueError(f"fieldDefinitions.{key}.options 至少需要 1 个选项")
        return value

    @field_validator("copy")
    @classmethod
    def check_copy(cls, value: dict[str, str]) -> dict[str, str]:
        cleaned: dict[str, str] = {}
        for key, text in value.items():
            if not key or len(key) > 80 or "." not in key or any(ch.isspace() for ch in key):
                raise ValueError(f"文案键不合法：{key}")
            if len(text) > 6000:
                raise ValueError(f"文案过长：{key}（最多 6000 字）")
            cleaned[key] = text
        return cleaned


FEATURE_DESCRIPTORS = [
    {"key": "pdfUpload", "label": "上传 PDF", "description": "允许上传 PDF 创建信封；关闭后隐藏新建入口。"},
    {"key": "approverRole", "label": "审批人角色", "description": "允许添加只需审批、不签名的参与方。"},
    {"key": "accessCode", "label": "访问码", "description": "发件人可设置访问码作为签署入口验证。"},
    {"key": "emailOtp", "label": "邮箱验证码", "description": "向收件人邮箱发送一次性验证码。"},
    {"key": "autoReminders", "label": "自动提醒", "description": "按策略自动提醒当前轮次未完成参与方。"},
    {"key": "evidenceVerify", "label": "证据校验", "description": "公开校验页与证据链核验接口。"},
    {"key": "auditLog", "label": "审计日志", "description": "记录并展示安全与管理操作。"},
    {"key": "storageManagement", "label": "存储管理", "description": "存储用量、去重统计与清理队列。"},
    {"key": "ipRules", "label": "IP 黑白名单", "description": "按工作区限制控制台与接口来源地址。"},
    {"key": "trustedBrowser", "label": "可信浏览器", "description": "绑定当前浏览器后免密登录。"},
    {"key": "humanVerification", "label": "真人验证", "description": "注册与密码登录前完成一次小题验证。"},
    {"key": "smsVerification", "label": "短信认证", "description": "真人验证支持切换为阿里云号码认证服务短信验证码；需在「消息服务」中配置并启用。"},
    {"key": "passwordReset", "label": "找回密码", "description": "登录页提供「忘记密码」，通过注册邮箱发送一次性重置链接；重置后撤销全部会话与可信浏览器。"},
    {"key": "demoInbox", "label": "演示收件箱", "description": "仅在服务端 DEMO_MODE=true 时展示捕获的邮件。"},
    {"key": "attachments", "label": "附件字段", "description": "允许签署人上传附件文件，并纳入完成证书附件清单。"},
    {"key": "readingAttachments", "label": "信封闭读附件", "description": "开启后发起人在草稿阶段可为信封添加仅供各签署人阅读的附件（无需放置字段/签字），签署人可在签署页打开查看，下载/查看行为写入审计日志。"},
    {"key": "apiKeys", "label": "API Key", "description": "创建工作区 API Key，供公共 REST 接口调用。"},
    {"key": "webhooks", "label": "Webhook", "description": "订阅信封事件并通过 HMAC 签名回调投递。"},
    {"key": "embeddedSigning", "label": "嵌入式签署", "description": "允许通过 API Key 创建一次性签署链接，在顶层窗口打开签署仪式。"},
    {"key": "documentConversion", "label": "文档转换", "description": "允许上传 DOCX 与图片并转换为 PDF（DOCX 走独立转换服务，图片本地转换）。"},
    {"key": "webauthn", "label": "通行密钥（Passkey）", "description": "允许注册与使用 WebAuthn 通行密钥登录，保留密码与可信浏览器双轨。"},
    {"key": "attachmentScanning", "label": "附件病毒扫描", "description": "附件上传后经 ClamAV 扫描，通过后才可下载与用于完成签署。"},
    {"key": "brandLogo", "label": "品牌 Logo", "description": "允许在配置中心上传 PNG/WebP 品牌 Logo 并展示。"},
    {"key": "envelopeAccessControl", "label": "信封查看权限控制", "description": "开启后仅所有者/审计员可查看全部信封；其他成员仅能直接查看自己发起或交接受托的信封，查看他人信封须提交申请并由发起人（离职后为交接受让人）邮件审批。关闭后恢复工作区全员可见。"},
    {"key": "permissionMatrix", "label": "角色权限矩阵", "description": "按配置中心「权限矩阵」页签中的角色权限点校验后端接口并控制前端入口；所有者始终拥有全部权限。"},
    {"key": "stepUpAuth", "label": "敏感操作再认证", "description": "保存配置、成员变更、留存清除、法律保全、审计导出、密钥管理等敏感操作前需重新输入当前密码获取短期再认证令牌；所有权转让、留存清理执行与审计导出属于高风险操作，需再以通行密钥（Passkey）完成高强度再认证。"},
    {"key": "identityPolicy", "label": "收件人最低核验策略", "description": "发送/更正时按参数 signerAuthMinLevel 强制行动参与方的最低访问验证方式（0 不限制 / 1 禁用 none / 2 仅邮箱验证码）。"},
    {"key": "retentionPolicy", "label": "数据留存策略", "description": "开启后 Worker 周期性自动清理超过 retentionDays（默认 3650 天）的已终结信封内容，也可在设置页预览并手动执行；法律保全中的信封不会被清理，审计日志与证据链保留。"},
    {"key": "signingIntent", "label": "签署意图确认", "description": "完成签署接口必须显式提交 intent_confirmed=true，前端确认弹窗要求勾选意图声明，并将意图事件写入证据链。"},
    {"key": "evidencePackage", "label": "独立可验证证据包", "description": "允许导出含 manifest、事件链与证书的 ZIP 证据包，并公开校验接口与离线脚本。"},
    {"key": "reports", "label": "报表分析", "description": "开启运营分析报表与合规明细台账导出（受信封可见范围与权限矩阵约束）。"},
]

PARAM_DESCRIPTORS = [
    {"key": "brandName", "label": "品牌中文名", "type": "string", "group": "品牌", "maxLength": 20},
    {"key": "brandLatin", "label": "品牌拉丁副标", "type": "string", "group": "品牌", "maxLength": 30},
    {"key": "brandTagline", "label": "品牌标语", "type": "string", "group": "品牌", "maxLength": 60},
    {"key": "footerNote", "label": "页脚短句", "type": "string", "group": "品牌", "maxLength": 120},
    {"key": "brandAccentColor", "label": "主色调", "type": "color", "group": "品牌调色板"},
    {"key": "brandAccentDeep", "label": "主色调深色", "type": "color", "group": "品牌调色板"},
    {"key": "brandSecondaryColor", "label": "次色调", "type": "color", "group": "品牌调色板"},
    {"key": "brandAuxColor", "label": "辅助色调", "type": "color", "group": "品牌调色板"},
    {"key": "brandMark", "label": "印章字（1–2 个字符）", "type": "string", "group": "品牌", "maxLength": 2},
    {"key": "brandWordmark", "label": "品牌字标（可选，留空使用品牌名）", "type": "string", "group": "品牌", "maxLength": 24},
    {"key": "brandLogoBlobSha256", "label": "品牌 Logo（PNG/WebP，≤256KB）", "type": "logo", "group": "品牌标识"},
    {"key": "defaultExpireDays", "label": "默认有效天数", "type": "int", "min": 1, "max": 999, "group": "签署策略"},
    {"key": "maxUploadMb", "label": "单份 PDF 上限（MB）", "type": "number", "min": 1, "max": 100, "group": "文档"},
    {"key": "maxDocuments", "label": "单信封最多文档数", "type": "int", "min": 1, "max": 50, "group": "文档"},
    {"key": "maxAttachmentMb", "label": "单个附件上限（MB）", "type": "int", "min": 1, "max": 50, "group": "文档"},
    {"key": "maxReadingAttachments", "label": "阅读附件数量上限", "type": "int", "min": 1, "max": 50, "group": "文档"},
    {"key": "maxReadingAttachmentMb", "label": "单个阅读附件上限（MB）", "type": "int", "min": 1, "max": 50, "group": "文档"},
    {"key": "conversionTimeoutSeconds", "label": "DOCX 转换超时（秒）", "type": "int", "min": 5, "max": 300, "group": "文档"},
    {"key": "accessRequestExpireHours", "label": "查看申请审批链接有效期（小时）", "type": "int", "min": 1, "max": 720, "group": "权限"},
    {"key": "accessGrantHours", "label": "查看申请批准后有效时长（小时）", "type": "int", "min": 1, "max": 720, "group": "权限"},
    {"key": "defaultReminderEnabled", "label": "默认开启自动提醒", "type": "bool", "group": "提醒"},
    {"key": "defaultFirstReminderDays", "label": "首次提醒（天后）", "type": "int", "min": 1, "max": 999, "group": "提醒"},
    {"key": "defaultReminderIntervalDays", "label": "提醒间隔（天）", "type": "int", "min": 0, "max": 999, "group": "提醒"},
    {"key": "defaultMaxReminders", "label": "最多提醒次数", "type": "int", "min": 1, "max": 999, "group": "提醒"},
    {"key": "authMaxAttempts", "label": "访问验证最大尝试", "type": "int", "min": 3, "max": 10, "group": "安全"},
    {"key": "authLockMinutes", "label": "锁定分钟数", "type": "int", "min": 5, "max": 60, "group": "安全"},
    {"key": "otpTtlMinutes", "label": "邮箱验证码有效期（分钟）", "type": "int", "min": 5, "max": 30, "group": "安全"},
    {"key": "passwordResetMinutes", "label": "密码重置链接有效期（分钟）", "type": "int", "min": 5, "max": 120, "group": "安全"},
    {"key": "trustedDeviceDays", "label": "可信浏览器有效期（天）", "type": "int", "min": 1, "max": 90, "group": "安全"},
    {"key": "signingLockMinutes", "label": "签署编辑锁（分钟）", "type": "int", "min": 5, "max": 120, "group": "签署"},
    {"key": "embeddedSessionMinutes", "label": "嵌入签署链接有效期（分钟）", "type": "int", "min": 1, "max": 60, "group": "签署"},
    {"key": "publicApiRateLimitPerMinute", "label": "公共 API 限流（次/分钟/Key）", "type": "int", "min": 1, "max": 600, "group": "集成"},
    {"key": "listPageSize", "label": "列表每页条数", "type": "int", "min": 5, "max": 100, "group": "界面"},
    {"key": "stepUpMinutes", "label": "敏感操作再认证有效期（分钟）", "type": "int", "min": 1, "max": 60, "group": "安全"},
    {"key": "signerAuthMinLevel", "label": "收件人最低核验等级（0 不限制 / 1 禁用无需验证 / 2 仅邮箱验证码）", "type": "int", "min": 0, "max": 2, "group": "身份核验"},
    {"key": "retentionDays", "label": "信封内容留存天数（默认 3650；0 表示不自动清理）", "type": "int", "min": 0, "max": 3650, "group": "留存"},
]


@dataclass
class LoadedConfig:
    config: AppConfig
    version: int
    updated_at: datetime | None


def default_config() -> AppConfig:
    raw = load_default_raw()
    return AppConfig.model_validate(raw)


def default_config_dict() -> dict:
    return default_config().model_dump(mode="json")


def validate_config(raw: dict) -> AppConfig:
    merged = deep_merge(load_default_raw(), raw)
    return AppConfig.model_validate(merged)


def format_validation_errors(exc: ValidationError) -> list[dict]:
    out: list[dict] = []
    for item in exc.errors():
        loc = ".".join(str(x) for x in item.get("loc", []))
        out.append({"path": loc, "message": item.get("msg", "配置不合法")})
    return out


async def ensure_default_config(db: AsyncSession) -> SystemConfig:
    row = await db.get(SystemConfig, 1)
    if row is None:
        cfg = default_config_dict()
        row = SystemConfig(id=1, version=1, config=cfg, updated_at=datetime.now(timezone.utc))
        db.add(row)
        db.add(
            ConfigRevision(
                id=new_id(), version=1, config=cfg, change_note="初始化默认配置"
            )
        )
        await db.commit()
        await db.refresh(row)
    return row


async def load_config(db: AsyncSession) -> LoadedConfig:
    row = await ensure_default_config(db)
    try:
        cfg = validate_config(row.config or {})
    except ValidationError as exc:
        logger.warning("config.invalid_fallback %s", format_validation_errors(exc))
        cfg = default_config()
    return LoadedConfig(config=cfg, version=row.version, updated_at=row.updated_at)


def public_payload(loaded: LoadedConfig, runtime_extra: dict | None = None) -> dict:
    data = loaded.config.model_dump(mode="json")
    runtime = {
        "demoMode": bool(settings.demo_mode and loaded.config.features.demoInbox),
        "demoEnv": settings.demo_mode,
        "appEnv": settings.app_env,
        "smsVerification": False,
    }
    if runtime_extra:
        runtime.update(runtime_extra)
    data["meta"] = {
        "version": loaded.version,
        "updatedAt": loaded.updated_at.isoformat() if loaded.updated_at else None,
        "runtime": runtime,
    }
    return data


def admin_payload(loaded: LoadedConfig) -> dict:
    return {
        "config": loaded.config.model_dump(mode="json"),
        "version": loaded.version,
        "updatedAt": loaded.updated_at.isoformat() if loaded.updated_at else None,
        "descriptors": {
            "features": FEATURE_DESCRIPTORS,
            "params": PARAM_DESCRIPTORS,
            "permissions": {
                "roles": [{"key": r, "label": ROLE_LABELS.get(r, r)} for r in ["owner", *CONFIGURABLE_ROLES]],
                "items": PERMISSION_CATALOG,
                "defaults": {"owner": PERMISSION_KEYS, **DEFAULT_PERMISSIONS},
            },
            "fieldTypes": ALLOWED_FIELD_TYPES,
            "fieldFormats": field_def_payload(),
            "tones": sorted(TONES),
            "lockedRequired": sorted(FIELD_LOCKED_REQUIRED),
            "lockedNotReadonly": sorted(FIELD_LOCKED_NOT_READONLY),
        },
    }


async def save_config(db: AsyncSession, raw: dict, user_id: str, note: str = "") -> AppConfig:
    cfg = validate_config(raw)
    row = await ensure_default_config(db)
    row.version += 1
    row.config = cfg.model_dump(mode="json")
    row.updated_by = user_id
    row.updated_at = datetime.now(timezone.utc)
    db.add(
        ConfigRevision(
            id=new_id(),
            version=row.version,
            config=row.config,
            changed_by=user_id,
            change_note=note[:200],
        )
    )
    await db.commit()
    await db.refresh(row)
    return cfg
