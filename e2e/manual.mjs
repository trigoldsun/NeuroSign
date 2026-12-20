import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const password = "QiyinDemo2026";
const ownerEmail = `manualowner${ts}@example.com`;
const wsName = `操作手册验收${ts}`;
const errors = [];
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const shot = async (page, name) => { await page.screenshot({ path: `${SHOTS}/${name}.png` }); console.log("shot:", name); };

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

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));

  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("手册验收所有者");
  await page.locator('input[autocomplete="organization"]').fill(wsName);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".sidebar .sidebar-group").first().waitFor({ timeout: 10000 });

  // 1. 主菜单「账户与设置」中有「操作手册」入口
  const accountGroup = page.locator('.sidebar-group[data-nav-group="account"]');
  const manualNav = accountGroup.locator(".nav-item", { hasText: "操作手册" });
  await manualNav.waitFor({ timeout: 6000 });
  const accountItems = await accountGroup.locator(".nav-item").allInnerTexts();
  assert(JSON.stringify(accountItems.map((x) => x.trim()).slice(0, 2)) === JSON.stringify(["操作手册", "设置"]), "account nav order mismatch: " + JSON.stringify(accountItems));
  await manualNav.click();
  await page.waitForURL("**/app/manual", { timeout: 8000 });
  await page.locator(".manual-page").waitFor({ timeout: 8000 });
  assert((await page.locator(".sidebar .nav-item.is-active").innerText()).trim() === "操作手册", "manual nav should be active");
  assert((await page.locator(".manual-toc-item").count()) === 13, "manual TOC should have 13 entries");

  // 2. 流程图、步骤、角色表、FAQ 渲染完整
  assert((await page.locator(".manual-flow svg").count()) === 1, "signing workflow diagram missing");
  const flowText = await page.locator(".manual-flow").innerText();
  for (const kw of ["准备信封", "配置参与方", "放置字段", "检查并发送", "路由引擎", "签署人", "审阅人", "审批人", "完成产物与证据", "校验与归档"]) {
    assert(flowText.includes(kw), "flow diagram missing label: " + kw);
  }
  const sectionCount = await page.locator(".manual-section").count();
  assert(sectionCount === 13, "expected 13 manual sections, got " + sectionCount);
  const faqCount = await page.locator(".manual-faq-item").count();
  assert(faqCount >= 18, "expected >=18 FAQ items, got " + faqCount);
  const roleText = await page.locator(".manual-table").first().innerText();
  for (const kw of ["签署人 signer", "审阅人 reviewer", "审批人 approver", "抄送人 cc", "需查看方 certified_delivery"]) {
    assert(roleText.includes(kw), "role table missing: " + kw);
  }
  await shot(page, "manual-1-overview");

  // 3. 目录跳转 + FAQ 展开
  await page.locator(".manual-toc-item", { hasText: "常见问题 FAQ" }).click();
  await page.waitForFunction(() => {
    const el = document.querySelector("#manual-faq");
    if (!el) return false;
    const top = el.getBoundingClientRect().top;
    return top >= -80 && top < 300;
  }, null, { timeout: 6000 }).catch(() => {});
  const faqTop = await page.locator("#manual-faq").evaluate((el) => el.getBoundingClientRect().top);
  assert(faqTop >= -80 && faqTop < 400, "TOC jump to FAQ did not scroll near top: " + faqTop);
  assert((await page.locator(".manual-toc-item.is-active").innerText()).trim() === "常见问题 FAQ", "TOC active state not updated");
  const thirdFaq = page.locator(".manual-faq-item").nth(2);
  await thirdFaq.locator("summary").click();
  assert(await thirdFaq.getAttribute("open") !== null, "FAQ item did not expand");
  assert((await thirdFaq.locator(".manual-faq-a").innerText()).includes("签署方"), "FAQ answer content mismatch");
  await shot(page, "manual-2-faq");

  // 4. 手册内快捷入口可用（新建信封）
  await page.locator(".manual-head-actions a", { hasText: "新建信封" }).click();
  await page.waitForURL(/\/app\/envelopes\/[^/]+\/build$/, { timeout: 12000 });
  await page.locator(".builder-page").waitFor({ timeout: 12000 });
  console.log("manual quick link -> new envelope ok");

  // 5. Mobile layout: no horizontal overflow on manual page
  const mobile = await ctx.newPage();
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.goto(`${BASE}/app/manual`, { waitUntil: "networkidle" });
  await mobile.locator(".manual-page").waitFor({ timeout: 10000 });
  const metrics = await mobile.evaluate(() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth }));
  assert(metrics.scrollW <= metrics.innerW + 1, "manual mobile horizontal overflow: " + JSON.stringify(metrics));
  await mobile.screenshot({ path: `${SHOTS}/manual-3-mobile.png`, fullPage: false });
  console.log("manual mobile no horizontal overflow:", JSON.stringify(metrics));

  assert(errors.length === 0, "page errors: " + errors.join(" | "));
  console.log("MANUAL_E2E_OK");
} finally {
  await browser.close();
}
