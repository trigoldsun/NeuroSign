import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `dsowner${ts}@example.com`;
const assert = (c, m) => { if (!c) throw new Error(m); };
const errors = [];
function watch(page, tag) {
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${tag}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message}`));
}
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

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await ctx.newPage();
watch(page, "OWNER");
const bad422 = [];
const bad409 = [];
page.on("response", (res) => {
  const u = res.url();
  if (u.includes("/api/v1/envelopes") && res.status() === 422) bad422.push(`${res.request().method()} ${u.replace(BASE, "")} -> 422`);
  if (u.includes("/api/v1/envelopes") && res.status() === 409) bad409.push(`${res.request().method()} ${u.replace(BASE, "")} -> 409`);
});

try {
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("草稿保存验收");
  await page.locator('input[autocomplete="organization"]').fill(`草稿保存空间${ts}`);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");

  // ===== Case A: blank title -> add reviewer/approver -> place signatures -> save must succeed (no 422) =====
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor({ timeout: 15000 });
  const envA = page.url().match(/\/app\/envelopes\/([^/]+)\/build/)?.[1];
  assert(envA, "envA id missing");
  assert((await page.locator(".title-input").inputValue()) === "", "title should start empty");
  await page.locator(".dropzone input[type=file]").setInputFiles(fixture("contract.pdf"));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 15000 });

  // Recipients with EMPTY title: must still be persisted
  await page.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor({ timeout: 10000 });
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 审阅人" }).click();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 审批人" }).click();
  const cards = page.locator(".recipient-card");
  await cards.nth(0).getByPlaceholder("例如：林清和").fill("审阅人甲");
  await cards.nth(0).getByPlaceholder("name@example.com").fill(`r${ts}@example.com`);
  await cards.nth(1).getByPlaceholder("例如：林清和").fill("审批人乙");
  await cards.nth(1).getByPlaceholder("name@example.com").fill(`p${ts}@example.com`);
  await page.waitForTimeout(1000);
  const afterRecipients = await apiCall(page, `/envelopes/${envA}`);
  assert(afterRecipients.data.title === "", "title should still be empty");
  assert(afterRecipients.data.recipients?.length === 2, "recipients must be saved even with blank title: " + JSON.stringify(afterRecipients.data.recipients?.map((r) => r.role)));
  assert((await page.locator(".builder-alert").count()) === 0, "no save error after adding recipients with blank title");

  // Fields step: signatures for both parties must persist without ownership 422
  await page.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 15000 });
  const layer = page.locator(".fields-layout .field-layer");
  async function placeSignatureAt(fx, fy) {
    const before = await page.locator(".field-box").count();
    await page.locator('.palette-btn[data-field-type="signature"]').click();
    await page.waitForTimeout(150);
    const box = await layer.boundingBox();
    await layer.click({ position: { x: box.width * fx, y: box.height * fy }, force: true });
    await page.waitForFunction((n) => document.querySelectorAll(".field-box").length > n, before, { timeout: 6000 });
  }
  await page.locator(".party-chip", { hasText: "审阅人甲" }).click();
  await placeSignatureAt(0.35, 0.55);
  await page.locator(".party-chip", { hasText: "审批人乙" }).click();
  await placeSignatureAt(0.65, 0.55);
  // Change first signature field to detailed style so recipient-only PATCH preservation is verified.
  await page.locator(".field-box.ftype-signature").first().click();
  const styleSel = page.locator('.props-panel .field', { hasText: "签名样式" }).locator("select");
  await styleSel.waitFor({ timeout: 6000 });
  await styleSel.selectOption("detailed");
  await page.waitForTimeout(1000);
  const afterFields = await apiCall(page, `/envelopes/${envA}`);
  assert(afterFields.data.recipients?.length === 2, "recipients missing after fields save");
  assert(afterFields.data.fields?.length === 2, "fields must be saved with blank title: " + JSON.stringify(afterFields.data.fields?.length));
  assert(afterFields.data.fields.every((f) => f.type === "signature"), "both fields should be signatures");
  assert(new Set(afterFields.data.fields.map((f) => f.recipient_id)).size === 2, "each signature should belong to its own party: " + JSON.stringify(afterFields.data.fields.map((f) => f.recipient_id)));
  assert(afterFields.data.fields.some((f) => f.signature_style === "detailed"), "detailed signature style not saved: " + JSON.stringify(afterFields.data.fields.map((f) => f.signature_style)));
  assert((await page.locator(".builder-alert .notice-error").count()) === 0, "no save/validation error banner after placing fields");
  assert(bad422.length === 0, "unexpected 422 responses: " + bad422.join(" | "));
  await page.screenshot({ path: `${SHOTS}/ds-1-blank-title-saved.png` });

  // Recipient-only PATCH must preserve field IDs and per-field metadata (signature style / date format).
  const beforeRename = await apiCall(page, `/envelopes/${envA}`);
  const recsForPatch = beforeRename.data.recipients.map((r, i) => ({
    id: r.id,
    name: i === 0 ? `${r.name}·改` : r.name,
    email: r.email,
    role: r.role,
    routing_order: r.routing_order,
    auth_method: r.auth_method,
  }));
  const patchedRec = await apiCall(page, `/envelopes/${envA}`, "PATCH", { version: beforeRename.data.version, recipients: recsForPatch });
  assert(patchedRec.status === 200, "recipient-only patch failed: " + JSON.stringify(patchedRec.data));
  const afterRename = await apiCall(page, `/envelopes/${envA}`);
  const fieldsBefore = beforeRename.data.fields;
  const fieldsAfter = afterRename.data.fields;
  assert(fieldsAfter.length === fieldsBefore.length, "fields lost after recipient-only patch");
  assert(JSON.stringify(fieldsAfter.map((f) => [f.id, f.type, f.recipient_id, f.signature_style])) === JSON.stringify(fieldsBefore.map((f) => [f.id, f.type, f.recipient_id, f.signature_style])), "field ids/metadata changed after recipient-only patch: " + JSON.stringify({ before: fieldsBefore.map((f) => [f.id, f.signature_style]), after: fieldsAfter.map((f) => [f.id, f.signature_style]) }));
  assert(afterRename.data.recipients.some((r) => r.name.endsWith("·改")), "recipient rename not saved");
  // Reload so the browser also picks up the server version/names after the out-of-band rename.
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".builder-page").waitFor({ timeout: 12000 });
  assert((await page.locator(".title-input").inputValue()) === "", "reloaded title should be empty before manual input");

  // Fill title later -> save -> review -> send
  await page.locator(".title-input").fill(`无标题草稿修复${ts}`);
  await page.waitForTimeout(900);
  const titled = await apiCall(page, `/envelopes/${envA}`);
  assert(titled.data.title === `无标题草稿修复${ts}`, "title not saved: " + titled.data.title);
  await page.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await page.locator(".review-layout").waitFor({ timeout: 10000 });
  const review = await page.locator(".review-status").innerText();
  assert(review.includes("可以发送") && !review.includes("需要先修正"), "review should pass: " + review);
  await page.getByRole("button", { name: "确认发送" }).click();
  await page.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await page.locator(".modal-foot button", { hasText: "关闭" }).click();
  const sent = await apiCall(page, `/envelopes/${envA}`);
  assert(sent.data.status === "sent" && sent.data.fields?.length === 2 && sent.data.recipients?.length === 2, "send state wrong: " + JSON.stringify({ s: sent.data.status, f: sent.data.fields?.length, r: sent.data.recipients?.length }));
  console.log("CASE_A_OK: blank-title recipient + field saves persisted, review & send succeeded");

  // ===== Case B: recipient change and field placement merged quickly (race) =====
  const envBSetup = await page.evaluate(async ({ pdf64, title, email }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const call = async (p, m = "GET", b) => {
      const res = await fetch("/api/v1" + p, { method: m, credentials: "include", headers, body: b === undefined ? undefined : JSON.stringify(b) });
      return res.json();
    };
    const env = await call("/envelopes", "POST", { title });
    const bytes = Uint8Array.from(atob(pdf64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": me.csrfToken }, body: fd }).then((r) => r.json());
    return { id: env.id, email };
  }, { pdf64: fs.readFileSync(fixture("contract.pdf")).toString("base64"), title: `竞态保存${ts}`, email: `fast${ts}@example.com` });
  await page.goto(`${BASE}/app/envelopes/${envBSetup.id}/build`, { waitUntil: "networkidle" });
  await page.locator(".builder-page").waitFor({ timeout: 12000 });
  await page.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor({ timeout: 10000 });
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  const c = page.locator(".recipient-card").first();
  await c.getByPlaceholder("例如：林清和").fill("快速签署人");
  await c.getByPlaceholder("name@example.com").fill(envBSetup.email);
  // immediately jump to fields and place signature without waiting for debounce
  await page.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 15000 });
  await page.locator('.palette-btn[data-field-type="signature"]').click();
  const boxB = await page.locator(".fields-layout .field-layer").boundingBox();
  await page.locator(".fields-layout .field-layer").click({ position: { x: boxB.width * 0.4, y: boxB.height * 0.55 }, force: true });
  await page.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await page.waitForTimeout(1000);
  const detailB = await apiCall(page, `/envelopes/${envBSetup.id}`);
  assert(detailB.data.recipients?.length === 1 && detailB.data.fields?.length === 1, "race save failed: " + JSON.stringify({ r: detailB.data.recipients?.length, f: detailB.data.fields?.length }));
  assert((await page.locator(".builder-alert .notice-error").count()) === 0, "save error banner in race case");
  assert(bad422.length === 0, "unexpected 422 responses: " + bad422.join(" | "));
  console.log("CASE_B_OK: rapid recipient + field changes saved atomically without 422");

  // ===== Case C: upload DOCX (background conversion) and immediately edit draft -> must NOT 409 =====
  await page.goto(`${BASE}/app/envelopes/new`, { waitUntil: "networkidle" });
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor({ timeout: 15000 });
  const envC = page.url().match(/\/app\/envelopes\/([^/]+)\/build/)?.[1];
  assert(envC, "envC id missing");
  await page.locator(".dropzone input[type=file]").setInputFiles(fixture("contract.docx"));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  // The document is converting in the background; user immediately types title and adds a recipient.
  await page.locator(".title-input").fill(`DOCX转换并发${ts}`);
  await page.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor({ timeout: 10000 });
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  const cardC = page.locator(".recipient-card").first();
  await cardC.getByPlaceholder("例如：林清和").fill("转换期间签署人");
  await cardC.getByPlaceholder("name@example.com").fill(`docx${ts}@example.com`);
  await page.waitForTimeout(900);
  let detailC = null;
  for (let i = 0; i < 40; i++) {
    const r = await apiCall(page, `/envelopes/${envC}`);
    detailC = r.data;
    if (detailC.documents?.[0]?.conversion_status === "ready") break;
    await page.waitForTimeout(500);
  }
  assert(detailC?.documents?.[0]?.conversion_status === "ready", "docx conversion did not finish: " + JSON.stringify(detailC?.documents?.[0]?.conversion_status));
  assert(detailC.title === `DOCX转换并发${ts}`, "title lost during conversion conflict: " + JSON.stringify(detailC.title));
  assert(detailC.recipients?.length === 1 && detailC.recipients[0].name === "转换期间签署人", "recipient lost during conversion: " + JSON.stringify(detailC.recipients));
  assert(bad409.length === 0, "unexpected 409 conflict responses: " + bad409.join(" | "));
  assert(bad422.length === 0, "unexpected 422 responses: " + bad422.join(" | "));
  assert((await page.locator(".builder-alert .notice-error").count()) === 0, "save error banner during/after DOCX conversion: " + await page.locator(".builder-alert").allInnerTexts().then((x) => x.join(" | ")));
  assert((await page.locator(".save-pill").innerText()).includes("已自动保存"), "save pill should be saved after conversion edits");
  console.log("CASE_C_OK: DOCX conversion does not invalidate draft optimistic version (no 409)");

  const meaningful = errors.filter((e) => !/status of (400|401|409|422)/.test(e));
  assert(meaningful.length === 0, "browser errors: " + meaningful.join(" | "));
  console.log("R4_DRAFT_SAVE_FIX_E2E_OK");
} finally {
  await browser.close();
}
