import { chromium } from "playwright";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = "http://localhost:38080";
const MAILPIT = "http://127.0.0.1:38025";
const SHOTS = "/tmp/qiyin_shots";
fs.mkdirSync(SHOTS, { recursive: true });
const ts = Date.now().toString().slice(-7);
const ownerEmail = `acowner${ts}@example.com`;
const signerEmail = `acsigner${ts}@example.com`;
const signerName = "受邀签署人";
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const pdfBase64 = fs.readFileSync(fixture("contract.pdf")).toString("base64");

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
  await box.locator("input").fill(solveHuman(await page.locator(".human-question").innerText()));
  await box.getByRole("button", { name: "验证", exact: true }).click();
  await page.locator(".human-box.is-verified").waitFor({ timeout: 8000 });
}
async function shot(page, name) {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  console.log("shot:", name);
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ownerApi(page, path, method = "GET", body) {
  return await page.evaluate(async ({ path, method, body }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const headers = { "X-CSRF-Token": me.csrfToken || "" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET") {
      const su = await fetch("/api/v1/auth/step-up", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "X-CSRF-Token": me.csrfToken || "" }, body: JSON.stringify({ password: "QiyinDemo2026" }) }).then((r) => r.json());
      headers["X-Step-Up-Token"] = su.token || "";
    }
    const res = await fetch("/api/v1" + path, { method, credentials: "include", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, data };
  }, { path, method, body });
}

async function createAndSend(owner, title, recipientId_out) {
  const eid = await owner.evaluate(async ({ pdfBase64, title, email, name }) => {
    const me = await fetch("/api/v1/me", { credentials: "include" }).then((r) => r.json());
    const csrf = me.csrfToken;
    const headers = { "X-CSRF-Token": csrf, "Content-Type": "application/json" };
    const env = await fetch("/api/v1/envelopes", { method: "POST", credentials: "include", headers, body: JSON.stringify({ title }) }).then((r) => r.json());
    const bytes = Uint8Array.from(atob(pdfBase64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append("file", new File([bytes], "contract.pdf", { type: "application/pdf" }));
    const up = await fetch(`/api/v1/envelopes/${env.id}/documents`, { method: "POST", credentials: "include", headers: { "X-CSRF-Token": csrf }, body: fd }).then((r) => r.json());
    if (!up.document) throw new Error("upload failed: " + JSON.stringify(up));
    const p1 = await fetch(`/api/v1/envelopes/${env.id}`, { method: "PATCH", credentials: "include", headers, body: JSON.stringify({
      email_subject: `请签署-${title}`,
      recipients: [{ name, email, role: "signer", routing_order: 1, auth_method: "none" }],
    }) }).then((r) => r.json());
    if (!p1.recipients) throw new Error("patch recipients failed: " + JSON.stringify(p1));
    const recId = p1.recipients[0].id;
    const p2 = await fetch(`/api/v1/envelopes/${env.id}`, { method: "PATCH", credentials: "include", headers, body: JSON.stringify({
      version: p1.version,
      fields: [{ document_id: up.document.id, recipient_id: recId, type: "signature", page_number: 1, x: 0.1, y: 0.6, width: 0.3, height: 0.13, label: "签名" }],
    }) }).then((r) => r.json());
    if (!p2.version) throw new Error("patch fields failed: " + JSON.stringify(p2));
    const sent = await fetch(`/api/v1/envelopes/${env.id}/send`, { method: "POST", credentials: "include", headers, body: JSON.stringify({ version: p2.version, acknowledge_warnings: true }) }).then((r) => r.json());
    if (!sent.id) throw new Error("send failed: " + JSON.stringify(sent));
    return env.id;
  }, { pdfBase64, title, email: signerEmail, name: signerName });
  return eid;
}

async function getInviteLink(owner, eid) {
  for (let i = 0; i < 30; i++) {
    const res = await ownerApi(owner, "/notifications?page_size=100");
    const item = (res.data.items || []).find((n) => n.envelope_id === eid && n.template === "invitation" && n.to_email === signerEmail);
    if (item?.link) return item.link;
    await sleep(400);
  }
  throw new Error("invitation link not found for " + eid);
}

async function signViaLink(page, link) {
  await page.goto(link, { waitUntil: "networkidle" });
  await page.waitForURL("**/sign", { timeout: 15000 });
  await page.locator(".consent-card").waitFor({ timeout: 12000 });
  await page.locator(".consent-check input").check();
  await page.getByRole("button", { name: "同意并继续" }).click();
  await page.locator(".signing-shell .sign-rail").waitFor({ timeout: 15000 });
  await page.locator(".pdf-paper canvas").first().waitFor({ timeout: 20000 });
  await page.waitForTimeout(1000);
  await page.locator(".sign-field-card .sig-actions .link-btn").first().click();
  await page.locator(".modal-body").waitFor({ timeout: 8000 });
  await page.getByRole("button", { name: "采用并应用" }).click();
  await page.locator(".modal-body").waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(800);
  await page.locator(".sign-rail-foot .btn-primary").click();
  await page.locator(".modal").waitFor({ timeout: 8000 });
  await page.locator(".intent-check input").check();
  await page.getByRole("button", { name: "确认并完成" }).click();
  await page.locator(".sign-state-card").waitFor({ timeout: 20000 });
  await page.getByRole("link", { name: "前往控制台" }).waitFor({ timeout: 15000 });
  const text = await page.locator(".sign-state-card").innerText();
  assert(text.includes("查看申请"), "completed signing page should redirect to access request: " + text.slice(0, 200));
  const downloadLinks = await page.locator(".sign-state-card a[download], .done-actions a[download]").count();
  assert(downloadLinks === 0, "completed signing page must not expose direct downloads");
}

async function findMail(toEmail, titlePart, kind) {
  for (let i = 0; i < 40; i++) {
    const list = await (await fetch(`${MAILPIT}/api/v1/messages?limit=200`)).json();
    const msg = (list.messages || []).find(
      (m) => (m.To || []).some((t) => t.Address === toEmail) && String(m.Subject || "").includes(titlePart) && String(m.Subject || "").includes(kind)
    );
    if (msg) {
      const detail = await (await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`)).json();
      const text = `${detail.Text || ""}\n${detail.HTML || ""}`;
      return text;
    }
    await sleep(500);
  }
  throw new Error(`Mailpit email not found: ${toEmail} / ${titlePart} / ${kind}`);
}

function extractReviewLink(text, action) {
  const m = text.match(new RegExp(`https?://[^\\s"'<>]+/access-review\\?token=[A-Za-z0-9_-]+&action=${action}`));
  if (!m) throw new Error(`review link (${action}) not found in email`);
  return m[0];
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
const watch = (page, tag) => {
  page.on("console", (m) => { if (m.type() === "error") errors.push(`${tag} CONSOLE: ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message}`));
};
const nc = (e) => !/status of (400|401|403|409|422)/.test(e);

const ownerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const owner = await ownerCtx.newPage();
watch(owner, "OWNER");
const signerCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: "zh-CN" });
const signer = await signerCtx.newPage();
watch(signer, "SIGNER");

try {
  // 1. Owner registers; invites signer as sender (direct join)
  await owner.goto(`${BASE}/register`, { waitUntil: "networkidle" });
  await owner.locator('input[autocomplete="name"]').fill("权限所有者");
  await owner.locator('input[autocomplete="organization"]').fill(`权限验收空间${ts}`);
  await owner.locator('input[type="email"]').fill(ownerEmail);
  await owner.locator('input[autocomplete="new-password"]').fill("QiyinDemo2026");
  await humanVerify(owner);
  await owner.getByRole("button", { name: "创建并进入" }).click();
  await owner.waitForURL("**/app", { timeout: 15000 });
  await owner.waitForLoadState("networkidle");

  const inv = await ownerApi(owner, "/invites", "POST", { email: signerEmail, role: "sender" });
  assert(inv.status === 200 && inv.data.invite_url, "create invite failed: " + JSON.stringify(inv.data));
  await signer.goto(inv.data.invite_url, { waitUntil: "networkidle" });
  await signer.locator(".invite-mode-tabs").waitFor({ timeout: 10000 });
  await signer.locator('input[autocomplete="name"]').fill(signerName);
  const pwInputs = signer.locator('.invite-form input[type="password"]');
  await pwInputs.nth(0).fill("QiyinDemo2026");
  await pwInputs.nth(1).fill("QiyinDemo2026");
  await signer.getByRole("button", { name: "设置密码并加入" }).click();
  await signer.waitForURL("**/app", { timeout: 15000 });
  await signer.waitForLoadState("networkidle");
  console.log("owner + invited signer ready");

  // 2. Envelope 1: signer signs; completed page hides downloads; workspace list hides other's envelope
  const title1 = `权限验收-同意${ts}`;
  const eid1 = await createAndSend(owner, title1);
  const link1 = await getInviteLink(owner, eid1);
  await signViaLink(signer, link1);
  console.log("signer signed env1; completed page requires access request");
  await shot(signer, "111-completed-request-access");

  await signer.goto(`${BASE}/app/envelopes`, { waitUntil: "networkidle" });
  await signer.locator(".table-panel").waitFor({ timeout: 10000 });
  await signer.waitForTimeout(600);
  const mainText = await signer.locator(".table-panel").innerText();
  assert(!mainText.includes(title1), "restricted signer must not see other's envelope in main list");
  const partPanel = signer.locator(".participating-panel");
  await partPanel.waitFor({ timeout: 8000 });
  assert((await partPanel.innerText()).includes(title1), "participating panel should list signed envelope");
  await shot(signer, "112-participating-list");
  await partPanel.locator(".participating-row", { hasText: title1 }).getByRole("button", { name: "申请查看" }).click();
  await signer.locator(".modal textarea").fill("本人签署，需要下载归档版本");
  await shot(signer, "113-access-request-modal");
  await signer.locator(".modal-foot button", { hasText: "提交查看申请" }).click();
  await signer.locator(".participating-row", { hasText: title1 }).locator(".access-status", { hasText: "待审批" }).waitFor({ timeout: 10000 });
  console.log("access request submitted from participating list");

  // 3. Owner opens email approve link, approves; signer gains view + download
  const mail1 = await findMail(ownerEmail, title1, "待你审批");
  assert(mail1.includes("同意查看") && mail1.includes("拒绝申请"), "approval email should contain approve and reject links");
  const approveLink = extractReviewLink(mail1, "approve");
  const rejectLink1 = extractReviewLink(mail1, "reject");
  assert(approveLink !== rejectLink1, "approve/reject links should differ by action");
  await owner.goto(approveLink, { waitUntil: "networkidle" });
  await owner.locator("[data-review-card]").waitFor({ timeout: 10000 });
  const reviewText = await owner.locator("[data-review-card]").innerText();
  assert(reviewText.includes(signerName) && reviewText.includes("本人签署，需要下载归档版本"), "review page missing request info: " + reviewText.slice(0, 200));
  await shot(owner, "114-access-review-email");
  await owner.locator('button[data-action="approve"]').click();
  await owner.locator("[data-review-done]").waitFor({ timeout: 10000 });
  assert((await owner.locator("[data-review-done]").innerText()).includes("已同意"), "approve confirmation missing");
  console.log("owner approved via email link");

  await signer.goto(`${BASE}/app/envelopes`, { waitUntil: "networkidle" });
  await signer.locator(".table-panel").waitFor({ timeout: 10000 });
  await signer.waitForTimeout(700);
  assert((await signer.locator(".table-panel").innerText()).includes(title1), "granted envelope should appear in main list");
  await signer.locator(".env-table tbody tr", { hasText: title1 }).click();
  await signer.waitForURL(`**/app/envelopes/${eid1}`, { timeout: 10000 });
  await signer.locator(".detail-head-actions").waitFor({ timeout: 10000 });
  assert((await signer.locator(".detail-title").innerText()).includes(title1), "granted signer can open envelope detail");
  await shot(signer, "115-granted-envelope-detail");
  let pdfHead = "", pdfStatus = 0;
  for (let i = 0; i < 50; i++) {
    const res = await signer.evaluate(async ({ eid }) => {
      const r = await fetch(`/api/v1/envelopes/${eid}/artifacts/combined_pdf`, { credentials: "include" });
      const buf = await r.arrayBuffer();
      return { status: r.status, head: new TextDecoder().decode(buf.slice(0, 5)) };
    }, { eid: eid1 });
    pdfStatus = res.status;
    if (res.status === 200) { pdfHead = res.head; break; }
    await sleep(500);
  }
  assert(pdfStatus === 200 && pdfHead === "%PDF-", `granted signer download failed: ${pdfStatus}/${pdfHead}`);
  console.log("granted signer downloaded combined PDF");

  // 4. Envelope 2: direct URL shows access gate; submit; owner rejects via email link
  const title2 = `权限验收-拒绝${ts}`;
  const eid2 = await createAndSend(owner, title2);
  const link2 = await getInviteLink(owner, eid2);
  await signViaLink(signer, link2);
  await signer.goto(`${BASE}/app/envelopes/${eid2}`, { waitUntil: "networkidle" });
  await signer.locator("[data-access-gate]").waitFor({ timeout: 10000 });
  await signer.locator("[data-access-gate] textarea").fill("需要核对第二封签署页");
  await shot(signer, "116-access-gate-request");
  await signer.locator("[data-access-gate] button[type=submit]").click();
  await signer.locator('[data-access-state="pending"]').waitFor({ timeout: 10000 });
  console.log("access gate request pending shown");

  const mail2 = await findMail(ownerEmail, title2, "待你审批");
  const rejectLink2 = extractReviewLink(mail2, "reject");
  await owner.goto(rejectLink2, { waitUntil: "networkidle" });
  await owner.locator("[data-review-card]").waitFor({ timeout: 10000 });
  await owner.locator('button[data-action="reject"]').click();
  await owner.locator("[data-review-done]").waitFor({ timeout: 10000 });
  assert((await owner.locator("[data-review-done]").innerText()).includes("已拒绝"), "reject confirmation missing");
  console.log("owner rejected via email link");

  await signer.goto(`${BASE}/app/envelopes/${eid2}`, { waitUntil: "networkidle" });
  await signer.locator("[data-access-gate]").waitFor({ timeout: 10000 });
  const rejectedText = await signer.locator("[data-access-gate]").innerText();
  assert(rejectedText.includes("上次申请未通过") && rejectedText.includes("重新提交申请"), "rejected gate should show reapply form: " + rejectedText.slice(0, 240));
  await shot(signer, "117-access-gate-rejected");

  // 5. Access requests page history
  await signer.goto(`${BASE}/app/access-requests`, { waitUntil: "networkidle" });
  await signer.locator(".access-requests-page").waitFor({ timeout: 10000 });
  await signer.getByRole("tab", { name: "我发起的" }).click();
  await signer.locator(".access-card").first().waitFor({ timeout: 8000 });
  const mineText = await signer.locator(".access-list").innerText();
  assert(mineText.includes(title1) && mineText.includes(title2), "my requests page should show both requests");
  await shot(signer, "118-access-requests-mine");
  await signer.setViewportSize({ width: 390, height: 844 });
  await signer.waitForTimeout(300);
  const ov = await signer.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert(ov.sw <= ov.cw + 1, `access requests mobile overflow: ${ov.sw}/${ov.cw}`);
  await shot(signer, "118b-access-requests-mobile");
  await signer.setViewportSize({ width: 1440, height: 1000 });

  // 6. Handover panel on envelope detail (owner can set successor)
  await owner.goto(`${BASE}/app/envelopes/${eid2}`, { waitUntil: "networkidle" });
  await owner.locator(".handover-card").waitFor({ timeout: 10000 });
  const handoverSelect = owner.locator(".handover-card select");
  const succVal = await handoverSelect.locator("option", { hasText: signerEmail }).getAttribute("value");
  assert(succVal, "signer should be selectable as handover successor");
  await handoverSelect.selectOption(succVal);
  await owner.locator(".handover-card button", { hasText: "保存交接人" }).click();
  await owner.waitForTimeout(900);
  const detailResp = await ownerApi(owner, `/envelopes/${eid2}`);
  assert(detailResp.data.handover?.user_id === succVal, "handover successor not saved: " + JSON.stringify(detailResp.data.handover));
  await owner.reload({ waitUntil: "networkidle" });
  await owner.locator(".handover-card select").waitFor({ timeout: 10000 });
  assert((await owner.locator(".handover-card select").inputValue()) === succVal, "handover select not persisted");
  await shot(owner, "119-envelope-handover");
  console.log("handover successor saved from detail page");

  const meaningful = errors.filter(nc);
  if (meaningful.length) throw new Error("browser errors: " + meaningful.slice(0, 5).join(" | "));
  console.log("ACCESS_CONTROL_E2E_OK");
} finally {
  await browser.close();
}
