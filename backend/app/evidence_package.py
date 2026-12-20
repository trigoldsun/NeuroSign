from __future__ import annotations

"""Self-contained, offline-verifiable evidence package (R4-E1 + R4-2 self-built CA).

A package is a ZIP with:
  manifest.json            metadata, per-file SHA-256, chain summary, signature block
  manifest.sig             detached RSA-PKCS1v15-SHA256 signature over manifest.json (when signed)
  events.json              ordered envelope events with hash chain
  certificate.pdf          completion certificate (if generated)
  combined.pdf             sealed combined PDF (if generated)
  ca-root.pem              self-built root CA certificate (when signed)
  signer.pem               evidence signer certificate issued by the root CA (when signed)
  VERIFY.txt               human instructions
  verify_evidence_package.py  dependency-free verifier (optional cryptography/openssl for signatures)

Hash chain + manifest hashes prove integrity; the self-built CA signature proves the manifest was
signed by the local signer key. It is NOT a licensed/public CA, trusted timestamp or QES.
"""

import hashlib
import io
import json
import zipfile
from datetime import datetime, timezone
from typing import Any

from .evidence import compute_event_hash, verify_chain

PACKAGE_FORMAT = "qiyin-evidence-package-v1"
ATTESTATION = (
    "本证据包由系统生成，用于离线核验包内文件完整性与事件哈希链一致性；"
    "签名（如有）由自建 CA 签发，不被公共信任库信任，不构成持牌 CA 数字签名、"
    "可信时间戳、公证或合格电子签名。"
)

VERIFY_SCRIPT = r'''#!/usr/bin/env python3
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
'''


def _now_iso() -> str:
    dt = datetime.now(timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def _iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def _event_dict(ev) -> dict[str, Any]:
    return {
        "seq": ev.seq,
        "type": ev.type,
        "actor_type": ev.actor_type,
        "actor_id": ev.actor_id,
        "occurred_at": ev.occurred_at,
        "payload": ev.payload or {},
        "prev_hash": ev.prev_hash,
        "hash": ev.hash,
    }


def build_package(
    *,
    envelope: Any,
    sender_name: str | None,
    sender_email: str | None,
    events: list[Any],
    generated_by: dict[str, str],
    artifacts: dict[str, bytes] | None = None,
    ca: dict[str, Any] | None = None,
) -> bytes:
    """Build the ZIP in memory. `events` must be the full ordered EnvelopeEvent list.

    When `ca` is provided (see ca_service.signing_material) the manifest is signed with a
    detached RSA-PKCS1v15-SHA256 signature and the root/signer certificates are bundled.
    """
    from .ca_service import sign_bytes

    finalized = envelope.evidence_finalized_at is not None
    chain = verify_chain(list(events), envelope.evidence_head_hash if finalized else None, require_finalized=finalized)
    events_doc = {
        "envelope_id": envelope.id,
        "event_count": len(events),
        "head_hash": envelope.evidence_head_hash,
        "finalized": finalized,
        "events": [_event_dict(ev) for ev in events],
    }
    files_payload: dict[str, bytes] = {
        "events.json": json.dumps(events_doc, ensure_ascii=False, indent=2).encode("utf-8"),
    }
    for name, data in (artifacts or {}).items():
        if data:
            files_payload[name] = data
    if ca:
        files_payload["ca-root.pem"] = str(ca["root_cert_pem"]).encode("ascii")
        files_payload["signer.pem"] = str(ca["signer_cert_pem"]).encode("ascii")
    files_meta = {
        name: {"sha256": hashlib.sha256(data).hexdigest(), "size_bytes": len(data)}
        for name, data in files_payload.items()
    }
    verify_text = (
        "Qiyin Evidence Package Verification\r\n"
        "===================================\r\n"
        "1. Keep all files extracted from this ZIP together.\r\n"
        "2. Check manifest.json: files.<name>.sha256 / size_bytes must match the actual files.\r\n"
        "3. Run: python3 verify_evidence_package.py evidence-package.zip\r\n"
        "   (hash chain works with the standard library; signature check needs python cryptography or openssl)\r\n"
        "4. events.json is a SHA-256 hash chain: hash = sha256(prev_hash|seq|type|occurred_at|sha256(canonical_json(payload))).\r\n"
        "   The final event must be evidence.finalized and its hash must equal envelope.evidence_head_hash.\r\n"
        "5. If manifest.signature is present: signer.pem must be issued by ca-root.pem and RSA-PKCS1v15-SHA256(manifest.sig) must verify over manifest.json bytes.\r\n"
        f"Attestation: {ATTESTATION}\r\n"
    ).encode("utf-8")
    manifest: dict[str, Any] = {
        "package_format": PACKAGE_FORMAT,
        "generated_at": _now_iso(),
        "generated_by": generated_by,
        "envelope": {
            "id": envelope.id,
            "title": envelope.title,
            "status": envelope.status,
            "workspace_id": envelope.workspace_id,
            "sender_name": sender_name,
            "sender_email": sender_email,
            "created_at": _iso(envelope.created_at),
            "sent_at": _iso(envelope.sent_at),
            "completed_at": _iso(envelope.completed_at),
            "voided_at": _iso(envelope.voided_at),
            "expires_at": _iso(envelope.expires_at),
            "snapshot_hash": envelope.snapshot_hash,
            "disclosure_version_id": envelope.disclosure_version_id,
            "disclosure_sha256": envelope.disclosure_sha256,
            "evidence_head_hash": envelope.evidence_head_hash,
            "evidence_finalized_at": _iso(envelope.evidence_finalized_at),
            "legal_hold": bool(envelope.legal_hold),
        },
        "chain": {
            "valid": bool(chain["valid"]),
            "finalized": finalized,
            "entries": chain["event_count"],
            "head_hash": chain["head"] if finalized else envelope.evidence_head_hash,
            "reason": chain.get("reason"),
            "first_invalid_seq": chain.get("first_invalid_seq"),
        },
        "files": files_meta,
        "attestation": ATTESTATION,
    }
    signature: bytes | None = None
    if ca:
        manifest["signature"] = {
            "scheme": ca["scheme"],
            "signed_file": "manifest.json",
            "signer_cert_sha256": hashlib.sha256(str(ca["signer_cert_pem"]).encode("ascii")).hexdigest(),
            "ca_root_sha256": hashlib.sha256(str(ca["root_cert_pem"]).encode("ascii")).hexdigest(),
            "signer_fingerprint_sha256": ca["signer_fingerprint"],
            "ca_root_fingerprint_sha256": ca["root_fingerprint"],
            "self_built_ca": True,
            "ca_note": ca["ca_note"],
        }
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
    if ca:
        signature = sign_bytes(ca, manifest_bytes)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", manifest_bytes)
        if signature is not None:
            zf.writestr("manifest.sig", signature)
        for name, data in files_payload.items():
            zf.writestr(name, data)
        zf.writestr("VERIFY.txt", verify_text)
        zf.writestr("verify_evidence_package.py", VERIFY_SCRIPT)
    return buf.getvalue()


def verify_package_bytes(data: bytes, max_entries: int = 100) -> dict[str, Any]:
    """Verify an evidence package ZIP in memory without extracting to disk."""
    from .ca_service import verify_manifest_signature

    errors: list[str] = []
    try:
        zf = zipfile.ZipFile(io.BytesIO(data), "r")
    except zipfile.BadZipFile:
        return {"valid": False, "errors": ["文件不是有效的 ZIP 证据包"], "checks": {}}
    with zf:
        infos = zf.infolist()
        if len(infos) > max_entries:
            return {"valid": False, "errors": ["证据包内文件数量过多"], "checks": {}}
        names = [i.filename for i in infos]
        for name in names:
            norm = name.replace("\\", "/")
            if norm.startswith("/") or ".." in norm.split("/") or ":" in norm:
                return {"valid": False, "errors": [f"证据包包含不安全的路径：{name}"], "checks": {}}
        if "manifest.json" not in names:
            return {"valid": False, "errors": ["缺少 manifest.json"], "checks": {}}
        manifest_raw = zf.read("manifest.json")
        try:
            manifest = json.loads(manifest_raw.decode("utf-8"))
        except Exception:  # noqa: BLE001
            return {"valid": False, "errors": ["manifest.json 无法解析"], "checks": {}}
        if not isinstance(manifest, dict):
            return {"valid": False, "errors": ["manifest.json 结构不正确"], "checks": {}}
        if manifest.get("package_format") != PACKAGE_FORMAT:
            errors.append("package_format 不受支持")
        files = manifest.get("files") if isinstance(manifest.get("files"), dict) else {}
        file_results: dict[str, dict[str, Any]] = {}
        for name, meta in files.items():
            if not isinstance(meta, dict):
                errors.append(f"manifest 文件项无效：{name}")
                continue
            if name not in names:
                errors.append(f"缺少文件：{name}")
                file_results[name] = {"ok": False, "reason": "missing"}
                continue
            blob = zf.read(name)
            sha = hashlib.sha256(blob).hexdigest()
            ok = len(blob) == meta.get("size_bytes") and sha == meta.get("sha256")
            file_results[name] = {"ok": ok, "sha256": sha, "size_bytes": len(blob)}
            if not ok:
                errors.append(f"文件校验失败：{name}")
        chain_info: dict[str, Any] = {"valid": False}
        if "events.json" not in names:
            errors.append("缺少 events.json")
        elif "events.json" not in files:
            errors.append("manifest 未登记 events.json")
        else:
            try:
                events_doc = json.loads(zf.read("events.json").decode("utf-8"))
            except Exception:  # noqa: BLE001
                events_doc = None
                errors.append("events.json 无法解析")
            if isinstance(events_doc, dict):
                env_meta = manifest.get("envelope") if isinstance(manifest.get("envelope"), dict) else {}
                chain_meta = manifest.get("chain") if isinstance(manifest.get("chain"), dict) else {}
                events = events_doc.get("events") if isinstance(events_doc.get("events"), list) else []
                if events_doc.get("envelope_id") != env_meta.get("id"):
                    errors.append("manifest 与 events.json 的信封 ID 不一致")
                prev = "0" * 64
                structural_ok = True
                for idx, ev in enumerate(events, start=1):
                    if not isinstance(ev, dict) or ev.get("seq") != idx:
                        errors.append(f"事件序号不连续：期望 {idx}")
                        structural_ok = False
                        break
                    if ev.get("prev_hash") != prev:
                        errors.append(f"事件 {ev.get('seq')} 的 prev_hash 不匹配")
                        structural_ok = False
                        break
                    try:
                        digest, _ = compute_event_hash(
                            prev, ev["seq"], ev["type"], ev["occurred_at"], ev.get("payload") or {}
                        )
                    except Exception:  # noqa: BLE001
                        errors.append(f"事件 {ev.get('seq')} 结构无效")
                        structural_ok = False
                        break
                    if digest != ev.get("hash"):
                        errors.append(f"事件 {ev.get('seq')} 的 hash 不匹配")
                        structural_ok = False
                        break
                    prev = ev["hash"]
                finalized = bool(chain_meta.get("finalized"))
                if structural_ok:
                    if finalized and (not events or events[-1].get("type") != "evidence.finalized"):
                        errors.append("事件链未以 evidence.finalized 结束")
                        structural_ok = False
                    if events and events[-1].get("hash") != chain_meta.get("head_hash"):
                        errors.append("链头与 manifest.chain.head_hash 不一致")
                        structural_ok = False
                    if finalized and env_meta.get("evidence_head_hash") != prev:
                        errors.append("链头与信封 evidence_head_hash 不一致")
                        structural_ok = False
                if len(events) != chain_meta.get("entries"):
                    errors.append("事件数量与 manifest.chain.entries 不一致")
                    structural_ok = False
                chain_info = {
                    "valid": structural_ok,
                    "entries": len(events),
                    "head_hash": prev if events else None,
                    "finalized": finalized,
                }
        sig_block = manifest.get("signature")
        signature_info: dict[str, Any] = {"present": bool(isinstance(sig_block, dict)), "valid": None}
        if isinstance(sig_block, dict):
            signature_info.update({"valid": False, "scheme": sig_block.get("scheme")})
            if "manifest.sig" not in names:
                errors.append("缺少签名文件 manifest.sig")
            elif "ca-root.pem" not in names or "signer.pem" not in names:
                errors.append("缺少 CA 证书文件 ca-root.pem / signer.pem")
            elif "ca-root.pem" not in files or "signer.pem" not in files:
                errors.append("manifest 未登记 CA 证书文件")
            else:
                root_pem = zf.read("ca-root.pem")
                signer_pem = zf.read("signer.pem")
                res = verify_manifest_signature(manifest_raw, zf.read("manifest.sig"), root_pem, signer_pem)
                sig_hash_ok = (
                    hashlib.sha256(root_pem).hexdigest() == sig_block.get("ca_root_sha256")
                    and hashlib.sha256(signer_pem).hexdigest() == sig_block.get("signer_cert_sha256")
                )
                signature_info.update(
                    {
                        "scheme": sig_block.get("scheme"),
                        "valid": bool(res["valid"] and sig_hash_ok),
                        "reason": res.get("reason") if not res["valid"] else (None if sig_hash_ok else "cert_hash_mismatch"),
                        "self_built_ca": bool(sig_block.get("self_built_ca")),
                        "ca_root_sha256": hashlib.sha256(root_pem).hexdigest(),
                        "signer_cert_sha256": hashlib.sha256(signer_pem).hexdigest(),
                        "ca_root_fingerprint_sha256": res.get("root_sha256"),
                        "signer_fingerprint_sha256": res.get("signer_sha256"),
                        "ca_note": sig_block.get("ca_note"),
                    }
                )
                if not signature_info["valid"]:
                    errors.append(f"manifest 签名校验失败：{signature_info.get('reason')}")
        result = {
            "valid": not errors,
            "package_format": manifest.get("package_format"),
            "envelope_id": (manifest.get("envelope") or {}).get("id") if isinstance(manifest.get("envelope"), dict) else None,
            "files_verified": sum(1 for v in file_results.values() if v.get("ok")),
            "file_results": file_results,
            "chain": chain_info,
            "signature": signature_info,
            "errors": errors,
        }
        return result
