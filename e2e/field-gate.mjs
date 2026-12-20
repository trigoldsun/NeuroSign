import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `fgowner${ts}@example.com`;
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const pdfBase64 = fs.readFileSync(fixture("contract.pdf")).toString("base64");

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  await page.waitForFunction(
    () => /(\d+)\s*([+\-×])\s*(\d+)/.test(document.querySelector(".human-question")?.textContent || ""),
    null,
    { timeout: 8000 }
  );
  await box.locator("input").fill(solveHuman(await page.locator(".human-question").innerText()));
  await box.getByRole("button", { name: "验证", exact: true }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function shot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log("shot:", name);
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ctx.newPage();
owner.on("console", (m) => { if (m.type() === "error") errors.push("CONSOLE: " + m.text()); });
owner.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));

async function call(path, method = "GET", body) {
  return await owner.evaluate(async ({ path, method, body }) => {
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

async function createEnvelope(role, name, suffix) {
  const res = await owner.evaluate(async ({ pdfBase64, role, name, email }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const csrf = me.csrfToken;
    const headers = { "X-CSRF-Token": csrf, "Content-Type": "application/json" };
    const env = await fetch("/api/v1/envelopes", { method: "POST", credentials: "include", headers, body: JSON.stringify({ title: `字段校验-${role}` }) }).then((r) => r.json());
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const up = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd }).then((r) => r.json());
    if (!up.document) throw new Error("upload failed: " + JSON.stringify(up));
    const patched = await fetch(`/api/v1/envelopes/${env.id}`, {
      method: "PATCH",
      credentials: "include",
      headers,
      body: JSON.stringify({
        email_subject: `字段校验-${role}`,
        recipients: [{ name, email, role, routing_order: 1, auth_method: "none" }],
      }),
    }).then((r) => r.json());
    if (!patched.recipients) throw new Error("patch failed: " + JSON.stringify(patched));
    return env.id;
  }, { pdfBase64, role, name, email: `${role}${suffix}${ts}@example.com` });
  assert(typeof res === "string" && res.length > 8, "createEnvelope failed");
  return res;
}

async function openFields(eid) {
  await owner.goto(`${BASE}/app/envelopes/${eid}/build`, { waitUntil: "networkidle" });
  await owner.locator(".builder-page").waitFor({ timeout: 12000 });
  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
}

async function clickNext() {
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
}

try {
  // 1. Register owner via UI
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("字段校验管理员");
  await owner.locator('input[autocomplete="organization"]').fill(`字段校验空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  // 2. Reviewer-only envelope: unified rule -> reviewer must own at least one signature field
  const reviewEid = await createEnvelope("reviewer", "审阅人甲", "1");
  await openFields(reviewEid);
  await clickNext();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const reviewGate = await owner.locator(".builder-alert .notice-error").innerText();
  assert(reviewGate.includes("审阅人「审阅人甲」") && reviewGate.includes("签名字段"), "reviewer signature gate message mismatch: " + reviewGate);
  assert(!reviewGate.includes("签署人"), "review gate must not require signer role: " + reviewGate);
  assert(await owner.locator(".fields-layout").isVisible(), "should stay on fields step for reviewer without signature");
  await shot(owner, "108-field-gate-review-missing");

  // Reviewer places a signature field -> next passes, send succeeds without any signer
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await clickNext();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  const reviewStatus = await owner.locator(".review-status").innerText();
  assert(!reviewStatus.includes("需要先修正"), "review-only envelope should pass to review: " + reviewStatus);
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByText("信封已发出").waitFor({ timeout: 12000 });
  const sentReview = await call(`/envelopes/${reviewEid}`);
  assert(sentReview.data.status === "sent", "review-only envelope send status: " + sentReview.data.status);
  await owner.locator(".modal-foot button", { hasText: "关闭" }).click();
  console.log("reviewer without signer: gate blocked -> signature field added -> sent");

  // 3. Approver-only envelope: unified rule -> approver must own at least one signature field
  const approveEid = await createEnvelope("approver", "审批人乙", "2");
  await openFields(approveEid);
  await clickNext();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const approveGate = await owner.locator(".builder-alert .notice-error").innerText();
  assert(approveGate.includes("审批人「审批人乙」") && approveGate.includes("签名字段"), "approver signature gate message mismatch: " + approveGate);
  assert(!approveGate.includes("签署人"), "approval gate must not require signer role: " + approveGate);
  assert(await owner.locator(".fields-layout").isVisible(), "should stay on fields step for approver without signature");
  await shot(owner, "109-field-gate-approval-missing");

  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await clickNext();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  assert(!(await owner.locator(".review-status").innerText()).includes("需要先修正"), "approval-only envelope should pass to review");
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByText("信封已发出").waitFor({ timeout: 12000 });
  const sentApprove = await call(`/envelopes/${approveEid}`);
  assert(sentApprove.data.status === "sent", "approval-only envelope send status: " + sentApprove.data.status);
  await owner.locator(".modal-foot button", { hasText: "关闭" }).click();
  console.log("approver without signer: gate blocked -> signature field added -> sent");

  // 4. External signing: signer-only envelope missing signature field blocks next step
  const signEid = await createEnvelope("signer", "签署人丙", "3");
  await openFields(signEid);
  await clickNext();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const signGate = await owner.locator(".builder-alert .notice-error").innerText();
  assert(signGate.includes("签署人「签署人丙」") && signGate.includes("签名字段"), "external signing gate message mismatch: " + signGate);
  assert(await owner.locator(".fields-layout").isVisible(), "should stay on fields step for signer without signature");
  await shot(owner, "110-field-gate-signer-missing");

  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  // Editing after a failed check only dismisses the stale snapshot; no live validation runs.
  await owner.locator(".builder-alert .notice-error").waitFor({ state: "detached", timeout: 4000 });
  await clickNext();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  assert(!(await owner.locator(".review-status").innerText()).includes("需要先修正"), "signer with signature should pass to review");
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByText("信封已发出").waitFor({ timeout: 12000 });
  const sentSign = await call(`/envelopes/${signEid}`);
  assert(sentSign.data.status === "sent", "external signing envelope send status: " + sentSign.data.status);
  console.log("external signing: gate blocked -> signature added -> sent");

  const meaningful = errors.filter((e) => !/status of (400|401|409|422)/.test(e));
  if (meaningful.length) throw new Error("browser errors: " + meaningful.join(" | "));
  console.log("FIELD_GATE_E2E_OK");
} finally {
  await browser.close();
}
