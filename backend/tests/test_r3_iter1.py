from __future__ import annotations

import hashlib
import hmac

import pytest

from app.config_service import AppConfig, load_default_raw, validate_config
from app.routers.signing import _match_magic
from app.webhook_service import sign_webhook, validate_webhook_url


def test_default_config_includes_r3_features_and_branding():
    cfg = validate_config({})
    assert cfg.features.attachments is True
    assert cfg.features.apiKeys is True
    assert cfg.features.webhooks is True
    assert cfg.params.brandAccentColor == "#B53A2D"
    assert cfg.params.brandMark == "契"
    assert "attachment" in cfg.fieldDefinitions
    assert cfg.params.maxAttachmentMb == 10


def test_branding_colors_are_validated():
    with pytest.raises(Exception):
        validate_config({"params": {"brandAccentColor": "red"}})
    with pytest.raises(Exception):
        validate_config({"params": {"brandAccentDeep": "#12345"}})
    cfg = validate_config({"params": {"brandAccentColor": "#2F6B5E", "brandAccentDeep": "#245247", "brandMark": "印"}})
    assert cfg.params.brandAccentColor == "#2F6B5E" and cfg.params.brandMark == "印"


def test_attachment_magic_detection():
    assert _match_magic("pdf", b"%PDF-1.7\n")
    assert not _match_magic("pdf", b"not a pdf")
    assert _match_magic("png", b"\x89PNG\r\n\x1a\nrest")
    assert _match_magic("jpg", b"\xff\xd8\xff\xe0rest")
    assert _match_magic("webp", b"RIFF\x00\x00\x00\x00WEBPVP8 ")
    assert _match_magic("docx", b"PK\x03\x04rest")
    assert _match_magic("txt", b"hello")
    assert not _match_magic("txt", b"hello\x00world")
    assert not _match_magic("exe", b"MZ")


def test_webhook_signing_is_deterministic_and_verifiable():
    ts = "1766120000"
    body = '{"type":"envelope.sent"}'
    sig = sign_webhook("whsec_test", ts, body)
    expected = hmac.new(b"whsec_test", f"{ts}.{body}".encode(), hashlib.sha256).hexdigest()
    assert sig == expected
    assert sign_webhook("whsec_test", ts, body + " ") != sig


def test_webhook_url_validation_development_rules():
    assert validate_webhook_url("http://api:8000/api/v1/dev/webhook-sink").startswith("http://")
    assert validate_webhook_url("https://example.com/hook").startswith("https://")
    with pytest.raises(ValueError):
        validate_webhook_url("ftp://example.com/hook")
    with pytest.raises(ValueError):
        validate_webhook_url("https://user:pass@example.com/hook")
    with pytest.raises(ValueError):
        validate_webhook_url("https:///missing-host")
