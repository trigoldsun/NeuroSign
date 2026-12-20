from __future__ import annotations

import io
import logging

import httpx
from PIL import Image, UnidentifiedImageError

from .pdf_service import PdfError, normalize_pdf
from .settings import settings

logger = logging.getLogger("qiyin.convert")

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
IMAGE_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
}
SUPPORTED_UPLOAD_EXTS = {"pdf", "docx", *IMAGE_TYPES.keys()}


def detect_ext(filename: str) -> str:
    return filename.rsplit(".", 1)[-1].lower() if "." in filename else ""


def match_upload_magic(ext: str, data: bytes) -> bool:
    if ext == "pdf":
        return data.startswith(b"%PDF-")
    if ext == "docx":
        return data.startswith(b"PK\x03\x04")
    if ext == "png":
        return data.startswith(b"\x89PNG\r\n\x1a\n")
    if ext in {"jpg", "jpeg"}:
        return data.startswith(b"\xff\xd8\xff")
    if ext == "webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    return False


def convert_image_to_pdf(data: bytes, ext: str) -> tuple[bytes, int, list[float]]:
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.seek(0)
            img.load()
            if img.width > 12000 or img.height > 12000:
                raise ValueError("图片尺寸过大（单边需不超过 12000 像素）")
            if img.mode in {"RGBA", "LA"} or (img.mode == "P" and "transparency" in img.info):
                rgba = img.convert("RGBA")
                bg = Image.new("RGB", rgba.size, (255, 255, 255))
                bg.paste(rgba, mask=rgba.split()[-1])
                out = bg
            else:
                out = img.convert("RGB")
            buf = io.BytesIO()
            out.save(buf, format="PDF", resolution=96.0)
            raw = buf.getvalue()
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise PdfError("invalid_image") from exc
    try:
        normalized, page_count, page_sizes = normalize_pdf(raw)
    except PdfError:
        raise
    return normalized, page_count, page_sizes


async def convert_docx_via_gotenberg(data: bytes, filename: str, timeout: float | None = None) -> bytes:
    url = f"{settings.gotenberg_url}/forms/libreoffice/convert"
    effective_timeout = timeout or settings.gotenberg_timeout
    try:
        async with httpx.AsyncClient(timeout=effective_timeout, follow_redirects=False) as client:
            resp = await client.post(url, files={"files": (filename, data, DOCX_MIME)})
    except httpx.HTTPError as exc:
        raise RuntimeError(f"转换服务不可用：{type(exc).__name__}") from exc
    if resp.status_code != 200:
        detail = (resp.text or "").strip().replace("\n", " ")[:200]
        raise RuntimeError(f"转换失败（HTTP {resp.status_code}）：{detail}")
    if not resp.content.startswith(b"%PDF-"):
        raise RuntimeError("转换服务未返回有效 PDF")
    try:
        normalized, _pages, _sizes = normalize_pdf(resp.content)
    except PdfError as exc:
        raise RuntimeError(f"转换产物无法解析：{exc}") from exc
    return normalized
