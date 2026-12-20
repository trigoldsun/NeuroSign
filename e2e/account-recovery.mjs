import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const MAILPIT = "http://127.0.0.1:38025";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);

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
const ownerEmail = `acct-owner${ts}@example.com`;
const inviteeEmail = `acct-invitee${ts}@example.com`;
const ownerWs = `找回密码空间${ts}`;
const oldPw = "InvitePass2026";
const newPw = "ResetPass2026";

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
async function screenshot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log("shot:", name);
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function findResetLink(toEmail) {
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`${MAILPIT}/api/v1/messages?limit=100`)).json();
    const msg = (list.messages || []).find(
      (m) => (m.To || []).some((t) => t.Address === toEmail) && String(m.Subject || "").includes("重置")
    );
    if (msg) {
      const detail = await (await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`)).json();
      const text = `${detail.Text || ""}\n${detail.HTML || ""}`;
      const m = text.match(/https?:\/\/[^\s"'<>]+\/reset-password\?token=[A-Za-z0-9_-]+/);
      if (m) return m[0];
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Mailpit 未找到重置邮件: " + toEmail);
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

const inviteeCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const invitee = await inviteeCtx.newPage();
watch(invitee, "INVITEE");

try {
  // 1. Owner registers via UI
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("账号管理员");
  await owner.locator('input[autocomplete="organization"]').fill(ownerWs);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");
  console.log("owner registered");

  // 2. Owner invites a brand-new user
  await owner.goto(`${BASE}/app/members`, { waitUntil: "networkidle" });
  await owner.locator(".invite-form input[type=email]").fill(inviteeEmail);
  await owner.locator(".invite-form select").selectOption("sender");
  await owner.getByRole("button", { name: "创建邀请" }).click();
  await maybeStepUp(owner);
  await owner.locator(".invite-link-url").waitFor({ timeout: 10000 });
  const inviteUrl = (await owner.locator(".invite-link-url").innerText()).trim();
  assert(inviteUrl.includes("/accept-invite?token="), "invite link missing token: " + inviteUrl);
  console.log("invite created");

  // 3. Brand-new user opens invite link (logged out) and sets name + password directly
  await invitee.goto(inviteUrl, { waitUntil: "networkidle" });
  await invitee.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
  assert((await invitee.locator(".invite-card").innerText()).includes("首次加入 · 设置密码"), "new-user invite tab missing");
  await invitee.locator('input[autocomplete="name"]').fill("受邀新同事");
  const pwInputs = invitee.locator('.invite-form input[type="password"]');
  await pwInputs.nth(0).fill("weak");
  await pwInputs.nth(1).fill("weak");
  await invitee.getByRole("button", { name: "设置密码并加入" }).click();
  await invitee.locator(".invite-form .field-error").waitFor({ timeout: 5000 });
  assert((await invitee.locator(".invite-form .field-error").first().innerText()).includes("至少 10 位"), "weak password error missing");
  await pwInputs.nth(0).fill(oldPw);
  await pwInputs.nth(1).fill(oldPw);
  await screenshot(invitee, "92-invite-set-password");
  await invitee.getByRole("button", { name: "设置密码并加入" }).click();
  await invitee.waitForURL("**/app", { timeout: 15000 });
  await invitee.waitForLoadState("networkidle");
  const invitedWorkspace = await invitee.locator(".sidebar-workspace strong").innerText();
  assert(invitedWorkspace.includes(ownerWs), `new user should join inviter workspace, got: ${invitedWorkspace}`);
  const wss = await invitee.evaluate(async () => (await fetch("/api/v1/me/workspaces", { credentials: "include" })).json());
  assert(wss.items.length === 1 && wss.items[0].name.includes(ownerWs), "invited new user should not have a personal workspace: " + JSON.stringify(wss.items));
  console.log("new invitee set password and joined workspace directly");

  // 4. Logout, then login page has "忘记密码？" link
  await invitee.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    await fetch("/api/v1/auth/logout", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: "{}" });
  });
  await invitee.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  const forgotLink = invitee.getByRole("link", { name: "忘记密码？" });
  await forgotLink.waitFor({ timeout: 8000 });
  await screenshot(invitee, "93-login-forgot-link");
  await forgotLink.click();
  await invitee.waitForURL("**/forgot-password", { timeout: 10000 });
  await invitee.locator(".auth-form-head h2", { hasText: "忘记密码？" }).waitFor({ timeout: 10000 });
  const forgotEmail = invitee.locator('input[placeholder="name@example.com"]');
  await forgotEmail.waitFor({ timeout: 8000 });
  await forgotEmail.fill(inviteeEmail);
  assert((await forgotEmail.inputValue()) === inviteeEmail, "forgot-password email input did not keep value");
  await screenshot(invitee, "94-forgot-password");
  await invitee.setViewportSize({ width: 390, height: 844 });
  await invitee.waitForTimeout(250);
  const ov = await invitee.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert(ov.sw <= ov.cw + 1, `forgot-password mobile overflow: ${ov.sw}/${ov.cw}`);
  await screenshot(invitee, "94b-forgot-password-mobile");
  await invitee.setViewportSize({ width: 1440, height: 1000 });
  await invitee.getByRole("button", { name: "发送重置邮件" }).click();
  await invitee.locator(".auth-form-head h2", { hasText: "请查收邮件" }).waitFor({ timeout: 10000 });
  assert((await invitee.locator(".auth-form-wrap").innerText()).includes("仅可使用一次"), "sent notice hint missing");
  console.log("forgot password request submitted");

  // 5. Invalid reset link page
  const badPage = await inviteeCtx.newPage();
  await badPage.goto(`${BASE}/reset-password?token=invalid-token-12345678`, { waitUntil: "networkidle" });
  await badPage.locator(".auth-form-head h2", { hasText: "重置链接无效" }).waitFor({ timeout: 10000 });
  await screenshot(badPage, "95-reset-invalid-link");
  await badPage.close();

  // 6. Read reset link from Mailpit (SMTP fallback) and reset password
  const resetUrl = await findResetLink(inviteeEmail);
  console.log("reset email found in Mailpit");
  await invitee.goto(resetUrl, { waitUntil: "networkidle" });
  await invitee.locator(".auth-form-head h2", { hasText: "重置登录密码" }).waitFor({ timeout: 10000 });
  await invitee.locator('.auth-form input[type="password"]').first().waitFor({ timeout: 10000 });
  const rp = invitee.locator('.auth-form input[type="password"]');
  await rp.nth(0).fill(newPw);
  await rp.nth(1).fill("MismatchPass2026");
  await invitee.getByRole("button", { name: "保存新密码" }).click();
  await invitee.locator('.field-error', { hasText: "两次输入的密码不一致" }).waitFor({ timeout: 5000 });
  await rp.nth(1).fill(newPw);
  await screenshot(invitee, "96-reset-password-form");
  await invitee.getByRole("button", { name: "保存新密码" }).click();
  await invitee.locator(".auth-form-head h2", { hasText: "密码已重置" }).waitFor({ timeout: 10000 });
  await screenshot(invitee, "97-reset-done");
  await invitee.getByRole("link", { name: "前往登录" }).click();
  await invitee.waitForURL("**/login?reset=1", { timeout: 10000 });
  await invitee.locator(".auth-notice").waitFor({ timeout: 8000 });
  assert((await invitee.locator(".auth-notice").innerText()).includes("密码已重置"), "reset success notice missing");
  console.log("password reset done; redirect notice shown");

  // 7. Old password rejected, new password logs in
  const oldCtx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "zh-CN" });
  const oldPage = await oldCtx.newPage();
  watch(oldPage, "OLDPW");
  await oldPage.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await oldPage.locator('input[type="email"]').fill(inviteeEmail);
  await oldPage.locator('input[type="password"]').fill(oldPw);
  await humanVerify(oldPage);
  await oldPage.getByRole("button", { name: "登录工作台" }).click();
  await oldPage.locator(".notice-error").waitFor({ timeout: 8000 });
  assert((await oldPage.locator(".notice-error").innerText()).includes("不正确"), "old password should be rejected");
  await oldCtx.close();

  await invitee.locator('input[type="email"]').fill(inviteeEmail);
  await invitee.locator('input[type="password"]').fill(newPw);
  await humanVerify(invitee);
  await screenshot(invitee, "98-login-after-reset");
  await invitee.getByRole("button", { name: "登录工作台" }).click();
  await invitee.waitForURL("**/app", { timeout: 15000 });
  await invitee.waitForLoadState("networkidle");
  assert((await invitee.locator(".sidebar-workspace strong").innerText()).includes(ownerWs), "login with new password did not restore workspace");
  console.log("new password login ok; old password rejected");
  console.log("ACCOUNT_RECOVERY_E2E_OK");
} finally {
  const meaningful = errors.filter((e) => !/status of 401|status of 422|status of 400|status of 429|status of 403/.test(e));
  if (meaningful.length) {
    console.error("PAGE ERRORS:", meaningful);
    process.exitCode = 1;
  }
  await browser.close();
}
