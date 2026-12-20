from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..models import DisclosureVersion
from ..security import sha256_hex

DEFAULT_DISCLOSURE = """电子记录与签名披露声明

一、同意使用电子记录
你同意以电子方式接收、查看并签署与本信封相关的合同、确认书及其他记录。电子记录可能通过本页面、电子邮件或下载的 PDF 文件提供。

二、获取纸质副本
你可以联系发件人，要求提供纸质副本；发件人可能就复制与邮寄收取合理费用。你可以在签署完成前随时联系发件人，说明希望改用非电子方式办理。

三、撤回同意
在完成签署之前，你可以通过关闭页面并联系发件人撤回对电子记录的同意。撤回同意不会影响撤回前已经完成的电子签署的效力。

四、硬件与软件要求
你需要一台能够访问互联网、支持现代浏览器并具备 PDF 阅读能力的设备，以及一个可用的电子邮箱地址以接收通知和验证码。

五、记录留存
本系统将记录访问验证、同意披露、查看文档、采用签名、填写字段、提交或拒绝等关键事件，并生成可校验的证据链与签署完成证书。相关记录按工作区配置的期限保存。

六、签署效力说明
电子签名在符合适用法律要求时具有法律效力。本系统提供技术流程与证据留存，不构成法律意见，也不等同于持牌认证机构签发的可靠电子签名或合格电子签名。对于依法需要公证、见证或特殊形式要求的文件，请先咨询专业人士。
"""


async def ensure_default_disclosure(db: AsyncSession, workspace_id: str) -> DisclosureVersion:
    existing = (
        await db.execute(
            select(DisclosureVersion)
            .where(DisclosureVersion.workspace_id == workspace_id, DisclosureVersion.active.is_(True))
            .order_by(DisclosureVersion.version.desc())
        )
    ).scalars().first()
    if existing:
        return existing
    row = DisclosureVersion(
        workspace_id=workspace_id,
        version=1,
        body=DEFAULT_DISCLOSURE,
        body_sha256=sha256_hex(DEFAULT_DISCLOSURE),
        active=True,
    )
    db.add(row)
    await db.flush()
    return row


def is_valid_timezone(tz: str | None) -> bool:
    if not tz:
        return False
    try:
        ZoneInfo(tz)
        return True
    except Exception:
        return False


def fmt_iso(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def local_date_str(tz_name: str | None) -> str:
    tz = ZoneInfo(tz_name) if is_valid_timezone(tz_name) else timezone.utc
    return datetime.now(tz).strftime("%Y-%m-%d")
