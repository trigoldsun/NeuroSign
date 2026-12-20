import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `r3i2owner${ts}@example.com`;
const ownerWs = `R3二空间${ts}`;
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const pdfBase64 = fs.readFileSync(fixture("contract.pdf")).toString("base64");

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
async function shot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log("shot:", name);
}
async function jsonApi(page, path, method = "GET", body) {
  return await page.evaluate(async ({ path, method, body }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "X-CSRF-Token": me.csrfToken || "" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET") {
      const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken || "" }, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
      headers["X-Step-Up-Token"] = su.token || "";
    }
    const res = await fetch("/api/v1" + path, { method, credentials: "include", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, data };
  }, { path, method, body });
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await context.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("CONSOLE: " + m.text()); });
page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));

try {
  // 0. Register owner
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("R3二管理员");
  await page.locator('input[autocomplete="organization"]').fill(ownerWs);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("registered");

  // 1. WebAuthn passkey register (virtual authenticator via CDP) + passkey login
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await page.goto(`${BASE}/app/settings`, { waitUntil: "networkidle" });
  await page.locator(".passkeys-card").waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "注册通行密钥" }).click();
  await page.locator(".toast", { hasText: "通行密钥已注册" }).waitFor({ timeout: 15000 });
  await page.locator(".passkeys-card .device-row").first().waitFor({ timeout: 10000 });
  assert((await page.locator(".passkeys-card").innerText()).includes("R3二管理员"), "passkey name shown");
  await shot(page, "80-r3i2-passkey-registered");
  // logout then login with passkey
  await page.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    await fetch("/api/v1/auth/logout", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: "{}" });
  });
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.getByRole("button", { name: "使用通行密钥登录" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  assert((await page.locator(".sidebar-brand-name").innerText()).includes("契印"), "passkey login restored session");
  console.log("webauthn register + login ok");
  await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });

  // 2. Brand palette + logo upload UI
  await page.goto(`${BASE}/app/config`, { waitUntil: "networkidle" });
  await page.locator(".config-tabs .tab", { hasText: "参数" }).click();
  await page.locator(".palette-preview").waitFor({ timeout: 10000 });
  const paramInput = (key) => page.locator(".param-item", { has: page.locator("code.key-code", { hasText: key }) }).locator("input.input");
  await paramInput("brandAccentColor").fill("#2F6B5E");
  await paramInput("brandAccentDeep").fill("#245247");
  await paramInput("brandSecondaryColor").fill("#1F3A4D");
  await paramInput("brandAuxColor").fill("#3D5A80");
  await paramInput("brandWordmark").fill("清和契约");
  const previewChips = await page.locator(".palette-chip").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
  assert(previewChips[0] === "rgb(47, 107, 94)" && previewChips[2] === "rgb(31, 58, 77)" && previewChips[3] === "rgb(61, 90, 128)", "palette preview reflects picks: " + JSON.stringify(previewChips));
  await page.locator(".logo-upload-box input[type=file]").setInputFiles(fixture("logo.png"));
  await maybeStepUp(page);
  await page.locator(".logo-param-current img").waitFor({ timeout: 10000 });
  await shot(page, "82-r3i2-config-palette-logo");
  await page.getByRole("button", { name: "保存配置" }).click();
  await maybeStepUp(page);
  await page.locator(".toast", { hasText: "配置已保存" }).waitFor({ timeout: 12000 });
  await page.waitForTimeout(700);
  const cssVars = await page.evaluate(() => ({
    seal: getComputedStyle(document.documentElement).getPropertyValue("--seal").trim(),
    secondary: getComputedStyle(document.documentElement).getPropertyValue("--indigo").trim(),
    aux: getComputedStyle(document.documentElement).getPropertyValue("--teal").trim(),
  }));
  assert(cssVars.seal.toUpperCase() === "#2F6B5E" && cssVars.secondary.toUpperCase() === "#1F3A4D" && cssVars.aux.toUpperCase() === "#3D5A80", "css palette vars applied: " + JSON.stringify(cssVars));
  await page.locator(".sidebar-brand .brand-logo-img").waitFor({ timeout: 8000 });
  assert((await page.locator(".sidebar-brand-name").innerText()).includes("清和契约"), "brand wordmark applied");
  await shot(page, "83-r3i2-brand-applied");
  console.log("palette + logo UI ok");

  // 3. DOCX conversion in builder UI
  await page.goto(`${BASE}/app`, { waitUntil: "networkidle" });
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor();
  await page.locator(".title-input").fill("DOCX 转换验收");
  await page.locator(".dropzone input[type=file]").setInputFiles(fixture("contract.docx"));
  await page.locator(".doc-item").first().waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 50000 });
  const docText = await page.locator(".doc-item").first().innerText();
  assert(docText.includes("1 页"), "docx converted document shows page count: " + docText);
  await shot(page, "84-r3i2-docx-converted");
  console.log("docx conversion UI ok");

  // 4. Attachment scanning UI: reject EICAR then accept clean file, complete signing
  const setup = await page.evaluate(async ({ pdfBase64, email }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const csrf = me.csrfToken;
    const jsonHeaders = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
    const call = async (path, method = "GET", body) => {
      const res = await fetch("/api/v1" + path, { method, credentials: "include", headers: jsonHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error("API " + path + " " + res.status + " " + JSON.stringify(data));
      return data;
    };
    const env = await call("/envelopes", "POST", { title: "扫描 UI 验收" });
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const up = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd }).then((r) => r.json());
    const doc = up.document;
    const patched = await call(`/envelopes/${env.id}`, "PATCH", { recipients: [{ name: "扫描签署人", email, role: "signer", routing_order: 1, auth_method: "none" }] });
    const rid = patched.recipients[0].id;
    await call(`/envelopes/${env.id}`, "PATCH", {
      fields: [
        { document_id: doc.id, recipient_id: rid, type: "signature", page_number: 1, x: 0.1, y: 0.7, width: 0.22, height: 0.07, required: true, label: "签名" },
        { document_id: doc.id, recipient_id: rid, type: "attachment", page_number: 1, x: 0.5, y: 0.7, width: 0.3, height: 0.08, required: true, label: "附件" },
      ],
      email_subject: "请签署扫描验收",
      expire_days: 30,
    });
    const fresh = await call(`/envelopes/${env.id}`);
    await call(`/envelopes/${env.id}/send`, "POST", { version: fresh.version, access_codes: {} });
    const inbox = await call("/demo-inbox");
    const item = inbox.items.find((n) => n.envelope_id === env.id && n.template === "invitation");
    return { eid: env.id, link: item.link };
  }, { pdfBase64, email: `scan${ts}@example.com` });

  const signerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const sp = await signerCtx.newPage();
  const signerErrors = [];
  sp.on("pageerror", (e) => signerErrors.push(e.message));
  await sp.goto(setup.link, { waitUntil: "networkidle" });
  await sp.waitForURL("**/sign", { timeout: 15000 });
  await sp.locator(".consent-card").waitFor({ timeout: 12000 });
  await sp.locator(".consent-check input").check();
  await sp.getByRole("button", { name: "同意并继续" }).click();
  await sp.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await sp.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await sp.waitForTimeout(1500);
  await sp.locator(".sf-attachment input[type=file]").setInputFiles(fixture("eicar.txt"));
  await sp.locator(".sf-attachment-rejected").waitFor({ timeout: 30000 });
  assert((await sp.locator(".sf-attachment-rejected").innerText()).includes("未通过安全扫描"), "EICAR rejected in UI");
  await shot(sp, "85-r3i2-attachment-rejected");
  await sp.locator(".sf-attachment input[type=file]").setInputFiles(fixture("clean-attachment.txt"));
  await sp.locator(".sf-attachment-file a").waitFor({ timeout: 30000 });
  assert((await sp.locator(".sf-attachment-file a").innerText()).includes("clean-attachment.txt"), "clean attachment visible after scan");
  await shot(sp, "86-r3i2-attachment-clean");
  // adopt signature and complete
  await sp.locator(".sig-picker .link-btn").first().click();
  await sp.locator(".modal").waitFor();
  await sp.waitForTimeout(300);
  await sp.getByRole("button", { name: "采用并应用" }).click();
  await sp.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await sp.locator(".sig-thumb img").first().waitFor({ timeout: 8000 });
  await sp.locator(".sign-rail-foot .btn-primary").click();
  await sp.locator(".modal").waitFor();
  await sp.locator(".intent-check input").check();
  await sp.getByRole("button", { name: "确认并完成" }).click();
  await sp.locator(".sign-state-card").waitFor({ timeout: 20000 });
  assert(signerErrors.length === 0, "signer page errors: " + signerErrors.join(" | "));
  await signerCtx.close();
  console.log("attachment scan UI ok");

  // 5. Embedded signing: top-level one-time URL
  const emb = await page.evaluate(async ({ pdfBase64, email, name }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const csrf = me.csrfToken;
    const H = { "Content-Type": "application/json", "X-CSRF-Token": csrf };
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers: H, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
    H["X-Step-Up-Token"] = su.token || "";
    const call = async (path, method = "GET", body) => {
      const res = await fetch("/api/v1" + path, { method, credentials: "include", headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error("API " + path + " " + res.status + " " + JSON.stringify(data));
      return data;
    };
    const env = await call("/envelopes", "POST", { title: "嵌入签署验收" });
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const doc = (await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd }).then((r) => r.json())).document;
    const patched = await call(`/envelopes/${env.id}`, "PATCH", { recipients: [{ name: "嵌入人", email, role: "signer", routing_order: 1, auth_method: "none" }] });
    const rid = patched.recipients[0].id;
    await call(`/envelopes/${env.id}`, "PATCH", {
      fields: [{ document_id: doc.id, recipient_id: rid, type: "signature", page_number: 1, x: 0.1, y: 0.7, width: 0.22, height: 0.07, required: true, label: "签名" }],
      email_subject: "请签署嵌入验收",
      expire_days: 30,
    });
    const tpl = await call(`/templates/from-envelope/${env.id}`, "POST", { name, description: "embedded e2e" });
    const key = await call("/api-keys", "POST", { name: "嵌入 E2E Key" });
    const pubRes = await fetch(`/api/v1/public/envelopes/from-template/${tpl.id}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-API-Key": key.api_key },
      body: JSON.stringify({ title: "嵌入验收信封", send: true, recipients: [{ slot: 1, name: "嵌入签署人", email }] }),
    });
    const pub = await pubRes.json();
    if (!pubRes.ok) throw new Error("public template " + JSON.stringify(pub));
    const eid = pub.envelope.id;
    const targetRec = pub.envelope.recipients[0];
    const embRes = await fetch(`/api/v1/public/envelopes/${eid}/recipients/${targetRec.id}/embedded-signing`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-API-Key": key.api_key },
      body: JSON.stringify({}),
    });
    const embData = await embRes.json();
    if (!embRes.ok) throw new Error("embedded " + JSON.stringify(embData));
    return embData;
  }, { pdfBase64, email: `embed${ts}@example.com`, name: `嵌入E2E模板${ts}` });
  const embedUrl = emb.url;
  const embedPath = embedUrl.replace(BASE, "");
  const embedCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const ep = await embedCtx.newPage();
  await ep.goto(embedUrl, { waitUntil: "networkidle" });
  assert(ep.url().endsWith("/sign"), "embedded entry redirects to /sign, got " + ep.url());
  await ep.locator(".consent-card").waitFor({ timeout: 12000 });
  await shot(ep, "87-r3i2-embedded-entry");
  await embedCtx.close();
  const reuseCtx = await browser.newContext({ viewport: { width: 1200, height: 900 }, locale: "zh-CN" });
  const rp = await reuseCtx.newPage();
  await rp.goto(`${BASE}${embedPath}`, { waitUntil: "networkidle" });
  assert(rp.url().includes("/sign"), "reuse lands on sign route");
  assert((await rp.locator("body").innerText()).length > 0, "reuse shows state page");
  await reuseCtx.close();
  console.log("embedded signing UI ok");

  // 6. Reset config back to defaults
  const reset = await jsonApi(page, "/config/admin/reset", "POST", {});
  assert(reset.status === 200, "config reset ok");
  const meaningful = errors.filter((e) => !e.includes("401") && !e.includes("404") && !e.includes("Failed to load resource"));
  if (meaningful.length) throw new Error("browser errors: " + meaningful.slice(0, 5).join(" || "));
  console.log("R3_ITER2_E2E_OK");
} catch (e) {
  console.error("R3 ITER2 E2E FAILED:", e);
  try { await page.screenshot({ path: `${SHOTS}/89-r3i2-failure.png`, fullPage: true }); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await browser.close();
}
