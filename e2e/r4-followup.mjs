import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const password = "QiyinDemo2026";
const ownerEmail = `fuowner${ts}@example.com`;
const memberEmail = `fumember${ts}@example.com`;
const memberName = "跟进签署人";
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const shot = async (page, name) => { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log("shot:", name); };

const errors = [];
function watch(page, tag) {
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${tag}: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message}`));
}
function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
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
async function maybeStepUp(page) {
  const body = page.locator(".stepup-body");
  const shown = await body.waitFor({ state: "visible", timeout: 2500 }).then(() => true).catch(() => false);
  if (!shown) return false;
  await page.locator(".stepup-body input").fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await body.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(200);
  return true;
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
async function createInvite(page, email, role) {
  const r = await page.evaluate(async ({ email, role, password }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: JSON.stringify({ password }) }).then((r) => r.json());
    const inv = await fetch("/api/v1/invites", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken, "X-Step-Up-Token": su.token || "" }, body: JSON.stringify({ email, role }) });
    return { status: inv.status, data: await inv.json() };
  }, { email, role, password });
  assert(r.status === 200 && r.data.invite_url, "invite failed: " + JSON.stringify(r));
  return r.data.invite_url;
}
async function createEnvViaApi(page, title) {
  return await page.evaluate(async ({ title, pdf64, filename }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "X-CSRF-Token": me.csrfToken, "Content-Type": "application/json" };
    const env = await fetch("/api/v1/envelopes", { method: "POST", credentials: "include", headers, body: JSON.stringify({ title }) }).then((r) => r.json());
    const bytes = Uint8Array.from(atob(pdf64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], filename, { type: "application/pdf" }));
    const upRes = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": me.csrfToken }, body: fd });
    const up = await upRes.json();
    if (!up.document) throw new Error("upload failed " + JSON.stringify(up));
    return { envId: env.id, docId: up.document.id, csrf: me.csrfToken };
  }, { title, pdf64: fs.readFileSync(fixture("contract.pdf")).toString("base64"), filename: "contract.pdf" });
}
const browser = await chromium.launch({ channel: "chrome", headless: true });
const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
watch(owner, "OWNER");
let memberCtx, memberPage, signerCtx;
try {
  // 0. Register owner + invite a workspace member who will be recipient & handover successor
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("跟进验收所有者");
  await owner.locator('input[autocomplete="organization"]').fill(`跟进验收空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  const inviteUrl = await createInvite(owner, memberEmail, "sender");
  memberCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  memberPage = await memberCtx.newPage();
  watch(memberPage, "MEMBER");
  await memberPage.goto(inviteUrl, { waitUntil: "networkidle" });
  await memberPage.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
  await memberPage.locator('input[autocomplete="name"]').fill(memberName);
  const mws = memberPage.locator('.invite-form input[type="password"]');
  await mws.nth(0).fill(password);
  await mws.nth(1).fill(password);
  await memberPage.getByRole("button", { name: "设置密码并加入" }).click();
  await memberPage.waitForURL("**/app", { timeout: 15000 });
  await memberPage.waitForLoadState("networkidle");
  const memberMe = await memberPage.evaluate(() => fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json()));
  const memberUserId = memberMe.user.id;

  // 1. New envelope: title must start blank (no preset), manual input required
  await owner.goto(`${BASE}/app/envelopes/new`, { waitUntil: "networkidle" });
  await owner.locator(".builder-page").waitFor({ timeout: 12000 });
  const titleInput = owner.locator(".title-input");
  await titleInput.waitFor({ timeout: 8000 });
  assert((await titleInput.inputValue()) === "", "new envelope title must be empty, got: " + await titleInput.inputValue());
  assert((await titleInput.getAttribute("placeholder"))?.includes("请输入信封名称"), "title placeholder missing");
  const envId = owner.url().match(/\/app\/envelopes\/([^/]+)\/build/)?.[1];
  assert(envId, "envId missing from builder URL: " + owner.url());
  const beforeTitle = await apiCall(owner, `/envelopes/${envId}`);
  assert(beforeTitle.data.title === "", "created draft title should be empty: " + beforeTitle.data.title);
  console.log("new envelope title blank + manual input required ok");

  const envTitle = `跟进验收合同${ts}`;
  await titleInput.fill(envTitle);
  await owner.waitForTimeout(1100);
  const afterTitle = await apiCall(owner, `/envelopes/${envId}`);
  assert(afterTitle.data.title === envTitle, "manual title not saved: " + afterTitle.data.title);
  assert(String(afterTitle.data.email_subject || "").includes(envTitle), "email subject should follow manual title: " + afterTitle.data.email_subject);

  // upload main document
  await owner.locator('.dropzone input[type="file"]').setInputFiles(fixture("contract.pdf"));
  await owner.locator(".doc-item").first().waitFor({ timeout: 12000 });
  await owner.waitForTimeout(500);
  // upload reading attachment (no signature field needed)
  await owner.locator('.reading-attachments-block input[type="file"]').setInputFiles(fixture("clean-attachment.txt"));
  await owner.locator(".reading-attachment-item").first().waitFor({ timeout: 15000 });
  const readingItemText = await owner.locator(".reading-attachment-item").first().innerText();
  assert(readingItemText.includes("clean-attachment.txt"), "reading attachment not listed: " + readingItemText);
  await shot(owner, "160-builder-reading-attachments");
  console.log("reading attachment uploaded in builder");

  // set signer + handover successor via API
  const patched = await apiCall(owner, `/envelopes/${envId}`, "PATCH", {
    email_subject: `请签署《${envTitle}》`,
    recipients: [{ name: memberName, email: memberEmail, role: "signer", routing_order: 1, auth_method: "none" }],
  });
  assert(patched.status === 200, "patch recipients failed " + JSON.stringify(patched));
  const handover = await apiCall(owner, `/envelopes/${envId}/handover`, "PUT", { user_id: memberUserId });
  assert(handover.status === 200 && handover.data.handover?.user_id === memberUserId, "handover set failed: " + JSON.stringify(handover));

  // 2. Field gate: each signer (multi-signer) must have a signature field
  // Main envelope: place signature for the signer then send
  await owner.goto(`${BASE}/app/envelopes/${envId}/build`, { waitUntil: "networkidle" });
  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".review-layout").waitFor({ timeout: 10000 });
  await owner.getByRole("button", { name: "确认发送" }).click();
  await owner.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await owner.locator(".modal-foot button", { hasText: "关闭" }).click();
  console.log("main envelope sent");

  // Multi-signer gate: two signers, only one signature field -> blocked in UI and backend
  const multi = await createEnvViaApi(owner, `多人校验${ts}`);
  const mPatch = await apiCall(owner, `/envelopes/${multi.envId}`, "PATCH", {
    email_subject: `多人校验${ts}`,
    recipients: [
      { name: "签署人甲", email: `a${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" },
      { name: "签署人乙", email: `b${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" },
    ],
  });
  assert(mPatch.status === 200, "multi patch failed");
  await owner.goto(`${BASE}/app/envelopes/${multi.envId}/build`, { waitUntil: "networkidle" });
  await owner.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await owner.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await owner.locator('.palette-btn[data-field-type="signature"]').click();
  await owner.locator(".fields-layout .field-layer").click({ position: { x: 300, y: 430 } });
  await owner.locator(".field-box.ftype-signature").waitFor({ timeout: 6000 });
  await owner.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await owner.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  const gateText = await owner.locator(".builder-alert .notice-error").innerText();
  assert(gateText.includes("签署人乙") && gateText.includes("签名字段"), "multi-signer frontend gate missing second signer: " + gateText);
  assert(owner.url().includes("/build"), "should remain on builder fields");
  const multiDetail = await apiCall(owner, `/envelopes/${multi.envId}`);
  const sendTry = await apiCall(owner, `/envelopes/${multi.envId}/send`, "POST", { version: multiDetail.data.version, acknowledge_warnings: true });
  assert(sendTry.status === 422 && JSON.stringify(sendTry.data).includes("签署人乙"), "backend must reject second signer without signature: " + JSON.stringify(sendTry));
  await shot(owner, "161-multi-signer-gate");
  console.log("multi-signer signature-field gate ok (UI + backend)");

  // 3. Signer opens link, sees reading attachment, reads it, signs
  await owner.goto(`${BASE}/app/demo-inbox`, { waitUntil: "networkidle" });
  await owner.locator(".mail-card").first().waitFor({ timeout: 12000 });
  await owner.waitForTimeout(900);
  const card = owner.locator(".mail-card", { hasText: memberEmail }).first();
  const link = await card.locator("a.btn").getAttribute("href");
  assert(link && link.includes("/signing/enter/"), "sign link missing: " + link);
  signerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const signer = await signerCtx.newPage();
  watch(signer, "SIGNER");
  await signer.goto(link, { waitUntil: "networkidle" });
  await signer.waitForURL("**/sign", { timeout: 15000 });
  await signer.locator(".consent-card").waitFor({ timeout: 12000 });
  await signer.locator(".consent-check input").check();
  await signer.getByRole("button", { name: "同意并继续" }).click();
  await signer.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await signer.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await signer.locator(".sign-reading-card").waitFor({ timeout: 10000 });
  const readText = await signer.locator(".sign-reading-card").innerText();
  assert(readText.includes("clean-attachment.txt") && readText.includes("阅读附件"), "signer reading attachment missing: " + readText);
  await shot(signer, "162-signer-reading-attachment");
  const [popup] = await Promise.all([
    signer.waitForEvent("popup", { timeout: 10000 }),
    signer.locator(".sign-reading-item").first().click(),
  ]);
  await popup.waitForLoadState("domcontentloaded").catch(() => {});
  assert(popup.url().includes("/api/v1/signing/reading-attachments/"), "reading attachment popup URL unexpected: " + popup.url());
  await popup.close();
  console.log("signer opened reading attachment");

  // adopt signature
  await signer.locator(".sig-picker .link-btn").first().click();
  await signer.locator(".modal").waitFor({ timeout: 8000 });
  await signer.getByRole("button", { name: "采用并应用" }).click();
  await signer.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await signer.locator(".sig-thumb img").first().waitFor({ timeout: 8000 });
  await signer.locator(".sign-rail-foot button.btn-primary").click();
  await signer.locator(".modal-foot button.btn-seal").waitFor({ timeout: 8000 });
  if (await signer.locator(".intent-check input").count()) await signer.locator(".intent-check input").check();
  await signer.locator(".modal-foot button.btn-seal").click();
  await signer.locator(".sign-state-card").waitFor({ timeout: 20000 });
  console.log("signer completed");

  // 4. Completed artifacts: combined PDF includes certificate pages + digital signature
  let detail = null;
  for (let i = 0; i < 50; i++) {
    const res = await apiCall(owner, `/envelopes/${envId}`);
    detail = res.data;
    if (detail?.status === "completed" && (detail.artifacts || []).length >= 2) break;
    await owner.waitForTimeout(500);
  }
  assert(detail?.status === "completed" && (detail.artifacts || []).length >= 2, "artifacts not ready: " + JSON.stringify({ status: detail?.status, arts: detail?.artifacts?.length }));
  const pdfB64 = await owner.evaluate(async (eid) => {
    const res = await fetch(`/api/v1/envelopes/${eid}/artifacts/combined_pdf`, { credentials: "include" });
    if (!res.ok) throw new Error("combined download failed " + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = "";
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(bin);
  }, envId);
  const combined = Buffer.from(pdfB64, "base64");
  assert(combined.subarray(0, 5).toString() === "%PDF-", "combined artifact not PDF");
  assert(combined.includes(Buffer.from("/adbe.pkcs7.detached")), "combined PDF missing digital signature subfilter");
  assert(combined.includes(Buffer.from("/ByteRange")), "combined PDF missing ByteRange");
  assert(combined.length > fs.statSync(fixture("contract.pdf")).size + 5000, "combined PDF not larger than contract (certificate not merged?)");
  fs.writeFileSync("/tmp/qiyin_followup_combined.pdf", combined);
  await shot(owner, "163-detail-reading-attachments");
  console.log("combined PDF downloaded:", combined.length, "bytes with digital signature markers");

  // 5. Audit logs record view/download with identifiable actor/object
  const logs = await owner.evaluate(() => fetch("/api/v1/audit-logs?page_size=100", { credentials: "include" }).then((r) => r.json()));
  const items = logs.items || [];
  const find = (action, pred = () => true) => items.find((i) => i.action === action && pred(i));
  const up = find("reading_attachment.uploaded", (i) => i.actor_email === ownerEmail);
  assert(up && String(up.object_label).includes("clean-attachment.txt"), "audit missing reading upload identity/object: " + JSON.stringify(up));
  const rv = find("reading_attachment.viewed", (i) => i.actor_email === memberEmail && i.actor_name === memberName);
  assert(rv && String(rv.object_label).includes("clean-attachment.txt"), "audit missing reading view identity/object: " + JSON.stringify(rv && { actor: rv.actor_name, email: rv.actor_email, label: rv.object_label }));
  const dv = find("document.viewed", (i) => i.actor_email === memberEmail);
  assert(dv && String(dv.object_label).includes("contract.pdf"), "audit missing signer document view: " + JSON.stringify(dv && { actor: dv.actor_email, label: dv.object_label }));
  const ad = find("artifact.downloaded", (i) => i.actor_email === ownerEmail && i.meta?.kind === "combined_pdf");
  assert(ad && String(ad.object_label).includes(envTitle), "audit missing artifact download identity/object: " + JSON.stringify(ad && { actor: ad.actor_email, label: ad.object_label, meta: ad.meta }));
  const ev = find("envelope.viewed", (i) => i.actor_email === memberEmail);
  assert(ev, "audit missing signer envelope view");
  console.log("audit logs identify actor and object");

  // 6. Access control: recipient + handover successor cannot directly view/download while sender active
  await memberPage.goto(`${BASE}/app/envelopes/${envId}`, { waitUntil: "networkidle" });
  await memberPage.locator("[data-access-gate]").waitFor({ timeout: 10000 });
  const direct = await apiCall(memberPage, `/envelopes/${envId}`);
  assert(direct.status === 403, "active-sender handover recipient must not view envelope: " + direct.status);
  const artTry = await apiCall(memberPage, `/envelopes/${envId}/artifacts/combined_pdf`);
  assert(artTry.status === 403, "active-sender handover recipient must not download artifact: " + artTry.status);
  console.log("handover successor blocked while sender active (access gate + 403)");

  const meaningful = errors.filter((e) => !/status of (400|401|403|409|422)/.test(e));
  assert(meaningful.length === 0, "page errors: " + meaningful.slice(0, 4).join(" || "));
  console.log("R4_FOLLOWUP_E2E_OK");
} catch (e) {
  console.error("R4_FOLLOWUP_E2E_FAIL", e.message);
  try { await owner.screenshot({ path: `${SHOTS}/followup-fail.png` }); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await signerCtx?.close().catch(() => {});
  await memberCtx?.close().catch(() => {});
  await ownerCtx.close().catch(() => {});
  await browser.close();
}
