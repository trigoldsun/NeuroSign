import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);

async function maybeStepUp(page, password = "QiyinDemo2026") {
  const input = page.locator(".stepup-body input");
  const shown = await input.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false);
  if (!shown) return false;
  await input.fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await page.locator(".stepup-body").waitFor({ state: "detached", timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(250);
  return true;
}
const ownerEmail = `r3owner${ts}@example.com`;
const ownerWs = `R3空间${ts}`;
const signerEmail = `r3sign${ts}@example.com`;

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  const q = await page.locator(".human-question").innerText();
  await box.locator("input").fill(solveHuman(q));
  await box.getByRole("button", { name: "验证" }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await context.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("CONSOLE: " + m.text()); });
page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));

let envId = "";
try {
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("R3管理员");
  await page.locator('input[autocomplete="organization"]').fill(ownerWs);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("registered");

  // 1. Branding enhancement: colors + seal mark, then reset
  await page.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
    const headersSu = { ...headers, "X-Step-Up-Token": su.token || "" };
    const cfg = await fetch("/api/v1/config/admin", { credentials: "include" }).then((r) => r.json());
    const data = cfg.config;
    data.params.brandAccentColor = "#2F6B5E";
    data.params.brandAccentDeep = "#245247";
    data.params.brandMark = "印";
    const res = await fetch("/api/v1/config/admin", { method: "PUT", credentials: "include", headers: headersSu, body: JSON.stringify(data) });
    if (!res.ok) throw new Error("brand update failed " + res.status);
  });
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".seal-logo").first().waitFor();
  const brand = await page.evaluate(() => ({
    mark: document.querySelector(".seal-logo text")?.textContent,
    accent: getComputedStyle(document.documentElement).getPropertyValue("--seal").trim(),
  }));
  if (brand.mark !== "印" || brand.accent.toUpperCase() !== "#2F6B5E") throw new Error("branding not applied: " + JSON.stringify(brand));
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/70-r3-branding.png`, fullPage: true });
  await page.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
    const res = await fetch("/api/v1/config/admin/reset", { method: "POST", credentials: "include", headers: { ...headers, "X-Step-Up-Token": su.token || "" }, body: "{}" });
    if (!res.ok) throw new Error("brand reset failed " + res.status);
  });
  await page.reload({ waitUntil: "networkidle" });
  console.log("branding verified");

  // 2. Builder: envelope with signature + attachment field
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor();
  await page.locator(".title-input").fill("R3 附件字段合同");
  await page.locator('input[placeholder="例如：请签署《合作协议》"]').fill("请签署《R3 附件字段合同》");
  await page.locator(".dropzone input[type=file]").setInputFiles(fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url)));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(700);
  await page.locator(".step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  const card = page.locator(".recipient-card").first();
  await card.getByPlaceholder("例如：林清和").fill("附件签署人");
  await card.getByPlaceholder("name@example.com").fill(signerEmail);
  await page.waitForTimeout(900);
  await page.locator(".step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout").waitFor();
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(700);
  const layer = page.locator(".field-layer");
  const box = await layer.boundingBox();
  if (!box) throw new Error("field layer missing");
  await page.locator(".palette-btn", { hasText: "签名" }).first().click();
  await page.mouse.click(box.x + box.width * 0.24, box.y + box.height * 0.64);
  await page.waitForTimeout(300);
  await page.locator(".palette-btn", { hasText: "附件" }).first().click();
  await page.mouse.click(box.x + box.width * 0.58, box.y + box.height * 0.64);
  await page.waitForTimeout(1500);
  const boxes = await page.locator(".field-box").count();
  if (boxes < 2) throw new Error("expected signature + attachment fields, got " + boxes);
  await page.locator(".step-btn", { hasText: "检查并发送" }).click();
  await page.locator(".review-layout").waitFor();
  await page.waitForTimeout(500);
  const reviewText = await page.locator(".review-status").innerText();
  if (!reviewText.includes("可以发送")) throw new Error("review failed: " + reviewText);
  await page.getByRole("button", { name: "确认发送" }).click();
  await page.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "查看信封详情" }).click();
  await page.waitForURL(/\/app\/envelopes\/[a-f0-9-]+$/, { timeout: 15000 });
  envId = page.url().split("/").pop();
  await page.waitForTimeout(500);
  console.log("envelope with attachment field sent", envId);

  // 3. Signer: consent, upload attachment, adopt signature, complete
  const signLink = await page.evaluate(async (id) => {
    const inbox = await fetch("/api/v1/demo-inbox", { credentials: "include" }).then((r) => r.json());
    const item = inbox.items.find((n) => n.envelope_id === id && n.template === "invitation");
    return item?.link;
  }, envId);
  if (!signLink) throw new Error("sign link missing");
  const signer = await context.newPage();
  const signerErrors = [];
  signer.on("pageerror", (e) => signerErrors.push(e.message));
  await signer.goto(signLink, { waitUntil: "networkidle" });
  await signer.waitForURL("**/sign", { timeout: 15000 });
  await signer.locator(".consent-card").waitFor({ timeout: 12000 });
  await signer.locator(".consent-check input").check();
  await signer.getByRole("button", { name: "同意并继续" }).click();
  await signer.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await signer.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await signer.waitForTimeout(1800);
  const attPath = `/tmp/qiyin_r3_attachment_${ts}.txt`;
  fs.writeFileSync(attPath, `R3 attachment qualification ${ts}\n`, "utf-8");
  await signer.locator('.sf-attachment input[type=file]').setInputFiles(attPath);
  await signer.locator(".sf-attachment-file").waitFor({ timeout: 15000 });
  const attName = await signer.locator(".sf-attachment-file").innerText();
  if (!attName.includes(`qiyin_r3_attachment_${ts}.txt`)) throw new Error("attachment name not shown: " + attName);
  await signer.screenshot({ path: `${SHOTS}/71-r3-attachment-upload.png`, fullPage: true });
  // adopt typed signature
  await signer.locator(".sig-picker .link-btn").first().click();
  await signer.locator(".modal").waitFor();
  await signer.waitForTimeout(300);
  await signer.getByRole("button", { name: "采用并应用" }).click();
  await signer.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await signer.locator(".sig-thumb img").first().waitFor({ timeout: 8000 });
  // finish
  await signer.locator(".sign-rail-foot .btn-primary").click();
  await signer.locator(".modal").waitFor();
  await signer.locator(".intent-check input").check();
  await signer.getByRole("button", { name: "确认并完成" }).click();
  await signer.locator(".sign-state-card").waitFor({ timeout: 20000 });
  await signer.waitForTimeout(1200);
  await signer.screenshot({ path: `${SHOTS}/72-r3-signer-done.png`, fullPage: true });
  if (signerErrors.length) throw new Error("signer page errors: " + signerErrors.join(" | "));
  console.log("attachment upload + signer complete ok");

  // 4. Owner detail shows attachment + completed
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".attachments-panel").waitFor({ timeout: 10000 });
  const detailText = await page.locator(".detail-page").innerText();
  if (!detailText.includes(`qiyin_r3_attachment_${ts}.txt`) || !detailText.includes("已完成")) throw new Error("detail missing attachment/completed");
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SHOTS}/73-r3-detail-attachment.png`, fullPage: true });

  // 5. Developer page: API key + webhook test delivery
  await page.goto(`${BASE}/app/developers`, { waitUntil: "networkidle" });
  await page.locator(".developers-page").waitFor();
  await page.locator(".dev-inline-form input").fill("R3 E2E Key");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await maybeStepUp(page);
  await page.locator(".dev-secret-box code").waitFor({ timeout: 10000 });
  const apiKey = (await page.locator(".dev-secret-box code").first().innerText()).trim();
  if (!apiKey.startsWith("qk_")) throw new Error("api key missing: " + apiKey.slice(0, 10));
  const publicMe = await page.evaluate(async (key) => {
    const r = await fetch("/api/v1/public/me", { headers: { "X-API-Key": key } });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, apiKey);
  if (publicMe.status !== 200 || publicMe.body?.workspace?.name !== ownerWs) throw new Error("public api failed: " + JSON.stringify(publicMe));
  await page.screenshot({ path: `${SHOTS}/74-r3-developer-key.png`, fullPage: true });
  console.log("api key UI + public endpoint ok");

  await page.getByRole("button", { name: "Webhook" }).click();
  await page.locator(".dev-create-panel input").nth(0).fill("R3 演示端点");
  await page.locator(".dev-create-panel input").nth(1).fill("http://api:8000/api/v1/dev/webhook-sink");
  await page.getByRole("button", { name: "创建 Webhook" }).click();
  await maybeStepUp(page);
  await page.locator(".hook-item").first().waitFor({ timeout: 10000 });
  const hookSecret = await page.locator(".dev-secret-box code").innerText();
  if (!hookSecret.startsWith("whsec_")) throw new Error("webhook secret missing");
  await page.getByRole("button", { name: "发送测试" }).click();
  await maybeStepUp(page);
  await page.locator(".delivery-panel").waitFor({ timeout: 10000 });
  await page.locator(".delivery-status.is-delivered", { hasText: "delivered" }).first().waitFor({ timeout: 25000 });
  const deliveryText = await page.locator(".delivery-panel").innerText();
  if (!deliveryText.includes("webhook.test") || !deliveryText.includes("200")) throw new Error("webhook delivery not reflected: " + deliveryText.slice(0, 200));
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/75-r3-developer-webhook.png`, fullPage: true });
  console.log("webhook UI + test delivery ok");

  const meaningful = errors.filter((e) => !e.includes("401") && !e.includes("404") && !e.includes("Failed to load resource"));
  if (meaningful.length) throw new Error("browser errors: " + meaningful.slice(0, 5).join(" || "));
  console.log("R3_E2E_OK");
} catch (e) {
  console.error("R3 E2E FAILED:", e);
  try { await page.screenshot({ path: `${SHOTS}/79-r3-failure.png`, fullPage: true }); } catch {}
  process.exitCode = 1;
} finally {
  await browser.close();
}
