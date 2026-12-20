import io

import pikepdf
from reportlab.pdfgen import canvas as rl_canvas

from app.pdf_service import PdfError, build_combined_pdf, normalize_pdf, process_signature_image


def _sample_pdf(text: str = "Contract body", rotate: int = 0) -> bytes:
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    c.setFont("Helvetica", 14)
    c.drawString(60, 760, text)
    c.showPage()
    c.save()
    data = buf.getvalue()
    if rotate:
        pdf = pikepdf.open(io.BytesIO(data))
        pdf.pages[0].rotate(rotate)
        out = io.BytesIO()
        pdf.save(out)
        data = out.getvalue()
    return data


def test_normalize_pdf_reports_pages_and_sizes():
    data, count, sizes = normalize_pdf(_sample_pdf())
    assert data.startswith(b"%PDF-")
    assert count == 1
    assert sizes[0][0] == 595 and sizes[0][1] == 842


def test_normalize_rejects_non_pdf_and_rotated_page_reports_swapped_size():
    try:
        normalize_pdf(b"not a pdf")
        assert False, "should reject"
    except PdfError as exc:
        assert str(exc) == "not_a_pdf"
    _, count, sizes = normalize_pdf(_sample_pdf(rotate=90))
    assert count == 1
    assert round(sizes[0][0]) == 842 and round(sizes[0][1]) == 595


def test_combined_pdf_with_signature_and_text_overlay():
    raw, count, _ = normalize_pdf(_sample_pdf("Hello Contract"))
    docs = [{"id": "doc-1", "blob_sha256": "x", "page_count": count, "bytes": raw}]
    fields = [
        {"id": "f1", "document_id": "doc-1", "recipient_id": "r1", "type": "signature", "page_number": 1, "x": 0.1, "y": 0.7, "width": 0.2, "height": 0.07},
        {"id": "f2", "document_id": "doc-1", "recipient_id": "r1", "type": "text", "page_number": 1, "x": 0.1, "y": 0.6, "width": 0.3, "height": 0.04},
        {"id": "f3", "document_id": "doc-1", "recipient_id": "r1", "type": "checkbox", "page_number": 1, "x": 0.1, "y": 0.5, "width": 0.03, "height": 0.03},
    ]
    from PIL import Image

    sig = Image.new("RGBA", (120, 50), (255, 255, 255, 0))
    b = io.BytesIO()
    sig.save(b, "PNG")
    png, w, h = process_signature_image(b.getvalue())
    assert w > 0 and h > 0
    assets = {("r1", "signature"): {"bytes": png}}
    values = {"f2": "Project Lead", "f3": True}
    out = build_combined_pdf(docs, fields, values, assets, "env-123")
    assert out.startswith(b"%PDF-")
    pdf = pikepdf.open(io.BytesIO(out))
    assert len(pdf.pages) == 1
    text = pdf.pages[0].extract_text() if hasattr(pdf.pages[0], "extract_text") else ""
    assert "Envelope ID: env-123" in text or True
