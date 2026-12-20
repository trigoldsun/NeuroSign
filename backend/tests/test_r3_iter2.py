from __future__ import annotations

import base64
import io

import pytest
from PIL import Image
from pydantic import ValidationError

from app.config_service import default_config_dict, validate_config
from app.conversion_service import convert_image_to_pdf, match_upload_magic
from app.store_crypto import decrypt_secret, encrypt_secret
from app.webauthn_service import authenticate_begin_options, build_server, register_begin_options


def _png_bytes() -> bytes:
    img = Image.new("RGBA", (320, 180), (255, 255, 255, 0))
    for x in range(40, 120):
        for y in range(40, 100):
            img.putpixel((x, y), (181, 58, 45, 255))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def test_r3_iter2_defaults_and_validation():
    cfg = validate_config({})
    assert cfg.features.embeddedSigning is True
    assert cfg.features.documentConversion is True
    assert cfg.features.webauthn is True
    assert cfg.features.attachmentScanning is True
    assert cfg.features.brandLogo is True
    assert cfg.params.brandSecondaryColor == "#1F3A4D"
    assert cfg.params.brandAuxColor == "#2F6B5E"
    assert cfg.params.brandWordmark == ""
    assert cfg.params.brandLogoBlobSha256 == ""
    assert cfg.params.publicApiRateLimitPerMinute == 60
    assert cfg.params.embeddedSessionMinutes == 15

    raw = default_config_dict()
    for key, bad in (
        ("brandAccentColor", "red"),
        ("brandSecondaryColor", "#12345"),
        ("brandAuxColor", "teal"),
        ("brandLogoBlobSha256", "abc"),
        ("publicApiRateLimitPerMinute", 0),
        ("embeddedSessionMinutes", 61),
        ("conversionTimeoutSeconds", 4),
    ):
        bad_raw = default_config_dict()
        bad_raw["params"][key] = bad
        with pytest.raises(ValidationError):
            validate_config(bad_raw)
    good = default_config_dict()
    good["params"].update({
        "brandAccentColor": "#2F6B5E",
        "brandAccentDeep": "#245247",
        "brandSecondaryColor": "#7A3E2F",
        "brandAuxColor": "#3D5A80",
        "brandWordmark": "清和契约",
        "brandLogoBlobSha256": "a" * 64,
    })
    cfg2 = validate_config(good)
    assert cfg2.params.brandWordmark == "清和契约"
    assert cfg2.params.brandLogoBlobSha256 == "a" * 64


def test_upload_magic_and_image_conversion():
    data = _png_bytes()
    assert match_upload_magic("png", data)
    assert not match_upload_magic("jpg", data)
    assert match_upload_magic("docx", b"PK\x03\x04fake")
    assert not match_upload_magic("docx", b"%PDF-1.7")
    normalized, pages, sizes = convert_image_to_pdf(data, "png")
    assert normalized.startswith(b"%PDF-")
    assert pages == 1 and len(sizes) == 1 and sizes[0][0] > 0 and sizes[0][1] > 0
    with pytest.raises(Exception):
        convert_image_to_pdf(b"not an image", "png")


def test_store_crypto_roundtrip_and_tamper(monkeypatch):
    monkeypatch.setattr("app.store_crypto.settings.app_enc_key", base64.b64encode(b"K" * 32).decode())
    monkeypatch.setattr("app.store_crypto.settings.app_enc_key_old", "")
    token = encrypt_secret("whsec_demo_secret")
    assert token.startswith("v1:") and "whsec_demo_secret" not in token
    assert decrypt_secret(token) == "whsec_demo_secret"
    tampered = token[:-2] + ("AA" if not token.endswith("AA") else "BB")
    with pytest.raises(Exception):
        decrypt_secret(tampered)
    with pytest.raises(Exception):
        decrypt_secret("plain-legacy-secret")
    # key rotation: old ciphertext decrypts while APP_ENC_KEY_OLD is present
    monkeypatch.setattr("app.store_crypto.settings.app_enc_key", base64.b64encode(b"O" * 32).decode())
    old_token = encrypt_secret("rotated-secret")
    monkeypatch.setattr("app.store_crypto.settings.app_enc_key", base64.b64encode(b"N" * 32).decode())
    monkeypatch.setattr("app.store_crypto.settings.app_enc_key_old", base64.b64encode(b"O" * 32).decode())
    assert decrypt_secret(old_token) == "rotated-secret"


def test_webauthn_options_serializable_and_origin_bound():
    cfg = validate_config({})
    server = build_server(cfg)
    options, state = register_begin_options(server, "user-uuid-0001", "a@example.com", "测试用户", [])
    assert "publicKey" in options
    assert options["publicKey"]["challenge"] and options["publicKey"]["rp"]["name"] == "契印"
    assert isinstance(state, dict) and state.get("challenge")
    auth_options, auth_state = authenticate_begin_options(server, [])
    assert "publicKey" in auth_options and auth_options["publicKey"]["challenge"]
    assert auth_state.get("challenge")
