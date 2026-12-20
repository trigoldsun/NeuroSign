import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `rsowner${ts}@example.com`;
const ownerWs = `签署样式空间${ts}`;
const signer1Email = `rss1${ts}@example.com`;
const reviewerEmail = `rsrev${ts}@example.com`;
const signer2Email = `rss2${ts}@example.com`;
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
  const q = await page.locator(".human-question").innerText();
  await box.locator("input").fill(solveHuman(q));
  await box.getByRole("button", { name: "验证", exact: true }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function shot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log("shot:", name);
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function ownerCall(page, path, method = "GET", body) {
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

async function enterSigning(page, link) {
  await page.goto(link, { waitUntil: "networkidle" });
  await page.waitForURL("**/sign", { timeout: 15000 });
  await page.locator(".consent-card").waitFor({ timeout: 12000 });
  await page.locator(".consent-check input").check();
  await page.getByRole("button", { name: "同意并继续" }).click();
  await page.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(1200);
}

async function adoptSignature(page) {
  await page.locator(".sign-field-card .sig-actions .link-btn").first().click();
  await page.locator(".modal-body").waitFor({ timeout: 8000 });
  await page.getByRole("button", { name: "采用并应用" }).click();
  await page.locator(".modal-body").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(900);
}

async function dragFieldBy(page, locator, dx, dy) {
  const box = await locator.boundingBox();
  assert(box, "field box not visible for drag");
  const sx = box.x + box.width / 2;
  const sy = box.y + Math.min(box.height / 2, 18);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + dx, sy + dy, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(250);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const watch = (page, tag) => {
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${tag} CONSOLE: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message}`));
};

const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
watch(owner, "OWNER");

try {
  // 1. Owner registers via UI
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("签章验收管理员");
  await owner.locator('input[autocomplete="organization"]').fill(ownerWs);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  // 2. Setup draft + uploaded PDF + recipients (incl. reviewer) via API
  const setup = await owner.evaluate(async ({ pdfBase64, s1, rev, s2 }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const csrf = me.csrfToken;
    const jsonHeaders = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
    const call = async (path, method = "GET", body) => {
      const res = await fetch("/api/v1" + path, { method, credentials: "include", headers: jsonHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error("API " + path + " " + res.status + " " + JSON.stringify(data));
      return data;
    };
    const env = await call("/envelopes", "POST", { title: "审阅与签章样式验收" });
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const up = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd }).then((r) => r.json());
    const patched = await call(`/envelopes/${env.id}`, "PATCH", {
      email_subject: "请签署并审阅",
      recipients: [
        { name: "签署人甲", email: s1, role: "signer", routing_order: 1, auth_method: "none" },
        { name: "审阅人乙", email: rev, role: "reviewer", routing_order: 1, auth_method: "none" },
        { name: "签署人丙", email: s2, role: "signer", routing_order: 2, auth_method: "none" },
      ],
    });
    return { eid: env.id };
  }, { pdfBase64, s1: signer1Email, rev: reviewerEmail, s2: signer2Email });

  // 3. Builder: reviewer role option + field step validation + drag/drop/modify/delete + date format + signature styles
  await owner.goto(`${BASE}/app/envelopes/${setup.eid}/build`, { waitUntil: "networkidle" });
  await owner.locator(".builder-page").waitFor();
  await owner.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await owner.locator(".role-add-row").waitFor({ timeout: 10000 });
  const addRoleTexts = await owner.locator(".role-add-row .chip-btn").allInnerTexts();
  assert(addRoleTexts.some((t) => t.includes("审阅人")), "reviewer role chip missing: " + addRoleTexts.join(","));

  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  const layer = owner.locator(".fields-layout .field-layer");

  // 3.1 Clicking next without signature fields must stay on fields step and show error
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 6000 });
  const gateText = await owner.locator(".builder-alert .notice-error").innerText();
  assert(gateText.includes("签名字段") && gateText.includes("签署人甲"), "signature gate message missing: " + gateText);
  assert(await owner.locator(".fields-layout").isVisible(), "should stay on fields step when signature missing");
  await shot(owner, "99-builder-signature-gate");
  console.log("next-step signature validation gated");

  // 3.2 Drag date field from palette to paper
  const datePalette = owner.locator('.palette-btn[data-field-type="date"]');
  await datePalette.dragTo(layer, { targetPosition: { x: 470, y: 380 } });
  const dateField = owner.locator(".field-box.ftype-date");
  await dateField.waitFor({ timeout: 8000 });
  assert((await dateField.count()) === 1, "dragged date field count wrong");
  const dateFormatSelect = owner.locator(".props-panel .field", { hasText: "日期格式" }).locator("select");
  await dateFormatSelect.waitFor({ timeout: 5000 });
  const defaultDateFormat = await dateFormatSelect.inputValue();
  assert(defaultDateFormat === "YYYY-MM-DD HH:mm:ss UTC", "default date format should be full UTC: " + defaultDateFormat);
  assert((await dateFormatSelect.locator("option").count()) >= 8, "date format options missing");
  const labelInput = owner.locator(".props-panel .field", { hasText: "字段标签" }).locator("input");
  await labelInput.fill("签署日期");
  await dateFormatSelect.selectOption("YYYY年MM月DD日");
  assert((await dateFormatSelect.inputValue()) === "YYYY年MM月DD日", "date format change failed");
  await shot(owner, "100-builder-date-format");
  await dateFormatSelect.selectOption("YYYY-MM-DD HH:mm:ss UTC");
  assert((await dateFormatSelect.inputValue()) === "YYYY-MM-DD HH:mm:ss UTC", "date format restore to UTC failed");
  console.log("date field drag + modify + format options ok");

  // 3.3 Add text field, modify label, delete it
  await owner.locator('.palette-btn[data-field-type="text"]').click();
  await layer.click({ position: { x: 360, y: 470 } });
  const textField = owner.locator(".field-box.ftype-text");
  await textField.waitFor({ timeout: 6000 });
  await owner.locator(".props-panel .field", { hasText: "字段标签" }).locator("input").fill("待删除字段");
  assert((await owner.locator(".props-panel .field", { hasText: "字段标签" }).locator("input").inputValue()) === "待删除字段", "label edit failed");
  await owner.locator(".props-actions button", { hasText: "删除字段" }).click();
  await owner.waitForFunction(() => document.querySelectorAll(".field-box.ftype-text").length === 0, null, { timeout: 6000 });
  console.log("new field editable + deletable ok");

  // 3.4 Signer 1: signature (standard) placed via click, moved by drag
  const recipientSelect = owner.locator(".fields-palette select").first();
  await recipientSelect.selectOption({ label: "签署人甲 · 签署人" });
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await layer.click({ position: { x: 230, y: 470 } });
  const sigBoxes = owner.locator(".field-box.ftype-signature");
  await sigBoxes.first().waitFor({ timeout: 6000 });
  assert((await sigBoxes.count()) === 1, "signer1 signature field missing");
  const sigStyleSelect = owner.locator(".props-panel .field", { hasText: "签名样式" }).locator("select");
  await sigStyleSelect.waitFor({ timeout: 5000 });
  assert((await sigStyleSelect.inputValue()) === "standard", "default signature style should be standard");
  const s1Box = sigBoxes.first();
  const beforeStyle = await s1Box.getAttribute("style");
  await dragFieldBy(owner, s1Box, 70, 40);
  const afterStyle = await s1Box.getAttribute("style");
  assert(beforeStyle !== afterStyle, "signature field should move by drag: " + beforeStyle + " / " + afterStyle);
  await shot(owner, "101-builder-fields-layout");
  console.log("signer1 signature drag ok");

  // 3.5 Signer 2: signature detailed style (auto taller), placed & dragged
  await recipientSelect.selectOption({ label: "签署人丙 · 签署人" });
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await layer.click({ position: { x: 360, y: 640 } });
  await owner.waitForFunction(() => document.querySelectorAll(".field-box.ftype-signature").length === 2, null, { timeout: 6000 });
  await sigStyleSelect.selectOption("detailed");
  assert((await sigStyleSelect.inputValue()) === "detailed", "signature style change failed");
  const s2Box = sigBoxes.nth(1);
  const hBefore = (await s2Box.boundingBox()).height;
  await dragFieldBy(owner, s2Box, -40, -30);
  const hAfter = (await s2Box.boundingBox()).height;
  assert(hBefore > 60 && Math.abs(hAfter - hBefore) < 2, `detailed signature should be taller: ${hBefore}/${hAfter}`);
  console.log("signer2 detailed signature style ok");

  // 3.5b Unified rule: reviewer also needs at least one signature field (no text-only shortcut)
  await recipientSelect.selectOption({ label: "审阅人乙 · 审阅人" });
  await owner.locator('.palette-btn[data-field-type="text"]').click();
  await layer.click({ position: { x: 500, y: 560 } });
  await owner.waitForFunction(() => document.querySelectorAll(".field-box.ftype-text").length === 1, null, { timeout: 6000 });
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const revGate = await owner.locator(".builder-alert .notice-error").innerText();
  assert(revGate.includes("审阅人「审阅人乙」") && revGate.includes("签名字段"), "reviewer text-only must still be blocked: " + revGate);
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await layer.click({ position: { x: 500, y: 700 } });
  await owner.waitForFunction(() => document.querySelectorAll(".field-box.ftype-signature").length === 3, null, { timeout: 6000 });
  console.log("reviewer signature field placement ok (text-only rejected)");

  // 3.6 Next now passes -> review -> send via UI
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  assert(!(await owner.locator(".review-status").innerText()).includes("需要先修正"), "review should be ready: " + await owner.locator(".review-status").innerText());
  await shot(owner, "102-builder-review-ready");
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByText("信封已发出").waitFor({ timeout: 10000 });
  await owner.getByRole("button", { name: "查看信封详情" }).click();
  await owner.waitForURL("**/app/envelopes/**", { timeout: 10000 });
  await owner.waitForLoadState("networkidle");
  console.log("envelope sent from builder UI");

  async function getInviteLink(email) {
    for (let i = 0; i < 30; i++) {
      const res = await ownerCall(owner, "/demo-inbox");
      const items = res.data?.items || [];
      const mail = items.find((n) => n.envelope_id === setup.eid && n.template === "invitation" && n.to_email === email);
      if (mail?.link) return mail.link;
      await owner.waitForTimeout(500);
    }
    throw new Error("invitation link not found for " + email);
  }

  // 4. Signer 1: adopts signature and sees DocuSign-style standard stamp
  const s1Ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const s1Page = await s1Ctx.newPage();
  watch(s1Page, "S1");
  await enterSigning(s1Page, await getInviteLink(signer1Email));
  const s1Stamp = s1Page.locator(".sign-field-box.ftype-signature:not(.is-prior) .sig-stamp");
  await adoptSignature(s1Page);
  await s1Stamp.waitFor({ timeout: 8000 });
  const s1StampText = await s1Stamp.textContent();
  assert(s1StampText.includes("ElectronicSigned by:") && s1StampText.includes(signer1Email) && s1StampText.includes("邮箱："), "signer1 stamp text missing: " + s1StampText);
  assert((await s1Stamp.getAttribute("data-style")) === "standard", "signer1 stamp style should be standard");
  await shot(s1Page, "103-signer1-standard-stamp");
  await s1Page.locator(".sign-rail-foot button.btn-primary").click();
  await s1Page.locator(".intent-check input").check();
  await s1Page.locator(".modal-foot button.btn-seal").click();
  await s1Page.locator(".sign-state-card").waitFor({ timeout: 15000 });
  console.log("signer1 signed; stamp verified");

  // 5. Reviewer completes review without handwritten signature (signature field auto-generated on confirm)
  const revCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const revPage = await revCtx.newPage();
  watch(revPage, "REVIEWER");
  await enterSigning(revPage, await getInviteLink(reviewerEmail));
  await revPage.locator("#sf-reviewer").waitFor({ timeout: 8000 });
  const revRail = await revPage.locator(".sign-rail").innerText();
  assert(revRail.includes("审阅确认") && revRail.includes("确认已审阅"), "reviewer action UI missing: " + revRail.slice(0, 200));
  const revOptional = revPage.locator(".sign-field-card .sig-empty");
  await revOptional.first().waitFor({ timeout: 8000 });
  assert((await revOptional.first().innerText()).includes("可选"), "reviewer signature should be optional: " + await revOptional.first().innerText());
  await shot(revPage, "104-reviewer-confirm-card");
  await revPage.locator(".sign-rail-foot button.btn-primary").click();
  await revPage.locator(".modal-title", { hasText: "确认已完成审阅" }).waitFor({ timeout: 6000 });
  await revPage.locator(".intent-check input").check();
  await revPage.locator(".modal-foot button.btn-seal").click();
  await revPage.locator(".sign-state-card").waitFor({ timeout: 15000 });
  await revPage.locator(".sign-state-card", { hasText: "已完成审阅" }).waitFor({ timeout: 10000 });
  await shot(revPage, "105-reviewer-done");
  console.log("reviewer reviewed without handwritten signature (auto e-signature)");

  // 6. Signer 2 previews prior signatures & date value
  const s2Ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const s2Page = await s2Ctx.newPage();
  watch(s2Page, "S2");
  await enterSigning(s2Page, await getInviteLink(signer2Email));
  const priorSig = s2Page.locator('.sign-field-box.is-prior.ftype-signature .sig-stamp[aria-label*="签署人甲"]').first();
  await priorSig.waitFor({ timeout: 10000 });
  const priorText = await priorSig.textContent();
  assert(priorText.includes("ElectronicSigned by:") && priorText.includes(signer1Email), "prior signature preview missing: " + priorText);
  const priorDate = s2Page.locator(".sign-field-box.is-prior.ftype-date");
  await priorDate.waitFor({ timeout: 6000 });
  assert((await priorDate.innerText()).includes("UTC"), "prior date value should use UTC format: " + await priorDate.innerText());
  await shot(s2Page, "106-signer2-prior-preview");
  await adoptSignature(s2Page);
  const ownStamp = s2Page.locator(".sign-field-box.ftype-signature:not(.is-prior) .sig-stamp");
  await ownStamp.waitFor({ timeout: 8000 });
  assert((await ownStamp.getAttribute("data-style")) === "detailed", "signer2 stamp should be detailed");
  const ownText = await ownStamp.textContent();
  assert(ownText.includes("签名者名称：") && ownText.includes("邮箱：") && ownText.includes("签名原因：") && ownText.includes("签名时间："), "detailed stamp text missing: " + ownText);
  assert(ownText.includes(signer2Email), "detailed stamp email missing");
  await shot(s2Page, "107-signer2-detailed-stamp");
  await s2Page.locator(".sign-rail-foot button.btn-primary").click();
  await s2Page.locator(".intent-check input").check();
  await s2Page.locator(".modal-foot button.btn-seal").click();
  await s2Page.locator(".sign-state-card").waitFor({ timeout: 15000 });
  console.log("signer2 prior preview ok + detailed stamp adopted");

  // 7. Wait artifacts and download combined PDF
  let eid = setup.eid;
  let detail = null;
  for (let i = 0; i < 40; i++) {
    const res = await ownerCall(owner, `/envelopes/${eid}`);
    detail = res.data;
    if (detail?.status === "completed" && (detail.artifacts || []).length >= 2) break;
    await owner.waitForTimeout(500);
  }
  assert(detail?.status === "completed", "envelope not completed: " + detail?.status);
  const artifacts = detail.artifacts || [];
  assert(artifacts.length >= 2, "artifacts not generated");
  const pdfB64 = await owner.evaluate(async (eid) => {
    const res = await fetch(`/api/v1/envelopes/${eid}/artifacts/combined_pdf`, { credentials: "include" });
    if (!res.ok) throw new Error("download failed " + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  }, eid);
  const pdfBytes = Buffer.from(pdfB64, "base64");
  assert(pdfBytes.subarray(0, 5).toString() === "%PDF-", "downloaded artifact is not PDF");
  fs.writeFileSync("/tmp/qiyin_e2e_combined.pdf", pdfBytes);
  console.log("combined PDF downloaded:", pdfBytes.length, "bytes");

  const meaningful = errors.filter((e) => !/status of (400|401|409|422)/.test(e));
  assert(meaningful.length === 0, "console/page errors: " + meaningful.join(" | "));
  console.log("REVIEWER_SIGNATURE_E2E_OK");
} finally {
  await browser.close();
}
