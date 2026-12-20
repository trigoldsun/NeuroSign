from __future__ import annotations

import smtplib

from app import mail
from app.settings import Settings, runtime_setting_issues


def _prod_settings(**overrides) -> Settings:
    s = Settings()
    s.app_env = "production"
    s.secret_key = "s" * 48
    s.app_base_url = "https://esign.example.com"
    s.cookie_secure = True
    s.demo_mode = False
    s.smtp_security = "starttls"
    s.smtp_host = "smtp.example.com"
    s.smtp_from = "契印 <no-reply@mail.example.com>"
    s.smtp_user = "apikey"
    s.smtp_password = "secret"
    s.app_enc_key = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
    for k, v in overrides.items():
        setattr(s, k, v)
    return s


def test_production_guard_accepts_compliant_settings():
    assert runtime_setting_issues(_prod_settings()) == []


def test_production_guard_rejects_insecure_settings():
    s = _prod_settings(
        secret_key="dev-insecure-secret-change-me-qiyin-0123456789abcdef",
        app_base_url="http://localhost:38080",
        cookie_secure=False,
        demo_mode=True,
        smtp_security="none",
        smtp_host="mail",
        smtp_from="契印 <no-reply@qiyin.local>",
        app_enc_key="",
    )
    issues = runtime_setting_issues(s)
    joined = "\n".join(issues)
    assert "SECRET_KEY" in joined
    assert "APP_BASE_URL" in joined
    assert "COOKIE_SECURE" in joined
    assert "DEMO_MODE" in joined
    assert "SMTP_SECURITY" in joined
    assert "SMTP_HOST" in joined
    assert "SMTP_FROM" in joined
    assert "APP_ENC_KEY" in joined


def test_development_guard_is_non_blocking():
    s = Settings()
    s.app_env = "development"
    s.secret_key = "short"
    s.demo_mode = True
    assert runtime_setting_issues(s) == []


class _FakeSMTP:
    def __init__(self, host, port, timeout=None, context=None):
        self.host = host
        self.port = port
        self.timeout = timeout
        self.context = context
        self.calls: list[str] = []
        self.login_args = None
        self.sent = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def ehlo(self):
        self.calls.append("ehlo")

    def starttls(self, context=None):
        self.calls.append("starttls")
        self.tls_context = context

    def login(self, user, password):
        self.calls.append("login")
        self.login_args = (user, password)

    def send_message(self, msg):
        self.sent = msg
        return {}


def test_smtp_starttls_and_auth(monkeypatch):
    fake = _FakeSMTP("smtp.example.com", 587)
    monkeypatch.setattr(mail.smtplib, "SMTP", lambda host, port, timeout=None: fake)
    monkeypatch.setattr(mail.settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(mail.settings, "smtp_port", 587)
    monkeypatch.setattr(mail.settings, "smtp_security", "starttls")
    monkeypatch.setattr(mail.settings, "smtp_user", "apikey")
    monkeypatch.setattr(mail.settings, "smtp_password", "secret")
    monkeypatch.setattr(mail.settings, "smtp_from", "Qiyin <no-reply@mail.example.com>")
    monkeypatch.setattr(mail.settings, "smtp_timeout", 5)

    result = mail.send_email_sync("user@example.com", "主题", "正文")
    assert result.startswith("smtp:smtp.example.com:587")
    assert fake.calls[:3] == ["ehlo", "starttls", "ehlo"]
    assert fake.calls[-1] == "login"
    assert fake.login_args == ("apikey", "secret")
    assert fake.sent["To"] == "user@example.com"


def test_smtp_ssl_without_auth(monkeypatch):
    fake = _FakeSMTP("smtp.example.com", 465)
    monkeypatch.setattr(mail.smtplib, "SMTP_SSL", lambda host, port, timeout=None, context=None: fake)
    monkeypatch.setattr(mail.settings, "smtp_host", "smtp.example.com")
    monkeypatch.setattr(mail.settings, "smtp_port", 465)
    monkeypatch.setattr(mail.settings, "smtp_security", "ssl")
    monkeypatch.setattr(mail.settings, "smtp_user", "")
    monkeypatch.setattr(mail.settings, "smtp_password", "")
    monkeypatch.setattr(mail.settings, "smtp_from", "Qiyin <no-reply@mail.example.com>")
    monkeypatch.setattr(mail.settings, "smtp_timeout", 5)

    mail.send_email_sync("user@example.com", "主题", "正文")
    assert fake.calls == ["ehlo"]
    assert fake.login_args is None
