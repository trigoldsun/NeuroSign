import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `owner${ts}@example.com`;
const signer1Email = `suhe${ts}@example.com`;
const signer2Email = `zhoumo${ts}@example.com`;

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function shot(page, name, fullPage = true) {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage });
  console.log("shot:", name);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  const q = await page.locator(".human-question").innerText();
  await box.locator("input").fill(solveHuman(q));
  await box.getByRole("button", { name: "验证" }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
  console.log("human verified:", q);
}
async function login(page, email, password) {
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "登录工作台" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await context.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("OWNER CONSOLE: " + m.text()); });
page.on("pageerror", (e) => errors.push("OWNER PAGEERROR: " + e.message));

let envId = "", verifyCode = "", combinedHref = "";
try {
  // 1. Register
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await shot(page, "01-register");
  await page.locator('input[autocomplete="name"]').fill("林清和");
  await page.locator('input[autocomplete="organization"]').fill("清和法务工作室");
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await shot(page, "02-dashboard-empty");
  console.log("registered owner:", ownerEmail);

  // 2. Create envelope + docs
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor();
  await page.locator(".title-input").fill("技术服务合作协议");
  await page.locator('input[placeholder="例如：请签署《合作协议》"]').fill("请签署《技术服务合作协议》");
  await page.locator(".dropzone input[type=file]").setInputFiles(fileURLToPath(new URL("./fixtures/contract.pdf", import.meta.url)));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(1200);
  await shot(page, "03-builder-docs");

  // 3. Recipients
  await page.locator(".step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  await page.locator(".recipient-card").nth(1).waitFor();
  const cards = page.locator(".recipient-card");
  await cards.nth(0).getByPlaceholder("例如：林清和").fill("苏禾");
  await cards.nth(0).getByPlaceholder("name@example.com").fill(signer1Email);
  await cards.nth(0).locator("select").nth(1).selectOption("access_code");
  await cards.nth(0).getByPlaceholder("保存后不可查看明文").fill("Pass1234");
  await cards.nth(1).getByPlaceholder("例如：林清和").fill("周墨");
  await cards.nth(1).getByPlaceholder("name@example.com").fill(signer2Email);
  await page.waitForTimeout(1300);
  await shot(page, "04-builder-recipients");

  // 4. Fields
  await page.locator(".step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout").waitFor();
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(900);
  async function place(label, x, y) {
    await page.locator(".palette-btn", { hasText: label }).first().click();
    const layer = page.locator(".field-layer");
    const box = await layer.boundingBox();
    if (!box) throw new Error("field layer missing");
    await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
    await page.waitForTimeout(250);
  }
  await place("签名", 0.24, 0.62);
  await place("日期", 0.55, 0.62);
  await place("文本", 0.24, 0.44);
  await page.locator(".fields-palette select").first().selectOption({ label: "周墨 · 签署人" });
  await place("签名", 0.24, 0.62);
  await place("日期", 0.55, 0.62);
  const fieldCount = await page.locator(".field-box").count();
  console.log("fields on page:", fieldCount);
  await page.waitForTimeout(1400);
  await shot(page, "05-builder-fields");

  // 5. Review & send
  await page.locator(".step-btn", { hasText: "检查并发送" }).click();
  await page.locator(".review-layout").waitFor();
  await page.waitForTimeout(400);
  await shot(page, "06-builder-review");
  const reviewText = await page.locator(".review-status").innerText();
  console.log("review status:", reviewText.replace(/\n/g, " | "));
  if (!reviewText.includes("可以发送")) throw new Error("review has issues: " + reviewText);
  await page.getByRole("button", { name: "确认发送" }).click();
  await page.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await page.locator(".access-code-row").waitFor();
  await shot(page, "07-builder-sent");
  console.log("access codes:", await page.locator(".access-codes").innerText());
  await page.getByRole("button", { name: "查看信封详情" }).click();
  await page.waitForURL(/\/app\/envelopes\/[a-f0-9-]+$/, { timeout: 15000 });
  await page.locator(".detail-page").waitFor();
  envId = page.url().split("/").pop();
  await page.waitForTimeout(700);
  await shot(page, "08-detail-sent");
  console.log("envelope id:", envId);

  // 6. Signer 1 via demo inbox
  await page.locator(".sidebar .nav-item", { hasText: "演示收件箱" }).click();
  await page.locator(".mail-card").first().waitFor({ timeout: 12000 });
  await page.waitForTimeout(1000);
  await shot(page, "09-demo-inbox");
  const card1 = page.locator(".mail-card", { hasText: signer1Email }).filter({ hasText: "invitation" }).first();
  const link1 = await card1.locator("a.btn").getAttribute("href");
  console.log("signer1 link:", link1 ? "ok" : "missing");
  const s1 = await context.newPage();
  const s1errors = [];
  s1.on("console", (m) => { if (m.type() === "error") s1errors.push(m.text()); });
  s1.on("pageerror", (e) => s1errors.push("PAGEERROR: " + e.message));
  await s1.goto(link1, { waitUntil: "networkidle" });
  await s1.waitForURL("**/sign", { timeout: 15000 });
  // Gate
  await s1.locator(".sign-gate-card").waitFor({ timeout: 12000 });
  await shot(s1, "10-signer1-gate");
  await s1.locator(".gate-form input").fill("Pass1234");
  await s1.getByRole("button", { name: "验证并继续" }).click();
  // Consent
  await s1.locator(".consent-card").waitFor({ timeout: 12000 });
  await shot(s1, "11-signer1-consent");
  await s1.locator(".consent-check input").check();
  await s1.getByRole("button", { name: "同意并继续" }).click();
  // Ceremony
  await s1.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await s1.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await s1.waitForTimeout(2000);
  await shot(s1, "12-signer1-ceremony");
  console.log("lockbar:", await s1.locator(".lock-bar").allInnerTexts());
  // adopt signature typed
  await s1.locator(".sig-picker .link-btn").first().click();
  await s1.locator(".modal").waitFor();
  await s1.waitForTimeout(300);
  await shot(s1, "13-signer1-adopt");
  await s1.getByRole("button", { name: "采用并应用" }).click();
  await s1.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await s1.locator(".sig-thumb img").first().waitFor({ timeout: 8000 });
  // fill text
  const textCard = s1.locator(".sign-field-card", { hasText: "文本" }).first();
  await textCard.locator("input").fill("项目负责人");
  await s1.waitForTimeout(300);
  await shot(s1, "14-signer1-filled");
  await s1.locator(".sign-rail-foot .btn-primary").click();
  await s1.locator(".modal").waitFor();
  await s1.locator(".intent-check input").check();
  await s1.getByRole("button", { name: "确认并完成" }).click();
  await s1.locator(".sign-state-card").waitFor({ timeout: 20000 });
  await s1.waitForTimeout(900);
  console.log("signer1 state:", (await s1.locator(".sign-state-card").innerText()).replace(/\n/g, " | ").slice(0, 160));
  await shot(s1, "15-signer1-done-waiting");
  console.log("signer1 console errors:", s1errors.slice(0, 5));

  // 7. Signer 2
  await page.locator(".sidebar .nav-item", { hasText: "演示收件箱" }).click();
  await page.locator(".mail-card").first().waitFor();
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForTimeout(900);
  const card2 = page.locator(".mail-card", { hasText: signer2Email }).filter({ hasText: "invitation" }).first();
  await card2.waitFor({ timeout: 12000 });
  const link2 = await card2.locator("a.btn").getAttribute("href");
  console.log("signer2 link:", link2 ? "ok" : "missing");
  const s2 = await context.newPage();
  const s2errors = [];
  s2.on("console", (m) => { if (m.type() === "error") s2errors.push(m.text()); });
  s2.on("pageerror", (e) => s2errors.push("PAGEERROR: " + e.message));
  await s2.goto(link2, { waitUntil: "networkidle" });
  await s2.waitForURL("**/sign", { timeout: 15000 });
  await s2.locator(".consent-card").waitFor({ timeout: 12000 });
  await s2.locator(".consent-check input").check();
  await s2.getByRole("button", { name: "同意并继续" }).click();
  await s2.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await s2.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await s2.waitForTimeout(1800);
  await s2.locator(".sig-picker .link-btn").first().click();
  await s2.locator(".modal").waitFor();
  await s2.getByRole("tab", { name: "绘制" }).click();
  const drawCanvas = s2.locator(".draw-paper canvas");
  await drawCanvas.waitFor();
  const cb = await drawCanvas.boundingBox();
  if (!cb) throw new Error("draw canvas missing");
  await s2.mouse.move(cb.x + cb.width * 0.2, cb.y + cb.height * 0.6);
  await s2.mouse.down();
  await s2.mouse.move(cb.x + cb.width * 0.32, cb.y + cb.height * 0.3, { steps: 8 });
  await s2.mouse.move(cb.x + cb.width * 0.44, cb.y + cb.height * 0.7, { steps: 8 });
  await s2.mouse.move(cb.x + cb.width * 0.58, cb.y + cb.height * 0.35, { steps: 8 });
  await s2.mouse.move(cb.x + cb.width * 0.72, cb.y + cb.height * 0.55, { steps: 8 });
  await s2.mouse.up();
  await s2.waitForTimeout(250);
  await shot(s2, "16-signer2-draw");
  await s2.getByRole("button", { name: "采用并应用" }).click();
  await s2.locator(".modal").waitFor({ state: "detached", timeout: 10000 });
  await s2.locator(".sig-thumb img").first().waitFor({ timeout: 8000 });
  await s2.locator(".sign-rail-foot .btn-primary").click();
  await s2.locator(".modal").waitFor();
  await s2.locator(".intent-check input").check();
  await s2.getByRole("button", { name: "确认并完成" }).click();
  await s2.locator(".sign-state-card").waitFor({ timeout: 20000 });
  await s2.getByRole("link", { name: "前往控制台" }).waitFor({ timeout: 40000 });
  await s2.waitForTimeout(700);
  await shot(s2, "17-signer2-done");
  console.log("signer2 state:", (await s2.locator(".sign-state-card").innerText()).replace(/\n/g, " | ").slice(0, 220));
  console.log("signer2 console errors:", s2errors.slice(0, 5));

  // 8. Owner detail completed + downloads
  await page.goto(`${BASE}/app/envelopes/${envId}`, { waitUntil: "networkidle" });
  const downloadCombined = page.locator(".detail-head-actions a", { hasText: "下载合并 PDF" });
  await downloadCombined.waitFor({ timeout: 40000 });
  await page.waitForTimeout(900);
  await shot(page, "18-detail-completed");
  verifyCode = await page.locator(".verify-code-box code").innerText();
  combinedHref = await downloadCombined.getAttribute("href");
  console.log("verify code:", verifyCode, "combined:", combinedHref);
  const pdfResp = await context.request.get(BASE + combinedHref);
  const pdfBody = await pdfResp.body();
  console.log("combined pdf:", pdfResp.status(), pdfBody.length, pdfBody.slice(0, 5).toString());
  const certHref = await page.locator(".detail-head-actions a", { hasText: "下载完成证书" }).getAttribute("href");
  const certResp = await context.request.get(BASE + certHref);
  const certBody = await certResp.body();
  console.log("certificate pdf:", certResp.status(), certBody.length, certBody.slice(0, 5).toString());

  // 9. Public verify
  const vp = await context.newPage();
  await vp.goto(`${BASE}/verify`, { waitUntil: "networkidle" });
  await vp.locator(".verify-card input").nth(0).fill(envId);
  await vp.locator(".verify-card input").nth(1).fill(verifyCode);
  await vp.getByRole("button", { name: "开始校验" }).click();
  await vp.locator(".verify-result.is-valid").waitFor({ timeout: 12000 });
  await shot(vp, "19-verify-valid");
  console.log("verify:", (await vp.locator(".verify-result").innerText()).replace(/\n/g, " | ").slice(0, 180));

  console.log("OWNER ERRORS:", errors.slice(0, 10));
  fs.writeFileSync("/tmp/qiyin_flow_state.json", JSON.stringify({ ownerEmail, signer1Email, signer2Email, envId, verifyCode, ownerPassword: "QiyinDemo2026" }));
  console.log("FLOW_OK");
} catch (e) {
  console.error("FLOW_FAILED:", e.message);
  console.log("OWNER ERRORS:", errors.slice(0, 12));
  await shot(page, "99-failure-owner").catch(() => {});
  for (const [i, p] of context.pages().entries()) {
    if (p !== page) await shot(p, `99-failure-page-${i}`).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
