import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `vfowner${ts}@example.com`;
const s1Email = `vfs1${ts}@example.com`;
const s2Email = `vfs2${ts}@example.com`;
const assert = (c, m) => { if (!c) throw new Error(m); };
const shot = async (page, name) => { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log("shot:", name); };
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
async function inboxLink(owner, envId, email, template = "invitation") {
  for (let i = 0; i < 40; i++) {
    const res = await apiCall(owner, "/demo-inbox");
    const items = res.data?.items || [];
    const mail = items.find((n) => n.envelope_id === envId && n.template === template && n.to_email === email);
    if (mail && (template === "invitation" ? mail.link : mail.body_text)) return mail;
    await owner.waitForTimeout(400);
  }
  throw new Error(`inbox mail not found: ${envId} ${email} ${template}`);
}
async function enterSigning(page, link) {
  await page.goto(link, { waitUntil: "networkidle" });
  await page.waitForURL("**/sign", { timeout: 15000 });
  await page.locator(".consent-card").waitFor({ timeout: 12000 });
  await page.locator(".consent-check input").check();
  await page.getByRole("button", { name: "同意并继续" }).click();
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
watch(owner, "OWNER");
let signerCtx, signerPage;

try {
  // Register owner
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("校验修复验收");
  await owner.locator('input[autocomplete="organization"]').fill(`校验修复空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  // ============== Scenario 1: title typed right after creating new envelope must survive ==============
  const envTitle1 = `手输信封名${ts}`;
  await owner.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await owner.waitForURL("**/build", { timeout: 15000 });
  await owner.locator(".builder-page").waitFor({ timeout: 15000 });
  const titleInput = owner.locator(".title-input");
  await titleInput.fill(envTitle1);
  // do not pause: continue right away (previously a late GET reset the title to empty)
  await owner.locator(".dropzone input[type=file]").setInputFiles(fixture("contract.pdf"));
  await owner.locator(".doc-item").first().waitFor({ timeout: 20000 });
  assert((await titleInput.inputValue()) === envTitle1, "title got reset after typing: " + await titleInput.inputValue());
  await owner.waitForTimeout(900);
  assert((await titleInput.inputValue()) === envTitle1, "title lost after save delay: " + await titleInput.inputValue());
  const env1Id = owner.url().match(/\/app\/envelopes\/([^/]+)\/build/)?.[1];
  assert(env1Id, "env1 id missing");
  const d1 = await apiCall(owner, `/envelopes/${env1Id}`);
  assert(d1.data.title === envTitle1, "server title not saved: " + JSON.stringify(d1.data.title));

  // Recipient via UI with email OTP verification (preferred verification method)
  await owner.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await owner.locator(".recipients-layout").waitFor({ timeout: 10000 });
  await owner.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  const card = owner.locator(".recipient-card").first();
  await card.getByPlaceholder("例如：林清和").fill("签署人甲");
  await card.getByPlaceholder("name@example.com").fill(s1Email);
  await card.locator("select").nth(1).selectOption("email_otp");
  await owner.waitForTimeout(900);

  // Fields step: add signature for the only signing party, then check & send immediately
  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await owner.locator(".palette-btn[data-field-type=signature]").click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  const reviewText1 = await owner.locator(".review-status").innerText();
  assert(reviewText1.includes("可以发送") && !reviewText1.includes("信封名称"), "review should pass with title typed: " + reviewText1);
  const reviewTitle = await owner.locator(".review-aside h3").innerText();
  assert(reviewTitle === envTitle1, "review summary title mismatch: " + reviewTitle);
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await owner.locator(".modal-foot button", { hasText: "关闭" }).click();
  const sent1 = await apiCall(owner, `/envelopes/${env1Id}`);
  assert(sent1.data.status === "sent" && sent1.data.title === envTitle1, "env1 send/title wrong: " + JSON.stringify({ title: sent1.data.title, status: sent1.data.status }));
  console.log("SCENARIO1_OK: manual title kept through review & send");

  // ============== Scenario 2: field gate only on click, no live validation, accurate rerun ==============
  const env2Title = `校验回归${ts}`;
  const setup2 = await owner.evaluate(async ({ pdf64, title, emailBase }) => {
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
    await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": me.csrfToken }, body: fd }).then((r) => r.json());
    await call(`/envelopes/${env.id}`, "PATCH", {
      email_subject: "校验回归",
      recipients: [
        { name: "签署人甲", email: "a" + emailBase, role: "signer", routing_order: 1, auth_method: "none" },
        { name: "签署人乙", email: "b" + emailBase, role: "signer", routing_order: 1, auth_method: "none" },
      ],
    });
    return { id: env.id };
  }, { pdf64: fs.readFileSync(fixture("contract.pdf")).toString("base64"), title: env2Title, emailBase: `${ts}@example.com` });
  const env2Id = setup2.id;

  await owner.goto(`${BASE}/app/envelopes/${env2Id}/build`, { waitUntil: "networkidle" });
  await owner.locator(".builder-page").waitFor({ timeout: 12000 });
  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });

  // Add signature for default recipient (甲); 乙 is missing one
  await owner.locator(".palette-btn[data-field-type=signature]").click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  // Before clicking check, no alert exists (no live validation)
  assert((await owner.locator(".builder-alert .notice-error").count()) === 0, "validation must not run before clicking check");
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const gate1 = await owner.locator(".builder-alert .notice-error").innerText();
  assert(gate1.includes("签署人乙") && gate1.includes("签名字段") && !gate1.includes("签署人甲"), "gate should only flag 乙: " + gate1);
  assert(await owner.locator(".fields-layout").isVisible(), "should stay on fields step");

  // Add a non-signature field for 乙: stale alert hides, nothing re-validates live
  await owner.locator(".fields-palette select").first().selectOption({ label: "签署人乙 · 签署人" });
  await owner.locator(".palette-btn[data-field-type=text]").click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 450, y: 520 } });
  await owner.waitForTimeout(900);
  assert((await owner.locator(".builder-alert .notice-error").count()) === 0, "alert should clear on edit without re-validating live");
  // Party colors: distinct color per signing party, legend + owner shown on every field box
  const colorInfo = await owner.evaluate(() => {
    const chips = Array.from(document.querySelectorAll(".party-chip")).map((el) => ({
      name: (el.querySelector("span:nth-child(2)")?.textContent || "").trim(),
      color: getComputedStyle(el.querySelector(".party-dot")).backgroundColor,
    }));
    const boxes = Array.from(document.querySelectorAll(".field-box")).map((el) => ({
      party: el.getAttribute("data-party"),
      border: getComputedStyle(el).borderTopColor,
      label: (el.querySelector(".field-box-label")?.textContent || "").trim(),
    }));
    const selectValue = document.querySelector(".fields-palette select")?.value;
    return { chips, boxes, selectValue };
  });
  assert(colorInfo.chips.length === 2, "party legend should list both signing parties: " + JSON.stringify(colorInfo.chips));
  assert(colorInfo.chips[0].color !== colorInfo.chips[1].color, "party colors must be distinct: " + JSON.stringify(colorInfo.chips));
  assert(colorInfo.boxes.length === 2, "should have two placed fields: " + JSON.stringify(colorInfo.boxes));
  assert(new Set(colorInfo.boxes.map((b) => b.party)).size === 2, "field boxes should belong to two parties: " + JSON.stringify(colorInfo.boxes));
  assert(colorInfo.boxes.every((b) => b.label.includes("签署人甲") || b.label.includes("签署人乙")), "field labels should show party name: " + JSON.stringify(colorInfo.boxes));
  for (const box of colorInfo.boxes) {
    const chip = colorInfo.chips.find((c) => box.label.includes(c.name));
    assert(chip && chip.color === box.border, `field border color should match its party chip: ${JSON.stringify({ box, chip })}`);
  }
  await shot(owner, "170-gate-cleared-after-edit");

  // Clicking check again: accurate fresh result, still only 乙
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const gate2 = await owner.locator(".builder-alert .notice-error").innerText();
  assert(gate2.includes("签署人乙") && gate2.includes("签名字段") && !gate2.includes("签署人甲"), "re-check should only flag 乙 (text field does not satisfy): " + gate2);
  assert((gate2.match(/缺少签名字段/g) || []).length === 1, "re-check should report exactly one missing party: " + gate2);

  // Add signature for 乙 -> next click passes to review
  await owner.locator(".palette-btn[data-field-type=signature]").click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 450, y: 640 } });
  await owner.waitForTimeout(600);
  assert((await owner.locator(".builder-alert .notice-error").count()) === 0, "alert should clear after adding 乙 signature");
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  const review2 = await owner.locator(".review-status").innerText();
  assert(review2.includes("可以发送") && !review2.includes("需要先修正"), "review should pass after both signers have signature: " + review2);
  await shot(owner, "171-review-ready-after-gate");
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await owner.locator(".modal-foot button", { hasText: "关闭" }).click();
  console.log("SCENARIO2_OK: click-only gate, no live validation, accurate re-check");

  // ============== Scenario 3: full browser signing flow (email OTP + no handwritten signature) ==============
  const mail1 = await inboxLink(owner, env1Id, s1Email, "invitation");
  signerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  signerPage = await signerCtx.newPage();
  watch(signerPage, "S1");
  await signerPage.goto(mail1.link, { waitUntil: "networkidle" });
  await signerPage.waitForURL("**/sign", { timeout: 15000 });
  // email OTP gate comes before consent (preferred verification)
  await signerPage.locator(".sign-gate-card").waitFor({ timeout: 12000 });
  await signerPage.getByRole("button", { name: "发送验证码到邮箱" }).click();
  const otpMail = await inboxLink(owner, env1Id, s1Email, "otp");
  const mcode = (otpMail.body_text || "").match(/\b(\d{6})\b/);
  assert(mcode, "6-digit OTP not found in mail body: " + (otpMail.body_text || "").slice(0, 200));
  await signerPage.locator(".gate-form input").fill(mcode[1]);
  await signerPage.getByRole("button", { name: "验证并继续" }).click();
  await signerPage.locator(".consent-card").waitFor({ timeout: 12000 });
  await signerPage.locator(".consent-check input").check();
  await signerPage.getByRole("button", { name: "同意并继续" }).click();
  await signerPage.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await signerPage.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  // Signature field is optional (no handwriting): complete directly
  const optHint = signerPage.locator(".sign-field-card .sig-empty");
  await optHint.first().waitFor({ timeout: 10000 });
  assert((await optHint.first().innerText()).includes("可选"), "signature should be optional: " + await optHint.first().innerText());
  await shot(signerPage, "172-signer-optional-signature");
  await signerPage.locator(".sign-rail-foot button.btn-primary").click();
  await signerPage.locator(".modal-title", { hasText: "确认完成本次签署" }).waitFor({ timeout: 8000 });
  await signerPage.locator(".intent-check input").check();
  await signerPage.locator(".modal-foot button.btn-seal").click();
  await signerPage.locator(".sign-state-card").waitFor({ timeout: 15000 });
  await signerPage.waitForTimeout(400);
  console.log("signer1 (email OTP) finished without handwritten signature");

  // Wait env1 completed + artifacts
  let detail1 = null;
  for (let i = 0; i < 60; i++) {
    const r = await apiCall(owner, `/envelopes/${env1Id}`);
    detail1 = r.data;
    if (detail1.status === "completed" && (detail1.artifacts || []).length >= 2) break;
    await owner.waitForTimeout(500);
  }
  assert(detail1?.status === "completed" && (detail1.artifacts || []).length >= 2, "env1 not completed with artifacts: " + JSON.stringify({ s: detail1?.status, a: detail1?.artifacts?.length }));
  console.log("env1 completed + artifacts generated");

  // Env2: two signers complete through browser, neither draws a signature
  for (const [label, email] of [["甲", "a" + ts + "@example.com"], ["乙", "b" + ts + "@example.com"]]) {
    const mail = await inboxLink(owner, env2Id, email, "invitation");
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
    const page = await ctx.newPage();
    watch(page, `S2-${label}`);
    await enterSigning(page, mail.link);
    await page.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
    await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
    await page.locator(".sign-field-card .sig-empty").first().waitFor({ timeout: 10000 });
    await page.locator(".sign-rail-foot button.btn-primary").click();
    await page.locator(".modal-title", { hasText: "确认完成本次签署" }).waitFor({ timeout: 8000 });
    await page.locator(".intent-check input").check();
    await page.locator(".modal-foot button.btn-seal").click();
    await page.locator(".sign-state-card").waitFor({ timeout: 15000 });
    await page.waitForTimeout(300);
    await ctx.close();
    console.log(`env2 signer ${label} signed without handwritten signature`);
  }
  let detail2 = null;
  for (let i = 0; i < 60; i++) {
    const r = await apiCall(owner, `/envelopes/${env2Id}`);
    detail2 = r.data;
    if (detail2.status === "completed" && (detail2.artifacts || []).length >= 2) break;
    await owner.waitForTimeout(500);
  }
  assert(detail2?.status === "completed" && (detail2.artifacts || []).length >= 2, "env2 not completed with artifacts: " + JSON.stringify({ s: detail2?.status, a: detail2?.artifacts?.length }));

  // Owner opens detail page and downloads combined PDF through browser
  await owner.goto(`${BASE}/app/envelopes/${env2Id}`, { waitUntil: "networkidle" });
  await owner.locator(".detail-page").waitFor({ timeout: 15000 });
  const detailText = await owner.locator("body").innerText();
  assert(detailText.includes("已完成") || detailText.includes("completed"), "detail page should show completed");
  await shot(owner, "173-detail-completed");
  const combined = await owner.evaluate(async (eid) => {
    const res = await fetch(`/api/v1/envelopes/${eid}/artifacts/combined_pdf`, { credentials: "include" });
    if (!res.ok) return { ok: false, status: res.status };
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return { ok: true, head: new TextDecoder().decode(buf.subarray(0, 5)), size: buf.length, b64: btoa(bin) };
  }, env2Id);
  assert(combined.ok && combined.head === "%PDF-", "combined PDF download failed: " + JSON.stringify({ ok: combined.ok, head: combined.head }));
  fs.writeFileSync("/tmp/qiyin_validation_fix_combined.pdf", Buffer.from(combined.b64, "base64"));
  console.log("combined PDF downloaded:", combined.size, "bytes");

  const meaningful = errors.filter((e) => !/status of (400|401|409|422)/.test(e));
  assert(meaningful.length === 0, "browser errors: " + meaningful.join(" | "));
  console.log("R4_VALIDATION_FIX_E2E_OK");
} finally {
  await browser.close();
}
