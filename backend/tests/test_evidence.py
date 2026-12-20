from types import SimpleNamespace

from app.evidence import GENESIS_HASH, compute_event_hash, verify_chain


def make_chain(payloads):
    prev = GENESIS_HASH
    events = []
    for i, (etype, payload) in enumerate(payloads, start=1):
        ts = f"2026-12-19T08:00:0{i}.000Z"
        digest, _ = compute_event_hash(prev, i, etype, ts, payload)
        events.append(SimpleNamespace(seq=i, type=etype, occurred_at=ts, payload=payload, prev_hash=prev, hash=digest))
        prev = digest
    return events, prev


def test_hash_chain_valid_and_deterministic():
    payloads = [("envelope.sent", {"snapshot": "abc", "n": 2}), ("recipient.completed", {"field_count": 3}), ("envelope.completed", {}), ("evidence.finalized", {"event_count_before": 3, "finalized_at": "x"})]
    events, head = make_chain(payloads)
    # Deterministic: same inputs produce the same hashes
    events2, head2 = make_chain(payloads)
    assert [e.hash for e in events] == [e.hash for e in events2]
    assert head == head2
    result = verify_chain(events, head)
    assert result["valid"] is True
    assert result["event_count"] == 4
    assert result["head"] == head


def test_tampered_payload_detected():
    events, head = make_chain([("envelope.sent", {"n": 1}), ("envelope.completed", {}), ("evidence.finalized", {})])
    events[0].payload = {"n": 999}
    result = verify_chain(events, head)
    assert result["valid"] is False
    assert result["first_invalid_seq"] == 1
    assert result["reason"] == "hash_mismatch"


def test_sequence_gap_and_unfinalized_detected():
    events, head = make_chain([("envelope.sent", {}), ("evidence.finalized", {})])
    assert verify_chain(events[:1], events[0].hash, require_finalized=False)["valid"] is True
    bad = verify_chain(events[:1], events[0].hash)
    assert bad["valid"] is False and bad["reason"] == "not_finalized"
    events[1].seq = 3
    gap = verify_chain(events, head)
    assert gap["valid"] is False and gap["reason"] == "seq_gap"


def test_head_mismatch_detected():
    events, head = make_chain([("envelope.sent", {}), ("evidence.finalized", {})])
    result = verify_chain(events, "f" * 64)
    assert result["valid"] is False
    assert result["reason"] == "head_mismatch"
