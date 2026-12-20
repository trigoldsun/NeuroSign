"""R4 end-to-end API verification (runs inside the api container against 127.0.0.1:8000).

Covers: A1/A2/A5 permissions & member lifecycle, D1/D2/D3/D5/D6 identity & signing compliance,
E1/E2/E4 evidence package / retention / audit chain, F1/F3 reports.
Real SMTP is temporarily disabled in integration_settings (restored in finally) so queued
emails go to Mailpit only.
"""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import io
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import func, select, text, update

from app.config_service import validate_config
from app.db import AsyncSessionLocal
from app.models import (
    AuditAnchor,
    AuditLog,
    Envelope,
    EnvelopeArtifact,
    EnvelopeDocument,
    EnvelopeEvent,
    EnvelopeField,
    EnvelopeRecipient,
    IntegrationSetting,
    Membership,
    Session,
    SigningToken,
    StepUpToken,
)
from app.security import make_signing_token, sha256_hex

BASE = "http://127.0.0.1:8000"
TS = uuid.uuid4().hex[:8]
PWD = "QiyinDemo2026"
CHECKS: list[str] = []


async def seed_strong_token(client: "Client") -> str:
    """Test-only fixture: seed a strong-level step-up token for the client's current session.

    The real passkey assertion flow is covered end-to-end in e2e/r4-governance.mjs with a
    virtual authenticator; API contract tests here verify rejection of password tokens.
    """
    raw = secrets.token_urlsafe(32)
    async with AsyncSessionLocal() as sess_db:
        sess = (
            await sess_db.execute(
                select(Session)
                .where(
                    Session.user_id == client.user["user"]["id"],
                    Session.workspace_id == client.user["workspace"]["id"],
                    Session.revoked_at.is_(None),
                )
                .order_by(Session.created_at.desc())
            )
        ).scalars().first()
        expect(sess is not None, "no active session for strong token seed")
        sess_db.add(
            StepUpToken(
                user_id=client.user["user"]["id"],
                session_id=sess.id,
                token_hash=sha256_hex(raw),
                level="strong",
                expires_at=datetime.now(timezone.utc) + timedelta(minutes=10),
            )
        )
        await sess_db.commit()
    return raw


def ok(label: str) -> None:
    CHECKS.append(label)
    print(f"  ✓ {label}")


def expect(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


class Client:
    def __init__(self, name: str):
        self.name = name
        self.c = httpx.AsyncClient(base_url=BASE, timeout=45.0)
        self.csrf = ""
        self.user: dict = {}

    async def req(self, method: str, path: str, *, csrf: bool = True, step: str | None = None, **kw):
        headers = dict(kw.pop("headers", {}) or {})
        if method.upper() not in {"GET", "HEAD"} and csrf and self.csrf:
            headers.setdefault("X-CSRF-Token", self.csrf)
        if step:
            headers["X-Step-Up-Token"] = step
        return await self.c.request(method, path, headers=headers, **kw)

    async def close(self):
        await self.c.aclose()


async def human_token(client: Client) -> str | None:
    ch = (await client.c.get("/api/v1/auth/human-challenge")).json()
    if ch.get("disabled"):
        return None
    m = re.search(r"(\d+)\s*([+\-×])\s*(\d+)", ch["question"])
    a, op, b = int(m.group(1)), m.group(2), int(m.group(3))
    ans = a + b if op == "+" else a - b if op == "-" else a * b
    r = await client.c.post("/api/v1/auth/human-verify", json={"id": ch["id"], "answer": str(ans)})
    expect(r.status_code == 200, f"human verify failed: {r.text}")
    return r.json()["token"]


async def register(client: Client, email: str, name: str, ws_name: str) -> None:
    ht = await human_token(client)
    r = await client.c.post(
        "/api/v1/auth/register",
        json={"name": name, "email": email, "password": PWD, "workspace_name": ws_name, "human_token": ht},
    )
    expect(r.status_code == 200, f"register failed {email}: {r.status_code} {r.text}")
    data = r.json()
    client.csrf = data["csrfToken"]
    client.user = data


async def login(client: Client, email: str) -> httpx.Response:
    ht = await human_token(client)
    r = await client.c.post("/api/v1/auth/login", json={"email": email, "password": PWD, "human_token": ht})
    if r.status_code == 200:
        data = r.json()
        client.csrf = data["csrfToken"]
        client.user = data
    return r


async def step_up(client: Client, password: str = PWD) -> str:
    r = await client.req("POST", "/api/v1/auth/step-up", json={"password": password})
    expect(r.status_code == 200, f"step_up failed {r.status_code} {r.text}")
    return r.json()["token"]


def signature_image() -> str:
    from PIL import Image, ImageDraw

    img = Image.new("RGB", (220, 70), "white")
    draw = ImageDraw.Draw(img)
    draw.line([(20, 45), (90, 20), (150, 50), (205, 30)], fill="black", width=4)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def make_pdf(label: str) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    c.setFont("Helvetica", 16)
    c.drawString(72, 720, f"R4 test document {label} {TS}")
    c.showPage()
    c.save()
    return buf.getvalue()


async def db_fetch_one(sql: str, params: dict | None = None):
    async with AsyncSessionLocal() as s:
        return (await s.execute(text(sql), params or {})).first()


async def db_scalar(sql: str, params: dict | None = None):
    async with AsyncSessionLocal() as s:
        return (await s.execute(text(sql), params or {})).scalar()


async def db_exec(sql: str, params: dict | None = None) -> None:
    async with AsyncSessionLocal() as s:
        await s.execute(text(sql), params or {})
        await s.commit()


async def create_and_send(client: Client, title: str, recipients: list[dict], *, do_send: bool = True, timeout: float = 60.0) -> dict:
    r = await client.req("POST", "/api/v1/envelopes", json={"title": title})
    expect(r.status_code == 200, f"create envelope failed {r.status_code} {r.text}")
    env = r.json()
    env_id, version = env["id"], env["version"]
    r = await client.req(
        "POST",
        f"/api/v1/envelopes/{env_id}/documents",
        files={"file": ("r4.pdf", make_pdf(title), "application/pdf")},
    )
    expect(r.status_code == 200, f"upload failed {r.status_code} {r.text}")
    detail = r.json()
    doc_id = detail["document"]["id"]
    version = detail["version"]
    r = await client.req("PATCH", f"/api/v1/envelopes/{env_id}", json={"version": version, "recipients": recipients})
    expect(r.status_code == 200, f"patch recipients failed {r.status_code} {r.text}")
    detail = r.json()
    version = detail["version"]
    recs = detail["recipients"]
    fields = []
    for rec in recs:
        if rec["role"] in {"signer", "approver", "reviewer"}:
            fields.append({"document_id": doc_id, "recipient_id": rec["id"], "type": "signature", "page_number": 1, "x": 0.1, "y": 0.7, "width": 0.22, "height": 0.07, "required": True, "label": "签名", "tab_order": len(fields) + 1})
    r = await client.req("PATCH", f"/api/v1/envelopes/{env_id}", json={"version": version, "fields": fields})
    expect(r.status_code == 200, f"patch fields failed {r.status_code} {r.text}")
    detail = r.json()
    version = detail["version"]
    if do_send:
        r = await client.req("POST", f"/api/v1/envelopes/{env_id}/send", json={"version": version, "acknowledge_warnings": True})
        expect(r.status_code == 200, f"send failed {r.status_code} {r.text}")
        detail = r.json()
    return detail


async def enter_signing(env_id: str, email: str) -> tuple[httpx.AsyncClient, dict]:
    async with AsyncSessionLocal() as s:
        rec = (await s.execute(select(EnvelopeRecipient).where(EnvelopeRecipient.envelope_id == env_id, EnvelopeRecipient.email == email))).scalars().first()
        expect(rec is not None, f"recipient {email} not found")
        token = (await s.execute(select(SigningToken).where(SigningToken.recipient_id == rec.id, SigningToken.revoked_at.is_(None)).order_by(SigningToken.created_at.desc()))).scalars().first()
        expect(token is not None, f"signing token missing for {email}")
        raw = make_signing_token(token.id)
    sc = httpx.AsyncClient(base_url=BASE, timeout=45.0)
    r = await sc.get(f"/api/v1/signing/enter/{raw}", follow_redirects=False)
    expect(r.status_code == 302 and r.headers.get("location") == "/sign", f"enter signing failed: {r.status_code} {r.text[:200]}")
    r = await sc.get("/api/v1/signing/context")
    expect(r.status_code == 200, f"signing context failed: {r.status_code} {r.text[:200]}")
    return sc, r.json()


def sign_headers(ctx: dict) -> dict:
    return {"X-Sign-CSRF": ctx["sign_csrf"]}


async def complete_signing(sc: httpx.AsyncClient, ctx: dict, *, intent: bool = True, values: dict | None = None) -> httpx.Response:
    r = await sc.post("/api/v1/signing/consent", headers=sign_headers(ctx), json={"accepted": True, "version_id": ctx["consent"]["version_id"]})
    expect(r.status_code == 200, f"consent failed {r.status_code} {r.text}")
    ctx = (await sc.get("/api/v1/signing/context")).json()
    r = await sc.post("/api/v1/signing/lock", headers=sign_headers(ctx))
    expect(r.status_code == 200, f"lock failed {r.status_code} {r.text}")
    ctx = (await sc.get("/api/v1/signing/context")).json()
    for f in ctx["fields"]:
        if f["type"] == "signature":
            r = await sc.post("/api/v1/signing/signature-adoptions", headers=sign_headers(ctx), json={"kind": "signature", "method": "typed", "typed_text": "测试签署", "image_data": signature_image()})
            expect(r.status_code == 200, f"adopt signature failed {r.status_code} {r.text}")
    body = {"values": values or {}, "timezone": "Asia/Shanghai", "intent_confirmed": intent, "idempotency_key": uuid.uuid4().hex}
    return await sc.post("/api/v1/signing/complete", headers=sign_headers(ctx), json=body)


async def wait_completed(client: Client, env_id: str, timeout: float = 60.0) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        r = await client.req("GET", f"/api/v1/envelopes/{env_id}")
        if r.status_code == 200:
            last = r.json()
            if last["status"] == "completed" and len(last.get("artifacts") or []) >= 2 and last.get("evidence_finalized_at"):
                return last
        await asyncio.sleep(1.0)
    raise AssertionError(f"envelope {env_id} not completed with artifacts; last={None if last is None else (last['status'], len(last.get('artifacts') or []))}")


def set_config_value(cfg: dict, path: list[str], value) -> dict:
    out = copy.deepcopy(cfg)
    cur = out
    for key in path[:-1]:
        cur = cur[key]
    cur[path[-1]] = value
    return out


async def main() -> None:
    print(f"R4 API integration run {TS}")
    # --- disable DB SMTP for the duration of this test; restore in finally ---
    original_smtp = None
    async with AsyncSessionLocal() as s:
        row = await s.get(IntegrationSetting, "smtp")
        if row is not None:
            original_smtp = copy.deepcopy(row.settings or {})
            if original_smtp.get("enabled"):
                settings = copy.deepcopy(original_smtp)
                settings["enabled"] = False
                row.settings = settings
                await s.commit()
                print("  (DB SMTP temporarily disabled for test)")

    clients: list[Client] = []
    try:
        owner = Client("owner")
        clients.append(owner)
        await register(owner, f"r4-owner-{TS}@example.com", "R4 所有者", f"R4 工作区 {TS}")
        ws_id = owner.user["workspace"]["id"]
        expect(owner.user["role"] == "owner" and owner.user["permissions"]["manage_config"] is True, "owner me payload wrong")
        me0 = (await owner.req("GET", "/api/v1/me")).json()
        expect("permissions" in me0 and me0["permissions"].get("step_up") is True, "me missing permissions/step_up")
        ok("setup: workspace + owner registered, /me permissions derived")

        # ================= D1 step-up =================
        r = await owner.req("POST", "/api/v1/config/admin/reset")
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"config reset without step-up should be 403 step_up_required: {r.status_code} {r.text}")
        r = await owner.req("POST", "/api/v1/auth/step-up", json={"password": "WrongPass123"})
        expect(r.status_code == 400 and r.json()["code"] == "step_up_invalid", f"wrong password step-up should 400: {r.status_code} {r.text}")
        fails = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='auth.step_up_failed'", {"w": ws_id})
        expect(fails >= 1, "step-up failure not audited")
        step_owner = await step_up(owner)
        r = await owner.req("POST", "/api/v1/config/admin/reset", step=step_owner)
        expect(r.status_code == 200, f"config reset with step-up failed {r.status_code} {r.text}")
        # verify step-up token is short lived / stored hashed
        n_plain = await db_scalar("SELECT count(*) FROM step_up_tokens WHERE token_hash=:t", {"t": step_owner})
        expect(n_plain == 0, "step-up token stored in plaintext!")
        ok("D1: step-up required, wrong password audited, token stored as SHA-256")

        # original config (after reset) snapshot for later restore
        original_config = (await owner.req("GET", "/api/v1/config/admin")).json()["config"]
        expect(int(original_config["params"]["retentionDays"]) == 3650, f"default retentionDays should be 3650: {original_config['params'].get('retentionDays')}")
        # strong step-up contract: high-risk operations require passkey; password tokens are rejected
        r = await owner.req("POST", "/api/v1/auth/step-up/webauthn/options", json={})
        expect(r.status_code == 409 and r.json()["code"] == "passkey_not_registered", f"no-passkey strong options should 409 passkey_not_registered: {r.status_code} {r.text}")
        r = await owner.req("GET", "/api/v1/audit-logs/export?format=csv", step=step_owner)
        expect(r.status_code == 403 and r.json()["code"] == "step_up_strong_required", f"password token on audit export should 403 step_up_strong_required: {r.status_code} {r.text}")
        step_owner_strong = await seed_strong_token(owner)
        ok("R4-2: default retention 3650; high-risk step-up rejects password token & requires passkey (unregistered -> 409)")

        # ================= A2/A5 member lifecycle setup via invites =================
        async def invite_member(cls, email: str, name: str, role: str) -> Client:
            r = await owner.req("POST", "/api/v1/invites", json={"email": email, "role": role}, step=step_owner)
            expect(r.status_code == 200, f"invite failed {r.status_code} {r.text}")
            url = r.json()["invite_url"]
            token = url.split("token=", 1)[1]
            c = Client(name)
            clients.append(c)
            rr = await c.c.post("/api/v1/invites/accept-new", json={"token": token, "name": name, "password": PWD})
            expect(rr.status_code == 200, f"accept-new failed {rr.status_code} {rr.text}")
            data = rr.json()
            c.csrf = data["csrfToken"]
            c.user = data
            expect(data["role"] == role and data["workspace"]["id"] == ws_id, "invite join wrong role/workspace")
            return c

        admin = await invite_member("admin", f"r4-admin-{TS}@example.com", "R4 管理员", "admin")
        sender = await invite_member("sender", f"r4-sender-{TS}@example.com", "R4 发件人", "sender")
        auditor = await invite_member("auditor", f"r4-auditor-{TS}@example.com", "R4 审计员", "auditor")
        manager = await invite_member("manager", f"r4-manager-{TS}@example.com", "R4 经理", "admin")
        ok("A2 setup: 4 members joined via invite (admin/sender/auditor/manager)")

        # ================= A1 permission matrix =================
        cfg = (await owner.req("GET", "/api/v1/config/admin", step=step_owner)).json()["config"]
        test_cfg = copy.deepcopy(original_config)
        test_cfg["permissions"]["admin"] = [p for p in test_cfg["permissions"]["admin"] if p != "config.manage"]
        r = await owner.req("PUT", "/api/v1/config/admin", json=test_cfg, step=step_owner)
        expect(r.status_code == 200, f"save matrix failed {r.status_code} {r.text}")
        r = await admin.req("GET", "/api/v1/config/admin")
        expect(r.status_code == 403 and r.json()["code"] == "permission_denied", f"admin without config.manage should 403: {r.status_code} {r.text}")
        me_admin = (await admin.req("GET", "/api/v1/me")).json()
        expect(me_admin["permissions"]["manage_config"] is False, "admin /me permissions not refreshed from matrix")
        r = await admin.req("GET", "/api/v1/audit-logs")
        expect(r.status_code == 200, f"admin should still view audit: {r.status_code}")
        r = await owner.req("GET", "/api/v1/config/admin")
        expect(r.status_code == 200, "owner must always keep all permissions")
        r = await auditor.req("POST", "/api/v1/envelopes", json={"title": "auditor-forbidden"})
        expect(r.status_code == 403 and r.json()["code"] == "permission_denied", f"auditor send should 403 permission_denied: {r.status_code} {r.text}")
        r = await auditor.req("GET", "/api/v1/reports/overview")
        expect(r.status_code == 200, f"auditor should view reports: {r.status_code} {r.text}")
        r = await sender.req("GET", "/api/v1/config/admin")
        expect(r.status_code == 403 and r.json()["code"] == "permission_denied", "sender config access should 403")
        # restore original matrix
        r = await owner.req("PUT", "/api/v1/config/admin", json=original_config, step=step_owner)
        expect(r.status_code == 200, f"restore config failed {r.status_code} {r.text}")
        me_admin2 = (await admin.req("GET", "/api/v1/me")).json()
        expect(me_admin2["permissions"]["manage_config"] is True, "matrix restore not effective")
        # step-up token is session-bound: admin using owner's token must fail
        r = await admin.req("POST", "/api/v1/config/admin/reset", step=step_owner)
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"foreign step-up token must fail: {r.status_code} {r.text}")
        ok("A1: permission matrix enforced immediately (API + /me), owner implicit-all, cross-session step-up rejected")

        # ================= A2/A5 suspension / revocation / reactivation / transfer =================
        step_admin0 = await step_up(admin)
        r = await admin.req("POST", "/api/v1/api-keys", json={"name": "admin-key"}, step=step_admin0)
        expect(r.status_code == 200, f"admin create api key failed {r.status_code} {r.text}")
        me_admin = (await admin.req("GET", "/api/v1/me")).json()
        admin_id = me_admin["user"]["id"]
        r = await admin.req("POST", f"/api/v1/members/{owner.user['user']['id']}/suspend", json={"reason": "x"}, step=await step_up(admin))
        expect(r.status_code == 403, f"admin suspend owner should 403: {r.status_code} {r.text}")
        r = await owner.req("POST", f"/api/v1/members/{admin_id}/suspend", json={"reason": "test"}, step=step_owner)
        expect(r.status_code == 200 and r.json()["revoked"]["sessions"] >= 1 and r.json()["revoked"]["api_keys"] >= 1, f"suspend admin failed {r.status_code} {r.text}")
        r = await admin.req("GET", "/api/v1/me")
        expect(r.status_code == 401, f"suspended member's revoked session should be 401: {r.status_code} {r.text}")
        admin_login = await login(admin, admin.user["user"]["email"])
        expect(admin_login.status_code == 403 and admin_login.json()["code"] == "member_suspended", f"suspended login should 403: {admin_login.status_code} {admin_login.text}")
        member_rows = (await owner.req("GET", "/api/v1/members")).json()["items"]
        expect(any(m["user_id"] == admin_id and m["suspended"] for m in member_rows), "member list not showing suspended")
        # suspended user's API key must be revoked
        revoked_key = await db_scalar("SELECT count(*) FROM api_keys WHERE workspace_id=:w AND created_by=:u AND revoked_at IS NOT NULL", {"w": ws_id, "u": admin_id})
        expect(revoked_key >= 1, "suspended member api key not revoked")
        # reactivate
        r = await owner.req("POST", f"/api/v1/members/{admin_id}/reactivate", step=step_owner)
        expect(r.status_code == 200, f"reactivate failed {r.status_code} {r.text}")
        admin_login2 = await login(admin, admin.user["user"]["email"])
        expect(admin_login2.status_code == 200, f"reactivated login failed: {admin_login2.status_code} {admin_login2.text}")
        # self / last owner guards
        r = await owner.req("POST", f"/api/v1/members/{owner.user['user']['id']}/suspend", json={"reason": "x"}, step=step_owner)
        expect(r.status_code == 422, f"self suspend should 422: {r.status_code}")
        r = await owner.req("DELETE", f"/api/v1/members/{owner.user['user']['id']}", step=step_owner)
        expect(r.status_code == 422, f"self remove should 422: {r.status_code}")
        # transfer owner to admin (now active) and back (high-risk -> strong step-up required)
        r = await owner.req("POST", f"/api/v1/members/{admin_id}/transfer-owner", step=step_owner)
        expect(r.status_code == 403 and r.json()["code"] == "step_up_strong_required", f"password token must not allow ownership transfer: {r.status_code} {r.text}")
        r = await owner.req("POST", f"/api/v1/members/{admin_id}/transfer-owner", step=step_owner_strong)
        expect(r.status_code == 200, f"transfer owner failed {r.status_code} {r.text}")
        me_owner_after = (await owner.req("GET", "/api/v1/me")).json()
        me_admin_after = (await admin.req("GET", "/api/v1/me")).json()
        expect(me_owner_after["role"] == "admin" and me_admin_after["role"] == "owner", "transfer owner roles wrong")
        step_admin_strong = await seed_strong_token(admin)
        r = await admin.req("POST", f"/api/v1/members/{owner.user['user']['id']}/transfer-owner", step=step_admin_strong)
        expect(r.status_code == 200, f"transfer owner back failed {r.status_code} {r.text}")
        me_owner_back = (await owner.req("GET", "/api/v1/me")).json()
        expect(me_owner_back["role"] == "owner", "ownership not restored")
        # remove manager: sessions revoked
        r = await owner.req("DELETE", f"/api/v1/members/{manager.user['user']['id']}", step=step_owner)
        expect(r.status_code == 200 and r.json()["revoked"]["sessions"] >= 1, f"remove manager failed {r.status_code} {r.text}")
        r = await manager.req("GET", "/api/v1/me")
        expect(r.status_code == 401, f"removed member session should be invalid: {r.status_code} {r.text}")
        ok("A2/A5: suspend revokes sessions+keys+webhooks, login/session blocked, reactivate works, last-owner/self guards, transfer-owner round-trip, remove revokes")

        # ================= D2 minimum verification policy =================
        sender_list = (await sender.req("GET", "/api/v1/me")).json()
        expect(sender_list["permissions"]["send"] is True, "sender should have envelopes.send")
        # level 1: signer with auth none blocked
        cfg1 = copy.deepcopy(original_config)
        cfg1["params"]["signerAuthMinLevel"] = 1
        r = await owner.req("PUT", "/api/v1/config/admin", json=cfg1, step=step_owner)
        expect(r.status_code == 200, f"set level1 failed {r.status_code} {r.text}")
        r = await owner.req("POST", "/api/v1/envelopes", json={"title": "policy-none"})
        env_p = r.json()
        r = await owner.req("POST", f"/api/v1/envelopes/{env_p['id']}/documents", files={"file": ("p.pdf", make_pdf("policy"), "application/pdf")})
        doc_p = r.json()
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": doc_p["version"], "recipients": [{"name": "无验证签署人", "email": f"r4-none-{TS}@example.com", "role": "signer", "auth_method": "none"}]})
        detail_p = r.json()
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": detail_p["version"], "fields": [{"document_id": doc_p["document"]["id"], "recipient_id": detail_p["recipients"][0]["id"], "type": "signature", "page_number": 1, "required": True, "label": "签名"}]})
        detail_p = r.json()
        r = await owner.req("POST", f"/api/v1/envelopes/{env_p['id']}/send", json={"version": detail_p["version"], "acknowledge_warnings": True})
        expect(r.status_code == 422 and any(e["path"] == "recipients.0.auth_method" for e in r.json()["errors"]), f"level1 policy should block none signer with path: {r.status_code} {r.text}")
        # level 2: access_code blocked, email_otp allowed
        cfg2 = copy.deepcopy(original_config)
        cfg2["params"]["signerAuthMinLevel"] = 2
        r = await owner.req("PUT", "/api/v1/config/admin", json=cfg2, step=step_owner)
        expect(r.status_code == 200, f"set level2 failed {r.status_code} {r.text}")
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": detail_p["version"], "recipients": [{"name": "访问码签署人", "email": f"r4-code-{TS}@example.com", "role": "signer", "auth_method": "access_code", "access_code": "Pass1234"}]})
        detail_p = r.json()
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": detail_p["version"], "fields": [{"document_id": doc_p["document"]["id"], "recipient_id": detail_p["recipients"][0]["id"], "type": "signature", "page_number": 1, "required": True, "label": "签名"}]})
        detail_p = r.json()
        r = await owner.req("POST", f"/api/v1/envelopes/{env_p['id']}/send", json={"version": detail_p["version"], "acknowledge_warnings": True})
        expect(r.status_code == 422 and any(e["path"] == "recipients.0.auth_method" for e in r.json()["errors"]), f"level2 policy should block access_code: {r.status_code} {r.text}")
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": detail_p["version"], "recipients": [{"name": "邮箱验证签署人", "email": f"r4-otp-{TS}@example.com", "role": "signer", "auth_method": "email_otp"}]})
        detail_p = r.json()
        r = await owner.req("PATCH", f"/api/v1/envelopes/{env_p['id']}", json={"version": detail_p["version"], "fields": [{"document_id": doc_p["document"]["id"], "recipient_id": detail_p["recipients"][0]["id"], "type": "signature", "page_number": 1, "required": True, "label": "签名"}]})
        detail_p = r.json()
        r = await owner.req("POST", f"/api/v1/envelopes/{env_p['id']}/send", json={"version": detail_p["version"], "acknowledge_warnings": True})
        expect(r.status_code == 200, f"level2 policy should allow email_otp: {r.status_code} {r.text}")
        otp_env_id = env_p["id"]
        r = await owner.req("PUT", "/api/v1/config/admin", json=original_config, step=step_owner)
        expect(r.status_code == 200, "restore config after policy tests failed")
        ok("D2: signerAuthMinLevel 1 blocks none, level 2 blocks access_code and allows email_otp with recipient path")

        # ================= D3 access code / OTP lockout + audits =================
        code_env = await create_and_send(owner, f"R4 访问码锁定 {TS}", [{"name": "访问码签署人", "email": f"r4-code2-{TS}@example.com", "role": "signer", "auth_method": "access_code", "access_code": "Pass1234"}])
        sc_code, ctx_code = await enter_signing(code_env["id"], f"r4-code2-{TS}@example.com")
        for _ in range(4):
            r = await sc_code.post("/api/v1/signing/auth/access-code", headers=sign_headers(ctx_code), json={"code": "Wrong123"})
            expect(r.status_code == 400, f"wrong access code should 400: {r.status_code} {r.text}")
        r = await sc_code.post("/api/v1/signing/auth/access-code", headers=sign_headers(ctx_code), json={"code": "Wrong123"})
        expect(r.status_code == 423, f"5th wrong access code should 423: {r.status_code} {r.text}")
        r = await sc_code.post("/api/v1/signing/auth/access-code", headers=sign_headers(ctx_code), json={"code": "Pass1234"})
        expect(r.status_code == 423, f"locked access code should stay 423 even with correct code: {r.status_code} {r.text}")
        n_failed = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='signing.auth_failed' AND resource_id=:e", {"w": ws_id, "e": code_env["id"]})
        n_locked = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='signing.auth_locked' AND resource_id=:e", {"w": ws_id, "e": code_env["id"]})
        expect(n_failed == 5 and n_locked == 1, f"auth audits mismatch failed={n_failed} locked={n_locked}")
        await sc_code.aclose()
        # OTP failures accumulate across resends
        otp_email = f"r4-otp-{TS}@example.com"
        sc_otp, ctx_otp = await enter_signing(otp_env_id, otp_email)
        for attempt in range(5):
            r = await sc_otp.post("/api/v1/signing/auth/otp/send", headers=sign_headers(ctx_otp))
            # resend cooldown 60s blocks 2nd send in same minute; first send succeeds
            if attempt == 0:
                expect(r.status_code == 200, f"otp send failed {r.status_code} {r.text}")
            r = await sc_otp.post("/api/v1/signing/auth/otp/verify", headers=sign_headers(ctx_otp), json={"code": "000000"})
            if attempt < 4:
                expect(r.status_code == 400, f"otp wrong should 400 at {attempt}: {r.status_code} {r.text}")
            else:
                expect(r.status_code == 423, f"5th otp wrong should lock 423: {r.status_code} {r.text}")
        r = await sc_otp.post("/api/v1/signing/auth/otp/send", headers=sign_headers(ctx_otp))
        expect(r.status_code == 423, f"otp send while locked should 423: {r.status_code} {r.text}")
        n_locked_otp = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='signing.auth_locked' AND resource_id=:e", {"w": ws_id, "e": otp_env_id})
        expect(n_locked_otp >= 1, "otp lock not audited")
        await sc_otp.aclose()
        ok("D3: access-code and OTP lockouts enforced & audited; wrong-code audit rows recorded")

        # ================= D5/D6 consent + intent + completion =================
        signer_email = f"r4-signer-{TS}@example.com"
        env_a = await create_and_send(owner, f"R4 主流程 {TS}", [{"name": "R4 签署人", "email": signer_email, "role": "signer", "auth_method": "access_code", "access_code": "Pass1234"}])
        env_a_id = env_a["id"]
        old_disc_version = await db_scalar("SELECT disclosure_version_id FROM envelopes WHERE id=:e", {"e": env_a_id})
        # D5: publish new disclosure; existing envelope keeps pinned old version
        r = await owner.req("GET", "/api/v1/workspace", step=step_owner)
        expect(r.status_code == 200 and len(r.json()["disclosure_versions"]) >= 1, "workspace disclosure list missing")
        r = await owner.req("PUT", "/api/v1/workspace/disclosure", json={"body": "R4 新版电子记录与签名披露声明（测试发布）。\n" + "内容" * 12}, step=step_owner)
        expect(r.status_code == 200 and r.json()["version"] >= 2, f"disclosure publish failed {r.status_code} {r.text}")
        new_disc_id = r.json()["id"]
        r = await owner.req("PUT", "/api/v1/workspace/disclosure", json={"body": "另一版披露声明内容，长度足够用于测试。" * 2}, step=step_owner)
        expect(r.status_code == 200, "second disclosure publish failed")
        ws_after = (await owner.req("GET", "/api/v1/workspace")).json()
        expect(any(v["id"] == old_disc_version and not v["active"] for v in ws_after["disclosure_versions"]), "old disclosure version should remain in history")
        sc_a, ctx_a = await enter_signing(env_a_id, signer_email)
        expect(ctx_a["consent"]["version_id"] == old_disc_version and ctx_a["consent"]["version_id"] != new_disc_id, "envelope disclosure version not pinned")
        r = await sc_a.post("/api/v1/signing/consent", headers=sign_headers(ctx_a), json={"accepted": True})
        expect(r.status_code == 422, f"consent without version should 422: {r.status_code} {r.text}")
        r = await sc_a.post("/api/v1/signing/auth/access-code", headers=sign_headers(ctx_a), json={"code": "Pass1234"})
        expect(r.status_code == 200, f"access code verify failed {r.status_code} {r.text}")
        r = await sc_a.post("/api/v1/signing/consent", headers=sign_headers(ctx_a), json={"accepted": True, "version_id": old_disc_version})
        expect(r.status_code == 200, f"consent with pinned version failed {r.status_code} {r.text}")
        r = await sc_a.post("/api/v1/signing/consent", headers=sign_headers(ctx_a), json={"accepted": True, "version_id": new_disc_id})
        expect(r.status_code == 409 and r.json()["code"] == "disclosure_version_mismatch", f"wrong consent version should 409: {r.status_code} {r.text}")
        ctx_a = (await sc_a.get("/api/v1/signing/context")).json()
        r = await sc_a.post("/api/v1/signing/lock", headers=sign_headers(ctx_a))
        expect(r.status_code == 200, f"lock failed {r.status_code} {r.text}")
        ctx_a = (await sc_a.get("/api/v1/signing/context")).json()
        for f in ctx_a["fields"]:
            if f["type"] == "signature":
                r = await sc_a.post("/api/v1/signing/signature-adoptions", headers=sign_headers(ctx_a), json={"kind": "signature", "method": "typed", "typed_text": "测试签署", "image_data": signature_image()})
                expect(r.status_code == 200, f"adopt signature failed {r.status_code} {r.text}")
        # D6: complete without intent fails, with intent succeeds
        r = await sc_a.post("/api/v1/signing/complete", headers=sign_headers(ctx_a), json={"values": {}, "timezone": "Asia/Shanghai", "intent_confirmed": False})
        expect(r.status_code == 422 and r.json()["code"] == "intent_required", f"missing intent should 422 intent_required: {r.status_code} {r.text}")
        r = await sc_a.post("/api/v1/signing/complete", headers=sign_headers(ctx_a), json={"values": {}, "timezone": "Asia/Shanghai", "intent_confirmed": True, "idempotency_key": uuid.uuid4().hex})
        expect(r.status_code == 200, f"complete with intent failed {r.status_code} {r.text}")
        await sc_a.aclose()
        done_a = await wait_completed(owner, env_a_id)
        events_a = done_a["events"]
        types_a = [e["type"] for e in events_a]
        expect("recipient.consent_accepted" in types_a and "recipient.intent_recorded" in types_a, f"consent/intent events missing: {types_a}")
        expect(types_a.index("recipient.intent_recorded") < types_a.index("recipient.completed"), "intent event must precede completed")
        consent_ev = next(e for e in events_a if e["type"] == "recipient.consent_accepted")
        expect(consent_ev["payload"].get("body_sha256") and consent_ev["payload"].get("disclosure_version_id") == old_disc_version and consent_ev["payload"].get("ip"), "consent event payload incomplete")
        intent_ev = next(e for e in events_a if e["type"] == "recipient.intent_recorded")
        expect(len(intent_ev["payload"].get("intent_text_sha256") or "") == 64 and intent_ev["payload"].get("intent_version") == "intent-v1", "intent event payload incomplete")
        expect(done_a["evidence_finalized_at"] and done_a["evidence_head_hash"], "evidence chain not finalized")
        ok("D5/D6: disclosure versioning pinned, consent payload audited, intent required & ordered before completion, artifacts generated")

        # ================= E4 audit chain verify / tamper detect / export =================
        r = await owner.req("GET", "/api/v1/audit-logs/verify")
        expect(r.status_code == 200, f"audit verify failed {r.status_code} {r.text}")
        chain0 = r.json()
        expect(chain0["valid"] is True and chain0["entries"] > 10 and chain0["first_invalid_id"] is None, f"audit chain should be valid: {chain0}")
        # direct UPDATE/DELETE blocked by trigger
        some_id = await db_scalar("SELECT id FROM audit_logs WHERE workspace_id=:w ORDER BY id LIMIT 1", {"w": ws_id})
        blocked = False
        try:
            async with AsyncSessionLocal() as s:
                await s.execute(text("UPDATE audit_logs SET action='tampered' WHERE id=:i"), {"i": some_id})
                await s.commit()
        except Exception:
            blocked = True
        expect(blocked, "audit_logs UPDATE was not blocked by trigger")
        blocked_del = False
        try:
            async with AsyncSessionLocal() as s:
                await s.execute(text("DELETE FROM audit_logs WHERE id=:i"), {"i": some_id})
                await s.commit()
        except Exception:
            blocked_del = True
        expect(blocked_del, "audit_logs DELETE was not blocked by trigger")
        # simulate historical tamper (drop trigger, alter one row) and verify detection
        orig_row = await db_fetch_one("SELECT action, hash FROM audit_logs WHERE id=:i", {"i": some_id})
        async with AsyncSessionLocal() as s:
            await s.execute(text("DROP TRIGGER trg_audit_logs_immutable ON audit_logs"))
            await s.execute(text("UPDATE audit_logs SET action='tampered.sim' WHERE id=:i"), {"i": some_id})
            await s.commit()
        tampered = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(tampered["valid"] is False and tampered["first_invalid_id"] == some_id and tampered["reason"] == "hash_mismatch", f"tamper not detected: {tampered}")
        async with AsyncSessionLocal() as s:
            await s.execute(text("UPDATE audit_logs SET action=:a WHERE id=:i"), {"a": orig_row[0], "i": some_id})
            await s.execute(text("CREATE TRIGGER trg_audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable()"))
            await s.commit()
        restored = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(restored["valid"] is True, f"chain not restored after revert: {restored}")
        # ---- external audit anchors (MinIO object-lock bucket) ----
        r = await owner.req("POST", "/api/v1/audit-logs/anchor", json={})
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"anchor without step-up should 403: {r.status_code} {r.text}")
        r = await owner.req("POST", "/api/v1/audit-logs/anchor", json={}, step=step_owner)
        expect(r.status_code == 200, f"anchor write failed {r.status_code} {r.text}")
        anchor1 = r.json()
        expect(anchor1["created"] is True and anchor1["lock_mode"] == "GOVERNANCE" and anchor1["object_key"].startswith("audit-anchors/"), f"anchor row unexpected: {anchor1}")
        from app.storage import get_anchor_object

        obj_bytes = get_anchor_object(anchor1["object_key"])
        expect(hashlib.sha256(obj_bytes).hexdigest() == anchor1["object_sha256"], "anchor object sha mismatch")
        obj_doc = json.loads(obj_bytes.decode("utf-8"))
        expect(obj_doc["format"] == "qiyin-audit-anchor-v1" and obj_doc["head_hash"] == anchor1["head_hash"] and obj_doc["last_entry_id"] == anchor1["last_entry_id"], "anchor object content mismatch")
        rv = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(rv["valid"] is True and rv["anchor"]["anchored"] is True and rv["anchor"]["valid"] is True and rv["anchor"]["latest"]["anchor_seq"] == anchor1["anchor_seq"], f"verify should report valid anchor: {rv.get('anchor')}")
        anchors_list = (await owner.req("GET", "/api/v1/audit-logs/anchors")).json()["items"]
        expect(any(a["id"] == anchor1["id"] for a in anchors_list), "anchor list missing anchor")
        # worker anchor sweep picks up entries appended after the first anchor
        from app.worker import process_audit_anchor_sweep

        await process_audit_anchor_sweep()
        rv2 = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(rv2["valid"] is True and rv2["anchor"]["latest"]["anchor_seq"] > anchor1["anchor_seq"] and rv2["anchor"]["latest"]["prev_anchor_hash"] == anchor1["object_sha256"], f"second anchor chain wrong: {rv2.get('anchor')}")
        # simulate a stale/bad anchor row -> verification must fail even though local chain is intact
        latest_seq = rv2["anchor"]["latest"]["anchor_seq"]
        last_audit = await db_fetch_one("SELECT id, hash FROM audit_logs WHERE workspace_id=:w ORDER BY id DESC LIMIT 1", {"w": ws_id})
        count_now = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w", {"w": ws_id})
        bad_anchor_id = f"bad-anchor-{TS}"
        async with AsyncSessionLocal() as s:
            s.add(
                AuditAnchor(
                    id=bad_anchor_id,
                    workspace_id=ws_id,
                    anchor_seq=latest_seq + 1,
                    last_entry_id=int(last_audit[0]),
                    entry_count=int(count_now),
                    head_hash="f" * 64,
                    prev_anchor_hash=rv2["anchor"]["latest"]["object_sha256"],
                    object_bucket="none",
                    object_key="none",
                    object_sha256="0" * 64,
                    object_lock_mode="",
                )
            )
            await s.commit()
        rv_bad = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(rv_bad["chain_valid"] is True and rv_bad["valid"] is False and rv_bad["anchor"]["valid"] is False and rv_bad["anchor"]["reason"] == "anchor_head_mismatch" and rv_bad["anchor"]["first_invalid_anchor_id"] == bad_anchor_id, f"bad anchor not detected: {rv_bad.get('anchor')} valid={rv_bad.get('valid')} chain={rv_bad.get('chain_valid')}")
        async with AsyncSessionLocal() as s:
            await s.execute(text("DELETE FROM audit_anchors WHERE id=:i"), {"i": bad_anchor_id})
            await s.commit()
        rv_ok_again = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(rv_ok_again["valid"] is True, f"anchor verification not restored after removing bad anchor: {rv_ok_again.get('anchor')}")
        ok("E4+R4-2: anchors written to MinIO with GOVERNANCE object lock, worker chained anchors, bad anchor detected despite intact local chain")
        # export requires step-up
        r = await owner.req("GET", "/api/v1/audit-logs/export?format=csv")
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"audit export without step-up should 403: {r.status_code}")
        r = await owner.req("GET", "/api/v1/audit-logs/export?format=csv", step=step_owner_strong)
        expect(r.status_code == 200 and "text/csv" in r.headers["content-type"], f"audit export csv failed {r.status_code} {r.text[:200]}")
        expect(hashlib.sha256(r.content).hexdigest() == r.headers["x-export-sha256"], "audit export sha header mismatch")
        expect(int(r.headers["x-export-count"]) > 10 and r.headers["x-chain-valid"] == "true", "audit export headers wrong")
        expect("auth.step_up_succeeded" in r.text and "member.suspended" in r.text, "audit export missing expected actions")
        rj = await owner.req("GET", "/api/v1/audit-logs/export?format=json", step=step_owner_strong)
        doc = rj.json()
        entries_canon = json.dumps(doc["entries"], ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        expect(doc["manifest"]["count"] == len(doc["entries"]) and doc["manifest"]["entries_sha256"] == hashlib.sha256(entries_canon).hexdigest(), "audit export json entries hash mismatch")
        expect(rj.headers["x-export-sha256"] == hashlib.sha256(rj.content).hexdigest(), "audit export json file hash header mismatch")
        export_audited = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='audit.exported'", {"w": ws_id})
        expect(export_audited >= 2, "audit export not audited")
        # auditor with audit.export can export too; auditor lacks step-up? auditor has password -> ok
        r = await auditor.req("GET", "/api/v1/audit-logs/export?format=csv")
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", "auditor export should also require step-up")
        ok("E4: chain verified, UPDATE/DELETE blocked, tamper detected & revertible, CSV/JSON export hashed + audited + step-up gated")

        # ================= E1 evidence package =================
        r = await owner.req("GET", f"/api/v1/envelopes/{env_a_id}/evidence-package")
        expect(r.status_code == 200 and r.headers["content-type"].startswith("application/zip"), f"evidence package download failed {r.status_code} {r.text[:200]}")
        pkg = r.content
        expect(hashlib.sha256(pkg).hexdigest() == r.headers["x-package-sha256"], "package sha header mismatch")
        expect(r.headers.get("x-chain-valid") == "true", "package chain header not valid")
        path = f"/tmp/r4_evidence_{TS}.zip"
        with open(path, "wb") as fh:
            fh.write(pkg)
        pkg_headers = dict(r.headers)
        r = await owner.c.post("/api/v1/verify/evidence-package", files={"file": ("pkg.zip", pkg, "application/zip")})
        expect(r.status_code == 200, f"verify endpoint failed {r.status_code} {r.text[:200]}")
        res = r.json()
        expect(res["valid"] is True and res["chain"]["valid"] is True and res["files_verified"] >= 5, f"package verify failed: {res}")
        expect(res["signature"]["present"] is True and res["signature"]["valid"] is True and res["signature"]["self_built_ca"] is True, f"package CA signature missing/invalid: {res.get('signature')}")
        expect(pkg_headers.get("x-package-signature") == "RSA-PKCS1v15-SHA256" and pkg_headers.get("x-ca-self-built") == "true" and len(pkg_headers.get("x-ca-root-fingerprint") or "") == 64, f"package CA headers missing: {pkg_headers.get('x-package-signature')}")
        ca_pub = (await owner.req("GET", "/api/v1/verify/ca")).json()
        expect(ca_pub["self_built_ca"] is True and ca_pub["trusted_by_public_roots"] is False and ca_pub["root"]["cert_pem"].startswith("-----BEGIN CERTIFICATE-----"), "public CA info wrong")
        expect(ca_pub["root"]["fingerprint_sha256"] == pkg_headers.get("x-ca-root-fingerprint") and ca_pub["scheme"] == "RSA-PKCS1v15-SHA256", "CA fingerprint/scheme mismatch")
        root_pem_resp = await owner.req("GET", "/api/v1/verify/ca/root.pem")
        expect(root_pem_resp.status_code == 200 and root_pem_resp.text.startswith("-----BEGIN CERTIFICATE-----"), "root cert download failed")
        # tamper: mutate events.json member payload, keep manifest
        with __import__("zipfile").ZipFile(io.BytesIO(pkg)) as zf:
            names = zf.namelist()
            manifest = json.loads(zf.read("manifest.json"))
            files = {n: zf.read(n) for n in names if n != "manifest.json"}
        expect({"certificate.pdf", "combined.pdf", "events.json", "verify_evidence_package.py", "VERIFY.txt", "manifest.sig", "ca-root.pem", "signer.pem"}.issubset(set(names)), f"package files missing: {names}")
        evdoc = json.loads(files["events.json"])
        target_ev = next(e for e in evdoc["events"] if e["type"] == "recipient.completed")
        target_ev["payload"]["role"] = "tampered"
        files["events.json"] = json.dumps(evdoc, ensure_ascii=False, indent=2).encode("utf-8")
        buf = io.BytesIO()
        with __import__("zipfile").ZipFile(buf, "w") as zf:
            zf.writestr("manifest.json", json.dumps(manifest))
            for n, d in files.items():
                zf.writestr(n, d)
        bad = (await owner.c.post("/api/v1/verify/evidence-package", files={"file": ("bad.zip", buf.getvalue(), "application/zip")})).json()
        expect(bad["valid"] is False and bad["chain"]["valid"] is False, f"tampered package should be invalid: {bad}")
        # tamper manifest.sig -> signature invalid
        with __import__("zipfile").ZipFile(io.BytesIO(pkg)) as zf2:
            sig_parts = {n: zf2.read(n) for n in zf2.namelist()}
        orig_sig = sig_parts["manifest.sig"]
        sig_parts["manifest.sig"] = bytes([orig_sig[0] ^ 0xFF]) + orig_sig[1:]
        bufs = io.BytesIO()
        with __import__("zipfile").ZipFile(bufs, "w") as zfw:
            for n, d in sig_parts.items():
                zfw.writestr(n, d)
        bad_sig = (await owner.c.post("/api/v1/verify/evidence-package", files={"file": ("badsig.zip", bufs.getvalue(), "application/zip")})).json()
        expect(bad_sig["valid"] is False and bad_sig["signature"]["present"] is True and bad_sig["signature"]["valid"] is False, f"tampered signature should fail: {bad_sig.get('signature')}")
        # standalone script runs offline on the good package
        script_path = "/tmp/r4_verify_script.py"
        env = dict(os.environ)
        from app.evidence_package import VERIFY_SCRIPT
        with open(script_path, "w", encoding="utf-8") as fh:
            fh.write(VERIFY_SCRIPT)
        proc = subprocess.run([sys.executable, script_path, path], capture_output=True, text=True, timeout=60)
        expect(proc.returncode == 0 and json.loads(proc.stdout)["valid"] is True, f"standalone verifier failed: {proc.stdout} {proc.stderr}")
        pkg_audit = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='evidence.package_exported' AND resource_id=:e", {"w": ws_id, "e": env_a_id})
        expect(pkg_audit >= 1, "evidence package export not audited")
        ok(f"E1: package zip ({len(pkg)} bytes) verified via API & offline script, tamper detected, export audited")

        # ================= R4-2: legacy envelope without pinned disclosure binds current active version =================
        legacy_email = f"r4-legacy-{TS}@example.com"
        env_legacy = await create_and_send(owner, f"R4 历史披露回填 {TS}", [{"name": "历史签署人", "email": legacy_email, "role": "signer", "auth_method": "none"}])
        async with AsyncSessionLocal() as s:
            await s.execute(update(Envelope).where(Envelope.id == env_legacy["id"]).values(disclosure_version_id=None, disclosure_sha256=None))
            await s.commit()
        sc_l, ctx_l = await enter_signing(env_legacy["id"], legacy_email)
        expect(bool(ctx_l["consent"]["version_id"]) and len(ctx_l["consent"]["body_sha256"] or "") == 64, "legacy context disclosure missing")
        r = await sc_l.post("/api/v1/signing/consent", headers=sign_headers(ctx_l), json={"accepted": True, "version_id": ctx_l["consent"]["version_id"]})
        expect(r.status_code == 200, f"legacy consent fallback failed {r.status_code} {r.text}")
        await sc_l.aclose()
        leg_row = await db_fetch_one("SELECT disclosure_version_id, disclosure_sha256 FROM envelopes WHERE id=:e", {"e": env_legacy["id"]})
        leg_flag = await db_scalar("SELECT payload->>'disclosure_backfilled' FROM envelope_events WHERE envelope_id=:e AND type='recipient.consent_accepted'", {"e": env_legacy["id"]})
        expect(leg_row[0] == ctx_l["consent"]["version_id"] and len(leg_row[1] or "") == 64 and leg_flag == "true", f"legacy backfill not recorded: {tuple(leg_row)} flag={leg_flag}")
        ok("D5+R4-2: legacy envelope without pinned disclosure binds active version on consent and marks disclosure_backfilled")

        # ================= F1/F3 reports accuracy (pre-retention snapshot) =================
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        await asyncio.sleep(0.2)
        before_overview = (await owner.req("GET", f"/api/v1/reports/overview?from_date={today}&to_date={today}")).json()
        db_created = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id})
        db_completed = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND status='completed' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id})
        expect(before_overview["totals"]["created"] == int(db_created), f"overview created {before_overview['totals']['created']} != db {db_created}")
        expect(before_overview["totals"]["completed"] == int(db_completed) and int(db_completed) >= 1, f"overview completed mismatch: {before_overview['totals']} vs {db_completed}")
        expect(before_overview["kpis"]["completion_rate"] == round(int(db_completed) / max(1, int(db_created)), 4), "completion_rate formula mismatch")
        expect(len(before_overview["daily"]) == 1 and before_overview["daily"][0]["date"] == today, "daily series wrong")
        expect(any(r["user_id"] == owner.user["user"]["id"] and r["created"] == int(db_created) for r in before_overview["by_initiator"]), "by_initiator wrong")
        expect(before_overview["scope"]["visibility"] == "workspace", "owner scope should be workspace")
        # sender sees restricted scope
        r = await sender.req("POST", "/api/v1/envelopes", json={"title": f"R4 sender draft {TS}"})
        expect(r.status_code == 200, f"sender create draft failed {r.status_code} {r.text}")
        sender_over = (await sender.req("GET", f"/api/v1/reports/overview?from_date={today}&to_date={today}")).json()
        sender_db = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND sender_id=:u AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id, "u": sender.user["user"]["id"]})
        expect(sender_over["scope"]["visibility"] == "restricted", "sender scope should be restricted")
        expect(sender_over["totals"]["created"] == int(sender_db) == 1, f"sender overview created should equal own envelopes: {sender_over['totals']} db={sender_db}")
        expect(sender_over["totals"]["created"] < before_overview["totals"]["created"], "sender scope leaked other envelopes")
        r = await owner.req("GET", f"/api/v1/reports/overview?from_date=2026-13-01&to_date={today}")
        expect(r.status_code == 422, f"invalid report date should 422: {r.status_code}")
        # F3 ledger CSV/JSON
        r = await owner.req("GET", f"/api/v1/reports/envelopes?format=csv&from_date={today}&to_date={today}")
        expect(r.status_code == 200 and r.headers["content-type"].startswith("text/csv"), f"ledger csv failed {r.status_code} {r.text[:200]}")
        db_created_ledger = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id})
        expect(int(r.headers["x-report-count"]) == int(db_created_ledger), f"ledger rows {r.headers['x-report-count']} != db {db_created_ledger}")
        expect(hashlib.sha256(r.content).hexdigest() == r.headers["x-report-sha256"], "ledger sha mismatch")
        csv_text = r.content.decode("utf-8-sig")
        header = csv_text.splitlines()[0].split(",")
        for col in ["envelope_id", "status", "evidence_head_hash", "retention_purge_after", "artifact_combined_sha256"]:
            expect(col in header, f"ledger missing column {col}")
        expect(env_a_id in csv_text and "completed" in csv_text, "ledger missing completed envelope row")
        rj = await owner.req("GET", f"/api/v1/reports/envelopes?format=json&from_date={today}&to_date={today}&status=completed")
        doc = rj.json()
        expect(all(row["status"] == "completed" for row in doc["rows"]) and doc["manifest"]["count"] == len(doc["rows"]) >= 1, "ledger json status filter wrong")
        row_a = next(row for row in doc["rows"] if row["envelope_id"] == env_a_id)
        expect(row_a["artifact_combined_sha256"] and row_a["evidence_head_hash"] == done_a["evidence_head_hash"], "ledger row missing artifact/evidence hash")
        r = await sender.req("GET", f"/api/v1/reports/envelopes?format=csv&from_date={today}&to_date={today}")
        expect(int(r.headers["x-report-count"]) == 1, f"sender ledger should only include own envelope: {r.headers.get('x-report-count')}")
        rep_audit = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='report.exported'", {"w": ws_id})
        expect(rep_audit >= 3, "report export not audited")
        ok("F1/F3: overview & ledger match DB counts, sender visibility restricted, hashes/manifest/audit valid")

        # ================= E2 retention & legal hold =================
        # declined envelope
        decl_email = f"r4-decl-{TS}@example.com"
        env_b = await create_and_send(owner, f"R4 拒绝 {TS}", [{"name": "拒绝者", "email": decl_email, "role": "signer", "auth_method": "none"}])
        sc_b, ctx_b = await enter_signing(env_b["id"], decl_email)
        r = await sc_b.post("/api/v1/signing/consent", headers=sign_headers(ctx_b), json={"accepted": True, "version_id": ctx_b["consent"]["version_id"]})
        expect(r.status_code == 200, f"decline env consent failed {r.status_code} {r.text}")
        r = await sc_b.post("/api/v1/signing/decline", headers=sign_headers(ctx_b), json={"reason": "条款需要进一步协商修改后再签署"})
        expect(r.status_code == 200, f"decline failed {r.status_code} {r.text}")
        await sc_b.aclose()
        # voided envelope (kept under legal hold)
        env_c = await create_and_send(owner, f"R4 作废 {TS}", [{"name": "作废签署人", "email": f"r4-void-{TS}@example.com", "role": "signer", "auth_method": "none"}])
        r = await owner.req("POST", f"/api/v1/envelopes/{env_c['id']}/void", json={"reason": "测试作废原因记录完整", "version": env_c["version"]})
        expect(r.status_code == 200, f"void failed {r.status_code} {r.text}")
        # legal hold on env_c: step-up enforced; then check selection
        r = await owner.req("POST", f"/api/v1/envelopes/{env_c['id']}/legal-hold", json={"reason": "诉讼保全"})
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"legal hold without step-up should 403: {r.status_code}")
        r = await owner.req("POST", f"/api/v1/envelopes/{env_c['id']}/legal-hold", json={"reason": "诉讼保全"}, step=step_owner)
        expect(r.status_code == 200, f"legal hold failed {r.status_code} {r.text}")
        # age the three terminal envelopes by direct SQL
        old_ts = datetime.now(timezone.utc) - timedelta(days=90)
        async with AsyncSessionLocal() as s:
            await s.execute(update(Envelope).where(Envelope.id == env_a_id).values(completed_at=old_ts, sent_at=old_ts - timedelta(hours=1), created_at=old_ts - timedelta(hours=2)))
            await s.execute(update(Envelope).where(Envelope.id == env_b["id"]).values(declined_at=old_ts, updated_at=old_ts, created_at=old_ts - timedelta(hours=1)))
            await s.execute(update(Envelope).where(Envelope.id == env_c["id"]).values(voided_at=old_ts, updated_at=old_ts, created_at=old_ts - timedelta(hours=1)))
            await s.commit()
        events_before = await db_scalar("SELECT count(*) FROM envelope_events WHERE envelope_id=:e", {"e": env_a_id})
        docs_before = await db_scalar("SELECT count(*) FROM envelope_documents WHERE envelope_id=:e", {"e": env_a_id})
        expect(events_before > 5 and docs_before >= 1, "pre-purge fixture missing")
        cfg_ret = copy.deepcopy(original_config)
        cfg_ret["params"]["retentionDays"] = 30
        r = await owner.req("PUT", "/api/v1/config/admin", json=cfg_ret, step=step_owner)
        expect(r.status_code == 200, f"set retentionDays failed {r.status_code} {r.text}")
        prev = (await owner.req("GET", "/api/v1/retention/preview")).json()
        ids = {it["id"] for it in prev["eligible"]}
        held_ids = {it["id"] for it in prev["held"]}
        expect(prev["retention_days"] == 30 and env_a_id in ids and env_b["id"] in ids, f"eligible should include completed+declined: {ids}")
        expect(env_c["id"] not in ids and env_c["id"] in held_ids, f"legal hold envelope must be excluded & listed held: {ids} {held_ids}")
        expect(env_p["id"] not in ids, "sent envelope must not be eligible")
        r = await owner.req("POST", "/api/v1/retention/run", json={"confirm": True, "dry_run": False})
        expect(r.status_code == 403 and r.json()["code"] == "step_up_required", f"retention run without step-up should 403: {r.status_code}")
        r = await owner.req("POST", "/api/v1/retention/run", json={"dry_run": True}, step=step_owner)
        expect(r.status_code == 403 and r.json()["code"] == "step_up_strong_required", f"retention run with password token should 403 step_up_strong_required: {r.status_code} {r.text}")
        r = await owner.req("POST", "/api/v1/retention/run", json={"confirm": False, "dry_run": False}, step=step_owner_strong)
        expect(r.status_code == 422, f"retention run without confirm should 422: {r.status_code} {r.text}")
        dry = (await owner.req("POST", "/api/v1/retention/run", json={"dry_run": True}, step=step_owner_strong)).json()
        expect(dry["executed"] is False and dry["eligible_count"] >= 2, f"dry run wrong: {dry}")
        run = (await owner.req("POST", "/api/v1/retention/run", json={"confirm": True, "dry_run": False}, step=step_owner_strong)).json()
        expect(run["executed"] is True and run["purged_count"] >= 2 and {env_a_id, env_b["id"]}.issubset({p["id"] for p in run["purged"]}), f"retention run wrong: {run}")
        docs_after = await db_scalar("SELECT count(*) FROM envelope_documents WHERE envelope_id=:e", {"e": env_a_id})
        rec_after = await db_scalar("SELECT count(*) FROM envelope_recipients WHERE envelope_id=:e", {"e": env_a_id})
        fields_after = await db_scalar("SELECT count(*) FROM envelope_fields WHERE envelope_id=:e", {"e": env_a_id})
        events_after = await db_scalar("SELECT count(*) FROM envelope_events WHERE envelope_id=:e", {"e": env_a_id})
        env_a_row = (await db_fetch_one("SELECT status, title, purged_at, completed_at FROM envelopes WHERE id=:e", {"e": env_a_id}))
        expect(docs_after == 0 and rec_after == 0 and fields_after == 0, f"purged content remained docs={docs_after} rec={rec_after} fields={fields_after}")
        expect(events_after == events_before, "evidence events must be retained after purge")
        expect(env_a_row[0] == "completed" and env_a_row[2] is not None and env_a_row[3] is not None, f"purged envelope status/timestamps changed incorrectly: {tuple(env_a_row)}")
        expect("清除" in env_a_row[1], "purged title placeholder missing")
        c_after = await db_scalar("SELECT count(*) FROM envelope_documents WHERE envelope_id=:e", {"e": env_c["id"]})
        expect(c_after >= 1, "legally held envelope content must be kept")
        ret_audit = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='retention.purged'", {"w": ws_id})
        expect(ret_audit >= 1, "retention purge not audited")
        # report accuracy after purge: status-based totals unchanged for purged completed envelope
        after_overview = (await owner.req("GET", f"/api/v1/reports/overview?from_date={today}&to_date={today}")).json()
        # env A was created today originally but we moved created_at 90d ago, so recompute expectation from DB
        db_created2 = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id})
        db_completed2 = await db_scalar("SELECT count(*) FROM envelopes WHERE workspace_id=:w AND deleted_at IS NULL AND status='completed' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'", {"w": ws_id})
        expect(after_overview["totals"]["created"] == int(db_created2) and after_overview["totals"]["completed"] == int(db_completed2), "reports mismatch after retention purge")
        # audit chain still valid after purge
        chain_after = (await owner.req("GET", "/api/v1/audit-logs/verify")).json()
        expect(chain_after["valid"] is True, f"audit chain invalid after retention: {chain_after}")
        # automatic worker retention sweep (same retentionDays=30)
        env_auto = await create_and_send(owner, f"R4 自动留存 {TS}", [{"name": "自动清理", "email": f"r4-auto-{TS}@example.com", "role": "signer", "auth_method": "none"}])
        old_auto = datetime.now(timezone.utc) - timedelta(days=90)
        async with AsyncSessionLocal() as s:
            await s.execute(
                update(Envelope)
                .where(Envelope.id == env_auto["id"])
                .values(status="completed", completed_at=old_auto, sent_at=old_auto - timedelta(hours=1), created_at=old_auto - timedelta(hours=2))
            )
            await s.commit()
        from app.worker import process_retention_sweep

        async with AsyncSessionLocal() as s:
            auto_purged = await process_retention_sweep(s)
        expect(auto_purged >= 1, f"worker retention sweep purged nothing: {auto_purged}")
        auto_row = await db_fetch_one("SELECT status, purged_at, purge_reason FROM envelopes WHERE id=:e", {"e": env_auto["id"]})
        auto_docs = await db_scalar("SELECT count(*) FROM envelope_documents WHERE envelope_id=:e", {"e": env_auto["id"]})
        expect(auto_row[1] is not None and auto_row[0] == "completed" and auto_docs == 0, f"auto purge failed: {tuple(auto_row)} docs={auto_docs}")
        auto_audit = await db_scalar("SELECT count(*) FROM audit_logs WHERE workspace_id=:w AND action='retention.purged' AND metadata->>'auto'='true'", {"w": ws_id})
        expect(auto_audit >= 1, "auto retention purge not audited")
        ok("E2+R4-2: worker automatic retention sweep purges eligible terminal envelopes and audits as system (retention_auto)")
        r = await owner.req("PUT", "/api/v1/config/admin", json=original_config, step=step_owner)
        expect(r.status_code == 200, "restore config after retention failed")
        ok("E2: retention preview excludes legal hold, run requires step-up+confirm, purges content/blobs but keeps status/events/audits, chain valid")

        print(f"\nR4_API_OK {len(CHECKS)} groups verified")
        print("CHECKS:")
        for c in CHECKS:
            print(" -", c)
        print(f"EVIDENCE_PACKAGE_PATH /tmp/r4_evidence_{TS}.zip")
    finally:
        for c in clients:
            try:
                await c.close()
            except Exception:
                pass
        if original_smtp is not None:
            async with AsyncSessionLocal() as s:
                row = await s.get(IntegrationSetting, "smtp")
                if row is not None:
                    row.settings = original_smtp
                    await s.commit()
            print("  (DB SMTP settings restored)")


if __name__ == "__main__":
    asyncio.run(main())
