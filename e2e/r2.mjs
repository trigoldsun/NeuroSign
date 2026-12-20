import { chromium } from "playwright";
import fs from "node:fs";

const BASE = "http://localhost:38080";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `r2owner${ts}@example.com`;
const memberEmail = `r2member${ts}@example.com`;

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
const ownerWs = `甲空间${ts}`;
const memberWs = `乙空间${ts}`;

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function humanVerify(page) {
  const box = page.locator(".human-box");
  const q = await page.locator(".human-question").innerText();
  await box.locator("input").fill(solveHuman(q));
  await box.getByRole("button", { name: "验证" }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function register(page, name, email, ws) {
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page.locator('input[autocomplete="name"]').fill(name);
  await page.locator('input[autocomplete="organization"]').fill(ws);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
owner.on("console", (m) => { if (m.type() === "error") errors.push("OWNER: " + m.text()); });
owner.on("pageerror", (e) => errors.push("OWNER PAGEERROR: " + e.message));

const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const member = await memberCtx.newPage();
member.on("console", (m) => { if (m.type() === "error") errors.push("MEMBER: " + m.text()); });
member.on("pageerror", (e) => errors.push("MEMBER PAGEERROR: " + e.message));

try {
  await register(owner, "甲经理", ownerEmail, ownerWs);
  await register(member, "乙同事", memberEmail, memberWs);
  console.log("registered owner/member");

  // 1. Owner invites member via UI
  await owner.goto(`${BASE}/app/members`, { waitUntil: "networkidle" });
  await owner.locator(".invite-form input[type=email]").fill(memberEmail);
  await owner.locator(".invite-form select").selectOption("sender");
  await owner.getByRole("button", { name: "创建邀请" }).click();
  await maybeStepUp(owner);
  await owner.locator(".invite-link-url").waitFor({ timeout: 10000 });
  const inviteUrl = await owner.locator(".invite-link-url").innerText();
  if (!inviteUrl.includes("accept-invite?token=")) throw new Error("invite link missing token: " + inviteUrl);
  await owner.screenshot({ path: `${SHOTS}/50-r2-members-invite.png`, fullPage: true });
  console.log("invite created:", inviteUrl.slice(0, 70) + "...");

  // 2. Member accepts invite in browser and enters owner workspace
  await member.goto(inviteUrl, { waitUntil: "networkidle" });
  await member.locator(".invite-card").waitFor();
  await member.screenshot({ path: `${SHOTS}/51-r2-accept-invite.png`, fullPage: true });
  await member.getByRole("button", { name: "接受邀请并进入工作区" }).click();
  await member.waitForURL("**/app", { timeout: 15000 });
  await member.waitForLoadState("networkidle");
  const switcher = member.locator(".workspace-switch");
  await switcher.waitFor({ timeout: 10000 });
  const options = await switcher.locator("option").allInnerTexts();
  if (!options.includes(ownerWs) || !options.includes(memberWs)) throw new Error("workspace switch options wrong: " + options.join(","));
  console.log("member joined and switcher options:", options.join(" | "));

  // 3. Switch back to own workspace, then again to owner workspace
  await member.locator(".workspace-switch").selectOption({ label: memberWs });
  await member.waitForTimeout(1200);
  await member.waitForLoadState("networkidle");
  const firstText = await member.locator(".sidebar-workspace").innerText();
  if (!firstText.includes(memberWs)) throw new Error("did not switch to own workspace: " + firstText);
  await member.locator(".workspace-switch").selectOption({ label: ownerWs });
  await member.waitForTimeout(1200);
  await member.waitForLoadState("networkidle");
  const secondText = await member.locator(".sidebar-workspace").innerText();
  if (!secondText.includes(ownerWs)) throw new Error("did not switch back to owner workspace: " + secondText);
  await member.screenshot({ path: `${SHOTS}/52-r2-workspace-switched.png`, fullPage: true });
  console.log("workspace switch verified");

  // 4. Legal hold: create draft + mark via API (with page session), verify banner, clear via UI
  const envId = await owner.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken };
    const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
    const created = await fetch("/api/v1/envelopes", { method: "POST", credentials: "include", headers, body: JSON.stringify({ title: "R2 法律保全演示" }) }).then((r) => r.json());
    const holdRes = await fetch(`/api/v1/envelopes/${created.id}/legal-hold`, { method: "POST", credentials: "include", headers: { ...headers, "X-Step-Up-Token": su.token || "" }, body: JSON.stringify({ reason: "争议证据保全演练" }) });
    if (!holdRes.ok) throw new Error("legal hold api failed " + holdRes.status);
    return created.id;
  });
  await owner.goto(`${BASE}/app/envelopes/${envId}`, { waitUntil: "networkidle" });
  await owner.locator(".notice-warn", { hasText: "法律保全中" }).waitFor({ timeout: 10000 });
  await owner.screenshot({ path: `${SHOTS}/53-r2-legal-hold.png`, fullPage: true });
  owner.once("dialog", (d) => d.accept());
  await owner.getByRole("button", { name: "解除法律保全" }).click();
  await maybeStepUp(owner);
  await owner.locator(".notice-warn", { hasText: "法律保全中" }).waitFor({ state: "detached", timeout: 10000 });
  console.log("legal hold UI verified");

  const meaningful = errors.filter((e) => !e.includes("401") && !e.includes("404") && !e.includes("Failed to load resource"));
  if (meaningful.length) throw new Error("browser errors: " + meaningful.slice(0, 5).join(" || "));
  console.log("R2_E2E_OK");
} catch (e) {
  console.error("R2 E2E FAILED:", e);
  try { await owner.screenshot({ path: `${SHOTS}/59-r2-owner-failure.png`, fullPage: true }); } catch {}
  try { await member.screenshot({ path: `${SHOTS}/59-r2-member-failure.png`, fullPage: true }); } catch {}
  process.exitCode = 1;
} finally {
  await browser.close();
}
