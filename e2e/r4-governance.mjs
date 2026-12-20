import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `r4owner${ts}@example.com`;
const inviteeEmail = `r4member${ts}@example.com`;
const ownerWs = `R4治理空间${ts}`;
const password = "QiyinDemo2026";

const errors = [];
const shot = async (page, name) => {
  const p = `${SHOTS}/${name}.png`;
  await page.screenshot({ path: p, fullPage: false });
  console.log("shot:", name);
};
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
  const shown = await body.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false);
  if (!shown) return false;
  const strong = await body.evaluate((el) => el.classList.contains("is-strong")).catch(() => false);
  if (strong) {
    await page.getByRole("button", { name: "使用通行密钥确认" }).click();
  } else {
    await page.locator(".stepup-body input").fill(password);
    await page.getByRole("button", { name: "确认并继续" }).click();
  }
  await body.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(250);
  return strong ? "strong" : "password";
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", acceptDownloads: true });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") errors.push("OWNER: " + m.text()); });
page.on("pageerror", (e) => errors.push("OWNER PAGEERROR: " + e.message));
const cdp = await ctx.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
});

try {
  // 1. Register owner
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("R4 所有者");
  await page.locator('input[autocomplete="organization"]').fill(ownerWs);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("owner registered");

  // 2. Reports nav visible & empty workspace overview loads
  assert((await page.locator(".sidebar .nav-item", { hasText: "报表分析" }).count()) === 1, "reports nav missing for owner");
  const envId = await page.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const r = await fetch("/api/v1/envelopes", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: JSON.stringify({ title: "R4 报表样本信封" }) }).then((r) => r.json());
    return r.id;
  });
  assert(Boolean(envId), "sample envelope not created");
  await page.locator(".sidebar .nav-item", { hasText: "报表分析" }).click();
  await page.locator(".reports-page").waitFor({ timeout: 10000 });
  await page.locator(".report-kpis").waitFor({ timeout: 10000 });
  await page.waitForTimeout(700);
  const statsText = await page.locator(".report-stats").innerText();
  assert(!statsText.includes("—"), "report stats not loaded: " + statsText.slice(0, 120));
  const reportBody = await page.locator(".reports-page").innerText();
  assert(reportBody.includes("口径说明") && reportBody.includes("按发起人") && reportBody.includes("按日趋势"), "report sections missing");
  await shot(page, "120-reports-overview");
  const [ledgerDl] = await Promise.all([
    page.waitForEvent("download", { timeout: 15000 }),
    page.getByRole("button", { name: "导出台账 CSV" }).click(),
  ]);
  const ledgerPath = await ledgerDl.path();
  assert(ledgerPath && fs.statSync(ledgerPath).size > 100, "ledger csv download empty");
  assert((await ledgerDl.suggestedFilename()).endsWith(".csv"), "ledger csv filename wrong");
  console.log("reports page + csv export ok");

  // 3. Members: invite, accept (new user), suspend, reactivate
  await page.locator(".sidebar .nav-item", { hasText: "成员" }).click();
  await page.locator(".invite-form input[type=email]").fill(inviteeEmail);
  await page.getByRole("button", { name: "创建邀请" }).click();
  await maybeStepUp(page);
  await page.locator(".invite-link-url").waitFor({ timeout: 10000 });
  const inviteUrl = (await page.locator(".invite-link-url").innerText()).trim();
  assert(inviteUrl.includes("/accept-invite?token="), "invite link missing");
  await shot(page, "121-members-invite");

  const invCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const invPage = await invCtx.newPage();
  await invPage.goto(inviteUrl, { waitUntil: "networkidle" });
  await invPage.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
  await invPage.locator('input[autocomplete="name"]').fill("R4 受邀请成员");
  const pws = invPage.locator('.invite-form input[type="password"]');
  await pws.nth(0).fill(password);
  await pws.nth(1).fill(password);
  await invPage.getByRole("button", { name: "设置密码并加入" }).click();
  await invPage.waitForURL("**/app", { timeout: 15000 });
  await invPage.waitForLoadState("networkidle");
  await invCtx.close();
  console.log("invitee joined");

  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".members-table").waitFor({ timeout: 10000 });
  await page.waitForTimeout(400);
  const row = page.locator(".members-table tbody tr", { hasText: inviteeEmail });
  await row.waitFor({ timeout: 8000 });
  assert((await row.innerText()).includes("在职"), "new member should be active");
  await shot(page, "122-members-status");
  page.once("dialog", (d) => d.accept());
  await row.getByRole("button", { name: "停用成员" }).click();
  await maybeStepUp(page);
  await row.locator(".member-status.is-suspended").waitFor({ timeout: 10000 });
  console.log("member suspended via UI");
  await shot(page, "123-members-suspended");
  await row.getByRole("button", { name: "恢复成员" }).click();
  await maybeStepUp(page);
  await row.locator(".member-status.is-active").waitFor({ timeout: 10000 });
  console.log("member reactivated via UI");

  // 4. Settings: retention & disclosure cards, self-built CA card, register passkey for strong step-up
  await page.locator(".sidebar .nav-item", { hasText: "设置" }).click();
  await page.locator(".settings-page").waitFor({ timeout: 10000 });
  await page.locator(".retention-card").waitFor({ timeout: 10000 });
  const retText = await page.locator(".retention-card").innerText();
  assert(retText.includes("数据留存与清理"), "retention card missing title");
  assert(retText.includes("周期性自动清理"), "retention auto sweep note missing");
  await page.locator(".disclosure-card").waitFor({ timeout: 8000 });
  assert((await page.locator(".disclosure-card").innerText()).includes("披露声明"), "disclosure card missing");
  await page.locator(".ca-card").waitFor({ timeout: 10000 });
  const caText = await page.locator(".ca-card").innerText();
  assert(caText.includes("自建 CA") && /[0-9a-f]{64}/.test(caText), "self-built CA card missing fingerprint");
  await page.getByRole("button", { name: "注册通行密钥" }).click();
  await page.locator(".toast", { hasText: "通行密钥已注册" }).waitFor({ timeout: 15000 });
  await page.locator(".passkeys-card .device-row").first().waitFor({ timeout: 10000 });
  await shot(page, "124-settings-retention");
  console.log("settings retention + disclosure + CA + passkey registration ok");

  // 5. Audit: verify chain + export CSV (step-up)
  await page.locator(".sidebar .nav-item", { hasText: "审计日志" }).click();
  await page.locator(".audit-page").waitFor({ timeout: 10000 });
  await page.getByRole("button", { name: "校验链完整性" }).click();
  await page.locator(".chain-banner").waitFor({ timeout: 12000 });
  const chainText = await page.locator(".chain-banner").innerText();
  assert(chainText.includes("审计链完整"), "audit chain not valid in UI: " + chainText.slice(0, 120));
  // manual anchor write (standard password step-up)
  await page.getByRole("button", { name: "立即写入外部锚定" }).click();
  await maybeStepUp(page);
  await page.locator(".toast", { hasText: "已写入外部锚定" }).waitFor({ timeout: 12000 });
  await page.getByRole("button", { name: "校验链完整性" }).click();
  await page.locator(".chain-banner", { hasText: "已外部锚定" }).waitFor({ timeout: 12000 });
  await shot(page, "125-audit-chain");
  // high-risk audit export requires passkey strong step-up (virtual authenticator)
  const dlPromise = page.waitForEvent("download", { timeout: 20000 });
  await page.getByRole("button", { name: "导出 CSV" }).click();
  const usedMode = await maybeStepUp(page);
  assert(usedMode === "strong", "audit export should trigger strong passkey step-up, got: " + usedMode);
  const auditDl = await dlPromise;
  const auditPath = await auditDl.path();
  assert(auditPath && fs.statSync(auditPath).size > 100, "audit csv download empty");
  assert((await auditDl.suggestedFilename()).endsWith(".csv"), "audit csv filename wrong");
  console.log("audit verify + export ok");

  // 6. Config center: permissions matrix tab + save with step-up
  await page.locator(".sidebar .nav-item", { hasText: "配置中心" }).click();
  await page.locator(".config-page").waitFor({ timeout: 10000 });
  await page.getByRole("tab", { name: "权限矩阵" }).click();
  await page.locator(".perm-table").waitFor({ timeout: 8000 });
  const ownerBox = page.getByRole("checkbox", { name: "所有者 查看报表分析" });
  assert(await ownerBox.isDisabled() && await ownerBox.isChecked(), "owner permission should be checked & locked");
  const senderBox = page.getByRole("checkbox", { name: "发件人 查看报表分析" });
  assert(await senderBox.isChecked(), "sender reports permission default should be checked");
  await senderBox.uncheck();
  await page.getByRole("button", { name: "保存配置" }).click();
  await maybeStepUp(page);
  await page.locator(".toast", { hasText: "配置已保存" }).waitFor({ timeout: 12000 });
  await shot(page, "126-config-permissions");
  // restore default config via UI
  await page.getByRole("button", { name: "恢复默认配置" }).click();
  await page.locator(".modal .btn-danger").click();
  await maybeStepUp(page);
  await page.locator(".toast", { hasText: "已恢复默认配置" }).waitFor({ timeout: 12000 });
  console.log("permission matrix UI + restore ok");

  // 7. Mobile check reports page has no horizontal overflow
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, locale: "zh-CN" });
  const mp = await mctx.newPage();
  await mp.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await mp.locator('input[type="email"]').fill(ownerEmail);
  await mp.locator('input[type="password"]').fill(password);
  await humanVerify(mp);
  await mp.getByRole("button", { name: "登录工作台" }).click();
  await mp.waitForURL("**/app", { timeout: 15000 });
  await mp.goto(`${BASE}/app/reports`, { waitUntil: "networkidle" });
  await mp.locator(".reports-page").waitFor({ timeout: 10000 });
  await mp.waitForTimeout(600);
  const sw = await mp.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert(sw.sw <= sw.iw + 1, `mobile reports overflow ${sw.sw}/${sw.iw}`);
  await mp.screenshot({ path: `${SHOTS}/127-reports-mobile.png`, fullPage: false });
  await mctx.close();
  console.log("mobile reports layout ok");

  const meaningful = errors.filter((e) => !/status of (401|403|422|400)/.test(e) && !e.includes("Failed to load resource"));
  assert(meaningful.length === 0, "console/page errors: " + meaningful.join(" | "));
  console.log("R4_GOVERNANCE_E2E_OK");
} catch (e) {
  console.error("R4_GOVERNANCE_E2E_FAILED:", e);
  try { await page.screenshot({ path: `${SHOTS}/128-r4-failure.png`, fullPage: false }); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await browser.close();
}
