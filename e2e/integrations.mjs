import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `intgowner${ts}@example.com`;
const ownerWs = `消息服务空间${ts}`;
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

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  await page.waitForFunction(() => /(\d+)\s*([+\-×])\s*(\d+)/.test(document.querySelector(".human-question")?.textContent || ""), null, { timeout: 8000 });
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

const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await context.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("CONSOLE: " + m.text()); });
page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));

try {
  // 1. Register with arithmetic human verification while SMS tab is visible (legacy selectors still work).
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  const methods = page.locator(".human-methods");
  await methods.waitFor({ timeout: 10000 });
  const methodLabels = await methods.locator(".human-method").allInnerTexts();
  assert(methodLabels.some((t) => t.includes("算术验证")) && methodLabels.some((t) => t.includes("短信验证")), "human verification tabs missing: " + methodLabels.join(","));
  await page.locator('input[autocomplete="name"]').fill("集成验收员");
  await page.locator('input[autocomplete="organization"]').fill(ownerWs);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("registered with arithmetic verification (tabs present)");

  // 2. Config center -> messaging services tab
  await page.goto(`${BASE}/app/config`, { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "消息服务" }).click();
  await page.locator('.service-card[data-service="smtp"]').waitFor({ timeout: 10000 });
  assert((await page.locator(".config-head-actions").count()) === 0, "global config save buttons should be hidden on services tab");
  await shot(page, "88-integrations-services");

  const smtpCard = page.locator('.service-card[data-service="smtp"]');
  const smsCard = page.locator('.service-card[data-service="sms"]');
  const smtpHost = smtpCard.locator(".param-item", { hasText: "SMTP 服务器" }).locator("input");
  assert((await smtpHost.inputValue()) === "smtp.qiye.aliyun.com", "smtp host not shown: " + (await smtpHost.inputValue()));
  assert((await smtpCard.locator(".param-item", { hasText: "端口" }).locator("input").first().inputValue()) === "465", "smtp port not 465");
  assert((await smtpCard.locator(".param-item", { hasText: "用户名（发信账号）" }).locator("input").inputValue()) === "smtp@neurongene.cn", "smtp username mismatch");
  const pwdInput = smtpCard.locator('input[type="password"]');
  assert((await pwdInput.inputValue()) === "", "smtp password must not be echoed");
  assert((await pwdInput.getAttribute("placeholder") || "").includes("已设置"), "smtp password placeholder should indicate secret is set");
  assert((await smtpCard.locator(".source-badge").innerText()).includes("数据库配置生效"), "smtp source badge wrong");
  assert((await smtpCard.locator(".param-item", { hasText: "加密方式" }).locator("select").inputValue()) === "ssl", "smtp security should be ssl");
  // No secret value in page HTML: password/secret inputs must stay empty and ciphertext must never be rendered.
  const html = await page.content();
  assert((pwdInput && (await pwdInput.inputValue()) === ""), "SMTP password must not be echoed into inputs");
  assert(!/accessKeySecret_enc|password_enc|v1:[A-Za-z0-9+/=]{24,}/.test(html), "encrypted secret material leaked into page HTML");
  const smsSecretInputs = smsCard.locator('input[type="password"]');
  for (let i = 0; i < (await smsSecretInputs.count()); i++) {
    assert((await smsSecretInputs.nth(i).inputValue()) === "", "SMS secret must not be echoed into inputs");
  }

  const akVal = await smsCard.locator(".param-item", { hasText: "AccessKey ID" }).locator("input").inputValue();
  assert(/^LTAI[A-Za-z0-9]{8,}$/.test(akVal), "sms AK id missing or malformed");
  const smsSecret = smsCard.locator('input[type="password"]');
  assert((await smsSecret.inputValue()) === "", "sms secret must not be echoed");
  assert((await smsSecret.getAttribute("placeholder") || "").includes("已设置"), "sms secret placeholder should indicate secret is set");
  assert((await smsCard.locator(".param-item", { hasText: "短信签名" }).locator("input").inputValue()) === "恒创联众", "sms sign name mismatch");
  assert((await smsCard.locator(".param-item", { hasText: "模板 Code" }).locator("input").inputValue()) === "100001", "sms template code mismatch");
  assert((await smsCard.locator(".param-item", { hasText: "模板参数" }).locator("input").inputValue()).includes("##code##"), "sms template param mismatch");
  assert((await smsCard.innerText()).includes("号码认证服务 PNVS"), "PNVS product note missing");
  assert((await smsCard.locator(".source-badge").innerText()).includes("数据库配置生效"), "sms runtime badge should be active");
  assert((await smsCard.innerText()).includes("登录/注册真人验证已支持短信验证"), "sms runtime hint missing");
  console.log("services config rendered from encrypted DB, secrets masked");

  // 3. Client-side validation error flow without saving (clear host -> save -> 422 path shown)
  await smtpHost.fill("");
  await page.getByRole("button", { name: "保存消息服务配置" }).click();
  await maybeStepUp(page, password);
  await page.locator(".notice-error").waitFor({ timeout: 8000 });
  const errText = await page.locator(".notice-error").innerText();
  assert(errText.includes("smtp.host") || errText.includes("host"), "validation error path not shown: " + errText.slice(0, 120));
  await shot(page, "89-integrations-validation");
  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "消息服务" }).click();
  await page.locator('.service-card[data-service="smtp"]').waitFor({ timeout: 10000 });
  assert((await page.locator('.service-card[data-service="smtp"] .param-item', { hasText: "SMTP 服务器" }).locator("input").inputValue()) === "smtp.qiye.aliyun.com", "reload should restore saved host");
  console.log("validation + unsaved state verified");

  // 4. Mobile layout overflow check
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert(overflow.sw <= overflow.cw + 1, `mobile horizontal overflow on services tab: ${overflow.sw}/${overflow.cw}`);
  await shot(page, "90-integrations-mobile");
  await page.setViewportSize({ width: 1440, height: 1000 });

  // 5. Logout, verify SMS tab on login page switches modes without hitting provider
  await page.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    await fetch("/api/v1/auth/logout", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken }, body: "{}" });
  });
  await page.goto(`${BASE}/login`, { waitUntil: "networkidle" });
  await page.locator(".human-methods").waitFor({ timeout: 10000 });
  await page.getByRole("tab", { name: "短信验证" }).click();
  const smsBox = page.locator(".human-box");
  await smsBox.locator('input[inputmode="numeric"]').first().waitFor({ timeout: 5000 });
  const sendBtn = smsBox.getByRole("button", { name: "获取验证码" });
  await sendBtn.waitFor({ timeout: 5000 });
  assert(await sendBtn.isDisabled(), "send button should be disabled with empty phone");
  await smsBox.locator('input[inputmode="numeric"]').first().fill("12345");
  await sendBtn.click();
  await smsBox.locator(".field-error").waitFor({ timeout: 5000 });
  assert((await smsBox.locator(".field-error").innerText()).includes("11 位中国大陆手机号"), "invalid phone error missing");
  await shot(page, "91-login-sms-tab");
  // Switch back to arithmetic and log in normally
  await page.getByRole("tab", { name: "算术验证" }).click();
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[type="password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "登录工作台" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  console.log("login with SMS tab switch + arithmetic fallback ok");

  const relevantErrors = errors.filter((e) => !/status of 401|status of 422|status of 400|status of 403/.test(e));
  assert(relevantErrors.length === 0, "console/page errors: " + relevantErrors.join(" | "));
  console.log("INTEGRATIONS_E2E_OK");
} finally {
  await browser.close();
}
