from __future__ import annotations

from collections.abc import Iterable
from typing import Any, Protocol

ACTION_ROLES = {"signer", "approver", "reviewer"}
NON_ACTION_ROLES = {"cc", "certified_delivery"}
ROLE_LABELS = {"signer": "签署人", "reviewer": "审阅人", "approver": "审批人", "cc": "抄送人", "certified_delivery": "需查看方"}
UNFINISHED_ACTION = {"pending", "sent", "viewed"}


class RecipientLike(Protocol):
    role: str
    status: str
    routing_order: int


def action_recipients(recipients: Iterable[RecipientLike]) -> list[RecipientLike]:
    return [r for r in recipients if r.role in ACTION_ROLES]


def next_action_order(recipients: Iterable[RecipientLike]) -> int | None:
    orders = [
        r.routing_order
        for r in recipients
        if r.role in ACTION_ROLES and r.status in UNFINISHED_ACTION
    ]
    return min(orders) if orders else None


def compute_routing_mode(recipients: Iterable[RecipientLike]) -> str:
    orders = sorted({r.routing_order for r in recipients if r.role in ACTION_ROLES})
    if len(orders) <= 1:
        return "parallel"
    grouped = {o: sum(1 for r in recipients if r.role in ACTION_ROLES and r.routing_order == o) for o in orders}
    if all(v == 1 for v in grouped.values()):
        return "sequential"
    if all(v > 1 for v in grouped.values()):
        return "parallel"
    return "mixed"


def routing_groups(recipients: Iterable[RecipientLike]) -> list[dict[str, Any]]:
    """Build a display view of routing groups without mutating state."""
    rs = list(recipients)
    orders = sorted({r.routing_order for r in rs})
    out: list[dict[str, Any]] = []
    active = next_action_order(rs)
    for order in orders:
        members = [r for r in rs if r.routing_order == order]
        requires_action = any(r.role in ACTION_ROLES for r in members)
        out.append(
            {
                "order": order,
                "requires_action": requires_action,
                "current": requires_action and order == active,
                "members": members,
            }
        )
    return out


def resolve_expire_days(expire_days: int, params: dict[str, Any]) -> int:
    low = 1
    high = int(params.get("maxExpireDays", 999))
    return max(low, min(int(expire_days), high))


def is_non_action(role: str) -> bool:
    return role in NON_ACTION_ROLES
