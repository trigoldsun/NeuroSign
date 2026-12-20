from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.audit_service import GENESIS, build_export, summarize_chain
from app.config_service import validate_config
from app.errors import AppError
from app.evidence import GENESIS_HASH, compute_event_hash
from app.evidence_package import PACKAGE_FORMAT, VERIFY_SCRIPT, build_package, verify_package_bytes
from app.permissions import DEFAULT_PERMISSIONS, PERMISSION_KEYS, has_permission, permission_flags, require_permission
from app.report_service import build_ledger, compute_overview, resolve_range
from app.retention_service import is_purge_eligible, retention_purge_after, terminal_at

NOW = datetime(2026, 12, 20, 8, 0, 0, tzinfo=timezone.utc)


def test_r4_config_defaults_validate():
    cfg = validate_config({})
    assert cfg.features.permissionMatrix is True
    assert cfg.features.stepUpAuth is True
    assert cfg.features.identityPolicy is True
    assert cfg.features.retentionPolicy is True
    assert cfg.features.signingIntent is True
    assert cfg.features.evidencePackage is True
    assert cfg.features.reports is True
    assert cfg.params.stepUpMinutes == 10
    assert cfg.params.signerAuthMinLevel == 0
    assert cfg.params.retentionDays == 3650
    assert cfg.permissions.admin == DEFAULT_PERMISSIONS["admin"]
    assert cfg.permissions.sender == DEFAULT_PERMISSIONS["sender"]
    assert cfg.permissions.auditor == DEFAULT_PERMISSIONS["auditor"]


def test_r4_config_rejects_invalid_permissions_and_bounds():
    with pytest.raises(ValidationError):
        validate_config({"permissions": {"admin": ["not.a.permission"]}})
    with pytest.raises(ValidationError):
        validate_config({"permissions": {"admin": ["audit.view", "audit.view"]}})
    with pytest.raises(ValidationError):
        validate_config({"permissions": {"owner": ["audit.view"]}})
    with pytest.raises(ValidationError):
        validate_config({"params": {"signerAuthMinLevel": 3}})
    with pytest.raises(ValidationError):
        validate_config({"params": {"stepUpMinutes": 0}})
    with pytest.raises(ValidationError):
        validate_config({"params": {"retentionDays": -1}})


def test_r4_permission_matrix_semantics():
    cfg = validate_config({})
    assert has_permission("owner", "any.unknown", cfg) is False
    for key in PERMISSION_KEYS:
        assert has_permission("owner", key, cfg) is True
    assert has_permission("admin", "config.manage", cfg) is True
    assert has_permission("sender", "members.manage", cfg) is False
    assert has_permission("auditor", "audit.view", cfg) is True
    assert has_permission("auditor", "envelopes.send", cfg) is False
    narrowed = validate_config({"permissions": {"admin": ["audit.view"], "sender": [], "auditor": []}})
    assert has_permission("admin", "audit.view", narrowed) is True
    assert has_permission("admin", "config.manage", narrowed) is False
    assert has_permission("owner", "config.manage", narrowed) is True
    flags = permission_flags("sender", narrowed)
    assert flags["send"] is False and flags["view_reports"] is False
    ctx = SimpleNamespace(role="auditor")
    with pytest.raises(AppError) as exc:
        require_permission(ctx, "config.manage", cfg)
    assert exc.value.status == 403 and exc.value.code == "permission_denied"


def _env(status="completed", *, completed_at=None, voided_at=None, declined_at=None, updated_at=None, legal_hold=False, purged_at=None, deleted_at=None, created_at=None, sent_at=None):
    base = NOW - timedelta(days=100)
    return SimpleNamespace(
        id=f"env-{status}",
        status=status,
        completed_at=completed_at,
        voided_at=voided_at,
        declined_at=declined_at,
        updated_at=updated_at or base,
        legal_hold=legal_hold,
        purged_at=purged_at,
        deleted_at=deleted_at,
        created_at=created_at or base,
        sent_at=sent_at,
        deleted=False,
        purged=False,
    )


def test_r4_retention_eligibility_rules():
    old = NOW - timedelta(days=40)
    env_done = _env("completed", completed_at=old)
    env_decl = _env("declined", declined_at=old, updated_at=old)
    env_void = _env("voided", voided_at=old)
    env_sent = _env("sent")
    env_hold = _env("completed", completed_at=old, legal_hold=True)
    env_purged = _env("completed", completed_at=old, purged_at=old)
    env_recent = _env("completed", completed_at=NOW - timedelta(days=5))
    env_deleted = _env("completed", completed_at=old, deleted_at=old)
    assert terminal_at(env_done) == old
    assert terminal_at(env_decl) == old
    assert terminal_at(env_void) == old
    assert terminal_at(env_sent) is None
    assert is_purge_eligible(env_done, NOW, 30) is True
    assert is_purge_eligible(env_decl, NOW, 30) is True
    assert is_purge_eligible(env_void, NOW, 30) is True
    assert is_purge_eligible(env_sent, NOW, 30) is False
    assert is_purge_eligible(env_hold, NOW, 30) is False
    assert is_purge_eligible(env_purged, NOW, 30) is False
    assert is_purge_eligible(env_recent, NOW, 30) is False
    assert is_purge_eligible(env_deleted, NOW, 30) is False
    assert is_purge_eligible(env_done, NOW, 0) is False
    assert retention_purge_after(env_done, 30) == old + timedelta(days=30)
    assert retention_purge_after(env_done, 0) is None
    # exact boundary: due == now is eligible
    assert is_purge_eligible(_env("completed", completed_at=NOW - timedelta(days=30)), NOW, 30) is True
    assert is_purge_eligible(_env("completed", completed_at=NOW - timedelta(days=30) + timedelta(seconds=1)), NOW, 30) is False


def test_r4_report_range_validation():
    rng = resolve_range(None, None, NOW)
    assert rng["to"] == "2026-12-20" and rng["from"] == "2026-11-21" and rng["days"] == 30
    assert resolve_range("2026-12-01", "2026-12-01", NOW)["days"] == 1
    with pytest.raises(ValueError):
        resolve_range("2026-12-02", "2026-12-01", NOW)
    with pytest.raises(ValueError):
        resolve_range("2025-01-01", "2026-12-20", NOW)
    with pytest.raises(ValueError):
        resolve_range("2026/12/01", None, NOW)


def test_r4_report_overview_metrics_are_accurate():
    rng = resolve_range("2026-12-01", "2026-12-20", NOW)
    d1 = lambda d, h=0: datetime(2026, 12, d, h, tzinfo=timezone.utc)
    envs = [
        # created in period, completed in 1h
        _env("completed", created_at=d1(2, 8), sent_at=d1(2, 9), completed_at=d1(2, 10)),
        # created in period, completed in 3h (different sender)
        _env("completed", created_at=d1(3, 8), sent_at=d1(3, 9), completed_at=d1(3, 12)),
        # created in period, declined
        _env("declined", created_at=d1(4, 8), sent_at=d1(4, 9), declined_at=d1(4, 9, ), updated_at=d1(4, 9)),
        # created in period, voided
        _env("voided", created_at=d1(5, 8), sent_at=d1(5, 9), voided_at=d1(5, 11)),
        # created in period, still in progress
        _env("sent", created_at=d1(6, 8), sent_at=d1(6, 9)),
        # created in period, draft
        _env("draft", created_at=d1(7, 8)),
        # created before period, completed inside period (duration sample only, not cohort)
        _env("completed", created_at=datetime(2026, 11, 30, 8, tzinfo=timezone.utc), sent_at=datetime(2026, 11, 30, 23, tzinfo=timezone.utc), completed_at=d1(2, 1)),
        # deleted ignored
        SimpleNamespace(**{**_env("completed", created_at=d1(2, 8), sent_at=d1(2, 9), completed_at=d1(2, 10)).__dict__, "deleted_at": d1(2, 12)}),
    ]
    # fix ids / senders
    for i, e in enumerate(envs):
        e.sender_id = "u1" if i % 2 == 0 else "u2"
        e.id = f"e{i}"
    data = compute_overview(envs, rng, {"u1": "甲", "u2": "乙"})
    t = data["totals"]
    assert t["created"] == 6
    assert t["completed"] == 2 and t["declined"] == 1 and t["voided"] == 1 and t["draft"] == 1 and t["in_progress"] == 1
    k = data["kpis"]
    assert k["completion_rate"] == round(2 / 6, 4)
    assert k["decline_rate"] == round(1 / 6, 4)
    assert k["void_rate"] == round(1 / 6, 4)
    # durations: 3600 (1h), 10800 (3h), pre-period env sent 11-30 23:00 -> completed 12-02 01:00 = 93600s
    assert k["completion_time_sample"] == 3
    assert k["avg_completion_seconds"] == 36000
    assert k["median_completion_seconds"] == 10800
    daily = {d["date"]: d for d in data["daily"]}
    assert len(daily) == 20
    assert daily["2026-12-02"]["created"] == 1
    assert daily["2026-12-02"]["completed"] == 2  # env1 + pre-period env
    assert daily["2026-12-03"]["completed"] == 1
    assert daily["2026-12-04"]["declined"] == 1
    assert daily["2026-12-05"]["voided"] == 1
    by = {r["user_id"]: r for r in data["by_initiator"]}
    assert by["u1"]["created"] == 3 and by["u1"]["completed"] == 1
    assert by["u2"]["created"] == 3 and by["u2"]["completed"] == 1 and by["u2"]["avg_completion_seconds"] == 10800
    assert by["u1"]["name"] == "甲"


def test_r4_ledger_export_and_hash():
    rows = [{"envelope_id": "e1", "title": "合同", "status": "completed", "purged": False, "completed_at": NOW}]
    content, media, filename, manifest = build_ledger(rows, "csv", {"count": 1})
    assert filename == "envelope-ledger.csv"
    assert content.startswith("\ufeff".encode("utf-8"))
    assert manifest["sha256"] == hashlib.sha256(content).hexdigest()
    assert "合同" in content.decode("utf-8-sig")
    content2, _, f2, m2 = build_ledger(rows, "json", {"count": 1})
    assert f2 == "envelope-ledger.json"
    parsed = json.loads(content2)
    assert parsed["manifest"]["format"] == "json" and parsed["rows"][0]["envelope_id"] == "e1"


def test_r4_audit_chain_summary_detects_tampering():
    r0 = {"id": 1, "prev_hash": GENESIS, "hash": "h1", "meta_hash": "m1", "calc_meta_hash": "m1", "expected_prev": GENESIS, "calc_hash": "h1"}
    r1 = {"id": 2, "prev_hash": "h1", "hash": "h2", "meta_hash": "m2", "calc_meta_hash": "m2", "expected_prev": "h1", "calc_hash": "h2"}
    ok = summarize_chain([r0, r1], "w")
    assert ok["valid"] is True and ok["entries"] == 2 and ok["head_hash"] == "h2"
    assert summarize_chain([], "w")["valid"] is True
    broken_prev = [r0, {**r1, "prev_hash": "bad"}]
    res = summarize_chain(broken_prev, "w")
    assert res["valid"] is False and res["first_invalid_id"] == 2 and res["reason"] == "prev_hash_mismatch"
    broken_hash = [{**r0, "hash": "tampered"}]
    assert summarize_chain(broken_hash, "w")["reason"] == "hash_mismatch"
    broken_meta = [{**r0, "meta_hash": "different"}]
    assert summarize_chain(broken_meta, "w")["reason"] == "meta_hash_mismatch"
    # export manifest/checksum
    entries = [{"id": 1, "action": "a", "meta": {"k": 1}}, {"id": 2, "action": "b", "meta": {}}]
    content, media, filename, manifest = build_export(entries, "csv", {"count": 2})
    assert filename == "audit-logs.csv" and manifest["sha256"] == hashlib.sha256(content).hexdigest()
    content_j, media_j, filename_j, manifest_j = build_export(entries, "json", {"count": 2})
    doc = json.loads(content_j)
    assert doc["manifest"]["entries_sha256"] and len(manifest_j["sha256"]) == 64


def _fake_package() -> tuple[bytes, SimpleNamespace, list]:
    events = []
    prev = GENESIS_HASH
    timeline = [
        ("envelope.created", "system", None, {"title": "合同"}),
        ("recipient.consent_accepted", "recipient", "r1", {"body_sha256": "a" * 64, "ip": "127.0.0.1"}),
        ("recipient.intent_recorded", "recipient", "r1", {"intent_version": "intent-v1"}),
        ("recipient.completed", "recipient", "r1", {"role": "signer"}),
        ("evidence.finalized", "system", None, {"artifact_hashes": {}}),
    ]
    for i, (etype, atype, aid, payload) in enumerate(timeline, start=1):
        ts = f"2026-12-20T00:00:0{i}.000Z"
        digest, _ = compute_event_hash(prev, i, etype, ts, payload)
        events.append(SimpleNamespace(seq=i, type=etype, actor_type=atype, actor_id=aid, occurred_at=ts, payload=payload, prev_hash=prev, hash=digest))
        prev = digest
    env = SimpleNamespace(
        id="env-1",
        title="合同",
        status="completed",
        workspace_id="ws-1",
        created_at=NOW - timedelta(hours=2),
        sent_at=NOW - timedelta(hours=1),
        completed_at=NOW,
        voided_at=None,
        expires_at=NOW + timedelta(days=30),
        snapshot_hash="b" * 64,
        disclosure_version_id="d1",
        disclosure_sha256="a" * 64,
        evidence_head_hash=prev,
        evidence_finalized_at=NOW,
        legal_hold=False,
    )
    pkg = build_package(
        envelope=env,
        sender_name="发件人",
        sender_email="s@example.com",
        events=events,
        generated_by={"user_id": "u1", "name": "甲", "email": "u1@example.com"},
        artifacts={"certificate.pdf": b"%PDF-1.4 cert", "combined.pdf": b"%PDF-1.4 combined"},
    )
    return pkg, env, events


def test_r4_evidence_package_roundtrip_and_tamper_detection(tmp_path: Path):
    pkg, env, events = _fake_package()
    result = verify_package_bytes(pkg)
    assert result["valid"] is True, result
    assert result["package_format"] == PACKAGE_FORMAT
    assert result["envelope_id"] == env.id
    assert result["files_verified"] == 3
    assert result["chain"]["valid"] is True and result["chain"]["entries"] == len(events)

    with zipfile.ZipFile(__import__("io").BytesIO(pkg)) as zf:
        names = zf.namelist()
        manifest = json.loads(zf.read("manifest.json"))
        files = {n: zf.read(n) for n in names if n not in {"manifest.json"}}
    assert manifest["chain"]["finalized"] is True
    assert manifest["envelope"]["id"] == "env-1"
    assert set(["events.json", "certificate.pdf", "combined.pdf", "VERIFY.txt", "verify_evidence_package.py"]).issubset(set(names))

    # tamper payload without updating hash
    events_doc = json.loads(files["events.json"])
    events_doc["events"][3]["payload"]["role"] = "approver"
    tampered = dict(files)
    tampered["events.json"] = json.dumps(events_doc, ensure_ascii=False, indent=2).encode("utf-8")
    buf = __import__("io").BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest))
        for n, d in tampered.items():
            zf.writestr(n, d)
    bad = verify_package_bytes(buf.getvalue())
    assert bad["valid"] is False
    assert any("events.json" in e for e in bad["errors"])

    # path traversal rejected
    evil = __import__("io").BytesIO()
    with zipfile.ZipFile(evil, "w") as zf:
        zf.writestr("../evil.txt", b"x")
        zf.writestr("manifest.json", json.dumps({"package_format": PACKAGE_FORMAT}))
    assert verify_package_bytes(evil.getvalue())["valid"] is False
    assert verify_package_bytes(b"not a zip")["valid"] is False

    # bundled standalone verifier agrees on valid & tampered packages
    script = tmp_path / "verify_evidence_package.py"
    script.write_text(VERIFY_SCRIPT, encoding="utf-8")
    good_zip = tmp_path / "good.zip"
    good_zip.write_bytes(pkg)
    proc = subprocess.run([sys.executable, str(script), str(good_zip)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert json.loads(proc.stdout)["valid"] is True
    bad_zip = tmp_path / "bad.zip"
    bad_zip.write_bytes(buf.getvalue())
    proc2 = subprocess.run([sys.executable, str(script), str(bad_zip)], capture_output=True, text=True, timeout=30)
    assert proc2.returncode == 1
    assert json.loads(proc2.stdout)["valid"] is False


def test_r4_self_built_ca_signed_package_and_verification(tmp_path: Path):
    from datetime import datetime, timedelta, timezone

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa
    from cryptography.x509.oid import NameOID

    now = datetime.now(timezone.utc)
    root_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    root_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test Self-Built Root")])
    root_cert = (
        x509.CertificateBuilder()
        .subject_name(root_name)
        .issuer_name(root_name)
        .public_key(root_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .sign(root_key, hashes.SHA256())
    )
    signer_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    signer_cert = (
        x509.CertificateBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Test Signer")]))
        .issuer_name(root_name)
        .public_key(signer_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(root_key, hashes.SHA256())
    )
    root_pem = root_cert.public_bytes(serialization.Encoding.PEM).decode("ascii")
    signer_pem = signer_cert.public_bytes(serialization.Encoding.PEM).decode("ascii")
    digest = lambda pem: hashlib.sha256(pem.encode("ascii")).hexdigest()
    fp = lambda cert: hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()
    ca = {
        "root_cert_pem": root_pem,
        "signer_cert_pem": signer_pem,
        "signer_key": signer_key,
        "root_fingerprint": fp(root_cert),
        "signer_fingerprint": fp(signer_cert),
        "scheme": "RSA-PKCS1v15-SHA256",
        "ca_note": "self-built test CA",
    }
    # build signed package using the same data fixture as above
    _, env, events = _fake_package()
    pkg = build_package(
        envelope=env,
        sender_name="发件人",
        sender_email="s@example.com",
        events=events,
        generated_by={"user_id": "u1", "name": "甲", "email": "u1@example.com"},
        artifacts={"certificate.pdf": b"%PDF-1.4 cert"},
        ca=ca,
    )
    res = verify_package_bytes(pkg)
    assert res["valid"] is True, res
    assert res["files_verified"] == 4
    assert res["signature"]["present"] is True and res["signature"]["valid"] is True
    assert res["signature"]["self_built_ca"] is True
    assert res["signature"]["ca_root_sha256"] == digest(root_pem)
    assert res["signature"]["ca_root_fingerprint_sha256"] == fp(root_cert)
    # tamper signature bytes -> invalid
    import io as _io
    import zipfile as _zip

    with _zip.ZipFile(_io.BytesIO(pkg)) as zf:
        names = zf.namelist()
        parts = {n: zf.read(n) for n in names}
    parts["manifest.sig"] = bytes([parts["manifest.sig"][0] ^ 0xFF]) + parts["manifest.sig"][1:]
    buf = _io.BytesIO()
    with _zip.ZipFile(buf, "w") as zf:
        for n, d in parts.items():
            zf.writestr(n, d)
    bad = verify_package_bytes(buf.getvalue())
    assert bad["valid"] is False and bad["signature"]["valid"] is False
    # tamper signer.pem (replace with root cert) -> chain/file/signature checks fail
    parts2 = dict(parts)
    parts2["manifest.sig"] = (lambda z: z.read("manifest.sig"))(_zip.ZipFile(_io.BytesIO(pkg)))
    parts2["signer.pem"] = root_pem.encode("ascii")
    buf2 = _io.BytesIO()
    with _zip.ZipFile(buf2, "w") as zf:
        for n, d in parts2.items():
            zf.writestr(n, d)
    bad2 = verify_package_bytes(buf2.getvalue())
    assert bad2["valid"] is False and bad2["signature"]["valid"] is False
    # bundled verifier passes on signed package
    script = tmp_path / "verify_evidence_package.py"
    script.write_text(VERIFY_SCRIPT, encoding="utf-8")
    good = tmp_path / "signed.zip"
    good.write_bytes(pkg)
    proc = subprocess.run([sys.executable, str(script), str(good)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    out = json.loads(proc.stdout)
    assert out["valid"] is True and out["signature"]["present"] is True and out["signature"]["valid"] is True
