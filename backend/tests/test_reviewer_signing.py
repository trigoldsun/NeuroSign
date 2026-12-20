from __future__ import annotations

import io
from datetime import datetime, timedelta, timezone

from PIL import Image
from pypdf import PdfReader

from app import pdf_service
from app.config_service import validate_config
from app.field_formats import (
    DATE_FORMAT_VALUES,
    DEFAULT_DATE_FORMAT,
    DEFAULT_SIGNATURE_STYLE,
    SIGNATURE_STYLE_VALUES,
    format_date_value,
    format_signature_time,
    format_signature_time as stamp_time,
    signature_reason,
    signature_reference_id,
)
from app.models import Envelope, EnvelopeDocument, EnvelopeField, EnvelopeRecipient
from app.routing import ACTION_ROLES, NON_ACTION_ROLES, next_action_order
from app.routers.envelopes import _validate_for_send


def _png() -> bytes:
    img = Image.new("RGBA", (320, 120), (255, 255, 255, 0))
    for x in range(40, 280):
        for y in range(30, 90):
            img.putpixel((x, y), (23, 21, 18, 255))
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def test_reviewer_role_blocks_routing_until_completed():
    assert "reviewer" in ACTION_ROLES and "reviewer" not in NON_ACTION_ROLES

    class R:
        def __init__(self, role, order, status):
            self.role, self.routing_order, self.status = role, order, status

    rs = [R("signer", 1, "completed"), R("reviewer", 2, "sent"), R("signer", 3, "pending")]
    assert next_action_order(rs) == 2
    rs[1].status = "completed"
    assert next_action_order(rs) == 3


def test_date_format_defaults_and_options():
    assert DEFAULT_DATE_FORMAT in DATE_FORMAT_VALUES
    assert "UTC" in DEFAULT_DATE_FORMAT and all(tok in DEFAULT_DATE_FORMAT for tok in ("YYYY", "MM", "DD", "HH", "mm", "ss"))
    moment = datetime(2026, 12, 19, 19, 5, 7, tzinfo=timezone(timedelta(hours=8)))
    assert format_date_value(DEFAULT_DATE_FORMAT, moment) == "2026-12-19 11:05:07 UTC"
    assert format_date_value("YYYY年MM月DD日 HH:mm:ss", moment, "Asia/Shanghai") == "2026年12月19日 19:05:07"
    assert format_date_value("YYYY/MM/DD", moment) == "2026/12/19"
    assert format_date_value("YYYY-MM-DD HH:mm:ss", moment, "UTC") == "2026-12-19 11:05:07"
    assert format_date_value("unknown", moment) == "2026-12-19 11:05:07 UTC"


def test_signature_metadata_helpers():
    assert DEFAULT_SIGNATURE_STYLE == "standard" and {"standard", "detailed"} == SIGNATURE_STYLE_VALUES
    ref1 = signature_reference_id("env-1", "rec-1")
    assert len(ref1) == 32 and ref1 == ref1.upper() and ref1 == signature_reference_id("env-1", "rec-1")
    assert ref1 != signature_reference_id("env-1", "rec-2")
    assert signature_reason("signer") == "我批准此文档"
    assert signature_reason("reviewer") == "我已审阅此文档"
    dt = datetime(2026, 12, 19, 11, 5, 7, tzinfo=timezone.utc)
    assert stamp_time(dt) == "2026/12/19 | 11:05 UTC"


def _overlay_for_style(style: str) -> bytes:
    ref = signature_reference_id("env-1", "rec-1")
    fields = [
        {
            "id": "f1",
            "document_id": "d1",
            "recipient_id": "rec-1",
            "type": "signature",
            "page_number": 1,
            "x": 0.1,
            "y": 0.7,
            "width": 0.3,
            "height": 0.13,
            "signature_style": style,
        }
    ]
    assets = {
        ("rec-1", "signature"): {
            "bytes": _png(),
            "name": "林清和",
            "email": "lin@example.com",
            "reason": signature_reason("signer"),
            "time": format_signature_time(datetime(2026, 12, 19, 11, 5, 7, tzinfo=timezone.utc)),
            "ref_id": ref,
        }
    }
    return pdf_service._make_overlay(595, 842, fields, {}, assets, "Envelope ID: env-1", "env-1")


def test_pdf_overlay_draws_signature_stamp_both_styles():
    for style in ("standard", "detailed"):
        pdf = _overlay_for_style(style)
        reader = PdfReader(io.BytesIO(pdf))
        page = reader.pages[0]
        xobjects = page["/Resources"]["/XObject"].get_object()
        images = [v.get_object() for v in xobjects.values() if v.get_object().get("/Subtype") == "/Image"]
        assert images, f"signature image missing for style={style}"
        text = page.extract_text() or ""
        assert "ElectronicSigned by:" in text
        assert "lin@example.com" in text
        assert signature_reference_id("env-1", "rec-1") in text
        if style == "detailed":
            assert "2026/12/19 | 11:05 UTC" in text


def test_initial_image_draws_with_image_reader():
    fields = [
        {
            "id": "f2", "document_id": "d1", "recipient_id": "rec-1", "type": "initial",
            "page_number": 1, "x": 0.1, "y": 0.5, "width": 0.1, "height": 0.05,
        }
    ]
    pdf = pdf_service._make_overlay(595, 842, fields, {}, {("rec-1", "initial"): {"bytes": _png()}}, None, "env-1")
    xo = PdfReader(io.BytesIO(pdf)).pages[0]["/Resources"]["/XObject"].get_object()
    assert any(v.get_object().get("/Subtype") == "/Image" for v in xo.values())


def _send_fixture(with_signature: bool):
    cfg = validate_config({})
    env = Envelope(id="e1", workspace_id="w1", sender_id="u1", title="T", email_subject="S", expire_days=30, reminder_enabled=True, first_reminder_days=3, reminder_interval_days=3, max_reminders=3)
    doc = EnvelopeDocument(id="d1", envelope_id="e1", display_name="a.pdf", page_count=1, conversion_status="ready", size_bytes=1, blob_sha256="a" * 64)
    signer = EnvelopeRecipient(id="r1", envelope_id="e1", role="signer", name="Signer", email="s@example.com", routing_order=1, auth_method="none", status="pending")
    reviewer = EnvelopeRecipient(id="r2", envelope_id="e1", role="reviewer", name="Reviewer", email="r@example.com", routing_order=1, auth_method="none", status="pending")
    fields = [
        EnvelopeField(id="f0", envelope_id="e1", document_id="d1", recipient_id="r1", type="text", page_number=1, x=0.1, y=0.1, width=0.2, height=0.05, required=True, readonly=False, label="Name"),
        EnvelopeField(id="fr", envelope_id="e1", document_id="d1", recipient_id="r2", type="text", page_number=1, x=0.4, y=0.1, width=0.2, height=0.05, required=True, readonly=False, label="审阅意见"),
    ]
    if with_signature:
        fields.append(
            EnvelopeField(id="f1", envelope_id="e1", document_id="d1", recipient_id="r1", type="signature", page_number=1, x=0.1, y=0.6, width=0.22, height=0.07, required=True, readonly=False, label="签名", signature_style="standard")
        )
    return cfg, env, [doc], [signer, reviewer], fields


def _role_fixture(roles: list[str], field_specs: list[tuple[str, str]]):
    """field_specs: list of (recipient_index, field_type)."""
    cfg = validate_config({})
    env = Envelope(id="e1", workspace_id="w1", sender_id="u1", title="T", email_subject="S", expire_days=30, reminder_enabled=True, first_reminder_days=3, reminder_interval_days=3, max_reminders=3)
    doc = EnvelopeDocument(id="d1", envelope_id="e1", display_name="a.pdf", page_count=1, conversion_status="ready", size_bytes=1, blob_sha256="a" * 64)
    recs = [
        EnvelopeRecipient(id=f"r{i}", envelope_id="e1", role=role, name=f"{role}-{i}", email=f"{role}{i}@example.com", routing_order=1, auth_method="none", status="pending")
        for i, role in enumerate(roles)
    ]
    fields = [
        EnvelopeField(
            id=f"f{idx}",
            envelope_id="e1",
            document_id="d1",
            recipient_id=f"r{rec_idx}",
            type=ftype,
            page_number=1,
            x=0.1 + 0.1 * idx,
            y=0.1 + 0.1 * idx,
            width=0.15,
            height=0.05,
            required=True,
            readonly=False,
            label=f"{ftype}-{idx}",
        )
        for idx, (rec_idx, ftype) in enumerate(field_specs)
    ]
    return cfg, env, [doc], recs, fields


def test_signing_parties_each_need_a_signature_field():
    # Signer + reviewer: neither has a signature field -> both are reported.
    cfg, env, docs, recs, fields = _send_fixture(with_signature=False)
    errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
    msgs = [e["message"] for e in errors]
    assert any("签署人 Signer" in m and "签名字段" in m for m in msgs)
    assert any("审阅人 Reviewer" in m and "签名字段" in m for m in msgs)
    # Signer gets a signature field, reviewer still only has a text field -> reviewer still blocked.
    cfg, env, docs, recs, fields = _send_fixture(with_signature=True)
    errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
    assert [e["message"] for e in errors] == ["请为审阅人 Reviewer 至少放置一个签名字段"]


def test_signature_field_rule_applies_to_every_signing_role():
    for role, label in (("signer", "签署人"), ("reviewer", "审阅人"), ("approver", "审批人")):
        cfg, env, docs, recs, fields = _role_fixture([role], [])
        errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
        assert any(f"{label} {role}-0" in e["message"] and "签名字段" in e["message"] for e in errors), (role, errors)

        # A non-signature field (text) does not satisfy the rule.
        cfg, env, docs, recs, fields = _role_fixture([role], [(0, "text")])
        errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
        assert any(f"{label} {role}-0" in e["message"] and "签名字段" in e["message"] for e in errors), (role, errors)

        # One signature field owned by the party satisfies it.
        cfg, env, docs, recs, fields = _role_fixture([role], [(0, "signature")])
        errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
        assert errors == [], (role, errors)


def test_send_requires_at_least_one_action_participant_and_unified_signature_rule():
    cfg, env, docs, recs, fields = _role_fixture(["cc"], [])
    errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
    assert any("至少添加一位参与方" in e["message"] for e in errors)

    # Mixed signing parties: reviewer has a text field, approver has nothing -> both reported.
    cfg, env, docs, recs, fields = _role_fixture(["reviewer", "approver"], [(0, "text")])
    errors, _ = _validate_for_send(cfg, env, docs, recs, fields)
    assert [e["message"] for e in errors] == [
        "请为审阅人 reviewer-0 至少放置一个签名字段",
        "请为审批人 approver-1 至少放置一个签名字段",
    ]
