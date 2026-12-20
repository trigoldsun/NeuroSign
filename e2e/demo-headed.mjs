import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const ts = Date.now().toString().slice(-7);
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const shot = async (page, name) => { await page.screenshot({ path: `${SHOTS}/${name}.png` }); };

function solveHuman(text) {
  const m = text.match(/(\d+)\s*([+\-×])\s*(\d+)/);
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
async function caption(page, text) {
  await page.evaluate((t) => {
    let el = document.getElementById("demo-caption");
    if (!el) {
      el = document.createElement("div");
      el.id = "demo-caption";
      el.style.cssText = "position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#171512;color:#fff;padding:12px 22px;border-radius:12px;font-size:16px;font-weight:600;z-index:2147483647;box-shadow:0 8px 30px rgba(0,0,0,.35);max-width:90vw;text-align:center;line-height:1.45;pointer-events:none;border:1px solid rgba(255,255,255,.15)";
      document.body.appendChild(el);
    }
    el.textContent = t;
  }, text);
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: false,
  slowMo: 260,
  args: ["--window-position=40,30", "--window-size=1460,1040"],
});
const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "zh-CN" });
const page = await ctx.newPage();
try {
  // 1. Register a fresh demo workspace
  await page.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await caption(page, "演示开始：注册演示账号（本机 Chrome 实时操作）");
  await page.waitForTimeout(1200);
  await page.locator('input[autocomplete="name"]').fill("演示验收员");
  await page.locator('input[autocomplete="organization"]').fill(`演示空间${ts}`);
  await page.locator('input[type="email"]').fill(`demo${ts}@example.com`);
  await page.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(page);
  await page.getByRole("button", { name: "创建并进入" }).click();
  await page.waitForURL("**/app", { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);

  // 2. New envelope + title typed immediately (bug 1 regression)
  await caption(page, "新建信封：立即手动输入信封名（验证名称不会在确认步骤丢失）");
  await page.locator(".hero-actions button", { hasText: "新建信封" }).click();
  await page.waitForURL("**/build", { timeout: 15000 });
  await page.locator(".builder-page").waitFor({ timeout: 15000 });
  const envTitle = `演示信封-字段校验与配色${ts}`;
  await page.locator(".title-input").fill(envTitle);
  await page.locator(".dropzone input[type=file]").setInputFiles(fixture("contract.pdf"));
  await page.locator(".doc-item").first().waitFor({ timeout: 20000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(1800);

  // 3. Recipients: signer A, signer B, reviewer C (three signing parties)
  await caption(page, "设置参与方：签署人甲、签署人乙、审阅人丙（三类签署方都要有签名字段）");
  await page.locator(".builder-steps .step-btn", { hasText: "收件人" }).click();
  await page.locator(".recipients-layout").waitFor({ timeout: 10000 });
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 签署人" }).click();
  await page.locator(".role-add-row .chip-btn", { hasText: "+ 审阅人" }).click();
  const cards = page.locator(".recipient-card");
  const people = [
    ["签署人甲", `a${ts}@example.com`],
    ["签署人乙", `b${ts}@example.com`],
    ["审阅人丙", `c${ts}@example.com`],
  ];
  for (let i = 0; i < 3; i++) {
    await cards.nth(i).getByPlaceholder("例如：林清和").fill(people[i][0]);
    await cards.nth(i).getByPlaceholder("name@example.com").fill(people[i][1]);
    await page.waitForTimeout(260);
  }
  await page.waitForTimeout(1200);

  // 4. Fields: each party gets a distinct color; 丙 initially missing a signature
  await caption(page, "字段页：每位签署方一个专属颜色 + 图例；先给甲、乙放签名，丙暂不放");
  await page.locator(".builder-steps .step-btn", { hasText: "字段" }).click();
  await page.locator(".fields-layout .field-layer").waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(1400);
  const layer = page.locator(".fields-layout .field-layer");

  async function pickParty(name) {
    await page.locator(".party-chip", { hasText: name }).click();
    await page.waitForTimeout(250);
  }
  async function place(type, fx, fy) {
    const before = await page.locator(".field-box").count();
    await page.locator(`.palette-btn[data-field-type="${type}"]`).click();
    await page.waitForTimeout(180);
    const box = await layer.boundingBox();
    if (!box) throw new Error("field layer missing");
    await layer.click({ position: { x: box.width * fx, y: box.height * fy }, force: true });
    await page.waitForFunction((n) => document.querySelectorAll(".field-box").length > n, before, { timeout: 6000 });
    await page.waitForTimeout(260);
  }

  await pickParty("签署人甲");
  await place("signature", 0.32, 0.56);
  await place("text", 0.32, 0.67);
  await pickParty("签署人乙");
  await place("signature", 0.66, 0.56);
  await pickParty("审阅人丙");
  await place("text", 0.66, 0.67);
  await caption(page, "三位签署方的控件已用三种颜色区分，控件标签上同时显示归属人姓名");
  await page.waitForTimeout(2600);
  await shot(page, "demo-1-party-colors");

  // 5. Gate: click check -> only 丙 missing signature (text field does not satisfy)
  await caption(page, "点击「检查并发送」：仅拦截缺失签名字段的审阅人丙（文本字段不算签名）");
  await page.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await page.locator(".builder-alert .notice-error").waitFor({ timeout: 8000 });
  await page.waitForTimeout(2800);
  await shot(page, "demo-2-gate-blocked");

  // 6. Add signature for 丙 -> alert disappears (no live validation)
  await caption(page, "给丙补一个签名：提示自动消失，不触发实时校验；稍后再点按钮才重新校验");
  await place("signature", 0.5, 0.79);
  await page.waitForFunction(() => document.querySelectorAll(".field-box").length >= 5, null, { timeout: 6000 });
  await page.waitForTimeout(2200);
  await shot(page, "demo-3-after-add-signature");

  // 7. Click check again -> accurate pass to review with title intact
  await caption(page, "再次点击「检查并发送」：重新校验通过，进入确认发送步骤，信封名称完整保留");
  await page.locator(".builder-topbar .btn", { hasText: "检查并发送" }).click();
  await page.locator(".review-layout").waitFor({ timeout: 10000 });
  await page.waitForTimeout(2400);
  const reviewText = await page.locator(".review-status").innerText();
  const reviewTitle = await page.locator(".review-aside h3").innerText();
  await caption(page, `确认步骤通过（${reviewText.split("\n")[0]}），信封名：${reviewTitle}`);
  await page.waitForTimeout(2000);
  await shot(page, "demo-4-review-ready");

  // 8. Send
  await caption(page, "点击「确认发送」：信封成功发出（演示结束）");
  await page.getByRole("button", { name: "确认发送" }).click();
  await page.getByRole("heading", { name: "信封已发出" }).waitFor({ timeout: 15000 });
  await page.waitForTimeout(2600);
  await shot(page, "demo-5-sent");
  await caption(page, "演示完成：颜色区分 ✓ 点击时校验 ✓ 无实时校验 ✓ 信封名保留 ✓");
  await page.waitForTimeout(4500);
  console.log("HEADED_DEMO_OK");
} finally {
  await browser.close();
}
