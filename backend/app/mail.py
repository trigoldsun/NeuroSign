from __future__ import annotations

import logging
import re
import smtplib
import uuid
from email.message import EmailMessage
from email.utils import formatdate, parseaddr
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from .config_service import AppConfig
from .models import Notification, new_id
from .settings import settings

logger = logging.getLogger("qiyin.mail")

FALLBACK_TEMPLATES = {
    "invitation": ("{senderName} 请你签署《{title}》", "你好，{recipientName}：\n\n请打开链接查看并签署《{title}》：\n{link}\n\n有效期至：{expiresAt}"),
    "reminder": ("提醒：《{title}》等待你的处理", "你好，{recipientName}：\n\n《{title}》仍在等待你完成：\n{link}\n有效期至：{expiresAt}"),
    "copy": ("《{title}》当前副本", "你好，{recipientName}：\n\n这是《{title}》当前进度的副本：\n{link}\n有效期至：{expiresAt}"),
    "completed": ("《{title}》已完成签署", "你好，{recipientName}：\n\n《{title}》已完成，查看与下载：\n{link}"),
    "declined": ("《{title}》已被拒绝", "你好，{recipientName}：\n\n《{title}》因 {declinerName} 拒绝而终止。\n原因：{reason}"),
    "declined_participant": ("《{title}》签署已终止", "你好，{recipientName}：\n\n《{title}》因其他参与方拒绝而终止。\n原因：{reason}"),
    "voided": ("《{title}》已作废", "你好，{recipientName}：\n\n《{title}》已作废。\n原因：{reason}"),
    "expired": ("《{title}》已过期", "你好，{recipientName}：\n\n《{title}》已过期并终止。\n时间：{time}"),
    "corrected": ("《{title}》签署信息已更新", "你好，{recipientName}：\n\n签署安排已更新，请使用新链接：\n{link}"),
    "otp": ("《{title}》邮箱验证码", "你好，{recipientName}：\n\n验证码：{code}\n有效期 {minutes} 分钟。"),
    "password_reset": (
        "【{brandName}】重置你的登录密码",
        "你好，{recipientName}：\n\n我们收到了重置登录密码的请求。请在 {minutes} 分钟内打开以下链接设置新密码：\n{link}\n\n该链接仅可使用一次。如果这不是你本人的操作，请忽略此邮件，你的密码不会被修改。",
    ),
    "member_invite": ("{workspaceName} 邀请你加入协作", "你好，{recipientName}：\n\n{inviterName} 邀请你以 {role} 身份加入工作区「{workspaceName}」。\n\n接受邀请：{link}\n有效期至：{expiresAt}\n\n如果这不是你预期的邀请，请忽略此邮件。"),
    "access_request": (
        "【{brandName}】{requesterName} 申请查看《{title}》待你审批",
        "你好，{approverName}：\n\n{requesterName}（{requesterEmail}）申请查看你作为发起人负责的信封《{title}》的文件。\n申请理由：{reason}\n\n同意查看：{approveLink}\n拒绝申请：{rejectLink}\n\n两个链接均需登录对应账号后操作，有效期至：{expiresAt}。如非本人预期，请忽略此邮件并拒绝申请。",
    ),
    "access_approved": (
        "【{brandName}】《{title}》查看申请已通过",
        "你好，{requesterName}：\n\n你申请查看《{title}》已获 {approverName} 同意，可在 {grantHours} 小时内查看与下载：\n{link}\n\n超过时限后需重新提交申请。",
    ),
    "access_rejected": (
        "【{brandName}】《{title}》查看申请未通过",
        "你好，{requesterName}：\n\n你申请查看《{title}》未获 {approverName} 同意，暂时无法查看该信封文件。\n{note}",
    ),
}


def render_template(text: str, variables: dict[str, Any]) -> str:
    out = text or ""
    for key, value in variables.items():
        out = out.replace("{" + key + "}", "" if value is None else str(value))
    return out


def template_copy(cfg: AppConfig, template: str) -> tuple[str, str]:
    fb_subject, fb_body = FALLBACK_TEMPLATES.get(template, (FALLBACK_TEMPLATES["invitation"]))
    return (
        cfg.copy.get(f"email.{template}.subject", fb_subject),
        cfg.copy.get(f"email.{template}.body", fb_body),
    )


async def queue_email(
    db: AsyncSession,
    cfg: AppConfig,
    *,
    workspace_id: str,
    envelope_id: str | None,
    recipient_id: str | None,
    to_email: str,
    to_name: str,
    template: str,
    link: str,
    variables: dict[str, Any],
) -> Notification:
    subj_tpl, body_tpl = template_copy(cfg, template)
    merged = {"recipientName": to_name, "link": link, **variables}
    subject = render_template(subj_tpl, merged).replace("\r", " ").replace("\n", " ")[:240]
    body = render_template(body_tpl, merged)
    note = Notification(
        id=new_id(),
        workspace_id=workspace_id,
        envelope_id=envelope_id,
        recipient_id=recipient_id,
        to_email=to_email,
        to_name=to_name,
        template=template,
        subject=subject,
        body_text=body,
        link=link,
        status="queued",
    )
    db.add(note)
    await db.flush()
    return note


def send_email_sync(
    to_email: str,
    subject: str,
    body: str,
    smtp: Any | None = None,
    message_id: str | None = None,
) -> str:
    """Send via SMTP. ``smtp`` is an EffectiveSmtp-like object; None falls back to env settings."""
    import ssl

    if smtp is None:
        host = settings.smtp_host
        port = int(settings.smtp_port)
        security = settings.smtp_security
        username = settings.smtp_user
        password = settings.smtp_password
        from_header = settings.smtp_from
        timeout = float(settings.smtp_timeout)
    else:
        host = smtp.host
        port = int(smtp.port)
        security = smtp.security
        username = smtp.username
        password = smtp.password
        from_header = smtp.from_header
        timeout = float(smtp.timeout_seconds)

    msg = EmailMessage()
    msg["From"] = from_header
    msg["To"] = to_email
    msg["Subject"] = subject
    msg["Date"] = formatdate(localtime=False)
    # Each notification gets a unique Message-ID / entity ref so mail clients never merge
    # two separate notices (e.g. two access requests on the same envelope) into one thread.
    ref = re.sub(r"[^A-Za-z0-9._-]", "", str(message_id or uuid.uuid4().hex))[:64] or uuid.uuid4().hex
    sender_addr = parseaddr(from_header or "")[1]
    domain = sender_addr.split("@", 1)[1] if "@" in sender_addr else "qiyin.local"
    domain = re.sub(r"[^A-Za-z0-9.-]", "", domain) or "qiyin.local"
    msg["Message-ID"] = f"<{ref}@{domain}>"
    msg["X-Entity-Ref-ID"] = ref
    msg.set_content(body)

    if security == "ssl":
        smtp_client: smtplib.SMTP = smtplib.SMTP_SSL(
            host, port, timeout=timeout, context=ssl.create_default_context()
        )
    else:
        smtp_client = smtplib.SMTP(host, port, timeout=timeout)

    with smtp_client:
        smtp_client.ehlo()
        if security == "starttls":
            smtp_client.starttls(context=ssl.create_default_context())
            smtp_client.ehlo()
        if username:
            smtp_client.login(username, password)
        refused = smtp_client.send_message(msg)
        if refused:
            raise RuntimeError(f"SMTP refused recipients: {', '.join(refused.keys())[:200]}")
        # smtplib does not expose a universal provider message id; keep a deterministic trace.
        return f"smtp:{host}:{port}"
