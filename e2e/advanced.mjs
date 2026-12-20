import { chromium, request } from "playwright";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
const state = JSON.parse(fs.readFileSync("/tmp/qiyin_flow_state.json", "utf8"));
const { ownerEmail, envId, verifyCode } = state;
const password = "QiyinDemo2026";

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
const PDF = fs.readFileSync(fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url)));
const ts = Date.now().toString().slice(-6);

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const q = await page.locator(".human-question").innerText();
  await page.locator(".human-box input").fill(solveHuman(q));
  await page.locator(".human-box").getByRole("button", { name: "验证" }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function login(page, opts = {}) {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[type="password"]').fill(password);
  if (opts.remember) await page.locator(".remember-row .toggle").click();
  await humanVerify(page);
  await page.getByRole("button", { name: "登录工作台" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
}
async function shot(page, name, fullPage = true) {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
  console.log("shot:", name);
}
function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT: " + msg);
  console.log("PASS:", msg);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
try {
  // ---------- A. Config center ----------
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));
  await login(page);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(500);
  await shot(page, "20-dashboard-filled");

  await page.locator(".sidebar .nav-item", { hasText: "配置中心" }).click();
  await page.locator(".config-page").waitFor({ timeout: 10000 });
  await page.waitForTimeout(600);
  await shot(page, "21-config-features");
  const versionBefore = Number((await page.locator(".config-version").innerText()).match(/v(\d+)/)?.[1] || 0);

  // params
  await page.locator(".config-tabs .tab", { hasText: "参数" }).click();
  await page.locator(".param-item", { hasText: "品牌中文名" }).locator("input").fill("契印工坊");
  await page.locator(".param-item", { hasText: "默认有效天数" }).locator("input").fill("60");
  // fields
  await page.locator(".config-tabs .tab", { hasText: "字段定义" }).click();
  const checkboxCard = page.locator(".field-def-card").filter({ hasText: "checkbox" }).first();
  await checkboxCard.locator(".check-line", { hasText: "启用" }).locator("input").uncheck();
  const textCard = page.locator(".field-def-card").filter({ hasText: "text" }).first();
  await textCard.locator(".field", { hasText: "排序" }).locator("input").fill("15");
  await textCard.locator(".check-line", { hasText: "默认必填" }).locator("input").check();
  const dropdownCard = page.locator(".field-def-card").filter({ hasText: "dropdown" }).first();
  await dropdownCard.locator("textarea").fill("方案 A\n方案 B\n方案 C");
  await shot(page, "22-config-fields");
  // mappings
  await page.locator(".config-tabs .tab", { hasText: "数据映射" }).click();
  const envStatusBlock = page.locator(".mapping-block", { hasText: "信封状态 envelopeStatus" });
  const completedRow = envStatusBlock.locator(".mapping-row", { hasText: "completed" });
  await completedRow.locator("input").first().fill("已落印");
  await completedRow.locator("select").selectOption("teal");
  await shot(page, "23-config-mappings");
  // copy
  await page.locator(".config-tabs .tab", { hasText: "文案" }).click();
  await page.locator(".copy-toolbar select").selectOption("auth");
  const loginTitleRow = page.locator(".copy-row", { hasText: "auth.login.title" });
  await loginTitleRow.locator("textarea").fill("把契约，签得明明白白。");
  // save
  await page.getByRole("button", { name: "保存配置" }).click();
  await maybeStepUp(page, password);
  await page.locator(".toast", { hasText: "配置已保存" }).waitFor({ timeout: 12000 });
  await page.waitForTimeout(600);
  const versionAfter = Number((await page.locator(".config-version").innerText()).match(/v(\d+)/)?.[1] || 0);
  assert(versionAfter === versionBefore + 1, `config version increments (${versionBefore} -> ${versionAfter})`);
  assert((await page.locator(".sidebar-brand-name").innerText()) === "契印工坊", "brand name updates without reload");
  await shot(page, "24-config-saved");

  // login title applies in fresh context
  const cfgCtx = await browser.newContext({ viewport: { width: 1200, height: 900 }, locale: "zh-CN" });
  const cfgPage = await cfgCtx.newPage();
  await cfgPage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  assert((await cfgPage.locator(".auth-headline").innerText()).includes("把契约"), "copy config applies to login headline");
  await shot(cfgPage, "25-login-configured");
  await cfgCtx.close();

  // status mapping in envelope list
  await page.locator(".sidebar .nav-item", { hasText: "信封" }).click();
  await page.locator(".env-table").waitFor();
  const completedRowTable = page.locator(".env-table tbody tr", { hasText: "技术服务合作协议" }).first();
  await completedRowTable.waitFor();
  assert((await completedRowTable.locator(".status-badge").innerText()).includes("已落印"), "status mapping applies to envelope list");
  await shot(page, "26-envelopes-configured");

  // create draft via API and inspect builder defaults/palette
  const csrf = (await (await context.request.get(`${BASE}/api/v1/me`)).json()).csrfToken;
  const headers = { "X-CSRF-Token": csrf };
  const created = await (await context.request.post(`${BASE}/api/v1/envelopes`, { headers, data: { title: "配置驱动验证信封" } })).json();
  const dres = await context.request.post(`${BASE}/api/v1/envelopes/${created.id}/documents`, {
    headers,
    multipart: { file: { name: "qiyin_contract.pdf", mimeType: "application/pdf", buffer: PDF } },
  });
  assert(dres.ok(), "draft document upload via API");
  const djson = await dres.json();
  const patchRes = await context.request.patch(`${BASE}/api/v1/envelopes/${created.id}`, {
    headers,
    data: { version: djson.version, recipients: [{ name: "测试签署人", email: `palette${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" }] },
  });
  assert(patchRes.ok(), "draft recipient patch via API");
  await page.goto(`${BASE}/app/envelopes/${created.id}/build`, { waitUntil: "networkidle" });
  await page.locator(".builder-page").waitFor();
  await page.waitForTimeout(500);
  assert((await page.locator(".field", { hasText: "有效天数" }).locator("input").inputValue()) === "60", "new draft inherits defaultExpireDays from config");
  await page.locator(".step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout .palette-btn").first().waitFor({ timeout: 10000 });
  const paletteLabels = await page.locator(".fields-layout .palette-text strong").allInnerTexts();
  console.log("palette:", paletteLabels.join(", "));
  assert(!paletteLabels.includes("复选框"), "disabled field type hidden from palette");
  assert(paletteLabels[0] === "签名" && paletteLabels[1] === "文本", "field palette reordered by configured order");
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(500);
  const layer = page.locator(".field-layer");
  const box = await layer.boundingBox();
  await page.locator(".palette-btn", { hasText: "文本" }).click();
  await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.5);
  await page.waitForTimeout(300);
  assert(await page.locator(".props-form .check-line", { hasText: "必填" }).locator("input").isChecked(), "new text field inherits defaultRequired=true");
  await page.locator(".palette-btn", { hasText: "下拉选择" }).click();
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.55);
  await page.waitForTimeout(300);
  const opts = await page.locator(".props-form textarea").first().inputValue();
  assert(opts.includes("方案 A") && opts.includes("方案 C"), "new dropdown inherits configured options");
  await shot(page, "27-builder-config-driven");

  // invalid config rejected and does not bump version
  const adminData = await (await context.request.get(`${BASE}/api/v1/config/admin`)).json();
  const bad = JSON.parse(JSON.stringify(adminData.config));
  bad.params.defaultExpireDays = 2;
  bad.params.defaultFirstReminderDays = 3;
  const suOwner = await (await context.request.post(`${BASE}/api/v1/auth/step-up`, { headers, data: { password } })).json();
  const badRes = await context.request.put(`${BASE}/api/v1/config/admin`, { headers: { ...headers, "X-Step-Up-Token": suOwner.token || "" }, data: bad });
  assert(badRes.status() === 422, "invalid config rejected with 422");
  const adminAfter = await (await context.request.get(`${BASE}/api/v1/config/admin`)).json();
  assert(adminAfter.version === versionAfter, "invalid config does not change active version");

  // reset defaults via UI
  await page.locator(".sidebar .nav-item", { hasText: "配置中心" }).click();
  await page.locator(".config-page").waitFor();
  await page.getByRole("button", { name: "恢复默认配置" }).click();
  await page.locator(".modal .btn-danger").click();
  await maybeStepUp(page, password);
  await page.locator(".toast", { hasText: "已恢复默认配置" }).waitFor({ timeout: 12000 });
  await page.waitForTimeout(500);
  assert((await page.locator(".sidebar-brand-name").innerText()) === "契印", "default config restored");
  await context.close();

  // ---------- B. Trusted browser ----------
  const tctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const tpage = await tctx.newPage();
  await login(tpage, { remember: true });
  await tpage.waitForLoadState("networkidle");
  await tpage.locator(".sidebar-logout").click();
  await tpage.waitForURL("**/login", { timeout: 10000 });
  await tpage.locator(".trusted-card").waitFor({ timeout: 10000 });
  await shot(tpage, "28-trusted-login");
  assert((await tpage.locator(".trusted-card").innerText()).includes("林清和"), "trusted browser card shows user name");
  await tpage.getByRole("button", { name: "可信浏览器一键进入" }).click();
  await tpage.waitForURL("**/app", { timeout: 12000 });
  assert(tpage.url().endsWith("/app"), "trusted browser passwordless login succeeds");
  await tctx.close();

  // ---------- C. Config fetch failure fallback ----------
  const fctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, locale: "zh-CN" });
  await fctx.route("**/api/v1/config/public", (route) => route.abort());
  const fpage = await fctx.newPage();
  await fpage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await fpage.locator(".auth-headline").waitFor({ timeout: 8000 });
  assert((await fpage.locator(".auth-brand-name").innerText()) === "契印", "login page renders with static default config when config API fails");
  await shot(fpage, "29-config-fallback");
  await fctx.close();

  // ---------- D. API: correction, void, decline ----------
  const apiCtx = await request.newContext({ baseURL: BASE });
  const loginResp = await apiCtx.post("/api/v1/auth/login", { data: { email: ownerEmail, password } }).catch(() => null);
  // Use browser-context request easier: create temp browser context, login via page then use its request
  const actx = await browser.newContext();
  const apage = await actx.newPage();
  await login(apage);
  const acsrf = (await (await actx.request.get(`${BASE}/api/v1/me`)).json()).csrfToken;
  const ah = { "X-CSRF-Token": acsrf };
  // helper to create a 2-signer sequential envelope via API
  async function createApiEnvelope(title, recipients) {
    const env = await (await actx.request.post(`${BASE}/api/v1/envelopes`, { headers: ah, data: { title } })).json();
    const up = await actx.request.post(`${BASE}/api/v1/envelopes/${env.id}/documents`, { headers: ah, multipart: { file: { name: "contract.pdf", mimeType: "application/pdf", buffer: PDF } } });
    const upj = await up.json();
    const docId = upj.document.id;
    const ver = upj.version;
    // recipients first to get ids
    const pr = await actx.request.patch(`${BASE}/api/v1/envelopes/${env.id}`, { headers: ah, data: { version: ver, recipients } });
    const pj = await pr.json();
    assert(pr.ok(), "api envelope recipients saved: " + title);
    const fields = pj.recipients.filter((r) => r.role === "signer").map((r) => ({ document_id: docId, recipient_id: r.id, type: "signature", page_number: 1, x: 0.2, y: 0.7, width: 0.2, height: 0.06, required: true, readonly: false, label: "签名", placeholder: "", default_value: null, validation: {}, options: [] }));
    const pf = await actx.request.patch(`${BASE}/api/v1/envelopes/${env.id}`, { headers: ah, data: { version: pj.version, fields } });
    const pfj = await pf.json();
    assert(pf.ok(), "api envelope fields saved: " + title);
    return { id: env.id, version: pfj.version };
  }
  // Correction then void
  const e2 = await createApiEnvelope("更正与作废验证", [
    { name: "甲", email: `jia${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" },
    { name: "乙", email: `yi${ts}@example.com`, role: "signer", routing_order: 2, auth_method: "none" },
    { name: "丙", email: `bing${ts}@example.com`, role: "cc", routing_order: 3, auth_method: "none" },
  ]);
  const send2 = await actx.request.post(`${BASE}/api/v1/envelopes/${e2.id}/send`, { headers: ah, data: { version: e2.version, acknowledge_warnings: true } });
  assert(send2.ok(), "api envelope sent");
  const sent2 = await send2.json();
  const st = await actx.request.post(`${BASE}/api/v1/envelopes/${e2.id}/correction/start`, { headers: ah, data: {} });
  assert(st.ok(), "correction start");
  const cstate = await st.json();
  const target = cstate.recipients.map((r) => ({ id: r.id, name: r.name, email: r.email, role: r.role, routing_order: r.routing_order, auth_method: r.auth_method }));
  const b = target.find((r) => r.name === "乙");
  b.email = `yi-new${ts}@example.com`;
  const saved = await actx.request.put(`${BASE}/api/v1/envelopes/${e2.id}/correction`, { headers: ah, data: { version: cstate.version, recipients: target } });
  const savedj = await saved.json();
  assert(saved.ok() && savedj.status === "sent", "correction saved, envelope restored to sent");
  assert(savedj.events.some((e) => e.type === "envelope.corrected"), "correction event recorded in evidence chain");
  assert(savedj.events.some((e) => e.type === "envelope.correction_started"), "correction start event recorded");
  const changed = savedj.recipients.find((r) => r.id === b.id);
  assert(changed.email === `yi-new${ts}@example.com`, "recipient email corrected");
  const vres = await actx.request.post(`${BASE}/api/v1/envelopes/${e2.id}/void`, { headers: ah, data: { reason: "合同内容需要调整，重新发起签署流程。" } });
  const vj = await vres.json();
  assert(vres.ok() && vj.status === "voided" && vj.void_reason_code === "sender_voided", "void envelope records reason code");

  // Decline flow
  const e3 = await createApiEnvelope("拒绝流程验证", [{ name: "拒绝人", email: `decliner${ts}@example.com`, role: "signer", routing_order: 1, auth_method: "none" }]);
  const send3 = await actx.request.post(`${BASE}/api/v1/envelopes/${e3.id}/send`, { headers: ah, data: { version: e3.version, acknowledge_warnings: true } });
  assert(send3.ok(), "decline test envelope sent");
  const inbox = await (await actx.request.get(`${BASE}/api/v1/demo-inbox`)).json();
  const invite3 = inbox.items.find((n) => n.envelope_id === e3.id && n.template === "invitation");
  assert(Boolean(invite3?.link), "invitation link found for decliner");
  const signerCtx = await request.newContext({ baseURL: BASE });
  await signerCtx.get(invite3.link);
  let sctxResp = await (await signerCtx.get("/api/v1/signing/context")).json();
  let sCsrf = sctxResp.sign_csrf;
  let cr = await signerCtx.post("/api/v1/signing/consent", { headers: { "X-Sign-CSRF": sCsrf }, data: { accepted: true, version_id: sctxResp.consent.version_id } });
  assert(cr.ok(), "decliner consent accepted");
  let dr = await signerCtx.post("/api/v1/signing/decline", { headers: { "X-Sign-CSRF": sCsrf }, data: { reason: "合同条款与沟通内容不一致，暂不同意签署。" } });
  assert(dr.ok(), "decline submitted");
  await signerCtx.dispose();
  const e3state = await (await actx.request.get(`${BASE}/api/v1/envelopes/${e3.id}`)).json();
  assert(e3state.status === "declined" && e3state.events.some((e) => e.type === "envelope.declined"), "envelope declined and recorded");
  const failAfterTerminal = await actx.request.post(`${BASE}/api/v1/envelopes/${e3.id}/void`, { headers: ah, data: { reason: "尝试对终态信封作废应当被拒绝。" } });
  assert(failAfterTerminal.status() === 409, "terminal envelope cannot be voided");
  await actx.close();

  // ---------- E. Mobile responsive ----------
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2, locale: "zh-CN" });
  const mpage = await mctx.newPage();
  await mpage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await mpage.waitForTimeout(500);
  await shot(mpage, "30-mobile-login");
  await mpage.locator('input[type="email"]').fill(ownerEmail);
  await mpage.locator('input[type="password"]').fill(password);
  await humanVerify(mpage);
  await mpage.getByRole("button", { name: "登录工作台" }).click();
  await mpage.waitForURL("**/app", { timeout: 15000 });
  await mpage.waitForLoadState("networkidle");
  await mpage.waitForTimeout(700);
  await shot(mpage, "31-mobile-dashboard");
  const dashScroll = await mpage.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert(dashScroll.sw <= dashScroll.iw + 1, `mobile dashboard no horizontal overflow (${dashScroll.sw}/${dashScroll.iw})`);
  await mpage.goto(`${BASE}/app/envelopes/${envId}`, { waitUntil: "networkidle" });
  await mpage.waitForTimeout(700);
  await shot(mpage, "32-mobile-detail");
  const detailScroll = await mpage.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert(detailScroll.sw <= detailScroll.iw + 1, `mobile detail no horizontal overflow (${detailScroll.sw}/${detailScroll.iw})`);
  await mctx.close();

  assert(errors.length === 0, "no page errors during advanced checks");
  console.log("ADVANCED_OK");
} catch (e) {
  console.error("ADVANCED_FAILED:", e.message);
  console.log("ERRORS:", errors.slice(0, 10));
  process.exitCode = 1;
} finally {
  await browser.close();
}
