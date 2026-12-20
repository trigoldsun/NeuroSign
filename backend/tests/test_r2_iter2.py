from __future__ import annotations

from app.models import Envelope, EnvelopeDocument, EnvelopeField, EnvelopeRecipient
from app.routing import ACTION_ROLES, NON_ACTION_ROLES, compute_routing_mode, next_action_order, is_non_action
from app.template_service import build_template_snapshot, template_summary


class R:
    def __init__(self, role: str, routing_order: int, status: str):
        self.role = role
        self.routing_order = routing_order
        self.status = status


def test_certified_delivery_is_non_action():
    assert "certified_delivery" in NON_ACTION_ROLES
    assert "certified_delivery" not in ACTION_ROLES
    assert is_non_action("certified_delivery") and is_non_action("cc")


def test_certified_delivery_does_not_block_routing():
    rs = [R("signer", 1, "completed"), R("certified_delivery", 1, "pending"), R("signer", 2, "pending")]
    assert next_action_order(rs) == 2
    rs2 = [R("signer", 1, "sent"), R("certified_delivery", 2, "sent")]
    assert next_action_order(rs2) == 1
    assert compute_routing_mode([R("signer", 1, "sent"), R("certified_delivery", 1, "sent")]) == "parallel"


def test_template_snapshot_maps_slots_and_omits_access_code_hash():
    env = Envelope(
        id="e1",
        title="T",
        email_subject="Subj",
        email_message="Msg",
        routing_mode="parallel",
        expire_days=30,
        reminder_enabled=True,
        first_reminder_days=3,
        reminder_interval_days=3,
        max_reminders=3,
    )
    doc = EnvelopeDocument(
        id="d1",
        envelope_id="e1",
        blob_sha256="a" * 64,
        display_name="a.pdf",
        order_index=0,
        page_count=2,
        page_sizes=[[595, 842]],
        size_bytes=100,
    )
    rec = EnvelopeRecipient(
        id="r1",
        envelope_id="e1",
        role="signer",
        name="A",
        email="a@example.com",
        routing_order=1,
        auth_method="access_code",
        access_code_hash="secret-hash",
    )
    field = EnvelopeField(
        id="f1",
        envelope_id="e1",
        document_id="d1",
        recipient_id="r1",
        type="signature",
        page_number=1,
        x=0.1,
        y=0.1,
        width=0.2,
        height=0.05,
        required=True,
        readonly=False,
        label="签名",
        placeholder="",
        default_value=None,
        validation={},
        options=[],
        group_key=None,
        tab_order=0,
    )
    snap = build_template_snapshot(env, [doc], [rec], [field])
    assert snap["documents"][0]["slot"] == 0
    assert snap["recipients"][0]["slot"] == 1
    assert "access_code_hash" not in snap["recipients"][0]
    assert snap["fields"][0]["document_slot"] == 0
    assert snap["fields"][0]["recipient_slot"] == 1
    assert template_summary(snap) == {"document_count": 1, "recipient_count": 1, "field_count": 1}
