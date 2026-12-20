from __future__ import annotations

import base64
import ipaddress
import os
from urllib.parse import urlparse

_INSECURE_SECRET_MARKERS = ("change-me", "please-change", "dev-insecure", "local-dev", "changeme")


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _smtp_security() -> str:
    raw = (os.getenv("SMTP_SECURITY") or "").strip().lower()
    if raw in {"none", "starttls", "ssl"}:
        return raw
    if _bool("SMTP_USE_SSL", False):
        return "ssl"
    if _bool("SMTP_STARTTLS", False):
        return "starttls"
    return "none"


class Settings:
    def __init__(self) -> None:
        self.app_env = (os.getenv("APP_ENV", "development") or "development").strip().lower()
        self.app_base_url = os.getenv("APP_BASE_URL", "http://localhost:38080").rstrip("/")
        self.secret_key = os.getenv("SECRET_KEY", "dev-insecure-secret-change-me-qiyin-0123456789abcdef")
        self.database_url = os.getenv(
            "DATABASE_URL", "postgresql+asyncpg://qiyin:qiyin@db:5432/qiyin"
        )
        self.s3_endpoint = os.getenv("S3_ENDPOINT", "http://object-storage:9000")
        self.s3_access_key = os.getenv("S3_ACCESS_KEY", "qiyinminio")
        self.s3_secret_key = os.getenv("S3_SECRET_KEY", "qiyinminio123")
        self.s3_bucket = os.getenv("S3_BUCKET", "qiyin")
        self.s3_region = os.getenv("S3_REGION", "us-east-1")
        self.smtp_host = os.getenv("SMTP_HOST", "mail")
        self.smtp_port = int(os.getenv("SMTP_PORT", "1025"))
        self.smtp_from = os.getenv("SMTP_FROM", "契印签署 <no-reply@qiyin.local>")
        self.smtp_security = _smtp_security()
        self.smtp_user = os.getenv("SMTP_USER", "")
        self.smtp_password = os.getenv("SMTP_PASSWORD", "")
        self.smtp_timeout = float(os.getenv("SMTP_TIMEOUT", "15"))
        self.smtp_allow_insecure = _bool("SMTP_ALLOW_INSECURE", False)
        self.demo_mode = _bool("DEMO_MODE", True)
        self.cookie_secure = _bool("COOKIE_SECURE", False)
        self.default_config_path = os.getenv(
            "DEFAULT_CONFIG_PATH", os.path.join(os.getcwd(), "config", "default-config.json")
        )
        self.worker_poll_seconds = float(os.getenv("WORKER_POLL_SECONDS", "1.0"))
        self.gotenberg_url = os.getenv("GOTENBERG_URL", "http://convert:3000").rstrip("/")
        self.gotenberg_timeout = float(os.getenv("GOTENBERG_TIMEOUT", "60"))
        self.clamav_host = os.getenv("CLAMAV_HOST", "antivirus")
        self.clamav_port = int(os.getenv("CLAMAV_PORT", "3310"))
        self.clamav_timeout = float(os.getenv("CLAMAV_TIMEOUT", "30"))
        self.app_enc_key = os.getenv("APP_ENC_KEY", "")
        self.app_enc_key_old = os.getenv("APP_ENC_KEY_OLD", "")
        parsed_base = urlparse(self.app_base_url)
        self.webauthn_rp_id = (os.getenv("WEBAUTHN_RP_ID") or parsed_base.hostname or "localhost").strip()
        self.webauthn_origin = (
            os.getenv("WEBAUTHN_ORIGIN")
            or f"{parsed_base.scheme}://{parsed_base.netloc}"
        ).rstrip("/")

    @property
    def is_production(self) -> bool:
        return self.app_env == "production"


def runtime_setting_issues(s: "Settings" | None = None) -> list[str]:
    """Return blocking issues for production. Development/testing returns []."""
    s = s or settings
    if not s.is_production:
        return []
    issues: list[str] = []
    secret = (s.secret_key or "").strip()
    low = secret.lower()
    if len(secret) < 32 or any(marker in low for marker in _INSECURE_SECRET_MARKERS):
        issues.append("SECRET_KEY 必须为至少 32 字节的强随机值，且不能使用示例/默认值")
    parsed = urlparse(s.app_base_url)
    if parsed.scheme != "https" or not parsed.netloc:
        issues.append("APP_BASE_URL 必须为 https:// 开头的外部访问地址")
    if not s.cookie_secure:
        issues.append("生产环境必须设置 COOKIE_SECURE=true")
    if s.demo_mode:
        issues.append("生产环境必须设置 DEMO_MODE=false")
    if s.smtp_security == "none" and not s.smtp_allow_insecure:
        issues.append("生产环境 SMTP_SECURITY 应为 starttls 或 ssl（仅内网中继且明确承担风险时设置 SMTP_ALLOW_INSECURE=true）")
    if not s.smtp_host or s.smtp_host in {"mail", "localhost", "127.0.0.1"}:
        issues.append("生产环境 SMTP_HOST 不能使用本地开发主机 mail/localhost")
    from email.utils import parseaddr

    sender_addr = parseaddr(s.smtp_from)[1]
    sender_domain = sender_addr.rsplit("@", 1)[-1].lower() if "@" in sender_addr else ""
    if not sender_domain or sender_domain in {"qiyin.local", "localhost"}:
        issues.append("生产环境 SMTP_FROM 必须为已验证发信域下的有效发件人地址")
    if not s.app_enc_key:
        issues.append("生产环境必须设置 APP_ENC_KEY（base64 编码的 32 字节密钥，用于 Webhook 密钥加密）")
    else:
        try:
            raw = base64.b64decode(s.app_enc_key, validate=True)
            if len(raw) != 32:
                raise ValueError("length")
        except Exception:
            issues.append("APP_ENC_KEY 必须为 base64 编码的 32 字节密钥")
    return issues


def assert_runtime_settings(s: "Settings" | None = None) -> None:
    issues = runtime_setting_issues(s)
    if issues:
        raise RuntimeError("生产环境配置不合规：\n- " + "\n- ".join(issues))


settings = Settings()
