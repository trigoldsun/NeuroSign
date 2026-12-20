#!/usr/bin/env python3
"""Verify a Qiyin evidence package (qiyin-evidence-package-v1) offline.

Usage: python3 verify_evidence_package.py path/to/evidence-package.zip
Exit code 0 when valid, 1 otherwise.
Signature verification uses `cryptography` when available, otherwise the `openssl` CLI.
"""
from __future__ import annotations

import hashlib
import json
import sys
import zipfile

GENESIS = "0" * 64
PACKAGE_FORMAT = "qiyin-evidence-package-v1"

try:  # RFC 8785 JSON Canonicalization Scheme
    import rfc8785

    def canonical_json(payload):
        out = rfc8785.dumps(payload)
        return out if isinstance(out, (bytes, bytearray)) else str(out).encode("utf-8")
except Exception:
    def canonical_json(payload):
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def compute_event_hash(prev_hash, seq, event_type, occurred_at, payload):
    payload_hash = sha256_hex(canonical_json(payload or {}))
    raw = f"{prev_hash}|{seq}|{event_type}|{occurred_at}|{payload_hash}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def safe_names(names):
    for name in names:
        norm = name.replace("\\", "/")
        if norm.startswith("/") or ".." in norm.split("/") or ":" in norm:
            raise ValueError(f"unsafe zip entry: {name}")


def verify_with_openssl(manifest_raw, sig, root_pem, signer_pem):
    import os
    import shutil
    import subprocess
    import tempfile

    if not shutil.which("openssl"):
        raise RuntimeError("neither python cryptography nor openssl is available for signature verification")
    with tempfile.TemporaryDirectory() as td:
        paths = {}
        for name, data in (("manifest.json", manifest_raw), ("manifest.sig", sig), ("ca-root.pem", root_pem), ("signer.pem", signer_pem)):
            path = os.path.join(td, name)
            with open(path, "wb") as fh:
                fh.write(data)
            paths[name] = path
        r = subprocess.run(["openssl", "verify", "-CAfile", paths["ca-root.pem"], paths["signer.pem"]], capture_output=True, text=True)
        if r.returncode != 0:
            return False, (r.stderr or r.stdout).strip()[:240]
        pub = subprocess.run(["openssl", "x509", "-in", paths["signer.pem"], "-pubkey", "-noout"], capture_output=True)
        if pub.returncode != 0:
            return False, "cannot extract signer public key"
        pub_path = os.path.join(td, "signer-pub.pem")
        with open(pub_path, "wb") as fh:
            fh.write(pub.stdout)
        r = subprocess.run(
            ["openssl", "dgst", "-sha256", "-verify", pub_path, "-signature", paths["manifest.sig"], paths["manifest.json"]],
            capture_output=True,
            text=True,
        )
        return r.returncode == 0, (r.stderr or r.stdout).strip()[:240]


def verify_signature(zf, manifest_raw, manifest, errors):
    names = zf.namelist()
    block = manifest.get("signature")
    if not isinstance(block, dict):
        return {"present": False, "valid": None}
    info = {"present": True, "valid": False, "scheme": block.get("scheme")}
    if "manifest.sig" not in names:
        errors.append("manifest.sig missing")
        return info
    if "ca-root.pem" not in names or "signer.pem" not in names:
        errors.append("CA certificate files missing")
        return info
    sig = zf.read("manifest.sig")
    root_pem = zf.read("ca-root.pem")
    signer_pem = zf.read("signer.pem")
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.asymmetric import padding

        root = x509.load_pem_x509_certificate(root_pem)
        signer = x509.load_pem_x509_certificate(signer_pem)
        signer.verify_directly_issued_by(root)
        signer.public_key().verify(sig, manifest_raw, padding.PKCS1v15(), hashes.SHA256())
        info["verifier"] = "cryptography"
    except ImportError:
        ok, detail = verify_with_openssl(manifest_raw, sig, root_pem, signer_pem)
        if not ok:
            errors.append("manifest signature invalid: " + detail)
            return info
        info["verifier"] = "openssl"
    except Exception as exc:
        errors.append("manifest signature invalid: " + type(exc).__name__)
        return info
    root_sha = sha256_hex(root_pem)
    signer_sha = sha256_hex(signer_pem)
    if root_sha != block.get("ca_root_sha256"):
        errors.append("ca-root.pem hash mismatch with manifest.signature")
        return info
    if signer_sha != block.get("signer_cert_sha256"):
        errors.append("signer.pem hash mismatch with manifest.signature")
        return info
    info.update(
        valid=True,
        self_built_ca=bool(block.get("self_built_ca")),
        ca_root_sha256=root_sha,
        signer_cert_sha256=signer_sha,
        ca_note=block.get("ca_note"),
    )
    return info


def verify_zip(path):
    errors = []
    with zipfile.ZipFile(path, "r") as zf:
        names = zf.namelist()
        safe_names(names)
        if "manifest.json" not in names:
            return {"valid": False, "errors": ["manifest.json missing"]}
        manifest_raw = zf.read("manifest.json")
        manifest = json.loads(manifest_raw.decode("utf-8"))
        if manifest.get("package_format") != PACKAGE_FORMAT:
            errors.append("unexpected package_format")
        files = manifest.get("files") or {}
        for name, meta in files.items():
            if name not in names:
                errors.append(f"missing file: {name}")
                continue
            data = zf.read(name)
            if len(data) != meta.get("size_bytes"):
                errors.append(f"size mismatch: {name}")
            if sha256_hex(data) != meta.get("sha256"):
                errors.append(f"sha256 mismatch: {name}")
        events_doc = None
        if "events.json" not in names:
            errors.append("events.json missing")
        else:
            events_doc = json.loads(zf.read("events.json").decode("utf-8"))
        chain_valid = False
        if events_doc is not None:
            events = events_doc.get("events") or []
            env_meta = manifest.get("envelope") or {}
            if events_doc.get("envelope_id") != env_meta.get("id"):
                errors.append("envelope id mismatch between manifest and events.json")
            prev = GENESIS
            for idx, ev in enumerate(events, start=1):
                if ev.get("seq") != idx:
                    errors.append(f"seq gap at {idx}")
                    break
                if ev.get("prev_hash") != prev:
                    errors.append(f"prev_hash mismatch at seq {ev.get('seq')}")
                    break
                digest = compute_event_hash(prev, ev["seq"], ev["type"], ev["occurred_at"], ev.get("payload") or {})
                if digest != ev.get("hash"):
                    errors.append(f"hash mismatch at seq {ev.get('seq')}")
                    break
                prev = ev["hash"]
            else:
                chain_valid = True
                chain_meta = manifest.get("chain") or {}
                if events and events[-1].get("hash") != chain_meta.get("head_hash"):
                    errors.append("chain head mismatch with manifest")
                if events:
                    last = events[-1]
                    if chain_meta.get("finalized"):
                        if last.get("type") != "evidence.finalized":
                            errors.append("chain not finalized")
                        if last.get("hash") != env_meta.get("evidence_head_hash"):
                            errors.append("head hash mismatch with envelope evidence_head_hash")
                if len(events) != chain_meta.get("entries"):
                    errors.append("event count mismatch with manifest")
        try:
            signature_info = verify_signature(zf, manifest_raw, manifest, errors)
        except Exception as exc:
            errors.append("signature verification error: " + str(exc)[:160])
            signature_info = {"present": bool(manifest.get("signature")), "valid": False, "error": str(exc)[:160]}
        result = {
            "valid": chain_valid and not errors,
            "package_format": manifest.get("package_format"),
            "envelope_id": (manifest.get("envelope") or {}).get("id"),
            "files_verified": len(files),
            "event_count": len((events_doc or {}).get("events") or []),
            "chain_valid": chain_valid,
            "signature": signature_info,
            "errors": errors,
        }
        return result


def main(argv):
    if len(argv) != 2:
        print("Usage: python3 verify_evidence_package.py <evidence-package.zip>")
        return 2
    try:
        result = verify_zip(argv[1])
    except Exception as exc:  # noqa: BLE001
        result = {"valid": False, "errors": [f"{type(exc).__name__}: {exc}"]}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("valid") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
