from __future__ import annotations

import io
import json
import shutil
import subprocess
from datetime import datetime, timedelta, timezone

import pikepdf
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from reportlab.pdfgen import canvas as rl_canvas

from app.config_service import validate_config
from app.pdf_signing import PdfSignError, append_pdf_pages, sign_pdf, verify_pdf_signature


def _pdf(label: str, pages: int = 1) -> bytes:
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(595, 842))
    for i in range(pages):
        c.setFont("Helvetica", 14)
        c.drawString(60, 760, f"{label} page {i + 1}")
        c.showPage()
    c.save()
    return buf.getvalue()


def _material(tmp_path):
    now = datetime.now(timezone.utc)
    root_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    root_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test Root CA")])
    root_cert = (
        x509.CertificateBuilder()
        .subject_name(root_name)
        .issuer_name(root_name)
        .public_key(root_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .sign(root_key, hashes.SHA256())
    )
    signer_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    signer_cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test PDF Signer")]))
        .issuer_name(root_name)
        .public_key(signer_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(root_key, hashes.SHA256())
    )
    return {
        "root_cert_pem": root_cert.public_bytes(serialization.Encoding.PEM).decode("ascii"),
        "signer_cert_pem": signer_cert.public_bytes(serialization.Encoding.PEM).decode("ascii"),
        "signer_key": signer_key,
    }


def test_reading_attachment_config_defaults():
    cfg = validate_config({})
    assert cfg.features.readingAttachments is True
    assert cfg.params.maxReadingAttachments == 10
    assert cfg.params.maxReadingAttachmentMb == 10


def test_append_and_sign_pdf_with_self_built_ca(tmp_path):
    docs = _pdf("Signed Contract", pages=2)
    cert = _pdf("Certificate of Completion", pages=1)
    merged = append_pdf_pages(docs, cert)
    pdf = pikepdf.open(io.BytesIO(merged))
    assert len(pdf.pages) == 3
    pdf.close()

    mat = _material(tmp_path)
    signed = sign_pdf(merged, mat, signer_name="Test Signer", reason="Unit test")
    info = verify_pdf_signature(signed)
    assert info["present"] is True and info["valid"] is True
    assert info["subfilter"] == "/adbe.pkcs7.detached"
    assert info["contents_bytes"] == 8192 and 1000 < info["der_bytes"] < 8192

    # Extract ByteRange payload + DER and verify the CMS detached signature cryptographically.
    pdf = pikepdf.open(io.BytesIO(signed))
    field = pdf.Root["/AcroForm"]["/Fields"][0]
    sig = field["/V"]
    br = [int(x) for x in sig["/ByteRange"]]
    der = bytes(sig["/Contents"]).rstrip(b"\x00")
    payload = signed[: br[1]] + signed[br[2] :]
    pdf.close()
    assert br[0] == 0 and br[1] < br[2] and br[3] == len(signed) - br[2]
    der_path = tmp_path / "sig.der"
    payload_path = tmp_path / "payload.bin"
    der_path.write_bytes(der)
    payload_path.write_bytes(payload)

    if shutil.which("openssl"):
        verify = subprocess.run(
            ["openssl", "cms", "-verify", "-inform", "DER", "-in", str(der_path), "-content", str(payload_path), "-binary", "-noverify", "-out", str(tmp_path / "out.bin")],
            capture_output=True,
            text=True,
        )
        assert verify.returncode == 0, verify.stderr + verify.stdout
        assert (tmp_path / "out.bin").read_bytes() == payload
        certs = subprocess.run(["openssl", "pkcs7", "-inform", "DER", "-in", str(der_path), "-print_certs", "-noout"], capture_output=True, text=True)
        assert certs.returncode == 0 and "Test Root CA" in certs.stdout and "Test PDF Signer" in certs.stdout

    # Tampering with the signed bytes must be detected by external verification.
    tampered = payload[:-1] + bytes([payload[-1] ^ 0xFF])
    if shutil.which("openssl"):
        tampered_path = tmp_path / "tampered.bin"
        tampered_path.write_bytes(tampered)
        bad = subprocess.run(
            ["openssl", "cms", "-verify", "-inform", "DER", "-in", str(der_path), "-content", str(tampered_path), "-binary", "-noverify", "-out", str(tmp_path / "bad.bin")],
            capture_output=True,
            text=True,
        )
        assert bad.returncode != 0


def test_sign_pdf_rejects_invalid_input():
    try:
        sign_pdf(b"not-a-pdf", {})
        assert False, "should reject"
    except PdfSignError:
        pass


def test_audit_chain_sql_compiles_with_handover_visibility():
    from app.access_service import visibility_clause

    cfg = validate_config({})
    clause = visibility_clause("u1", "sender", cfg)
    assert clause is not None
    sql = str(clause.compile(compile_kwargs={"literal_binds": True}))
    assert "handover_user_id" in sql and "memberships" in sql
