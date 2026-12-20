import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const ts = Date.now().toString().slice(-7);
const ownerEmail = `rfowner${ts}@example.com`;
const signerEmail = `rfsign${ts}@example.com`;
const ccEmail = `rfcc${ts}@example.com`;
const assert = (c, m) => { if (!c) throw new Error(m); };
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
async function inboxLink(page, envId, email, template = "invitation") {
  for (let i = 0; i < 40; i++) {
    const res = await page.evaluate(async ({ envId, email, template }) => {
      const r = await fetch("/api/v1/demo-inbox", { credentials: "include" });
      const data = await r.json();
      return data.items?.find((n) => n.envelope_id === envId && n.to_email === email && n.template === template) || null;
    }, { envId, email, template });
    if (res?.link) return res.link;
    await page.waitForTimeout(400);
  }
  throw new Error("invite link not found for " + email);
}
const browser = await chromium.launch({ channel: "chrome", headless: true });
const ownerCtx = await browser.newContext({ viewport: { width: 1400, height: 950 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
try {
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("复审验收");
  await owner.locator('input[autocomplete="organization"]').fill(`复审验收空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  const setup = await owner.evaluate(async ({ pdf64, title, signerEmail, ccEmail }) => {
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
    const cur = await call(`/envelopes/${env.id}`);
    let detail = await call(`/envelopes/${env.id}`, "PATCH", {
      version: cur.version,
      email_subject: title,
      recipients: [
        { name: "签署人", email: signerEmail, role: "signer", routing_order: 1, auth_method: "none" },
        { name: "抄送人", email: ccEmail, role: "cc", routing_order: 1, auth_method: "none" },
      ],
    });
    const signer = detail.recipients.find((r) => r.role === "signer");
    detail = await call(`/envelopes/${env.id}`, "PATCH", {
      version: detail.version,
      fields: [{ id: crypto.randomUUID(), document_id: up.document.id, recipient_id: signer.id, type: "signature", page_number: 1, x: 0.2, y: 0.5, width: 0.22, height: 0.07, required: true, label: "签名", signature_style: "standard" }],
    });
    const sent = await call(`/envelopes/${env.id}/send`, "POST", { version: detail.version, acknowledge_warnings: true });
    return { id: env.id, signerId: signer.id };
  }, { pdf64: fs.readFileSync(fixture("contract.pdf")).toString("base64"), title: `复审修复${ts}`, signerEmail, ccEmail });

  // CC views envelope: /signing/viewed must succeed (previously 409) and audit the view.
  const ccCtx = await browser.newContext({ viewport: { width: 1400, height: 950 }, locale: "zh-CN" });
  const ccPage = await ccCtx.newPage();
  const ccLink = await inboxLink(owner, setup.id, ccEmail, "copy");
  await ccPage.goto(ccLink, { waitUntil: "networkidle" });
  await ccPage.waitForURL("**/sign", { timeout: 15000 });
  await ccPage.locator(".signing-shell").waitFor({ timeout: 15000 });
  await ccPage.waitForTimeout(1200);
  const ccDetail = await owner.evaluate(async (id) => {
    const r = await fetch(`/api/v1/envelopes/${id}`, { credentials: "include" });
    return (await r.json()).recipients.find((x) => x.role === "cc");
  }, setup.id);
  assert(ccDetail.status === "viewed" && ccDetail.viewed_at, "cc should be marked viewed after opening: " + JSON.stringify({ status: ccDetail.status, viewed_at: ccDetail.viewed_at }));
  await ccCtx.close();
  console.log("CC_VIEWED_OK:", JSON.stringify({ status: ccDetail.status, viewed_at: ccDetail.viewed_at }));

  // Signer completes twice concurrently: both requests succeed, only one completion is recorded.
  const signerCtx = await browser.newContext({ viewport: { width: 1400, height: 950 }, locale: "zh-CN" });
  const signerPage = await signerCtx.newPage();
  const signerLink = await inboxLink(owner, setup.id, signerEmail);
  await signerPage.goto(signerLink, { waitUntil: "networkidle" });
  await signerPage.waitForURL("**/sign", { timeout: 15000 });
  await signerPage.locator(".consent-card").waitFor({ timeout: 12000 });
  await signerPage.locator(".consent-check input").check();
  await signerPage.getByRole("button", { name: "同意并继续" }).click();
  await signerPage.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await signerPage.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await signerPage.waitForTimeout(800);
  const results = await signerPage.evaluate(async () => {
    const ctx = await fetch("/api/v1/signing/context", { credentials: "include" }).then((r) => r.json());
    const body = JSON.stringify({ values: {}, timezone: "Asia/Shanghai", intent_confirmed: true, idempotency_key: "k-" + Date.now() });
    const call = () =>
      fetch("/api/v1/signing/complete", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Sign-CSRF": ctx.sign_csrf },
        body,
      }).then(async (r) => ({ status: r.status, text: (await r.text()).slice(0, 240) }));
    return await Promise.all([call(), call()]);
  });
  assert(results.every((r) => r.status === 200), "concurrent complete should be idempotent 200: " + JSON.stringify(results));
  await signerCtx.close();
  fs.writeFileSync("/tmp/qiyin_review_fix_ids.json", JSON.stringify({ envId: setup.id, signerId: setup.signerId, signerEmail, ccEmail, results }));
  console.log("DUPLICATE_COMPLETE_RESPONSES:", JSON.stringify(results));
  console.log("R4_REVIEW_FIXES_E2E_OK");
} finally {
  await browser.close();
}
