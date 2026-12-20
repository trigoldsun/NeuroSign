from types import SimpleNamespace

from app.routing import compute_routing_mode, next_action_order, routing_groups


def R(role, order, status):
    return SimpleNamespace(role=role, routing_order=order, status=status)


def test_sequential_routing_order():
    rs = [R("signer", 1, "sent"), R("signer", 2, "pending"), R("cc", 3, "pending")]
    assert next_action_order(rs) == 1
    assert compute_routing_mode(rs) == "sequential"


def test_parallel_same_order():
    rs = [R("signer", 1, "sent"), R("signer", 1, "viewed"), R("cc", 2, "pending")]
    assert next_action_order(rs) == 1
    assert compute_routing_mode(rs) == "parallel"


def test_mixed_routing_and_cc_does_not_block():
    rs = [
        R("signer", 1, "completed"),
        R("signer", 2, "sent"),
        R("approver", 2, "viewed"),
        R("cc", 2, "sent"),
        R("signer", 3, "pending"),
    ]
    assert compute_routing_mode(rs) == "mixed"
    assert next_action_order(rs) == 2


def test_cc_only_order_is_ignored_for_action_order():
    rs = [R("signer", 1, "completed"), R("cc", 2, "pending"), R("signer", 3, "sent")]
    assert next_action_order(rs) == 3
    groups = routing_groups(rs)
    assert [g["order"] for g in groups] == [1, 2, 3]
    assert groups[1]["requires_action"] is False
    assert groups[2]["current"] is True


def test_all_done_returns_none():
    rs = [R("signer", 1, "completed"), R("cc", 1, "completed"), R("signer", 2, "cancelled")]
    assert next_action_order(rs) is None
