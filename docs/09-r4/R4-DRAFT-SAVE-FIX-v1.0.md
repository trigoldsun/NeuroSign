# R4 缺陷修复：空标题导致参与方未保存与字段归属 422（v1.0）

日期：2026-12-20
状态：已修复并通过 E2E 复测

## 1. 现场证据与根因

- 用户两个 Chrome 窗口（`ce180543-…`、`42f41322-…`，工作区森芯科创）页面提示：
  `操作未完成 / 字段校验未通过 / 字段必须归属于本信封的参与方（×2）/ 重试`；保存状态“保存失败，请重试”。
- 浏览器本地存在参与方（孙鑫1 审阅人、孙鑫2 审批人）与签名控件，但服务端数据库为：title 空、0 参与方、0 字段、version=2。
- 日志证据：
  - 04:35:31Z `PATCH /api/v1/envelopes/42f41322…` → 422，响应 266 字节（= 1 条 `errors[].path=fields.0.recipient_id` + requestId 的 problem+json 长度）；
  - 04:36:33Z `PATCH /api/v1/envelopes/ce180543…` → 422，响应 266 字节（1 个字段）；
  - 04:36:37Z 同一信封 → 422，响应 354 字节（2 个字段），与页面两条重复提示一一对应。
- 根因链：
  1. 前端 `updateRecipients()` 仅在 `metaValid(meta)`（要求标题非空）时 `scheduleSave({recipients})`；新建信封标题为空时添加的参与方被静默跳过保存，只留在浏览器内存。
  2. `addFieldAt()` 无条件 `scheduleSave({fields})`，PATCH 只带字段；字段 `recipient_id` 为浏览器本地 UUID，服务端 `_clean_fields()` 查不到参与方 → 422 `字段所属的参与方不存在`。
  3. `flushSave()` 捕获错误后显示保存失败横幅并保留失败 patch；每次新增/编辑字段又重发 → 用户看到“字段步骤实时校验且结果不对”，实际是草稿保存 422，不是签名门槛校验。

## 2. 修复内容

- `frontend/src/pages/BuilderPage.tsx`
  - `updateRecipients()`：只按参与方自身校验结果决定保存，不再依赖标题/元信息是否完整；空标题下添加参与方立即 `PATCH {recipients}` 成功。
  - `addFieldAt()`：放置字段前检查参与方信息完整性；保存时把当前 `recipients` 与 `fields` 放在同一 PATCH 中（后端 `recs_for_fields = new_recipients if new_recipients is not None else old_rs` 支持原子校验），即便参与方还在防抖队列中也能一起落库。
- `backend/app/routers/envelopes.py`
  - 字段归属错误文案改为更明确：`字段所属的参与方不存在，请先保存参与方后再放置字段`；PATCH 字段错误 detail 改为 `草稿字段校验未通过`，与发送前“每位签署方至少一个签名字段”门槛提示区分。
- 前端镜像重建部署：入口 `assets/index-q0fSQrcv.js`；后端镜像同批重建重启。

## 3. 验证

- 新增 `e2e/r4-draft-save-fix.mjs`：
  - Case A（现场复现路径）：新建信封不填标题 → 上传文档 → 添加审阅人甲/审批人乙 → 验证 `PATCH` 成功、API 中参与方 2 人且标题仍为空 → 字段页分别放签名字段 → API 字段 2 个、归属各自参与方、无 422、无错误横幅 → 补填标题 → 检查并发送通过 → 确认发送成功。
  - Case B（竞态）：填完参与方后不等防抖立即进字段页放签名 → 参与方与字段在同一 PATCH 落库，无 422。
  - 结果：`R4_DRAFT_SAVE_FIX_E2E_OK`。
- 回归：`r4-validation-fix`、`field-gate`、`flow`、`r4-followup` 全部通过；后端 `pytest` 通过。
- 测试期间临时关闭的 DB 真实 SMTP 已恢复 `enabled=true`。

## 4. 用户当前两个草稿窗口说明

这两个信封的参与方/字段此前从未落库，刷新到新版本后本地未保存数据会清空，需要重新添加参与方与签名字段；新版本下即使不先填标题也可正常保存与放置字段。
