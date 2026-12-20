import { chromium } from "playwright";
import fs from "node:fs";
const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
const state = JSON.parse(fs.readFileSync("/tmp/qiyin_flow_state.json", "utf8"));
function solveHuman(text) { const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/); const a = +m[1], b = +m[3]; return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b); }
const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));
page.on("console", (m) => { if (m.type() === "error" && !m.text().includes("401") && !m.text().includes("404")) errors.push("CONSOLE: " + m.text()); });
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
  for (const [path, name, ready] of [
    ["/app/storage", "40-storage", ".storage-stats"],
    ["/app/audit", "41-audit", ".audit-page"],
    ["/app/members", "42-members", ".members-page"],
    ["/app/settings", "43-settings", ".settings-page"],
    ["/app/demo-inbox", "44-demo-inbox", ".mail-card"],
    ["/app/envelopes", "45-envelopes", ".env-table"],
  ]) {
    await page.goto(BASE + path, { waitUntil: "networkidle" });
    await page.locator(ready).first().waitFor({ timeout: 10000 });
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
    console.log("page ok:", path);
  }
  // config rules & mappings & json tabs render
  await page.goto(`${BASE}/app/config`, { waitUntil: "networkidle" });
  for (const [tab, name] of [["展示规则", "46-config-rules"], ["数据映射", "47-config-mappings"], ["文案", "48-config-copy"], ["JSON 预览", "49-config-json"]]) {
    await page.locator(".config-tabs .tab", { hasText: tab }).click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
    console.log("config tab ok:", tab);
  }
  // Verify a tampered code fails gracefully on verify page
  await page.goto(`${BASE}/verify`, { waitUntil: "networkidle" });
  await page.locator(".verify-card input").nth(0).fill(state.envId);
  await page.locator(".verify-card input").nth(1).fill("WRONGCODE1");
  await page.getByRole("button", { name: "开始校验" }).click();
  await page.locator(".notice-error").waitFor({ timeout: 8000 });
  console.log("verify rejection ok:", (await page.locator(".notice-error").innerText()).replace(/\n/g, " ").slice(0, 80));
  console.log("PAGE ERRORS:", errors.slice(0, 10));
  if (errors.length) process.exitCode = 1;
  console.log("PAGES_OK");
} catch (e) {
  console.error("PAGES_FAILED:", e.message);
  console.log("ERRORS:", errors.slice(0, 10));
  await page.screenshot({ path: `${SHOTS}/99-pages-failure.png`, fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
