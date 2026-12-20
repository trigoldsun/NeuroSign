import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const password = "QiyinDemo2026";
const ownerEmail = `menuowner${ts}@example.com`;
const senderEmail = `menusender${ts}@example.com`;
const auditorEmail = `menuauditor${ts}@example.com`;
const wsName = `菜单验收空间${ts}`;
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
async function maybeStepUp(page) {
  const body = page.locator(".stepup-body");
  const shown = await body.waitFor({ state: "visible", timeout: 2500 }).then(() => true).catch(() => false);
  if (!shown) return false;
  await page.locator(".stepup-body input").fill(password);
  await page.getByRole("button", { name: "确认并继续" }).click();
  await body.waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(200);
  return true;
}
async function navSnapshot(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll(".sidebar:not(.mobile-sidebar) .sidebar-group")).map((g) => ({
      key: g.getAttribute("data-nav-group"),
      title: g.querySelector(".sidebar-group-head .sidebar-caption")?.textContent?.trim() || "",
      expanded: g.querySelector(".sidebar-group-head")?.getAttribute("aria-expanded"),
      items: Array.from(g.querySelectorAll(".nav-item")).map((a) => a.textContent.trim()),
    }))
  );
}
async function createInvite(page, email, role) {
  const res = await page.evaluate(async ({ email, role, password }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const su = await fetch("/api/v1/auth/step-up", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken },
      body: JSON.stringify({ password }),
    }).then((r) => r.json());
    const inv = await fetch("/api/v1/invites", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken, "X-Step-Up-Token": su.token || "" },
      body: JSON.stringify({ email, role }),
    });
    const body = await inv.json();
    if (!inv.ok) throw new Error("invite failed: " + JSON.stringify(body));
    return body;
  }, { email, role, password });
  assert(res.invite_url && res.invite_url.includes("/accept-invite?token="), "invite_url missing: " + JSON.stringify(res));
  return res.invite_url;
}
async function acceptInvite(browser, inviteUrl, name) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(`${name} PAGEERROR: ${e.message}`));
  await p.goto(inviteUrl, { waitUntil: "networkidle" });
  await p.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
  await p.locator('input[autocomplete="name"]').fill(name);
  const pws = p.locator('.invite-form input[type="password"]');
  await pws.nth(0).fill(password);
  await pws.nth(1).fill(password);
  await p.getByRole("button", { name: "设置密码并加入" }).click();
  await p.waitForURL("**/app", { timeout: 15000 });
  await p.waitForLoadState("networkidle");
  await p.locator(".sidebar .sidebar-group").first().waitFor({ timeout: 10000 });
  return { ctx, page: p };
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
let ownerCtx, senderCtx, auditorCtx;
try {
  // 1. Register owner
  ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
  const page = await ownerCtx.newPage();
  page.on("pageerror", (e) => errors.push("OWNER PAGEERROR: " + e.message));
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill("菜单验收所有者");
  await page.locator('input[autocomplete="organization"]').fill(wsName);
  await page.locator('input[type="email"]').fill(ownerEmail);
  await page.locator('input[autocomplete="new-password"]').fill(password);
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.locator(".sidebar .sidebar-group").first().waitFor({ timeout: 10000 });

  // Owner groups/order/items including explicit 企业用户管理
  const ownerNav = await navSnapshot(page);
  console.log("OWNER_NAV", JSON.stringify(ownerNav));
  assert(JSON.stringify(ownerNav.map((g) => g.title)) === JSON.stringify(["签署协作", "企业用户管理", "数据与审计", "系统与集成", "账户与设置"]), "owner group order/titles wrong: " + JSON.stringify(ownerNav.map((g) => g.title)));
  const byKey = Object.fromEntries(ownerNav.map((g) => [g.key, g]));
  assert(JSON.stringify(byKey.signing.items) === JSON.stringify(["工作台", "信封", "模板", "查看申请"]), "signing items wrong: " + JSON.stringify(byKey.signing.items));
  assert(JSON.stringify(byKey.enterprise.items) === JSON.stringify(["成员管理", "角色与权限"]), "enterprise items wrong: " + JSON.stringify(byKey.enterprise.items));
  assert(JSON.stringify(byKey.insights.items) === JSON.stringify(["报表分析", "审计日志", "存储"]), "insights items wrong: " + JSON.stringify(byKey.insights.items));
  assert(JSON.stringify(byKey.system.items) === JSON.stringify(["开发者", "配置中心", "消息服务"]), "system items wrong: " + JSON.stringify(byKey.system.items));
  assert(JSON.stringify(byKey.account.items.slice(0, 2)) === JSON.stringify(["操作手册", "设置"]), "account group should lead with 操作手册 then 设置: " + JSON.stringify(byKey.account.items));
  assert(ownerNav.every((g) => g.expanded === "true"), "all groups should start expanded");
  await shot(page, "140-menu-owner");

  // 2. Collapse / expand + persistence across reload
  const entHead = page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head');
  await entHead.click();
  assert((await entHead.getAttribute("aria-expanded")) === "false", "enterprise group did not collapse");
  assert((await page.locator('.sidebar-group[data-nav-group="enterprise"] .nav-item').count()) === 0, "collapsed group items still rendered");
  await page.waitForTimeout(300);
  const stored = await page.evaluate((ws) => localStorage.getItem(`qiyin:nav:collapsed:${ws}:owner`), await page.evaluate(() => fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json()).then((m) => m.workspace.id)));
  assert(stored && stored.includes("enterprise"), "collapsed state not persisted: " + stored);
  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".sidebar .sidebar-group").first().waitFor({ timeout: 10000 });
  assert((await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').getAttribute("aria-expanded")) === "false", "collapsed state lost after reload");
  await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').click();
  await page.locator('.sidebar-group[data-nav-group="enterprise"] .nav-item').first().waitFor({ timeout: 5000 });
  assert((await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').getAttribute("aria-expanded")) === "true", "enterprise group did not expand");
  console.log("collapse/expand + persistence ok");

  // Active group auto expands even if persisted collapsed: collapse enterprise then open /app/members directly
  await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').click();
  await page.goto(`${BASE}/app/members`, { waitUntil: "networkidle" });
  await page.locator(".members-table").waitFor({ timeout: 10000 });
  assert((await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').getAttribute("aria-expanded")) === "true", "active enterprise group should auto-expand on /app/members");
  assert((await page.locator('.sidebar .nav-item.is-active').innerText()).includes("成员管理"), "members item should be active");
  console.log("active group auto-expand ok");

  // 3. 企业用户管理 → 角色与权限 deep link into config permissions matrix, then config center & services shortcuts
  await page.goto(`${BASE}/app`, { waitUntil: "networkidle" });
  await page.locator('.sidebar .nav-item', { hasText: "角色与权限" }).click();
  await page.waitForURL("**/app/config?tab=permissions", { timeout: 10000 });
  await page.locator(".perm-table").waitFor({ timeout: 10000 });
  assert((await page.locator('[role="tab"][aria-selected="true"]').innerText()) === "权限矩阵", "permissions tab not selected");
  assert((await page.locator(".sidebar .nav-item.is-active").allInnerTexts()).join("|") === "角色与权限", "only 角色与权限 nav should be active: " + (await page.locator(".sidebar .nav-item.is-active").allInnerTexts()).join("|"));
  assert((await page.locator('.sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').getAttribute("aria-expanded")) === "true", "enterprise group collapsed on permission link");
  await shot(page, "141-menu-role-permissions");

  await page.locator('.sidebar .nav-item', { hasText: "配置中心" }).click();
  await page.waitForURL((url) => url.pathname === "/app/config" && !url.search, { timeout: 10000 });
  await page.waitForTimeout(300);
  assert((await page.locator('[role="tab"][aria-selected="true"]').innerText()) === "功能开关", "config center should reset to features tab");
  assert((await page.locator(".sidebar .nav-item.is-active").allInnerTexts()).join("|") === "配置中心", "config center nav active wrong");

  await page.locator('.sidebar .nav-item', { hasText: "消息服务" }).click();
  await page.waitForURL("**/app/config?tab=services", { timeout: 10000 });
  await page.waitForTimeout(400);
  assert((await page.locator('[role="tab"][aria-selected="true"]').innerText()) === "消息服务", "services shortcut did not select services tab");
  assert((await page.locator(".sidebar .nav-item.is-active").allInnerTexts()).join("|") === "消息服务", "services nav active wrong");
  console.log("enterprise user management deep links ok");

  // 4. Invite sender & auditor (for role-specific menus)
  const senderUrl = await createInvite(page, senderEmail, "sender");
  const auditorUrl = await createInvite(page, auditorEmail, "auditor");
  const sender = await acceptInvite(browser, senderUrl, "菜单发件人");
  senderCtx = sender.ctx;
  const senderNav = await navSnapshot(sender.page);
  console.log("SENDER_NAV", JSON.stringify(senderNav));
  assert(JSON.stringify(senderNav.map((g) => g.title)) === JSON.stringify(["签署协作", "数据与审计", "账户与设置"]), "sender groups wrong: " + JSON.stringify(senderNav.map((g) => g.title)));
  assert(JSON.stringify(senderNav.find((g) => g.key === "insights").items) === JSON.stringify(["报表分析"]), "sender insights should only include reports: " + JSON.stringify(senderNav.find((g) => g.key === "insights").items));
  assert(JSON.stringify(senderNav.find((g) => g.key === "account").items.slice(0, 2)) === JSON.stringify(["操作手册", "设置"]), "sender should have manual and settings: " + JSON.stringify(senderNav.find((g) => g.key === "account").items));
  await shot(sender.page, "142-menu-sender");
  // sender collapse works too
  await sender.page.locator('.sidebar-group[data-nav-group="insights"] .sidebar-group-head').click();
  assert((await sender.page.locator('.sidebar-group[data-nav-group="insights"] .sidebar-group-head').getAttribute("aria-expanded")) === "false", "sender collapse failed");

  const auditor = await acceptInvite(browser, auditorUrl, "菜单审计员");
  auditorCtx = auditor.ctx;
  const auditorNav = await navSnapshot(auditor.page);
  console.log("AUDITOR_NAV", JSON.stringify(auditorNav));
  assert(JSON.stringify(auditorNav.map((g) => g.title)) === JSON.stringify(["数据与审计", "签署协作", "账户与设置"]), "auditor group order wrong: " + JSON.stringify(auditorNav.map((g) => g.title)));
  const audInsights = auditorNav.find((g) => g.key === "insights");
  assert(JSON.stringify(audInsights.items) === JSON.stringify(["报表分析", "审计日志", "存储"]), "auditor insights items wrong: " + JSON.stringify(audInsights.items));
  assert(auditorNav.find((g) => g.key === "account").items.slice(0, 2).join("|") === "操作手册|设置", "auditor should have manual and settings: " + JSON.stringify(auditorNav.find((g) => g.key === "account").items));
  assert(!auditorNav.some((g) => g.key === "enterprise" || g.key === "system"), "auditor must not see enterprise/system groups");
  await shot(auditor.page, "143-menu-auditor");
  // auditor can open reports and audit through new grouped nav
  await auditor.page.locator('.sidebar .nav-item', { hasText: "审计日志" }).click();
  await auditor.page.waitForURL("**/app/audit", { timeout: 10000 });
  await auditor.page.locator(".audit-toolbar-actions").waitFor({ timeout: 10000 });
  assert(!(await auditor.page.locator(".sidebar .nav-item", { hasText: "配置中心" }).count()), "auditor should not see config nav");
  console.log("role-specific menus ok");

  // 5. Mobile grouped nav (hamburger) still usable / collapsible
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "zh-CN", storageState: await ownerCtx.storageState() });
  const mp = await mobileCtx.newPage();
  await mp.goto(`${BASE}/app`, { waitUntil: "networkidle" });
  await mp.getByRole("button", { name: "打开导航" }).click();
  await mp.locator(".mobile-sidebar .sidebar-group").first().waitFor({ timeout: 8000 });
  const mobileTitles = await mp.locator(".mobile-sidebar .sidebar-group-head .sidebar-caption").allInnerTexts();
  assert(mobileTitles.includes("企业用户管理"), "mobile nav missing enterprise group: " + JSON.stringify(mobileTitles));
  await mp.locator('.mobile-sidebar .sidebar-group[data-nav-group="enterprise"] .sidebar-group-head').click();
  assert((await mp.locator('.mobile-sidebar .sidebar-group[data-nav-group="enterprise"] .nav-item').count()) === 0, "mobile group collapse failed");
  await shot(mp, "144-menu-mobile");
  await mobileCtx.close();
  console.log("mobile grouped nav ok");

  const unexpected = errors.filter((e) => !/status of 401|status of 422|status of 400|status of 403/.test(e));
  assert(unexpected.length === 0, "page errors: " + unexpected.slice(0, 3).join(" || "));
  console.log("MENU_NAVIGATION_E2E_OK");
} catch (e) {
  console.error("MENU_NAVIGATION_E2E_FAIL", e.message);
  try { if (ownerCtx) await ownerCtx.pages()[0]?.screenshot({ path: `${SHOTS}/menu-fail.png` }); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await senderCtx?.close().catch(() => {});
  await auditorCtx?.close().catch(() => {});
  await ownerCtx?.close().catch(() => {});
  await browser.close();
}
