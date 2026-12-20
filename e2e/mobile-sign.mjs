import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
const state = JSON.parse(fs.readFileSync("/tmp/qiyin_flow_state.json", "utf8"));
const PDF = fs.readFileSync(fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url)));
const ts = Date.now().toString().slice(-6);
const assert = (c, m) => { if (!c) throw new Error("ASSERT: " + m); console.log("PASS:", m); };
function solveHuman(text) { const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/); const a = +m[1], b = +m[3]; return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b); }
async function shot(page, name, fullPage = true) { await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage }); console.log("shot:", name); }

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, locale: "zh-CN" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
try {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').fill(state.ownerEmail);
  await page.locator('input[type="password"]').fill("QiyinDemo2026");
  const q = await page.locator(".human-question").innerText();
  await page.locator(".human-box input").fill(solveHuman(q));
  await page.locator(".human-box").getByRole("button", { name: "验证" }).click();
  await page.locator(".human-box.is-verified").waitFor();
  await page.getByRole("button", { name: "登录工作台" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  const csrf = (await (await ctx.request.get(`${BASE}/api/v1/me`)).json()).csrfToken;
  const h = { "X-CSRF-Token": csrf };
  const env = await (await ctx.request.post(`${BASE}/api/v1/envelopes`, { headers: h, data: { title: "移动端签署体验验证" } })).json();
  const up = await (await ctx.request.post(`${BASE}/api/v1/envelopes/${env.id}/documents`, { headers: h, multipart: { file: { name: "contract.pdf", mimeType: "application/pdf", buffer: PDF } } })).json();
  const pr = await (await ctx.request.patch(`${BASE}/api/v1/envelopes/${env.id}`, { headers: h, data: { version: up.version, recipients: [{ name: "移动签署人", email: `mobile${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" }] } })).json();
  const rid = pr.recipients[0].id;
  const pf = await (await ctx.request.patch(`${BASE}/api/v1/envelopes/${env.id}`, { headers: h, data: { version: pr.version, fields: [
    { document_id: up.document.id, recipient_id: rid, type: "signature", page_number: 1, x: 0.16, y: 0.56, width: 0.24, height: 0.07, required: true, readonly: false, label: "签名", placeholder: "", default_value: null, validation: {}, options: [] },
    { document_id: up.document.id, recipient_id: rid, type: "text", page_number: 1, x: 0.2, y: 0.42, width: 0.32, height: 0.04, required: true, readonly: false, label: "职位", placeholder: "请输入职位", default_value: null, validation: { maxLength: 20 }, options: [] },
    { document_id: up.document.id, recipient_id: rid, type: "date", page_number: 1, x: 0.56, y: 0.56, width: 0.2, height: 0.04, required: true, readonly: false, label: "日期", placeholder: "", default_value: null, validation: {}, options: [] },
  ] } })).json();
  assert(pf.id, "mobile test envelope prepared");
  const send = await ctx.request.post(`${BASE}/api/v1/envelopes/${env.id}/send`, { headers: h, data: { version: pf.version, acknowledge_warnings: true } });
  assert(send.ok(), "mobile test envelope sent");
  const inbox = await (await ctx.request.get(`${BASE}/api/v1/demo-inbox`)).json();
  const inv = inbox.items.find((n) => n.envelope_id === env.id && n.template === "invitation");
  const sp = await ctx.newPage();
  sp.on("pageerror", (e) => errors.push("SIGN: " + e.message));
  await sp.goto(inv.link, { waitUntil: "networkidle" });
  await sp.waitForURL("**/sign", { timeout: 12000 });
  await sp.locator(".consent-card").waitFor({ timeout: 12000 });
  await sp.waitForTimeout(400);
  await shot(sp, "33-mobile-consent");
  let sw = await sp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert(sw.sw <= sw.iw + 1, "mobile consent no horizontal overflow");
  await sp.locator(".consent-check input").check();
  await sp.getByRole("button", { name: "同意并继续" }).click();
  await sp.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await sp.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await sp.waitForTimeout(1500);
  await shot(sp, "34-mobile-ceremony");
  sw = await sp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert(sw.sw <= sw.iw + 1, "mobile ceremony no horizontal overflow");
  assert(await sp.locator(".sign-mobile-bar").isVisible(), "mobile bottom action bar visible");
  // adopt signature via typed
  await sp.locator(".sig-picker .link-btn").first().click();
  await sp.locator(".modal").waitFor();
  await sp.waitForTimeout(300);
  await shot(sp, "35-mobile-adopt");
  await sp.getByRole("button", { name: "采用并应用" }).click();
  await sp.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await sp.locator(".sign-field-card", { hasText: "职位" }).locator("input").fill("移动端产品经理");
  await sp.evaluate(() => window.scrollTo(0, 0));
  await shot(sp, "36-mobile-filled");
  await sp.locator(".sign-mobile-bar .btn-primary").click();
  await sp.locator(".modal").waitFor();
  await shot(sp, "37-mobile-confirm");
  await sp.locator(".intent-check input").check();
  await sp.getByRole("button", { name: "确认并完成" }).click();
  await sp.locator(".sign-state-card").waitFor({ timeout: 20000 });
  await sp.getByRole("link", { name: "前往控制台" }).waitFor({ timeout: 40000 });
  await sp.waitForTimeout(500);
  await shot(sp, "38-mobile-done");
  console.log("MOBILE_SIGN_OK");
  assert(errors.length === 0, "no page errors in mobile signing");
} catch (e) {
  console.error("MOBILE_SIGN_FAILED:", e.message);
  await shot(page, "99-mobile-failure").catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
