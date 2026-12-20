import copy

import pytest
from pydantic import ValidationError

from app.config_service import default_config_dict, deep_merge, validate_config


def test_default_config_is_valid():
    cfg = validate_config(default_config_dict())
    assert cfg.params.brandName == "契印"
    assert cfg.fieldDefinitions["signature"].defaultRequired is True
    assert cfg.features.humanVerification is True


def test_deep_merge_keeps_defaults_and_replaces_lists():
    base = {"a": {"b": 1, "c": 2}, "list": [1, 2], "copy": {"x": "old", "y": "keep"}}
    override = {"a": {"b": 9}, "list": [3], "copy": {"x": "new"}}
    merged = deep_merge(base, override)
    assert merged == {"a": {"b": 9, "c": 2}, "list": [3], "copy": {"x": "new", "y": "keep"}}


def test_params_cross_field_validation_rejects_first_reminder_after_expiry():
    raw = default_config_dict()
    raw["params"]["defaultExpireDays"] = 2
    raw["params"]["defaultFirstReminderDays"] = 3
    with pytest.raises(ValidationError) as exc:
        validate_config(raw)
    assert "defaultFirstReminderDays" in str(exc.value)


def test_field_definition_validation_rejects_duplicate_or_empty_options():
    raw = default_config_dict()
    raw["fieldDefinitions"]["dropdown"]["options"] = ["A", "A"]
    with pytest.raises(ValidationError):
        validate_config(raw)
    raw = default_config_dict()
    raw["fieldDefinitions"]["radio"]["options"] = []
    with pytest.raises(ValidationError):
        validate_config(raw)


def test_field_definition_validation_rejects_bad_coordinates_and_unknown_type():
    raw = default_config_dict()
    raw["fieldDefinitions"]["text"]["defaultWidth"] = 1.5
    with pytest.raises(ValidationError):
        validate_config(raw)
    raw = default_config_dict()
    raw["fieldDefinitions"]["evil"] = raw["fieldDefinitions"]["text"]
    with pytest.raises(ValidationError):
        validate_config(raw)


def test_unknown_feature_or_param_rejected():
    raw = default_config_dict()
    raw["features"]["unknownFeature"] = True
    with pytest.raises(ValidationError):
        validate_config(raw)
    raw = default_config_dict()
    raw["params"]["unknownParam"] = 1
    with pytest.raises(ValidationError):
        validate_config(raw)


def test_missing_sections_fall_back_to_defaults():
    raw = {"params": {"brandName": "自定义品牌"}}
    cfg = validate_config(raw)
    assert cfg.params.brandName == "自定义品牌"
    assert cfg.features.pdfUpload is True
    assert cfg.fieldDefinitions["signature"].label == "签名"
    assert cfg.dataMappings.envelopeStatus["completed"].tone == "seal"


def test_display_rule_structure():
    raw = default_config_dict()
    assert any(r["id"] == "hide-otp" for r in raw["displayRules"])
    bad = copy.deepcopy(raw)
    bad["displayRules"] = [{"id": "bad id", "target": "nav", "when": {"feature": "x"}, "effect": {"hide": []}}]
    with pytest.raises(ValidationError):
        validate_config(bad)

def test_three_config_copies_stay_in_sync():
    import json
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    paths = [
        root / "config" / "default-config.json",
        root / "frontend" / "default-config.json",
        root / "frontend" / "public" / "default-config.json",
    ]
    existing = [p for p in paths if p.exists()]
    if len(existing) < len(paths):
        import pytest

        pytest.skip("frontend config copies are not present in this runtime image")
    loaded = [json.loads(p.read_text(encoding="utf-8")) for p in paths]
    assert loaded[0] == loaded[1] == loaded[2], "config copies diverged: config/default-config.json, frontend/default-config.json, frontend/public/default-config.json"
