import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const password = "QiyinDemo2026";
const ownerEmail = `stepupowner${ts}@example.com`;
const wsName = `再认证验收空间${ts}`;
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

  // Record sensitive-call responses to prove step-up challenge + retry happens.
  const sensitive = [];
  page.on("response", (res) => {
    const u = res.url();
    if (!u.includes("/api/v1/")) return;
    const path = u.replace(BASE, "").split("?")[0];
    if (path === "/api/v1/workspace" && res.request().method() === "PATCH") sensitive.push({ path: "PATCH workspace", status: res.status() });
    if (path === "/api/v1/ip-rules" && res.request().method() === "POST") sensitive.push({ path: "POST ip-rules", status: res.status() });
    if (/^\/api\/v1\/ip-rules\/[^/]+$/.test(path) && res.request().method() === "DELETE") sensitive.push({ path: "DELETE ip-rules", status: res.status() });
  });

  // 1. Register fresh owner (fresh workspace)
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("再认证验收所有者");
  await page.locator('input[autocomplete="organization"]').fill(wsName);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".sidebar .sidebar-group").first().waitFor({ timeout: 10000 });

  const workspaceName = () => page.evaluate(() => fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json()).then((m) => m.workspace.name));

  // 2. Workspace rename: cancel path first (no prior step-up token in memory)
  await page.goto(`${BASE}/app/settings`, { waitUntil: "networkidle" });
  await page.locator(".settings-page").waitFor({ timeout: 10000 });
  const wsCard = page.locator(".settings-card", { hasText: "工作区名称" });
  const wsInput = wsCard.locator("input").first();
  assert((await wsInput.inputValue()) === wsName, "workspace name not prefilled: " + await wsInput.inputValue());

  const dialog = page.locator(".stepup-body");
  const cancelName = `${wsName}取消`;
  await wsInput.fill(cancelName);
  await wsCard.getByRole("button", { name: "保存更改" }).click();
  await dialog.waitFor({ state: "visible", timeout: 8000 });
  assert((await page.locator(".modal-title").innerText()).includes("敏感操作再确认"), "step-up dialog title mismatch: " + await page.locator(".modal-title").innerText());
  await shot(page, "ws-1-stepup-dialog");
  await page.locator(".modal-foot").getByRole("button", { name: "取消" }).click();
  await dialog.waitFor({ state: "detached", timeout: 8000 });
  await page.waitForTimeout(500);
  assert((await workspaceName()) === wsName, "workspace changed despite cancel: " + await workspaceName());
  assert(JSON.stringify(sensitive) === JSON.stringify([{ path: "PATCH workspace", status: 403 }]), "cancel should not retry PATCH: " + JSON.stringify(sensitive));
  assert((await page.locator(".toast", { hasText: "需要重新验证身份" }).count()) === 0, "cancel should not show step-up error toast");
  assert((await wsInput.inputValue()) === cancelName, "input should keep user's pending text after cancel");
  console.log("workspace rename cancel: no save, no error toast");

  // 3. Workspace rename confirm: dialog -> password -> retry succeeds
  const renamed = `${wsName}改`;
  await wsInput.fill(renamed);
  await wsCard.getByRole("button", { name: "保存更改" }).click();
  await dialog.waitFor({ state: "visible", timeout: 8000 });
  await page.locator(".stepup-body input").fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await page.locator(".toast", { hasText: "已保存" }).first().waitFor({ timeout: 8000 });
  await page.waitForFunction((expect) => fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json()).then((m) => m.workspace.name === expect), renamed, { timeout: 8000 });
  assert((await workspaceName()) === renamed, "workspace rename not persisted after step-up");
  assert(JSON.stringify(sensitive.slice(1)) === JSON.stringify([{ path: "PATCH workspace", status: 403 }, { path: "PATCH workspace", status: 200 }]), "workspace sensitive sequence mismatch: " + JSON.stringify(sensitive));
  await shot(page, "ws-2-stepup-saved");
  console.log("workspace rename: 403 step_up_required -> dialog -> password -> retry 200 ok");

  // 4. IP rule add + delete also open the step-up dialog (reload clears the in-memory token)
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".settings-page").waitFor({ timeout: 10000 });
  const cidr = "203.0.113.0/24";
  const cidrInput = page.getByLabel("IP 或 CIDR");
  await cidrInput.fill(cidr);
  await page.getByRole("button", { name: "添加规则" }).click();
  await dialog.waitFor({ state: "visible", timeout: 8000 });
  await page.locator(".stepup-body input").fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await page.locator(".ip-row", { hasText: cidr }).waitFor({ timeout: 8000 });
  assert(JSON.stringify(sensitive.slice(3)) === JSON.stringify([{ path: "POST ip-rules", status: 403 }, { path: "POST ip-rules", status: 200 }]), "ip rule add sequence mismatch: " + JSON.stringify(sensitive.slice(3)));
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".settings-page").waitFor({ timeout: 10000 });
  await page.locator(".ip-row", { hasText: cidr }).getByRole("button", { name: "删除规则" }).click();
  await dialog.waitFor({ state: "visible", timeout: 8000 });
  await page.locator(".stepup-body input").fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await page.locator(".ip-row", { hasText: cidr }).waitFor({ state: "detached", timeout: 8000 });
  assert(JSON.stringify(sensitive.slice(5)) === JSON.stringify([{ path: "DELETE ip-rules", status: 403 }, { path: "DELETE ip-rules", status: 200 }]), "ip rule delete sequence mismatch: " + JSON.stringify(sensitive.slice(5)));
  await shot(page, "ws-3-stepup-ip-rule-ok");
  console.log("ip rule add/delete: step-up dialog shown and retried ok");

  assert(errors.length === 0, "page errors: " + errors.join(" | "));
  console.log("SETTINGS_STEPUP_FIX_E2E_OK");
} finally {
  await browser.close();
}
