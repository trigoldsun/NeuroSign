from __future__ import annotations

"""Config-driven role/permission matrix (R4-A1).

Owner always has every permission. Other workspace roles (admin / sender /
auditor) are granted permission keys from ``config.permissions``. The default
matrix keeps the pre-R4 behaviour intact.
"""

from typing import Any

from .errors import AppError

PERMISSION_CATALOG: list[dict[str, str]] = [
    {"key": "envelopes.send", "label": "创建/发送/管理信封", "group": "信封与模板", "description": "创建、发送、更正、作废信封，评论与重发邀请，管理自己可见的信封。"},
    {"key": "templates.manage", "label": "管理模板", "group": "信封与模板", "description": "创建、编辑、删除模板并用模板创建信封。"},
    {"key": "members.manage", "label": "成员管理", "group": "组织与安全", "description": "邀请成员、调整角色、停用/恢复/移除成员、所有权转让。"},
    {"key": "config.manage", "label": "配置中心与工作区", "group": "组织与安全", "description": "修改功能开关/参数/文案/权限矩阵，重命名工作区，管理 IP 规则与披露声明。"},
    {"key": "integrations.manage", "label": "消息服务配置", "group": "组织与安全", "description": "维护并测试 SMTP 与短信服务参数（密钥脱敏）。"},
    {"key": "developer.manage", "label": "开发者与集成", "group": "组织与安全", "description": "创建/撤销 API Key 与 Webhook，查看投递记录。"},
    {"key": "audit.view", "label": "查看审计日志", "group": "审计与报表", "description": "查看审计日志列表与完整性校验结果。"},
    {"key": "audit.export", "label": "导出审计日志", "group": "审计与报表", "description": "导出 CSV/JSON 审计日志（需再认证）。"},
    {"key": "reports.view", "label": "查看报表分析", "group": "审计与报表", "description": "查看运营分析报表（受信封可见范围约束）。"},
    {"key": "reports.export", "label": "导出合规台账", "group": "审计与报表", "description": "导出签署明细台账 CSV/JSON。"},
    {"key": "storage.view", "label": "查看存储用量", "group": "审计与报表", "description": "查看存储用量、去重与孤儿对象候选。"},
    {"key": "storage.cleanup", "label": "清理孤儿对象", "group": "审计与报表", "description": "执行存储清理（需输入工作区名称确认）。"},
    {"key": "retention.manage", "label": "留存与法律保全", "group": "审计与报表", "description": "查看留存预览、执行留存清理、设置/解除法律保全。"},
]

PERMISSION_KEYS: list[str] = [p["key"] for p in PERMISSION_CATALOG]
CONFIGURABLE_ROLES: list[str] = ["admin", "sender", "auditor"]
ROLE_LABELS: dict[str, str] = {"owner": "所有者", "admin": "管理员", "sender": "发件人", "auditor": "审计员"}

DEFAULT_PERMISSIONS: dict[str, list[str]] = {
    "admin": [
        "envelopes.send",
        "templates.manage",
        "members.manage",
        "config.manage",
        "integrations.manage",
        "developer.manage",
        "audit.view",
        "audit.export",
        "reports.view",
        "reports.export",
        "storage.view",
        "storage.cleanup",
        "retention.manage",
    ],
    "sender": ["envelopes.send", "templates.manage", "reports.view", "reports.export"],
    "auditor": ["audit.view", "audit.export", "reports.view", "reports.export", "storage.view"],
}

# Legacy boolean flags returned by /auth/me, derived from the matrix so that
# existing frontend code keeps working while permissions become configurable.
FLAG_TO_PERMISSION: dict[str, str] = {
    "send": "envelopes.send",
    "manage_templates": "templates.manage",
    "manage_members": "members.manage",
    "manage_config": "config.manage",
    "manage_workspace": "config.manage",
    "manage_ip": "config.manage",
    "manage_integrations": "integrations.manage",
    "manage_developer": "developer.manage",
    "view_audit": "audit.view",
    "export_audit": "audit.export",
    "view_reports": "reports.view",
    "export_reports": "reports.export",
    "view_storage": "storage.view",
    "cleanup_storage": "storage.cleanup",
    "manage_retention": "retention.manage",
}


def normalized_permissions(cfg: Any) -> dict[str, list[str]]:
    raw = getattr(cfg, "permissions", None)
    out: dict[str, list[str]] = {}
    for role in CONFIGURABLE_ROLES:
        if raw is not None and hasattr(raw, "model_dump"):
            value = getattr(raw, role, None)
        elif isinstance(raw, dict):
            value = raw.get(role)
        else:
            value = None
        out[role] = list(value) if value is not None else list(DEFAULT_PERMISSIONS[role])
    return out


def has_permission(role: str, permission: str, cfg: Any) -> bool:
    if permission not in PERMISSION_KEYS:
        return False
    if role == "owner":
        return True
    matrix = normalized_permissions(cfg)
    return permission in matrix.get(role, [])


def require_permission(ctx: Any, permission: str, cfg: Any) -> None:
    if not has_permission(ctx.role, permission, cfg):
        raise AppError(
            403,
            "permission_denied",
            f"当前角色无权执行此操作（缺少权限：{permission}）",
            errors=[{"path": "permission", "message": permission}],
        )


def permission_flags(role: str, cfg: Any) -> dict[str, bool]:
    return {flag: has_permission(role, perm, cfg) for flag, perm in FLAG_TO_PERMISSION.items()}
