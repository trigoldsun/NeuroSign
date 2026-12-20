import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `r2i2owner${ts}@example.com`;
const ownerWs = `模板空间${ts}`;
const templateName = `演示合同模板${ts}`;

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
  // 1. Register
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("模板管理员");
  await page.locator('input[autocomplete="organization"]').fill(ownerWs);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("registered");

  // 2. Build a draft via UI
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor();
  await page.locator(".title-input").fill("模板功能演示合同");
  await page.locator('input[placeholder="例如：请签署《合作协议》"]').fill("请签署《模板功能演示合同》");
  await page.locator(".dropzone input[type=file]").setInputFiles(fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url)));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  await page.locator(".step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  const card = page.locator(".recipient-card").first();
  await card.getByPlaceholder("例如：林清和").fill("模板签署人");
  await card.getByPlaceholder("name@example.com").fill(`tplsigner${ts}@example.com`);
  await page.waitForTimeout(900);
  await page.locator(".step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout").waitFor();
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  await page.locator(".palette-btn", { hasText: "签名" }).first().click();
  const layerBox = await page.locator(".field-layer").boundingBox();
  if (!layerBox) throw new Error("field layer missing");
  await page.mouse.click(layerBox.x + layerBox.width * 0.28, layerBox.y + layerBox.height * 0.62);
  await page.waitForTimeout(1500);
  envId = page.url().match(/envelopes\/([^/]+)\/build/)?.[1] || "";
  if (!envId) throw new Error("envId not found in URL: " + page.url());
  await page.goto(`${BASE}/app/envelopes/${envId}`, { waitUntil: "networkidle" });
  console.log("draft created", envId);

  // 3. Save as template via UI
  await page.getByRole("button", { name: "另存为模板" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator("input").first().fill(templateName);
  await dialog.locator("textarea").fill("用于 R2 迭代二验收的模板");
  await dialog.getByRole("button", { name: "保存模板" }).click();
  await page.waitForURL("**/templates", { timeout: 15000 });
  await page.locator(".tpl-card").first().waitFor({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/60-r2i2-templates.png`, fullPage: true });
  console.log("template saved");

  // 4. Use template via UI
  await page.locator(".tpl-card", { hasText: templateName }).getByRole("button", { name: "使用模板" }).click();
  const useDialog = page.getByRole("dialog");
  await useDialog.waitFor();
  const inputs = useDialog.locator("input");
  await inputs.nth(0).fill("来自模板的新合同");
  await inputs.nth(1).fill("新签署人");
  await inputs.nth(2).fill(`newsigner${ts}@example.com`);
  await useDialog.getByRole("button", { name: "创建草稿信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor();
  const derivedId = page.url().match(/envelopes\/([^/]+)\/build/)?.[1] || "";
  if (!derivedId || derivedId === envId) throw new Error("template use did not create new envelope");
  const derived = await page.evaluate(async (id) => (await fetch(`/api/v1/envelopes/${id}`, { credentials: "include" })).json(), derivedId);
  if (derived.title !== "来自模板的新合同" || derived.recipients[0].name !== "新签署人") throw new Error("derived envelope mismatch: " + JSON.stringify({ title: derived.title, r: derived.recipients }));
  console.log("template use ok", derivedId);

  // 5. Comments on derived envelope detail
  await page.goto(`${BASE}/app/envelopes/${derivedId}`, { waitUntil: "networkidle" });
  await page.locator(".comments-panel").waitFor({ timeout: 10000 });
  await page.locator(".comment-form textarea").fill("请确认第二条的付款节点");
  await page.getByRole("button", { name: "添加评论" }).click();
  await page.locator(".comment-item", { hasText: "请确认第二条的付款节点" }).waitFor({ timeout: 10000 });
  await page.locator(".comment-item").first().getByRole("button", { name: "标记已解决" }).click();
  await page.locator(".comment-chip", { hasText: "已解决" }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: `${SHOTS}/61-r2i2-comments.png`, fullPage: true });
  console.log("comments ok");

  // 6. Bulk send via UI (1 valid + 1 invalid? keep 2 valid for stable)
  await page.goto(`${BASE}/app/templates`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "批量发送" }).click();
  await page.locator(".bulk-panel").waitFor();
  const csvPath = `/tmp/qiyin_bulk_${ts}.csv`;
  fs.writeFileSync(csvPath, `title,slot1_name,slot1_email\n批量合同A,张三,${ts}bulkA@example.com\n批量合同B,李四,${ts}bulkB@example.com\n`, "utf-8");
  await page.locator(".bulk-panel input[type=file]").setInputFiles(csvPath);
  await page.getByRole("button", { name: "上传并批量发送" }).click();
  await page.locator(".bulk-result").waitFor({ timeout: 30000 });
  const bulkText = await page.locator(".bulk-result").innerText();
  if (!bulkText.includes("成功 2 封")) throw new Error("bulk result unexpected: " + bulkText.slice(0, 200));
  await page.screenshot({ path: `${SHOTS}/62-r2i2-bulk.png`, fullPage: true });
  console.log("bulk send ok");

  // 7. Certified delivery viewer via UI (envelope created via API using same session)
  const viewerEmail = `cdview${ts}@example.com`;
  const cd = await page.evaluate(async ({ envId, templateName, viewerEmail }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const tpls = await fetch("/api/v1/templates", { credentials: "include" }).then((r) => r.json());
    const tpl = tpls.items.find((x) => x.name === templateName);
    const tplDetail = await fetch(`/api/v1/templates/${tpl.id}`, { credentials: "include" }).then((r) => r.json());
    const slots = tplDetail.recipients.map((s) => ({ slot: s.slot, name: s.name, email: s.email }));
    const created = await fetch(`/api/v1/templates/${tpl.id}/use`, { method: "POST", credentials: "include", headers, body: JSON.stringify({ title: "需查看UI验收", recipients: slots }) }).then((r) => r.json());
    const cur = await fetch(`/api/v1/envelopes/${created.id}`, { credentials: "include" }).then((r) => r.json());
    const recs = cur.recipients.map((r) => ({ id: r.id, name: r.name, email: r.email, role: r.role, routing_order: 1, auth_method: r.auth_method }));
    recs.push({ name: "需查看方", email: viewerEmail, role: "certified_delivery", routing_order: 1, auth_method: "none" });
    const patched = await fetch(`/api/v1/envelopes/${created.id}`, { method: "PATCH", credentials: "include", headers, body: JSON.stringify({ recipients: recs }) });
    if (!patched.ok) return { error: "patch " + patched.status + " " + (await patched.text()) };
    const fresh = await fetch(`/api/v1/envelopes/${created.id}`, { credentials: "include" }).then((r) => r.json());
    const sent = await fetch(`/api/v1/envelopes/${created.id}/send`, { method: "POST", credentials: "include", headers, body: JSON.stringify({ version: fresh.version, access_codes: {} }) });
    if (!sent.ok) return { error: "send " + sent.status + " " + (await sent.text()) };
    const inbox = await fetch("/api/v1/demo-inbox", { credentials: "include" }).then((r) => r.json());
    const mail = inbox.items.find((n) => n.envelope_id === created.id && n.to_email === viewerEmail && n.template === "copy");
    return { envId: created.id, link: mail?.link };
  }, { envId: derivedId, templateName, viewerEmail });
  if (!cd.link) throw new Error("certified delivery link missing: " + JSON.stringify(cd));
  const viewerPage = await context.newPage();
  const viewerErrors = [];
  viewerPage.on("pageerror", (e) => viewerErrors.push(e.message));
  await viewerPage.goto(cd.link, { waitUntil: "networkidle" });
  await viewerPage.locator(".cc-banner", { hasText: "需查看方" }).waitFor({ timeout: 15000 });
  await viewerPage.waitForTimeout(2200);
  const detail = await page.evaluate(async (id) => (await fetch(`/api/v1/envelopes/${id}`, { credentials: "include" })).json(), cd.envId);
  if (!detail.events.some((e) => e.type === "recipient.delivery_viewed")) throw new Error("delivery viewed event missing: " + detail.events.map((e) => e.type).join(","));
  await viewerPage.screenshot({ path: `${SHOTS}/63-r2i2-certified-viewer.png`, fullPage: true });
  await viewerPage.close();
  if (viewerErrors.length) throw new Error("viewer page errors: " + viewerErrors.join(" | "));
  console.log("certified delivery viewer ok");

  const meaningful = errors.filter((e) => !e.includes("401") && !e.includes("404") && !e.includes("Failed to load resource"));
  if (meaningful.length) throw new Error("browser errors: " + meaningful.slice(0, 5).join(" || "));
  console.log("R2_ITER2_E2E_OK");
} catch (e) {
  console.error("R2 ITER2 E2E FAILED:", e);
  try { await page.screenshot({ path: `${SHOTS}/69-r2i2-failure.png`, fullPage: true }); } catch {}
  process.exitCode = 1;
} finally {
  await browser.close();
}
