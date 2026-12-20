# R4 缺陷修复：DOCX/图片后台转换导致草稿保存 409「信封已在其他页面更新」（v1.0）

日期：2026-12-20
状态：已修复并验证

## 1. 现场与证据

- 当前 Chrome 窗口：`127.0.0.1:38080/app/envelopes/a0a6e327-…/build`，步骤「02 收件人」，标题为空，保存状态「保存失败，请重试」，提示：
  `操作未完成 / 信封已在其他页面更新，请刷新后再试 / 重试`。
- API 日志：
  - 07:30:30Z `POST /api/v1/envelopes` 200；
  - 07:30:36Z `POST /envelopes/a0a6e327…/documents` 200（上传 `Resume XinSun.docx`，返回 converting 状态 version=2）；
  - 07:30:37.532Z 系统审计 `document.converted`（Gotenberg 转换完成，写回 PDF 元数据）；
  - 07:30:38Z `GET /envelopes/a0a6e327…` 200；
  - 07:30:50Z 及之后用户编辑触发 `PATCH /envelopes/a0a6e327…` 持续 **409 Conflict**。
- 数据库：信封 version=3、title 空、0 参与方、文档 `conversion_status=ready`。
- 同样现象在 envelope `83b62cc2-…`：07:27:49 上传 DOCX → 07:27:50 触发 `document.converted` → 07:28:09 起 PATCH 连续 409。

## 2. 根因

- `worker.py` 的 `_convert_document_job`（以及失败回写 `_finalize_failed_job`）在后台转换完成时执行 `env.version += 1`。
- 上传接口返回时 version=2，前端 `versionRef=2`；约 1 秒后 Worker 转换完成把数据库 version 递增为 3。前端只在特定接口响应时更新版本，后台转换不会通知前端。
- 用户随后输入标题/参与方触发 PATCH 仍携带 version=2 → 409 `version_conflict`；`flushSave` 将失败 patch 重新入队，每次重试仍带旧版本 → 错误横幅持续出现，保存永远失败。
- 此前 E2E 上传 PDF（同步 ready，无后台转换任务）所以未暴露；本次用户上传 `.docx` 命中该路径。

## 3. 修复

1. `backend/app/worker.py`
   - `_convert_document_job` 成功后不再 `env.version += 1`（仅更新文档行并写 `document.converted` 审计）；
   - 转换失败分支同样不再递增 `env.version`。
   - 后台转换不属于用户编辑，不应使草稿乐观锁版本失效。
2. `frontend/src/pages/BuilderPage.tsx`
   - 转换中轮询刷新详情时，在无在途保存/待保存 patch 的情况下同步 `versionRef = max(versionRef, fresh.version)`；
   - 真正发生版本冲突时不再展示可无限重试的通用错误，改为明确提示「草稿已在其他页面更新」并提供「刷新最新草稿」按钮。
3. 已重新构建部署（前端入口 `assets/index-AeUofpir.js`）并刷新当前 Chrome 标签页确认恢复：`savePill=已自动保存`、无错误横幅。

## 4. 验证

- `e2e/r4-draft-save-fix.mjs` 新增 Case C：UI 新建信封 → 上传 `contract.docx` → 转换进行中立即输入标题并添加签署人 → 等待转换完成；断言无 409/422、标题/参与方均落库、保存状态「已自动保存」；结果 `CASE_C_OK` 且 A/B/C 全部通过（`R4_DRAFT_SAVE_FIX_E2E_OK`）。
- 回归：`e2e/r3-iter2.mjs`（DOCX 转换 UI 等）`R3_ITER2_E2E_OK`。
- 测试期间临时关闭的 DB 真实 SMTP 已恢复 `enabled=true`。
