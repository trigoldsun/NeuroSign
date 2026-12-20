import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const MAILPIT = "http://127.0.0.1:38025";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const ts = Date.now().toString().slice(-7);
const password = "QiyinDemo2026";
const ownerEmail = `aromail${ts}@example.com`;
const r1Email = `arone${ts}@example.com`;
const r2Email = `artwo${ts}@example.com`;
const assert = (c, m) => { if (!c) throw new Error(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  await page.waitForFunction(() => /(\d+)\s*([+\-×])\s*(\d+)/.test(document.querySelector(".human-question")?.textContent || ""), null, { timeout: 8000 });
  await box.locator("input").fill(solveHuman(await page.locator(".human-question").innerText()));
  await box.getByRole("button", { name: "验证", exact: true }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function apiCall(page, path, method = "GET", body) {
  return await page.evaluate(async ({ path, method, body }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "X-CSRF-Token": me.csrfToken || "" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch("/api/v1" + path, { method, credentials: "include", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, data };
  }, { path, method, body });
}
async function invite(page, email, name) {
  const r = await page.evaluate(async ({ email, password }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: JSON.stringify({ password }) }).then((r) => r.json());
    const inv = await fetch("/api/v1/invites", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken, "X-Step-Up-Token": su.token || "" }, body: JSON.stringify({ email, role: "sender" }) });
    return { status: inv.status, data: await inv.json() };
  }, { email, password });
  assert(r.status === 200 && r.data.invite_url, "invite failed: " + JSON.stringify(r));
  return r.data.invite_url;
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
try {
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("申请邮件验收");
  await owner.locator('input[autocomplete="organization"]').fill(`申请邮件空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  // Invite two workspace members (each will request viewing the same envelope)
  const inv1 = await invite(owner, r1Email, "申请人甲");
  const inv2 = await invite(owner, r2Email, "申请人乙");
  const members = [];
  for (const [url, name] of [[inv1, "申请人甲"], [inv2, "申请人乙"]]) {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 }, locale: "zh-CN" });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: "networkidle" });
    await page.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
    await page.locator('input[autocomplete="name"]').fill(name);
    const pw = page.locator(".invite-form input[type=password]");
    await pw.nth(0).fill(password);
    await pw.nth(1).fill(password);
    await page.getByRole("button", { name: "设置密码并加入" }).click();
    await page.waitForURL("**/app", { timeout: 15000 });
    await page.waitForLoadState("networkidle");
    members.push({ ctx, page, name });
  }

  // Owner creates + sends one envelope to both requesters
  const title = `申请邮件同信封${ts}`;
  const setup = await owner.evaluate(async ({ pdf64, title, r1Email, r2Email }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const call = async (p, m = "GET", b) => {
      const res = await fetch("/api/v1" + p, { method: m, credentials: "include", headers, body: b === undefined ? undefined : JSON.stringify(b) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(p + " " + res.status + " " + JSON.stringify(data));
      return data;
    };
    const env = await call("/envelopes", "POST", { title });
    const bytes = Uint8Array.from(atob(pdf64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const up = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": me.csrfToken }, body: fd }).then((r) => r.json());
    let detail = await call(`/envelopes/${env.id}`);
    detail = await call(`/envelopes/${env.id}`, "PATCH", {
      version: detail.version,
      email_subject: title,
      recipients: [
        { name: "申请人甲", email: r1Email, role: "signer", routing_order: 1, auth_method: "none" },
        { name: "申请人乙", email: r2Email, role: "signer", routing_order: 1, auth_method: "none" },
      ],
    });
    detail = await call(`/envelopes/${env.id}`, "PATCH", {
      version: detail.version,
      fields: detail.recipients.map((r, i) => ({ id: crypto.randomUUID(), document_id: up.document.id, recipient_id: r.id, type: "signature", page_number: 1, x: 0.2 + i * 0.3, y: 0.5, width: 0.22, height: 0.07, required: true, label: "签名", signature_style: "standard" })),
    });
    const sent = await call(`/envelopes/${env.id}/send`, "POST", { version: detail.version, acknowledge_warnings: true });
    return { id: env.id, version: sent.version };
  }, { pdf64: fs.readFileSync(fixture("contract.pdf")).toString("base64"), title, r1Email, r2Email });

  // Two different participants request access to the same envelope
  const reason1 = "申请人甲需要查阅归档副本";
  const reason2 = "申请人乙需要核对签署页";
  const req1 = await apiCall(members[0].page, `/envelopes/${setup.id}/access-requests`, "POST", { reason: reason1 });
  assert(req1.status === 200 && req1.data.request?.id, "request 1 failed: " + JSON.stringify(req1));
  await sleep(1200);
  const req2 = await apiCall(members[1].page, `/envelopes/${setup.id}/access-requests`, "POST", { reason: reason2 });
  assert(req2.status === 200 && req2.data.request?.id, "request 2 failed: " + JSON.stringify(req2));
  console.log("two access requests created:", req1.data.request.id.slice(0, 8), req2.data.request.id.slice(0, 8));

  // System list shows both pending requests to the owner
  const list = await apiCall(owner, "/access-requests?scope=approvals");
  const mine = (list.data.items || []).filter((i) => i.envelope_id === setup.id);
  assert(mine.length === 2 && mine.every((i) => i.can_decide), "owner system list should show both approvable requests: " + JSON.stringify(mine.map((i) => [i.requester_email, i.can_decide])));

  // Both request emails must be delivered to the owner with distinct Message-ID and distinct subjects
  let mails = [];
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`${MAILPIT}/api/v1/messages?limit=200`).then((r) => r.json());
    const hits = (res.messages || []).filter((m) => (m.To || []).some((t) => t.Address === ownerEmail) && String(m.Subject || "").includes(title) && String(m.Subject || "").includes("待你审批"));
    if (hits.length >= 2) {
      mails = [];
      for (const h of hits) mails.push(await fetch(`${MAILPIT}/api/v1/message/${h.ID}`).then((r) => r.json()));
      break;
    }
    await sleep(400);
  }
  assert(mails.length === 2, "expected 2 access request emails to owner, got " + mails.length);
  const ids = new Set(mails.map((m) => m.MessageID).filter(Boolean));
  assert(ids.size === 2, "two request emails must carry distinct Message-IDs: " + JSON.stringify(mails.map((m) => m.MessageID)));
  assert(mails.some((m) => m.Subject.includes("申请人甲")) && mails.some((m) => m.Subject.includes("申请人乙")), "subjects should distinguish requesters: " + JSON.stringify(mails.map((m) => m.Subject)));
  for (const m of mails) {
    assert(m.Text.includes("action=approve") && m.Text.includes("action=reject"), "email should contain approve & reject links");
  }
  console.log("two distinct request emails delivered with unique Message-IDs/subjects");

  // 1) Approve request 1 via email link (owner already logged in)
  const m1 = mails.find((m) => m.Subject.includes("申请人甲"));
  const approveLink = m1.Text.match(/https?:\/\/[^\s]+\/access-review\?token=[A-Za-z0-9_-]+&action=approve/)?.[0];
  assert(approveLink, "approve link missing in first email");
  await owner.goto(approveLink, { waitUntil: "networkidle" });
  await owner.locator("[data-review-card]").waitFor({ timeout: 10000 });
  assert((await owner.locator("[data-review-card]").innerText()).includes(reason1), "review page missing request 1 details");
  await owner.locator('button[data-action="approve"]').click();
  await owner.locator("[data-review-done]").waitFor({ timeout: 10000 });
  await owner.waitForTimeout(800);

  // 2) Reject request 2 from the in-app access requests page
  await owner.goto(`${BASE}/app/access-requests`, { waitUntil: "networkidle" });
  await owner.locator(".access-requests-page").waitFor({ timeout: 10000 });
  const card2 = owner.locator(".access-card", { hasText: "申请人乙" });
  await card2.waitFor({ timeout: 10000 });
  assert((await card2.innerText()).includes(reason2), "system access requests page missing request 2");
  await card2.getByRole("button", { name: "拒绝申请" }).click();
  await owner.locator(".modal").waitFor({ timeout: 8000 });
  await owner.locator(".modal-foot button", { hasText: "拒绝申请" }).click();
  await owner.waitForTimeout(1000);
  const after = await apiCall(owner, "/access-requests");
  const r1After = (after.data.items || []).find((i) => i.id === req1.data.request.id);
  const r2After = (after.data.items || []).find((i) => i.id === req2.data.request.id);
  assert(r1After?.status === "approved", "request 1 should be approved: " + r1After?.status);
  assert(r2After?.status === "rejected", "request 2 should be rejected: " + r2After?.status);
  console.log("email-link approve and in-app reject both work");
  console.log("ACCESS_REQUEST_EMAILS_E2E_OK");
} finally {
  await browser.close();
}
