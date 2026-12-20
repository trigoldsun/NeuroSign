import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const email = `hidpi${ts}@example.com`;
const password = "QiyinDemo2026";
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
  if (!m) throw new Error("无法解析真人验证题目: " + text);
  const a = Number(m[1]), b = Number(m[3]);
  return String(m[2] === "+" ? a + b : m[2] === "-" ? a - b : a * b);
}
async function measureCanvas(page) {
  return page.evaluate(() => {
    const c = document.querySelector(".pdf-paper canvas");
    if (!c) throw new Error("canvas missing");
    const g = c.getContext("2d");
    const w = c.width, h = c.height;
    const d = g.getImageData(0, 0, w, h).data;
    let minx = w, miny = h, maxx = -1, maxy = -1;
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        const i = (y * w + x) * 4;
        if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) {
          if (x < minx) minx = x;
          if (x > maxx) maxx = x;
          if (y < miny) miny = y;
          if (y > maxy) maxy = y;
        }
      }
    }
    const rect = c.getBoundingClientRect();
    return {
      dpr: window.devicePixelRatio,
      backing: [w, h],
      css: [Math.round(rect.width), Math.round(rect.height)],
      rel: {
        x0: Math.round((minx / w) * 1000) / 1000,
        x1: Math.round((maxx / w) * 1000) / 1000,
        y0: Math.round((miny / h) * 1000) / 1000,
        y1: Math.round((maxy / h) * 1000) / 1000,
      },
    };
  });
}
async function openFields(page, envId) {
  await page.goto(`${BASE}/app/envelopes/${envId}/build`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  await page.locator(".step-btn", { hasText: "字段" }).click();
  await page.locator(".pdf-paper canvas").waitFor({ timeout: 10000 });
  await page.waitForTimeout(1200);
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", deviceScaleFactor: 1 });
const page1 = await ctx1.newPage();
const errors = [];
page1.on("pageerror", (e) => errors.push("PAGEERROR: " + e.message));
try {
  await page1.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await page1.locator('input[autocomplete="name"]').fill("高清屏排查");
  await page1.locator('input[autocomplete="organization"]').fill(`高清屏空间${ts}`);
  await page1.locator('input[type="email"]').fill(email);
  await page1.locator('input[autocomplete="new-password"]').fill(password);
  const box = page1.locator(".human-box");
  await page1.waitForFunction(() => /(\d+)\s*([+\-×])\s*(\d+)/.test(document.querySelector(".human-question")?.textContent || ""), null, { timeout: 8000 });
  await box.locator("input").fill(solveHuman(await page1.locator(".human-question").innerText()));
  await box.getByRole("button", { name: "验证", exact: true }).click();
  await page1.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
  await page1.getByRole("button", { name: "创建并进入" }).click();
  await page1.waitForURL("**/app", { timeout: 15000 });
  await page1.waitForLoadState("networkidle");

  const ids = await page1.evaluate(async () => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const env = await fetch("/api/v1/envelopes", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken },
      body: JSON.stringify({ title: "高清屏预览验收" }),
    }).then((r) => r.json());
    return { envId: env.id, csrf: me.csrfToken };
  });
  const up = await ctx1.request.post(`${BASE}/api/v1/envelopes/${ids.envId}/documents`, {
    headers: { "X-CSRF-Token": ids.csrf },
    multipart: { file: { name: "contract.pdf", mimeType: "application/pdf", buffer: fs.readFileSync(fixture("contract.pdf")) } },
  });
  assert(up.ok(), "upload failed " + up.status() + " " + (await up.text()));

  await openFields(page1, ids.envId);
  const base = await measureCanvas(page1);
  console.log("DPR1", JSON.stringify(base));
  assert(base.dpr === 1 && base.backing[0] === base.css[0], "dpr1 canvas sizing unexpected");
  await page1.screenshot({ path: `${SHOTS}/157-hidpi-dpr1.png` });

  const storageState = await ctx1.storageState();
  for (const dpr of [2, 3]) {
    const c = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN", deviceScaleFactor: dpr, storageState });
    const p = await c.newPage();
    p.on("pageerror", (e) => errors.push(`DPR${dpr} PAGEERROR: ` + e.message));
    await openFields(p, ids.envId);
    const m = await measureCanvas(p);
    console.log(`DPR${dpr}`, JSON.stringify(m));
    const capped = Math.min(dpr, 2);
    assert(m.backing[0] === Math.round(m.css[0] * capped), `dpr${dpr} backing store not ${capped}x CSS: ${m.backing}`);
    for (const k of ["x0", "x1", "y0", "y1"]) {
      assert(Math.abs(m.rel[k] - base.rel[k]) <= 0.02, `dpr${dpr} content ${k} mismatch: ${m.rel[k]} vs ${base.rel[k]}`);
    }
    assert(m.rel.x1 > 0.7 && m.rel.y1 > 0.7, `dpr${dpr} content does not fill page (blank right/bottom?): ${JSON.stringify(m.rel)}`);
    if (dpr === 2) await p.screenshot({ path: `${SHOTS}/158-hidpi-dpr2.png` });
    await c.close();
  }
  assert(errors.length === 0, "page errors: " + errors.slice(0, 3).join(" || "));
  console.log("PDF_HIDPI_E2E_OK");
} catch (e) {
  console.error("PDF_HIDPI_E2E_FAIL", e.message);
  try { await page1.screenshot({ path: `${SHOTS}/hidpi-fail.png` }); } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  await ctx1.close();
  await browser.close();
}
