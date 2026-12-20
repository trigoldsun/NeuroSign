# R4 代码审查修复：高/中优先级缺陷逐项闭环（v1.0）

日期：2026-12-20
状态：已修复并完成回归

## 1. 修复清单（按优先级）

### 高优先级
1. **修改参与方丢失字段元数据/重建字段 ID**（`envelopes.py`）：`preserved_fields` 补齐 `id`、`date_format`、`signature_style`，重建时沿用原字段 ID；前端已用字段 ID 继续有效，签名样式与日期格式不再回退。
2. **完成签署并发重复**（`signing.py`）：`complete_signing` 先对信封与参与方行 `SELECT ... FOR UPDATE` 锁并刷新状态；参与方已 `completed` 时幂等返回成功，不再重复写 `recipient.completed` / 通知 / 产物任务。E2E 并发双击两次 `/signing/complete` 均 200 且仅 1 条完成事件。
3. **留存清理后重建产物**（`worker.py`、`envelopes.py`）：`generate_artifacts` 遇到 `purged_at` 直接跳过；`POST /artifacts/retry` 对已清理信封返回 409 `envelope_purged`，并补强再认证（`require_step_up`，前端 `withStepUp` 包装）与审计 `artifact.regenerate_requested`。
4. **无效元信息残留旧保存队列**（`BuilderPage.tsx`）：`updateMeta` 进入无效态（空标题、非法有效期/提醒）时移除 `pendingRef` 中的元信息键并清理无其他待保存项的定时器，保留参与方/字段队列；不再把旧标题/旧配置滞后落库。
5. **PDF 数字签名真实验签与占位符防碰撞**（`pdf_signing.py`）：
   - 每次签名使用 `os.urandom(8192)` 随机占位符，按唯一 hex 定位，源 PDF 内容含旧固定标记也不会写错位置；
   - `verify_pdf_signature` 用 OpenSSL `cms -verify -noverify` 真实校验 detached CMS 签名（失效返回 `valid=false` 与原因），不再恒为真；产物审计 `pdf_signature.valid` 真实可信。

### 中优先级
6. **抄送人查看恒 409**（`signing.py`）：`post /signing/viewed` 新增普通 `cc` 分支，`cc_current` 下标记 `viewed`、写 `recipient.viewed` 事件与 `envelope.viewed` 审计；`certified_delivery` 原逻辑保留。
7. **更正身份策略路径错位**（`envelopes.py`）：更正调用 `_identity_policy_errors(cfg, cleaned)` 使用完整参与方列表，错误路径 `recipients.N.auth_method` 索引与提交一致。
8. **所有者/披露版本并发**（`member_service.py`、`misc.py`）：新增 `lock_workspace` 对工作区行加 `FOR UPDATE`，成员改角色/停用/恢复/转让/移除及披露版本发布均在事务内串行化，避免 0 位在职所有者与版本唯一键 500。
9. **自动电子签名失败静默跳过**（`signing.py`）：生成/存储失败记录错误日志并返回 500 `signature_generation_failed`，不再生成缺失签章的“完成”记录。
10. **自动签名/完成签署审计补齐**（`signing.py`）：新增 `signing.signature_generated` 与 `signing.completed` 审计行（含参与方、角色、自动签名类型、审批决定、IP）。
11. **锁定态下发**（`signing.py`）：签名上下文 `recipient.auth_locked_until` 下发，刷新后 GateScreen 可显示锁定提示。
12. **自动刷新保护未保存状态**（`main.tsx`）：版本探测仅在标签页可见、焦点不在输入控件、构建器已保存且无错误横幅、且不在签署/披露/同意流程或弹窗中时自动 reload；否则跳过等待下次安全时机。

### 低优先级 / 健壮性
13. `envelopes.py`：字段越界错误路径区分 `.width` / `.height`，不再写死 `width`。
14. `misc.py`：新增 IP 规则先 `flush()` 再写审计，`resource_id` 不再为空；删除重复注册的 `GET /verify/ca/root.pem`（保留首个可达实现）。
15. `envelopes.py`：详情 `GET /envelopes/{id}` 的 `envelope.viewed` 审计按同操作者/同信封 60 秒节流，避免产物轮询刷审计。
16. `access.py`：交接备选受让人不能是已停用成员（`member_suspended`）。
17. `pdf_service.py`：清理 `render_typed_signature` 中未使用的 ReportLab 死代码，PIL 按宽度/高度自适应字号，长姓名不再被固定 150px 裁切。
18. 新增 `test_config.py::test_three_config_copies_stay_in_sync`：仓库环境中校验三份 `default-config.json` 内容一致（运行时镜像无 frontend 目录则 skip）。

## 2. 验证

- 后端 `pytest`：72 passed, 1 skipped（config 同步测试在无 frontend 的运行时镜像自动跳过；仓库内三份 md5 一致）。
- `r4_api_check.py`：`R4_API_OK 16 groups verified`（权限/step-up/成员生命周期/披露/留存/证据包/锚定/报表全链路）。
- 新增 `e2e/r4-review-fixes.mjs`：
  - 抄送人打开信封 → `recipient.status=viewed`、`viewed_at` 落库（`CC_VIEWED_OK`）；
  - 签署人并发两次 `POST /signing/complete` → 均 200，数据库仅 1 条 `recipient.completed`、1 条 `signing.completed` 审计、1 条自动签名生成审计。
- `e2e/r4-draft-save-fix.mjs`：新增字段样式 detailed 保存 → 仅 PATCH 参与方改名 → 字段 ID/类型/归属/`signature_style` 完全保留；空标题保存、竞态合并保存继续通过。
- 回归 E2E：`r4-validation-fix`、`field-gate`、`flow`、`r4-followup`、`reviewer-signature`、`r4-governance`、`access-control` 全部通过。
- Worker 产物审计抽查：`pdf_signature {present:true, valid:true, subfilter:/adbe.pkcs7.detached}`。
- 部署：前后端镜像重建并重启（前端入口 `assets/index-B9GfZoza.js`），8 容器健康；测试期间临时关闭的 DB SMTP 已恢复 `enabled=true`。

## 3. 仍保留的非阻断项

- `idempotency_key` 字段仍保留在 `CompleteIn` 中但未做跨会话持久去重；重复完成已由行锁 + `completed` 状态幂等返回覆盖。
- 角色标签在 `routing.py`、`BuilderPage.tsx` 与配置 `dataMappings.roles` 各有维护（判断项）；三份 JSON 副本已加同步测试。
- 部分 E2E 仍过滤预期的 400/401/409/422 控制台网络错误，并含固定坐标/等待时间，属于测试卫生改进项，不影响产品行为。
