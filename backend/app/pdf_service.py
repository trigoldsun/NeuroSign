from __future__ import annotations

import hashlib
import io
import json
import os
import logging
from datetime import datetime
from typing import Any
from xml.sax.saxutils import escape

from PIL import Image
from pypdf import PdfReader, PdfWriter
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

import pikepdf

from .field_formats import (
    DEFAULT_SIGNATURE_STYLE,
    format_signature_time,
    normalize_signature_style,
    signature_reason,
    signature_reference_id,
    shorten_text,
)

logger = logging.getLogger("qiyin.pdf")

pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
CJK_FONT = "STSong-Light"
for _font_path in (
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
):
    try:
        pdfmetrics.registerFont(TTFont("QiyinCJK", _font_path, subfontIndex=0))
        CJK_FONT = "QiyinCJK"
        break
    except Exception:
        continue
pdfmetrics.registerFontFamily(CJK_FONT, normal=CJK_FONT, bold=CJK_FONT, italic=CJK_FONT, boldItalic=CJK_FONT)

LABELS = {
    "status": {
        "completed": "已完成",
        "declined": "已拒绝",
        "voided": "已作废",
        "expired": "已过期",
        "sent": "已发送",
        "delivered": "已送达",
        "draft": "草稿",
        "correcting": "更正暂停",
    },
    "role": {"signer": "签署人", "approver": "审批人", "reviewer": "审阅人", "cc": "抄送人", "certified_delivery": "需查看方"},
    "auth": {"none": "无需验证", "access_code": "访问码", "email_otp": "邮箱验证码"},
    "event": {
        "envelope.sent": "信封已发送",
        "envelope.resent": "已重发邀请",
        "envelope.reminder_sent": "自动提醒已发送",
        "envelope.delivered": "全部必办已查看",
        "envelope.correction_started": "开始更正",
        "envelope.corrected": "更正已保存",
        "envelope.correction_cancelled": "更正已取消",
        "envelope.voided": "信封已作废",
        "envelope.expired": "信封已过期",
        "envelope.completed": "全部参与方完成",
        "evidence.finalized": "证据链封存",
        "recipient.invited": "已发送邀请",
        "recipient.copy_sent": "已发送当前副本",
        "recipient.auth_passed": "访问验证通过",
        "recipient.auth_failed": "访问验证失败",
        "recipient.auth_locked": "访问验证锁定",
        "recipient.viewed": "已查看文档",
        "recipient.delivery_viewed": "需查看方已查阅",
        "recipient.attachment_uploaded": "上传附件",
        "recipient.consent_accepted": "同意电子签名披露",
        "recipient.signature_adopted": "采用签名",
        "recipient.finish_later": "暂存并稍后继续",
        "recipient.completed": "完成签署动作",
        "recipient.declined": "拒绝签署",
    },
}


class PdfError(ValueError):
    pass


def normalize_pdf(data: bytes) -> tuple[bytes, int, list[list[float]]]:
    """Validate, strip active content, normalize and inspect a PDF."""
    if not data.startswith(b"%PDF-"):
        raise PdfError("not_a_pdf")
    try:
        pdf = pikepdf.open(io.BytesIO(data))
    except pikepdf.PasswordError as exc:
        raise PdfError("pdf_password_protected") from exc
    except Exception as exc:
        raise PdfError("invalid_pdf") from exc
    try:
        if pdf.is_encrypted:
            raise PdfError("pdf_password_protected")
        try:
            pdf.Root.pop("/OpenAction", None)
            pdf.Root.pop("/AA", None)
            names = pdf.Root.get("/Names")
            if names is not None and "/JavaScript" in names:
                del names["/JavaScript"]
        except Exception:
            pass
        for page in pdf.pages:
            try:
                page.obj.pop("/AA", None)
            except Exception:
                pass
        out = io.BytesIO()
        pdf.save(out)
        normalized = out.getvalue()
        page_sizes: list[list[float]] = []
        count = 0
        for page in pdf.pages:
            count += 1
            box = page.obj.get("/CropBox") or page.obj.get("/MediaBox")
            if box is None:
                w, h = 595.0, 842.0
            else:
                w = float(box[2]) - float(box[0])
                h = float(box[3]) - float(box[1])
            rotate = int(page.obj.get("/Rotate", 0) or 0) % 360
            if rotate in (90, 270):
                w, h = h, w
            page_sizes.append([round(w, 2), round(h, 2)])
        if count < 1 or count > 500:
            raise PdfError("pdf_page_count")
        return normalized, count, page_sizes
    finally:
        try:
            pdf.close()
        except Exception:
            pass


def _fit_font_size(text: str, width: float, height: float, start: float = 11.0) -> float:
    size = min(start, max(5.0, height * 0.62))
    while size > 4.2 and pdfmetrics.stringWidth(text, CJK_FONT, size) > max(1.0, width):
        size -= 0.4
    return max(4.2, size)


def _draw_text(canv: rl_canvas.Canvas, text: str, x: float, y: float, w: float, h: float) -> None:
    if text is None:
        return
    text = str(text)
    if not text:
        return
    size = _fit_font_size(text, w, h)
    canv.setFont(CJK_FONT, size)
    canv.setFillColor(colors.HexColor("#171512"))
    canv.drawString(x + 1.5, y + (h - size) / 2 + size * 0.12, text)


def _fit_text(canv: rl_canvas.Canvas, text: str, x: float, y: float, max_width: float, font_name: str, start_size: float, min_size: float = 5.0) -> None:
    text = str(text or "")
    size = max(start_size, min_size)
    while size > min_size and pdfmetrics.stringWidth(text, font_name, size) > max_width:
        size -= 0.5
    canv.setFont(font_name, size)
    canv.drawString(x, y, text)


def draw_signature_stamp(
    canv: rl_canvas.Canvas,
    x: float,
    bottom: float,
    w: float,
    h: float,
    *,
    style: str,
    image_bytes: bytes | None,
    name: str,
    email: str,
    reason: str,
    time_text: str,
    ref_id: str,
) -> None:
    """Draw the DocuSign-inspired electronic signature block as vector text + image in the field box."""
    style = normalize_signature_style(style)
    detailed = style == "detailed"
    DW, DH = (640.0, 420.0) if detailed else (640.0, 280.0)
    scale = min(w / DW, h / DH)
    if scale <= 0:
        return
    ox = x + (w - DW * scale) / 2.0
    oy = bottom + (h - DH * scale) / 2.0

    def X(px: float) -> float:
        return ox + px * scale

    def Y(py: float) -> float:
        return oy + (DH - py) * scale

    blue = colors.HexColor("#1F55A3")
    ink = colors.HexColor("#111111")
    muted = colors.HexColor("#333333")
    canv.saveState()
    clip = canv.beginPath()
    clip.rect(x, bottom, w, h)
    canv.clipPath(clip, stroke=0, fill=0)
    canv.setLineCap(1)
    canv.setLineJoin(1)
    canv.setStrokeColor(blue)
    canv.setFillColor(blue)
    r = (16.0 if detailed else 24.0) * scale
    if not detailed:
        canv.setLineWidth(7 * scale)
        p = canv.beginPath()
        p.moveTo(X(182), Y(28))
        p.lineTo(X(24) + r, Y(28))
        p.curveTo(X(24) + r * 0.45, Y(28), X(24), Y(28) + r * 0.45, X(24), Y(28) + r)
        p.lineTo(X(24), Y(256) - r)
        p.curveTo(X(24), Y(256) - r * 0.45, X(24) + r * 0.45, Y(256), X(24) + r, Y(256))
        p.lineTo(X(188), Y(256))
        canv.drawPath(p, stroke=1, fill=0)
        canv.setFillColor(ink)
        _fit_text(canv, "ElectronicSigned by:", X(198), Y(42), X(610) - X(198), "Helvetica-Bold", 28 * scale)
        if image_bytes:
            try:
                canv.drawImage(
                    ImageReader(io.BytesIO(image_bytes)),
                    X(150),
                    Y(174),
                    width=X(482) - X(150),
                    height=Y(62) - Y(174),
                    mask="auto",
                    preserveAspectRatio=True,
                    anchor="c",
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("signature image draw failed style=standard: %s", exc)
        canv.setFillColor(muted)
        _fit_text(canv, f"邮箱：{shorten_text(email, 46)}", X(162), Y(214), X(615) - X(162), CJK_FONT, 19 * scale)
        canv.setFillColor(ink)
        _fit_text(canv, ref_id, X(204), Y(270), X(628) - X(204), "Helvetica-Bold", 19 * scale)
    else:
        canv.setLineWidth(5.5 * scale)
        p = canv.beginPath()
        p.moveTo(X(162), Y(28))
        p.lineTo(X(30) + r, Y(28))
        p.curveTo(X(30) + r * 0.45, Y(28), X(30), Y(28) + r * 0.45, X(30), Y(28) + r)
        p.lineTo(X(30), Y(368) - r)
        p.curveTo(X(30), Y(368) - r * 0.45, X(30) + r * 0.45, Y(368), X(30) + r, Y(368))
        p.lineTo(X(198), Y(368))
        canv.drawPath(p, stroke=1, fill=0)
        # Shield icon on the left border
        sx, top_y, bot_y, half = 30.0, 168.0, 232.0, 16.0
        shield = canv.beginPath()
        shield.moveTo(X(sx - half), Y(top_y))
        shield.lineTo(X(sx + half), Y(top_y))
        shield.lineTo(X(sx + half), Y(top_y + 26))
        shield.curveTo(X(sx + half), Y(top_y + 46), X(sx + 6), Y(bot_y - 10), X(sx), Y(bot_y))
        shield.curveTo(X(sx - 6), Y(bot_y - 10), X(sx - half), Y(top_y + 46), X(sx - half), Y(top_y + 26))
        shield.close()
        canv.setFillColor(blue)
        canv.drawPath(shield, stroke=0, fill=1)
        left_half = canv.beginPath()
        left_half.moveTo(X(sx - half), Y(top_y))
        left_half.lineTo(X(sx), Y(top_y))
        left_half.lineTo(X(sx), Y(bot_y))
        left_half.curveTo(X(sx - 6), Y(bot_y - 10), X(sx - half), Y(top_y + 46), X(sx - half), Y(top_y + 26))
        left_half.close()
        canv.setFillColor(colors.white)
        canv.drawPath(left_half, stroke=0, fill=1)
        canv.setFillColor(ink)
        _fit_text(canv, "ElectronicSigned by:", X(170), Y(44), X(612) - X(170), "Helvetica-Bold", 26 * scale)
        if image_bytes:
            try:
                canv.drawImage(
                    ImageReader(io.BytesIO(image_bytes)),
                    X(155),
                    Y(168),
                    width=X(452) - X(155),
                    height=Y(58) - Y(168),
                    mask="auto",
                    preserveAspectRatio=True,
                    anchor="c",
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("signature image draw failed style=detailed: %s", exc)
        canv.setFillColor(ink)
        rows = [
            f"签名者名称：{shorten_text(name, 28)}",
            f"邮箱：{shorten_text(email, 44)}",
            f"签名原因：{shorten_text(reason, 30)}",
            f"签名时间：{time_text}",
        ]
        base_y = 210.0
        for row in rows:
            _fit_text(canv, row, X(160), Y(base_y), X(618) - X(160), CJK_FONT, 21 * scale)
            base_y += 41.0
        _fit_text(canv, ref_id, X(206), Y(392), X(630) - X(206), "Helvetica-Bold", 19 * scale)
    canv.restoreState()


def _make_overlay(
    page_w: float,
    page_h: float,
    page_fields: list[dict],
    values: dict[str, Any],
    assets: dict[tuple[str, str], dict],
    header_text: str | None = None,
    envelope_id: str = "",
) -> bytes:
    buf = io.BytesIO()
    canv = rl_canvas.Canvas(buf, pagesize=(page_w, page_h))
    if header_text:
        canv.setFont("Helvetica", 6.5)
        tw = pdfmetrics.stringWidth(header_text, "Helvetica", 6.5)
        canv.saveState()
        canv.setFillColor(colors.white)
        canv.setFillAlpha(0.72)
        canv.rect(page_w - tw - 14, page_h - 14, tw + 10, 10, stroke=0, fill=1)
        canv.restoreState()
        canv.setFillColor(colors.HexColor("#6B6459"))
        canv.setFont("Helvetica", 6.5)
        canv.drawString(page_w - tw - 9, page_h - 11.2, header_text)

    for field in page_fields:
        x = max(0.0, min(1.0, float(field["x"]))) * page_w
        w = max(0.0, min(1.0, float(field["width"]))) * page_w
        top = (1.0 - float(field["y"])) * page_h
        h = float(field["height"]) * page_h
        bottom = max(0.0, top - h)
        w = min(w, page_w - x)
        h = min(h, page_h - bottom)
        if w <= 0.5 or h <= 0.5:
            continue
        ftype = field["type"]
        if ftype == "attachment":
            continue
        if ftype in ("signature", "initial"):
            asset = assets.get((field["recipient_id"], ftype))
            if asset and asset.get("bytes"):
                try:
                    if ftype == "signature":
                        recipient_id = str(field["recipient_id"])
                        draw_signature_stamp(
                            canv,
                            x,
                            bottom,
                            w,
                            h,
                            style=field.get("signature_style") or DEFAULT_SIGNATURE_STYLE,
                            image_bytes=asset["bytes"],
                            name=asset.get("name", ""),
                            email=asset.get("email", ""),
                            reason=asset.get("reason") or signature_reason("signer"),
                            time_text=asset.get("time") or format_signature_time(None),
                            ref_id=asset.get("ref_id") or signature_reference_id(envelope_id, recipient_id),
                        )
                    else:
                        canv.drawImage(
                            ImageReader(io.BytesIO(asset["bytes"])),
                            x,
                            bottom,
                            width=w,
                            height=h,
                            mask="auto",
                            preserveAspectRatio=True,
                            anchor="c",
                        )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("overlay asset draw failed type=%s err=%s", ftype, exc)
            continue
        val = values.get(field["id"])
        if ftype == "checkbox":
            if bool(val):
                canv.setStrokeColor(colors.HexColor("#171512"))
                canv.setLineWidth(max(1.0, min(w, h) * 0.12))
                canv.setLineCap(1)
                canv.line(x + w * 0.16, bottom + h * 0.48, x + w * 0.4, bottom + h * 0.2)
                canv.line(x + w * 0.4, bottom + h * 0.2, x + w * 0.86, bottom + h * 0.82)
            continue
        if val is None or val == "":
            continue
        _draw_text(canv, str(val), x, bottom, w, h)

    canv.showPage()
    canv.save()
    return buf.getvalue()


def build_combined_pdf(
    docs: list[dict],
    fields: list[dict],
    values: dict[str, Any],
    assets: dict[tuple[str, str], dict],
    envelope_id: str,
) -> bytes:
    total_pages = sum(int(d["page_count"]) for d in docs)
    writer = pikepdf.Pdf.new()
    page_counter = 0
    for doc in docs:
        src = pikepdf.open(io.BytesIO(doc["bytes"]))
        for idx, page in enumerate(src.pages):
            page_number = idx + 1
            try:
                if int(page.rotation or 0) % 360 != 0:
                    page.flatten_rotation()
            except Exception:
                pass
            box = [float(x) for x in page.cropbox]
            x0, y0, x1, y1 = box
            page_w = x1 - x0
            page_h = y1 - y0
            if page_w <= 1 or page_h <= 1:
                mb = [float(x) for x in page.mediabox]
                x0, y0, x1, y1 = mb
                page_w, page_h = x1 - x0, y1 - y0
            page_counter += 1
            page_fields = [
                f for f in fields if f["document_id"] == doc["id"] and int(f["page_number"]) == page_number
            ]
            header = f"Envelope ID: {envelope_id}  ·  Page {page_counter} of {total_pages}"
            overlay_bytes = _make_overlay(page_w, page_h, page_fields, values, assets, header, envelope_id)
            overlay_pdf = pikepdf.open(io.BytesIO(overlay_bytes))
            page.add_overlay(overlay_pdf.pages[0], rect=pikepdf.Rectangle(x0, y0, x1, y1))
            writer.pages.append(page)
    out = io.BytesIO()
    writer.save(out)
    return out.getvalue()


def _fmt_dt(dt: Any) -> str:
    if not dt:
        return "—"
    if isinstance(dt, str):
        try:
            dt = datetime.fromisoformat(dt.replace("Z", "+00:00"))
        except Exception:
            return dt
    try:
        return dt.strftime("%Y-%m-%d %H:%M:%S UTC")
    except Exception:
        return str(dt)


def _para(text: str, size: float = 9, color: str = "#171512", leading: float | None = None) -> Paragraph:
    style = ParagraphStyle(
        "p",
        fontName=CJK_FONT,
        fontSize=size,
        leading=leading or size * 1.55,
        textColor=colors.HexColor(color),
    )
    return Paragraph(escape(text).replace("\n", "<br/>"), style)


def _cell(text: Any, size: float = 8, color: str = "#171512") -> Paragraph:
    return _para(str(text), size=size, color=color, leading=size * 1.45)


def _payload_summary(payload: dict) -> str:
    if not payload:
        return ""
    parts: list[str] = []
    for key in (
        "reason",
        "reason_code",
        "method",
        "role",
        "attempt",
        "count",
        "field_count",
        "routing_order",
        "disclosure_version_id",
        "approval",
    ):
        if key in payload and payload[key] not in (None, ""):
            val = payload[key]
            parts.append(f"{key}={val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)}")
    if not parts:
        sample = {k: v for k, v in payload.items() if isinstance(v, (str, int, float, bool))}
        parts = [f"{k}={v}" for k, v in list(sample.items())[:3]]
    text = "; ".join(parts)
    return text[:220]


def build_certificate_pdf(
    *,
    envelope: dict,
    docs: list[dict],
    recipients: list[dict],
    events: list[dict],
    seller_name: str,
    workspace_name: str,
    disclosure_body: str,
    verification_code: str,
    combined_sha256: str | None,
    attachments: list[dict] | None = None,
) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=A4,
        leftMargin=17 * mm,
        rightMargin=17 * mm,
        topMargin=17 * mm,
        bottomMargin=18 * mm,
        title=f"Certificate of Completion - {envelope['id']}",
        author="Qiyin eSignature",
    )
    story: list[Any] = []
    muted = "#6B6459"
    ink = "#171512"
    line = "#D8D0C0"

    story.append(_para("CERTIFICATE OF COMPLETION", size=17, color=ink, leading=22))
    story.append(_para("电子签署完成证书", size=12, color="#8A2A20", leading=18))
    story.append(Spacer(1, 5 * mm))
    story.append(_para(f"Envelope ID：{envelope['id']}", size=8.5, color=muted))
    story.append(_para(f"校验码：{verification_code}", size=9, color=ink))
    story.append(Spacer(1, 3 * mm))

    status = envelope.get("status", "")
    status_label = LABELS["status"].get(status, status)
    if envelope.get("void_reason_code") == "expired":
        status_label = LABELS["status"]["expired"]
    summary_rows = [
        [_cell("主题", 8, muted), _cell(envelope.get("title", "—")), _cell("状态", 8, muted), _cell(status_label)],
        [
            _cell("发件人", 8, muted),
            _cell(f"{seller_name} <{envelope.get('sender_email', '')}>"),
            _cell("工作区", 8, muted),
            _cell(workspace_name),
        ],
        [
            _cell("发送时间", 8, muted),
            _cell(_fmt_dt(envelope.get("sent_at"))),
            _cell("完成 / 终止", 8, muted),
            _cell(_fmt_dt(envelope.get("completed_at") or envelope.get("voided_at"))),
        ],
        [
            _cell("到期时间", 8, muted),
            _cell(_fmt_dt(envelope.get("expires_at"))),
            _cell("路由模式", 8, muted),
            _cell({"sequential": "顺序", "parallel": "并行", "mixed": "混合"}.get(envelope.get("routing_mode"), envelope.get("routing_mode", "—"))),
        ],
    ]
    if envelope.get("decline_reason"):
        summary_rows.append([_cell("拒绝原因", 8, muted), _cell(envelope["decline_reason"]), _cell("", 8), _cell("")])
    if envelope.get("void_reason"):
        summary_rows.append([_cell("作废原因", 8, muted), _cell(envelope["void_reason"]), _cell("", 8), _cell("")])
    t = Table(summary_rows, colWidths=[20 * mm, 62 * mm, 20 * mm, 62 * mm])
    t.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor(line)),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#F4F0E8")),
                ("BACKGROUND", (2, 0), (2, -1), colors.HexColor("#F4F0E8")),
                ("LEFTPADDING", (0, 0), (-1, -1), 4),
                ("RIGHTPADDING", (0, 0), (-1, -1), 4),
                ("TOPPADDING", (0, 0), (-1, -1), 3),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
            ]
        )
    )
    story.append(t)
    story.append(Spacer(1, 5 * mm))

    story.append(_para("01 / 文档指纹", size=10.5, color=ink))
    doc_rows = [[_cell("序号", 7.5, muted), _cell("文档", 8, muted), _cell("页数", 8, muted), _cell("SHA-256", 8, muted)]]
    for idx, d in enumerate(docs, start=1):
        doc_rows.append([_cell(str(idx)), _cell(d["display_name"]), _cell(str(d["page_count"])), _cell(d["blob_sha256"], size=6.8, color=muted)])
    t = Table(doc_rows, colWidths=[10 * mm, 58 * mm, 12 * mm, 84 * mm], repeatRows=1)
    t.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor(line)),
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F4F0E8")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LEFTPADDING", (0, 0), (-1, -1), 4),
                ("RIGHTPADDING", (0, 0), (-1, -1), 4),
                ("TOPPADDING", (0, 0), (-1, -1), 3),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
            ]
        )
    )
    story.append(t)
    story.append(Spacer(1, 5 * mm))

    story.append(_para("02 / 参与方", size=10.5, color=ink))
    rec_rows = [[_cell("参与方", 8, muted), _cell("角色", 8, muted), _cell("顺序", 8, muted), _cell("验证", 8, muted), _cell("状态", 8, muted), _cell("查看", 8, muted), _cell("完成", 8, muted)]]
    for r in recipients:
        rec_rows.append(
            [
                _cell(f"{r['name']}\n{r['email']}", size=7.6),
                _cell(LABELS["role"].get(r["role"], r["role"]), size=7.6),
                _cell(str(r["routing_order"]), size=7.6),
                _cell(LABELS["auth"].get(r["auth_method"], r["auth_method"]), size=7.6),
                _cell({"completed": "已完成", "declined": "已拒绝", "cancelled": "已取消", "pending": "未轮到", "sent": "待处理", "viewed": "已查看"}.get(r["status"], r["status"]), size=7.6),
                _cell(_fmt_dt(r.get("viewed_at")) if r.get("viewed_at") else "—", size=7),
                _cell(_fmt_dt(r.get("completed_at") or r.get("declined_at")) if (r.get("completed_at") or r.get("declined_at")) else "—", size=7),
            ]
        )
    t = Table(rec_rows, colWidths=[37 * mm, 14 * mm, 10 * mm, 16 * mm, 16 * mm, 35 * mm, 36 * mm], repeatRows=1)
    t.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor(line)),
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F4F0E8")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LEFTPADDING", (0, 0), (-1, -1), 3.5),
                ("RIGHTPADDING", (0, 0), (-1, -1), 3.5),
                ("TOPPADDING", (0, 0), (-1, -1), 3),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
            ]
        )
    )
    story.append(t)
    story.append(Spacer(1, 5 * mm))

    story.append(_para("03 / 披露与签署方式", size=10.5, color=ink))
    story.append(
        _para(
            f"披露声明版本 ID：{envelope.get('disclosure_version_id') or '—'}\n"
            f"披露声明 SHA-256：{envelope.get('disclosure_sha256') or '—'}\n"
            f"信封快照 SHA-256：{envelope.get('snapshot_hash') or '—'}\n"
            "签名采用与同意时间记录于下方事件时间线；签名图片与字段值已压平至合并 PDF。",
            size=8.3,
        )
    )
    story.append(Spacer(1, 2 * mm))
    consent_excerpt = (disclosure_body or "")[:700]
    if consent_excerpt:
        story.append(_para("披露声明（节选）：\n" + consent_excerpt + ("…" if len(disclosure_body or "") > 700 else ""), size=7.6, color=muted))
    story.append(Spacer(1, 5 * mm))

    if attachments:
        story.append(_para("附件 / ATTACHMENTS", size=10.5, color=ink))
        att_rows = [[_cell("参与方", 8, muted), _cell("字段", 8, muted), _cell("文件", 8, muted), _cell("大小", 8, muted), _cell("SHA-256", 8, muted)]]
        for a in attachments:
            att_rows.append(
                [
                    _cell(str(a.get("recipient_name") or "—"), size=7.4),
                    _cell(str(a.get("field_label") or "附件"), size=7.4),
                    _cell(str(a.get("original_name") or "—"), size=7.4),
                    _cell(f"{int(a.get('size_bytes') or 0)} B", size=7.2),
                    _cell(str(a.get("sha256") or "—"), size=6.6, color=muted),
                ]
            )
        t = Table(att_rows, colWidths=[26 * mm, 22 * mm, 46 * mm, 16 * mm, 54 * mm], repeatRows=1)
        t.setStyle(
            TableStyle(
                [
                    ("GRID", (0, 0), (-1, -1), 0.35, colors.HexColor(line)),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F4F0E8")),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ("LEFTPADDING", (0, 0), (-1, -1), 3.5),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 3.5),
                    ("TOPPADDING", (0, 0), (-1, -1), 3),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
                ]
            )
        )
        story.append(t)
        story.append(Spacer(1, 5 * mm))

    story.append(_para("04 / 事件时间线", size=10.5, color=ink))
    ev_rows = [[_cell("序号", 7.5, muted), _cell("时间（UTC）", 8, muted), _cell("事件", 8, muted), _cell("操作者", 8, muted), _cell("详情", 8, muted)]]
    for ev in events:
        ev_rows.append(
            [
                _cell(str(ev["seq"]), size=7.2),
                _cell(ev["occurred_at"], size=6.9),
                _cell(LABELS["event"].get(ev["type"], ev["type"]), size=7.4),
                _cell(f"{ev['actor_type']}:{ev.get('actor_id') or '-'}", size=6.9, color=muted),
                _cell(_payload_summary(ev.get("payload") or {}), size=6.9, color=muted),
            ]
        )
    t = Table(ev_rows, colWidths=[9 * mm, 33 * mm, 28 * mm, 26 * mm, 68 * mm], repeatRows=1)
    t.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.3, colors.HexColor(line)),
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F4F0E8")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("LEFTPADDING", (0, 0), (-1, -1), 3),
                ("RIGHTPADDING", (0, 0), (-1, -1), 3),
                ("TOPPADDING", (0, 0), (-1, -1), 2.4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 2.4),
            ]
        )
    )
    story.append(t)
    story.append(Spacer(1, 5 * mm))

    story.append(_para("05 / 完整性声明", size=10.5, color=ink))
    story.append(
        _para(
            "事件哈希链算法：hash = SHA-256(prev_hash | seq | type | occurred_at | SHA-256(RFC8785(payload)))。\n"
            f"事件总数：{len(events)}\n"
            f"封存链头 evidence_head_hash：{envelope.get('evidence_head_hash') or '—'}\n"
            f"封存时间：{_fmt_dt(envelope.get('evidence_finalized_at'))}\n"
            f"签署正文合并 PDF SHA-256（追加本证书及数字签名前）：{combined_sha256 or '—'}\n"
            "封存后不再追加或修改任何信封事件；完成证书与合并 PDF 一经生成即不可变。\n\n"
            "本证书用于证明系统所记录的流转事实与数据完整性，不构成对签名法律效力的独立鉴定，"
            "也不等同于持牌 CA 签发的可靠电子签名 / 合格电子签名（QES）。",
            size=8,
            color=muted,
        )
    )

    def _footer(canv: rl_canvas.Canvas, _doc: Any) -> None:
        canv.saveState()
        canv.setFont("Helvetica", 7)
        canv.setFillColor(colors.HexColor("#7C7467"))
        canv.drawString(17 * mm, 10 * mm, f"Certificate of Completion · Envelope ID: {envelope['id']}")
        canv.drawRightString(A4[0] - 17 * mm, 10 * mm, f"Page {canv.getPageNumber()}")
        canv.setStrokeColor(colors.HexColor("#D8D0C0"))
        canv.setLineWidth(0.4)
        canv.line(17 * mm, 13 * mm, A4[0] - 17 * mm, 13 * mm)
        canv.restoreState()

    doc.build(story, onFirstPage=_footer, onLaterPages=_footer)
    return buf.getvalue()


def process_signature_image(data: bytes) -> tuple[bytes, int, int]:
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
    except Exception as exc:
        raise PdfError("invalid_signature_image") from exc
    if img.width > 2400 or img.height > 1200:
        raise PdfError("signature_image_too_large")
    img = img.convert("RGBA")
    # Trim transparent borders while keeping a small margin
    bbox = img.getbbox()
    if bbox:
        img = img.crop(bbox)
    if img.width > 1600:
        ratio = 1600 / img.width
        img = img.resize((1600, max(1, int(img.height * ratio))), Image.Resampling.LANCZOS)
    if img.width < 8 or img.height < 4:
        raise PdfError("signature_image_empty")
    canvas_img = Image.new("RGBA", (img.width + 24, img.height + 24), (255, 255, 255, 0))
    canvas_img.paste(img, (12, 12), img)
    out = io.BytesIO()
    clean = Image.new("RGBA", canvas_img.size)
    clean.paste(canvas_img, mask=canvas_img.split()[3])
    clean.save(out, format="PNG", optimize=True)
    return out.getvalue(), clean.width, clean.height


def render_typed_signature(text: str) -> bytes:
    """Server-side renderer for auto-generated typed signatures (transparent PNG)."""
    from PIL import Image, ImageDraw, ImageFont

    text = (text or "").strip()[:40]
    if not text:
        raise PdfError("typed_signature_empty")
    width, height = 880, 280
    has_cjk = any(ord(ch) > 0x2E7F for ch in text)
    candidates = (
        (
            "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        )
        if has_cjk
        else ()
    ) + (
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Italic.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
    )
    font_path = next((path for path in candidates if os.path.exists(path)), None)
    png = Image.new("RGBA", (width, height), (255, 255, 255, 0))
    draw = ImageDraw.Draw(png)
    font = None
    bbox = (0, 0, 0, 0)
    for size in (150, 132, 116, 102, 90, 80, 70, 62, 54, 46, 40, 34, 28, 24):
        try:
            candidate = ImageFont.truetype(font_path, size) if font_path else ImageFont.load_default(size)
        except Exception:
            candidate = ImageFont.load_default()
        box = draw.textbbox((0, 0), text, font=candidate)
        if (box[2] - box[0]) <= width - 80 and (box[3] - box[1]) <= height - 60:
            font, bbox = candidate, box
            break
        font, bbox = candidate, box
    assert font is not None
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    draw.text(((width - tw) / 2 - bbox[0], (height - th) / 2 - bbox[1]), text, font=font, fill=(23, 21, 18, 255))
    out = io.BytesIO()
    png.save(out, format="PNG")
    return out.getvalue()
