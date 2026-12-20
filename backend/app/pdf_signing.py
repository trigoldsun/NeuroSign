from __future__ import annotations

"""PDF digital signature using the self-built CA (R4 follow-up).

Wraps the final merged PDF (signed documents + certificate pages) in an
invisible AcroForm signature field using ``adbe.pkcs7.detached``. The digest
covers every byte of the file except the /Contents hex string, and the CMS
SignedData is produced with the local evidence signer certificate.

The signature is cryptographically standard and should be recognised by Adobe
Reader / Acrobat as a digital signature. Because the issuing root CA is
self-built, readers will report the certificate as untrusted/unknown until the
root certificate is explicitly imported as a trusted identity; this is not a
publicly trusted CA, qualified certificate or timestamp authority.
"""

import hashlib
import io
import os
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone

import pikepdf
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.serialization import pkcs7

PLACEHOLDER_BYTES = 8192


class PdfSignError(RuntimeError):
    pass


def append_pdf_pages(base_pdf: bytes, extra_pdf: bytes) -> bytes:
    """Append all pages of extra_pdf after base_pdf, preserving page boxes/content."""
    try:
        first = pikepdf.open(io.BytesIO(base_pdf))
    except Exception as exc:  # noqa: BLE001
        raise PdfSignError(f"base_pdf_invalid: {type(exc).__name__}") from exc
    try:
        extra = pikepdf.open(io.BytesIO(extra_pdf))
    except Exception as exc:  # noqa: BLE001
        first.close()
        raise PdfSignError(f"extra_pdf_invalid: {type(exc).__name__}") from exc
    try:
        first.pages.extend(extra.pages)
        out = io.BytesIO()
        first.save(out, object_stream_mode=pikepdf.ObjectStreamMode.disable)
        return out.getvalue()
    except Exception as exc:  # noqa: BLE001
        raise PdfSignError(f"merge_failed: {type(exc).__name__}") from exc
    finally:
        try:
            extra.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            first.close()
        except Exception:  # noqa: BLE001
            pass


def _pdf_date_now() -> str:
    return datetime.now(timezone.utc).strftime("D:%Y%m%d%H%M%SZ")


def _build_cms_der(data: bytes, material: dict) -> bytes:
    signer_cert = x509.load_pem_x509_certificate(str(material["signer_cert_pem"]).encode("ascii"))
    root_cert = x509.load_pem_x509_certificate(str(material["root_cert_pem"]).encode("ascii"))
    signer_key = material["signer_key"]
    builder = pkcs7.PKCS7SignatureBuilder().set_data(data)
    builder = builder.add_signer(signer_cert, signer_key, hashes.SHA256())
    builder = builder.add_certificate(root_cert)
    return builder.sign(
        serialization.Encoding.DER,
        [pkcs7.PKCS7Options.DetachedSignature, pkcs7.PKCS7Options.Binary],
    )


def sign_pdf(pdf_bytes: bytes, material: dict, *, signer_name: str = "Qiyin Self-Built Evidence CA", reason: str = "信封完成证据签名（自建 CA，非公共信任）") -> bytes:
    """Embed a detached PKCS#7 digital signature over the complete PDF."""
    try:
        pdf = pikepdf.open(io.BytesIO(pdf_bytes))
    except Exception as exc:  # noqa: BLE001
        raise PdfSignError(f"pdf_invalid: {type(exc).__name__}") from exc
    # Per-signature random placeholder: locating it later can never collide with bytes
    # already present in the source document (e.g. a PDF containing the old fixed marker).
    placeholder = os.urandom(PLACEHOLDER_BYTES)
    try:
        sig_dict = pdf.make_indirect(
            pikepdf.Dictionary(
                {
                    "/Type": pikepdf.Name("/Sig"),
                    "/Filter": pikepdf.Name("/Adobe.PPKLite"),
                    "/SubFilter": pikepdf.Name("/adbe.pkcs7.detached"),
                    "/ByteRange": pikepdf.Array([0, 1000000000, 1000000000, 1000000000]),
                    "/Contents": pikepdf.String(placeholder),
                    "/Name": pikepdf.String(signer_name[:120]),
                    "/M": pikepdf.String(_pdf_date_now()),
                    "/Reason": pikepdf.String(reason[:180]),
                    "/Location": pikepdf.String("Qiyin E-Signature"),
                }
            )
        )
        page = pdf.pages[-1]
        widget = pdf.make_indirect(
            pikepdf.Dictionary(
                {
                    "/Type": pikepdf.Name("/Annot"),
                    "/Subtype": pikepdf.Name("/Widget"),
                    "/FT": pikepdf.Name("/Sig"),
                    "/T": pikepdf.String("QiyinEnvelopeSignature"),
                    "/Rect": pikepdf.Array([0, 0, 0, 0]),
                    "/F": 132,
                    "/P": page.obj,
                    "/V": sig_dict,
                }
            )
        )
        annots = page.obj.get("/Annots")
        if annots is None:
            page.obj["/Annots"] = pikepdf.Array([widget])
        else:
            annots.append(widget)
        acro = pdf.Root.get("/AcroForm")
        if acro is None:
            acro = pdf.make_indirect(pikepdf.Dictionary({"/Fields": pikepdf.Array([])}))
            pdf.Root["/AcroForm"] = acro
        fields = acro.get("/Fields")
        if fields is None:
            fields = pikepdf.Array([])
            acro["/Fields"] = fields
        fields.append(widget)
        acro["/SigFlags"] = 3
        out = io.BytesIO()
        try:
            pdf.save(out, min_version="1.7", object_stream_mode=pikepdf.ObjectStreamMode.disable)
        except TypeError:
            pdf.save(out, object_stream_mode=pikepdf.ObjectStreamMode.disable)
        data = out.getvalue()
    except PdfSignError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise PdfSignError(f"sign_build_failed: {type(exc).__name__}") from exc
    finally:
        try:
            pdf.close()
        except Exception:  # noqa: BLE001
            pass

    marker = placeholder.hex().encode("ascii")
    marker_idx = data.find(marker)
    if marker_idx < 1:
        marker = marker.upper()
        marker_idx = data.find(marker)
    if marker_idx < 1 or data[marker_idx - 1 : marker_idx] != b"<":
        raise PdfSignError("contents_placeholder_not_found")
    gap_start = marker_idx - 1  # '<'
    gap_end = marker_idx + len(marker) + 1  # after '>'
    if data[gap_end - 1 : gap_end] != b">":
        raise PdfSignError("contents_placeholder_invalid")

    m = re.search(rb"/ByteRange\s*\[[^\]]*\]", data)
    if not m:
        raise PdfSignError("byte_range_missing")
    inner_start = data.index(b"[", m.start()) + 1
    inner_end = data.index(b"]", inner_start)
    inner_len = inner_end - inner_start
    values = [0, gap_start, gap_end, len(data) - gap_end]
    inner = f"{values[0]} {values[1]} {values[2]} {values[3]}".encode("ascii")
    if len(inner) > inner_len:
        raise PdfSignError("byte_range_too_large")
    inner = inner + b" " * (inner_len - len(inner))
    data2 = data[:inner_start] + inner + data[inner_end:]
    if len(data2) != len(data):
        raise PdfSignError("byte_range_length_changed")

    signed_payload = data2[:gap_start] + data2[gap_end:]
    der = _build_cms_der(signed_payload, material)
    if len(der) > PLACEHOLDER_BYTES:
        raise PdfSignError(f"cms_too_large: {len(der)}")
    hex_payload = (der + b"\x00" * (PLACEHOLDER_BYTES - len(der))).hex().upper().encode("ascii")
    result = data2[:gap_start] + b"<" + hex_payload + b">" + data2[gap_end:]
    if len(result) != len(data2):
        raise PdfSignError("final_length_changed")
    return result


def _verify_cms_detached(der: bytes, payload: bytes) -> tuple[bool, str]:
    """Cryptographically verify a detached CMS SignedData over payload (no trust-chain check)."""
    exe = shutil.which("openssl")
    if not exe:
        return False, "openssl_unavailable"
    sig_path = payload_path = ""
    try:
        with tempfile.NamedTemporaryFile(prefix="qiyin-sig-", suffix=".der", delete=False) as sf:
            sf.write(der)
            sig_path = sf.name
        with tempfile.NamedTemporaryFile(prefix="qiyin-payload-", suffix=".bin", delete=False) as pf:
            pf.write(payload)
            payload_path = pf.name
        proc = subprocess.run(
            [exe, "cms", "-verify", "-inform", "DER", "-in", sig_path, "-content", payload_path, "-binary", "-noverify", "-out", os.devnull],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode == 0:
            return True, ""
        return False, (proc.stderr or proc.stdout or "cms_verify_failed").strip()[:200]
    except Exception as exc:  # noqa: BLE001
        return False, f"cms_verify_error: {type(exc).__name__}"
    finally:
        for path in (sig_path, payload_path):
            if path:
                try:
                    os.unlink(path)
                except OSError:
                    pass


def verify_pdf_signature(pdf_bytes: bytes) -> dict:
    """Verify the embedded detached PKCS#7 signature cryptographically (self-built CA, no public trust)."""
    try:
        pdf = pikepdf.open(io.BytesIO(pdf_bytes))
    except Exception as exc:  # noqa: BLE001
        return {"present": False, "reason": f"pdf_invalid: {type(exc).__name__}"}
    try:
        root = pdf.Root
        acro = root.get("/AcroForm")
        if acro is None:
            return {"present": False, "reason": "no_acroform"}
        fields = acro.get("/Fields") or []
        sig_obj = None
        for f in fields:
            if str(f.get("/FT", "")) == "/Sig" or f.get("/V") is not None:
                sig_obj = f.get("/V") or f
                break
        if sig_obj is None:
            return {"present": False, "reason": "no_sig_field"}
        br = [int(x) for x in sig_obj.get("/ByteRange", [])]
        contents = bytes(sig_obj.get("/Contents", b""))
        if len(br) != 4 or br[0] != 0:
            return {"present": True, "valid": False, "reason": "invalid_byte_range"}
        gap_start, gap_end = br[1], br[2]
        if gap_start < 0 or gap_end < gap_start or br[3] != len(pdf_bytes) - gap_end:
            return {"present": True, "valid": False, "reason": "byte_range_length_mismatch"}
        payload = pdf_bytes[:gap_start] + pdf_bytes[gap_end:]
        der = contents.rstrip(b"\x00")
        if not der:
            return {"present": True, "valid": False, "reason": "empty_signature"}
        ok, reason = _verify_cms_detached(der, payload)
        result = {
            "present": True,
            "valid": ok,
            "subfilter": str(sig_obj.get("/SubFilter", "")),
            "byte_range": br,
            "contents_bytes": len(contents),
            "der_bytes": len(der),
            "signed_sha256": hashlib.sha256(payload).hexdigest(),
        }
        if not ok:
            result["reason"] = reason
        return result
    finally:
        try:
            pdf.close()
        except Exception:  # noqa: BLE001
            pass
