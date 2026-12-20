from __future__ import annotations

from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app import mail, sms_service
from app.integration_service import (
    EffectiveSmtp,
    ServicesUpdateIn,
    SmtpSettingsIn,
    SmsSettingsIn,
    is_valid_mainland_mobile,
    mask_phone,
    normalize_phone,
    validate_services_requirements,
)


def test_aliyun_rpc_signature_matches_official_vector():
    params = {
        "AccessKeyId": "testid",
        "Action": "DescribeDedicatedHosts",
        "Format": "JSON",
        "RegionId": "cn-beijing",
        "SignatureMethod": "HMAC-SHA1",
        "SignatureNonce": "edb2b34af0af9a6d14deaf7c1a5315eb",
        "SignatureVersion": "1.0",
        "Timestamp": "2023-03-13T08:34:30Z",
        "Version": "2014-05-26",
    }
    assert sms_service.sign_rpc(params, "testsecret", method="GET") == "9NaGiOspFP5UPcwX8Iwt2YJXXuk="
    # Signature value itself is never part of the canonicalized query string.
    assert sms_service.sign_rpc({**params, "Signature": "ignored"}, "testsecret", method="GET") == "9NaGiOspFP5UPcwX8Iwt2YJXXuk="


def _fake_sms(**overrides) -> SimpleNamespace:
    base = dict(
        source="database",
        enabled=True,
        usable=True,
        access_key_id="LTAI-test-id",
        access_key_secret="test-secret",
        sign_name="恒创联众",
        template_code="100001",
        template_param='{"code":"##code##","min":"5"}',
        scheme_name="",
        code_length=6,
        valid_time_seconds=300,
        interval_seconds=60,
        country_code="86",
        timeout_seconds=5,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def test_sms_send_and_check_use_pnvs_endpoint_and_actions(monkeypatch):
    calls: list[tuple[str, dict, float]] = []

    def fake_post(url, data, timeout):
        calls.append((url, dict(data), timeout))
        if data["Action"] == "SendSmsVerifyCode":
            return 200, {"Code": "OK", "Success": True, "RequestId": "req-send", "Model": {"BizId": "biz-1", "OutId": data.get("OutId")}}
        return 200, {"Code": "OK", "Success": True, "RequestId": "req-check", "Model": {"VerifyResult": "PASS"}}

    monkeypatch.setattr(sms_service, "_http_post", fake_post)
    sms = _fake_sms()
    sent = sms_service.send_verify_code(sms, "13800138000", "out-123")
    assert sent["requestId"] == "req-send" and sent["bizId"] == "biz-1"
    url, data, _ = calls[0]
    assert url == "https://dypnsapi.aliyuncs.com/"
    assert data["Action"] == "SendSmsVerifyCode"
    assert data["Version"] == "2017-05-25"
    assert data["Format"] == "JSON"
    assert data["SignatureMethod"] == "HMAC-SHA1" and data["SignatureVersion"] == "1.0"
    assert data["PhoneNumber"] == "13800138000"
    assert data["SignName"] == "恒创联众" and data["TemplateCode"] == "100001"
    assert data["TemplateParam"] == '{"code":"##code##","min":"5"}'
    assert data["CodeType"] == "1" and data["CodeLength"] == "6" and data["ValidTime"] == "300"
    assert data["ReturnVerifyCode"] == "false" and data["DuplicatePolicy"] == "1"
    assert data["OutId"] == "out-123"
    assert "Signature" in data and data["Signature"]
    assert "SchemeName" not in data

    checked = sms_service.check_verify_code(sms, "13800138000", "123456", "out-123")
    assert checked["verified"] is True and checked["verifyResult"] == "PASS"
    url2, data2, _ = calls[1]
    assert url2 == "https://dypnsapi.aliyuncs.com/"
    assert data2["Action"] == "CheckSmsVerifyCode" and data2["VerifyCode"] == "123456"
    assert data2["PhoneNumber"] == "13800138000" and data2["OutId"] == "out-123"
    assert "Signature" in data2 and data2["Signature"] != data["Signature"]


def test_sms_check_result_must_be_pass_and_errors_raise(monkeypatch):
    monkeypatch.setattr(
        sms_service,
        "_http_post",
        lambda url, data, timeout: (200, {"Code": "OK", "Success": True, "Model": {"VerifyResult": "UNKNOWN"}}),
    )
    res = sms_service.check_verify_code(_fake_sms(), "13800138000", "000000")
    assert res["verified"] is False and res["verifyResult"] == "UNKNOWN"

    monkeypatch.setattr(
        sms_service,
        "_http_post",
        lambda url, data, timeout: (400, {"Code": "InvalidAccessKeyId.NotFound", "Message": "Specified access key is not found."}),
    )
    with pytest.raises(sms_service.SmsProviderError) as exc:
        sms_service.send_verify_code(_fake_sms(), "13800138000")
    assert exc.value.code == "InvalidAccessKeyId.NotFound"
    assert "AccessKey ID" in sms_service.friendly_error(exc.value.code)
    assert sms_service.friendly_error("ILLEGAL_MOBILE") == "手机号格式不正确"

    monkeypatch.setattr(sms_service, "_http_post", lambda url, data, timeout: (_ for _ in ()).throw(OSError("boom")))
    with pytest.raises(sms_service.SmsProviderError) as exc2:
        sms_service.send_verify_code(_fake_sms(), "13800138000")
    assert exc2.value.code == "NETWORK_ERROR"


def test_sms_settings_validation_and_mask_helpers():
    valid = SmsSettingsIn.model_validate(
        {
            "enabled": True,
            "accessKeyId": "LTAI-demo",
            "accessKeySecret": "secret",
            "signName": "恒创联众",
            "templateCode": "100001",
            "templateParam": '{"code":"##code##","min":"5"}',
        }
    )
    assert valid.signName == "恒创联众" and valid.codeLength == 6

    for bad in (
        {
            "enabled": True,
            "accessKeyId": "x",
            "accessKeySecret": "y",
            "signName": "恒创联众",
            "templateCode": "100001",
            "templateParam": '{"code":"123456","min":"5"}',
        },
        {
            "enabled": True,
            "accessKeyId": "x",
            "accessKeySecret": "y",
            "signName": "恒创联众",
            "templateCode": "100001",
            "templateParam": "not-json",
        },
        {
            "enabled": True,
            "accessKeyId": "x",
            "accessKeySecret": "y",
            "signName": "恒创联众",
            "templateCode": "100001",
            "codeLength": 9,
        },
        {"enabled": False, "templateParam": '{"min":"5"}'},
    ):
        with pytest.raises(ValidationError):
            SmsSettingsIn.model_validate(bad)

    missing_paths = [
        e["path"]
        for e in validate_services_requirements(
            SmtpSettingsIn.model_validate({"enabled": True}),
            SmsSettingsIn.model_validate({"enabled": True}),
        )
    ]
    assert missing_paths == ["smtp.host", "smtp.fromAddress", "sms.accessKeyId", "sms.signName", "sms.templateCode"]
    assert validate_services_requirements(
        SmtpSettingsIn.model_validate({"enabled": False}), SmsSettingsIn.model_validate({"enabled": False})
    ) == []

    assert normalize_phone("+86 138-0013-8000") == "13800138000"
    assert normalize_phone("8613800138000") == "13800138000"
    assert is_valid_mainland_mobile("13800138000") is True
    assert is_valid_mainland_mobile("12800138000") is False
    assert is_valid_mainland_mobile("12345") is False
    assert mask_phone("13800138000") == "138****8000"


def test_smtp_settings_validation_and_services_payload():
    ok = SmtpSettingsIn.model_validate(
        {
            "enabled": True,
            "host": "smtp.qiye.aliyun.com",
            "port": 465,
            "security": "ssl",
            "username": "smtp@example.com",
            "password": "p@ss",
            "fromAddress": "smtp@example.com",
            "fromName": "契印签署",
        }
    )
    assert ok.port == 465 and ok.security == "ssl"

    for bad in (
        {"enabled": True, "host": "smtp.example.com", "fromAddress": "not-email"},
        {"enabled": True, "host": "bad host", "fromAddress": "a@example.com"},
        {"enabled": True, "host": "smtp.example.com", "fromAddress": "a@example.com", "port": 70000},
        {"enabled": True, "host": "smtp.example.com", "fromAddress": "a@example.com", "security": "tls"},
    ):
        with pytest.raises(ValidationError):
            SmtpSettingsIn.model_validate(bad)

    with pytest.raises(ValidationError):
        ServicesUpdateIn.model_validate({"smtp": ok.model_dump(), "sms": {}, "extra": 1})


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

    def login(self, user, password):
        self.calls.append("login")
        self.login_args = (user, password)

    def send_message(self, msg):
        self.sent = msg
        return {}


def test_send_email_sync_uses_effective_database_smtp(monkeypatch):
    fake = _FakeSMTP("smtp.qiye.aliyun.com", 465)
    monkeypatch.setattr(mail.smtplib, "SMTP_SSL", lambda host, port, timeout=None, context=None: fake)
    cfg = EffectiveSmtp(
        source="database",
        enabled=True,
        host="smtp.qiye.aliyun.com",
        port=465,
        security="ssl",
        username="smtp@neurongene.cn",
        password="secret",
        from_address="smtp@neurongene.cn",
        from_name="契印签署",
        timeout_seconds=12.0,
    )
    trace = mail.send_email_sync("user@example.com", "主题", "正文", cfg)
    assert trace == "smtp:smtp.qiye.aliyun.com:465"
    assert fake.login_args == ("smtp@neurongene.cn", "secret")
    assert fake.sent["From"] == "契印签署 <smtp@neurongene.cn>"
    assert fake.sent["To"] == "user@example.com"


def test_send_email_sync_starttls_with_effective_smtp(monkeypatch):
    fake = _FakeSMTP("smtp.qiye.aliyun.com", 587)
    monkeypatch.setattr(mail.smtplib, "SMTP", lambda host, port, timeout=None: fake)
    cfg = EffectiveSmtp(
        source="database",
        enabled=True,
        host="smtp.qiye.aliyun.com",
        port=587,
        security="starttls",
        username="smtp@neurongene.cn",
        password="secret",
        from_address="smtp@neurongene.cn",
        from_name="",
        timeout_seconds=8.0,
    )
    trace = mail.send_email_sync("user@example.com", "主题", "正文", cfg)
    assert trace == "smtp:smtp.qiye.aliyun.com:587"
    assert "starttls" in fake.calls and "login" in fake.calls
    assert fake.sent["From"] == "smtp@neurongene.cn"


def test_password_policy_and_reset_template():
    from app.mail import FALLBACK_TEMPLATES
    from app.security import is_strong_password

    assert is_strong_password("QiyinDemo2026") is True
    assert is_strong_password("abcdefghij") is False  # no digit
    assert is_strong_password("1234567890") is False  # no letter
    assert is_strong_password("Abc123456") is False  # too short
    assert is_strong_password("") is False
    subject, body = FALLBACK_TEMPLATES["password_reset"]
    assert "{brandName}" in subject and "{link}" in body and "{minutes}" in body
