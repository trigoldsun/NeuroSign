# R4 迭代一：治理与合规增强（权限矩阵 / 再认证 / 成员生命周期 / 身份核验 / 审计链 / 报表）

版本：v1.0（2026-12-20）
范围基线：`docs/09-r4/R4-SCOPE-AND-REQUIREMENTS-v1.0.md`（A1、A2、A5；D1、D2、D3、D5、D6；E1、E2、E4；F1、F3，共 15 项；其余清单条目未处理）。

## 1. 交付摘要

| 编号 | 交付内容 | 主要入口 |
| --- | --- | --- |
| A1 | 配置驱动角色权限矩阵（`permissions.admin/sender/auditor`，owner 固定全部），13 个权限点；后端 `require_permission_ctx` 守卫 + `/auth/me` 派生权限 + 配置中心「权限矩阵」页签 | `GET/PUT /api/v1/config/admin`、`/api/v1/me`、配置中心 |
| A2 | 成员停用/恢复/移除与凭据吊销（会话、可信浏览器、Step-up 令牌、API Key、Webhook 同事务失效） | `POST /api/v1/members/{id}/suspend|reactivate`、`DELETE /api/v1/members/{id}`、成员页 |
| A5 | 所有权转让、最后一位在职所有者保护、管理员不得处置所有者 | `POST /api/v1/members/{id}/transfer-owner`、成员页 |
| D1 | 敏感操作 step-up 再认证（密码换 10 分钟会话绑定令牌，SHA-256 存储，失败/成功审计、限次锁定） | `POST /api/v1/auth/step-up`、`X-Step-Up-Token`、全局再认证弹窗 |
| D2 | 收件人最低身份核验等级 `signerAuthMinLevel`（0/1/2），发送与更正双校验并定位 `recipients.N.auth_method` | 配置中心「参数 → 身份核验」 |
| D3 | 访问码/邮箱验证码失败与锁定审计（`signing.auth_failed|locked|passed`），OTP 失败跨重发累计，锁定期禁止重发 | 签署页接口与审计日志 |
| D5 | 同意强制携带并校验披露版本（缺失 422 / 不一致 409 / 未绑定 409），记录同意 IP/UA/版本哈希，披露声明只追加版本并永久保留历史 | `POST /api/v1/signing/consent`、`PUT /api/v1/workspace/disclosure`、设置页披露卡 |
| D6 | 签署意图确认：`intent_confirmed=true` 必填，确认弹窗勾选意图声明，证据事件 `recipient.intent_recorded` 先于 `recipient.completed` | `POST /api/v1/signing/complete`、签署确认弹窗 |
| E1 | 独立可验证证据包 ZIP（manifest/events/证书/合并 PDF/说明/离线脚本）+ 公开校验接口 + 仓库离线脚本 | `GET /api/v1/envelopes/{id}/evidence-package`、`POST /api/v1/verify/evidence-package`、`scripts/verify_evidence_package.py` |
| E2 | 留存预览与内容清除（标题占位、状态与时间戳保留、事件链/审计保留、法律保全排除、独占对象删除） | `GET /api/v1/retention/preview`、`POST /api/v1/retention/run`、设置页留存卡 |
| E4 | 审计日志数据库级仅追加 + 工作区哈希链（迁移回填），链校验与 CSV/JSON 导出（内容哈希、清单、导出审计） | `GET /api/v1/audit-logs/verify|export`、审计页 |
| F1 | 运营分析报表（UTC 日切口径、完成/拒绝/作废率、平均/中位完成时长、按日趋势、按发起人、可见性范围） | `GET /api/v1/reports/overview`、`/app/reports` |
| F3 | 合规明细台账 CSV/JSON（23 列、行数/内容 SHA-256 响应头、可见性范围、导出审计） | `GET /api/v1/reports/envelopes`、报表页导出按钮 |

## 2. 变更清单

### 2.1 后端新增

- `app/permissions.py`：权限目录（13 个权限点）、默认矩阵、`has_permission` / `require_permission` / `permission_flags`、`/auth/me` 旧布尔标志映射。
- `app/member_service.py`：`revoke_member_credentials`（会话/可信浏览器/API Key/Webhook/Step-up 令牌批量吊销）、`active_owner_count`。
- `app/audit_service.py`：`verify_audit_chain`（SQL 窗口函数重算 `prev_hash/meta_hash/hash`）、`summarize_chain`（纯函数）、`build_export`（CSV/JSON + 清单 + SHA-256）。
- `app/evidence_package.py`：`build_package`、`verify_package_bytes`、内嵌零依赖离线验证脚本 `VERIFY_SCRIPT`。
- `app/retention_service.py`：终态时间/应清理时间/资格判定、`purge_envelope_content`（删除文档/字段值/附件/产物/签章素材/参与方/令牌/通知/作业/独占对象；保留信封行与事件链）。
- `app/report_service.py`：`resolve_range`、`completion_seconds`、`compute_overview`、`build_ledger`。
- `routers/retention.py`：留存预览/执行（权限 `retention.manage` + step-up + confirm）。
- `routers/reports.py`：运营报表与合规台账导出（`reports.view` / `reports.export`，复用 `visibility_clause`）。
- `scripts/verify_evidence_package.py`：与包内 `VERIFY_SCRIPT` 字节一致的离线校验脚本。
- `migrations/versions/0011_r4_governance.py`：`memberships.suspended_at`、`envelopes.purged_at/purge_reason/declined_at`、`signing_sessions.consent_ip/consent_user_agent`、`step_up_tokens` 表、`audit_logs.prev_hash/hash/meta_hash` 列与历史回填、`audit_logs_chain()` 插入触发器、`audit_logs_immutable()` 更新/删除拒绝触发器（空库 42 张表，head `0011_r4_governance`）。
- `backend/tests/test_r4_governance.py`（9 项单测）、`backend/tests/r4_api_check.py`（12 组 API 集成验证，容器内运行）。

### 2.2 后端修改

- `config_service.py`：`Features` 新增 `permissionMatrix/stepUpAuth/identityPolicy/retentionPolicy/signingIntent/evidencePackage/reports`；`Params` 新增 `stepUpMinutes(1–60,默认10)/signerAuthMinLevel(0–2,默认0)/retentionDays(0–3650,默认0)`；新增 `PermissionsConfig` 校验（未知/重复权限点拒绝、不允许 owner 键）；`admin_payload.descriptors.permissions`。
- `models.py`：上述新列与 `StepUpToken` 模型。
- `security.py`：`get_current_user_optional` 拒绝已停用成员（403 `member_suspended`）、`require_permission_ctx`、`issue_step_up_token` / `has_valid_step_up` / `require_step_up`。
- `routers/auth.py`：`/auth/step-up`（失败审计、按审计记录限次锁定、令牌只存 SHA-256）；`me_payload(ctx, cfg)` 由矩阵派生权限并附 `step_up`；密码/可信浏览器/WebAuthn 登录与工作区切换拒绝停用成员；`/me/workspaces` 隐藏停用工作区；`/me` 读取当前矩阵。
- `routers/invites.py` / `routers/webauthn.py`：停用检查与 `me_payload(ctx, cfg)`。
- `routers/misc.py`：成员角色/停用/恢复/转让/移除（权限 + step-up + 吊销 + 审计）、工作区改名、IP 规则、存储查看/清理、审计列表/校验/导出、通知/演示收件箱、披露声明发布、公开证据包校验；`change_password` 追加撤销 step-up 令牌；`GET /members` 返回 `suspended/suspended_at`。
- `routers/config.py` / `routers/developer.py`：角色硬编码改为 `config.manage` / `integrations.manage` / `developer.manage` + 变更操作 step-up。
- `routers/templates.py` / `routers/envelopes.py` / `routers/comments.py`：`templates.manage` / `envelopes.send`；法律保全并入 `retention.manage` + step-up；`_identity_policy_errors` 接入发送校验与更正保存；`GET /{id}/evidence-package`。
- `routers/signing.py`：访问码/OTP 失败、锁定、通过写全局审计并附带 IP/UA；OTP 失败次数跨重发累计并锁定；锁定过期后重发重置计数；同意必须带正确版本、写入 `consent_ip/consent_user_agent` 与完整事件载荷；意图确认开关与事件（先于完成事件）；上下文返回 `intent` 文案与哈希；拒签写入 `declined_at`。
- `schemas.py`：`ConsentIn.version_id` 必填、`CompleteIn.intent_confirmed`、`StepUpIn`、`DisclosurePublishIn`、`RetentionRunIn`、`MemberSuspendIn`。
- `access_service.py`：`active_membership`；停用成员不再作为查看申请审批人（自动回退到交接受让人/不可用）。
- `main.py`：注册 retention、reports 路由。
- 配置副本：`config/default-config.json`、`frontend/default-config.json`、`frontend/public/default-config.json` 同步新增 `permissions` 段、7 个开关、3 个参数与对应文案键（`stepup.*`、`members.suspend*`、`permissions.*`、`audit.chain*`、`retention.*`、`reports.*`、`signing.intent.*`、`events.recipient.intent_recorded` 等）。

### 2.3 前端

- `components/StepUp.tsx`：全局再认证上下文/弹窗；`withStepUp(fn)` 捕获 `403 step_up_required` → 输密码 → `POST /auth/step-up` → 自动重试；`lib/api.ts` 支持 `X-Step-Up-Token`（`api`、`apiBlob`）与登出清理。
- `pages/ReportsPage.tsx` + 路由 `/app/reports` + 侧栏「报表分析」（`p.view_reports && feature("reports")`）：日期区间、5 项统计、KPI、SVG 按日趋势、按发起人表、口径说明、台账 CSV 下载、390px 响应式。
- `pages/AuditPage.tsx`：链校验按钮与结果横幅、CSV/JSON 导出（step-up）。
- `pages/MembersPage.tsx`：状态列（在职/已停用）、停用/恢复/转让所有权/移除、全部变更类操作套 `withStepUp`。
- `pages/ConfigPage.tsx`：新增「权限矩阵」页签（owner 只读勾选、三角色可勾选）；保存/恢复默认/Logo 上传套 `withStepUp`；`components/ServicesConfigPanel.tsx` 保存/测试套 `withStepUp`。
- `pages/SettingsPage.tsx`：留存与清理卡（天数/截止时间/可清理与保全数量/列表/执行清理）、披露声明版本历史与发布新版本。
- `pages/DeveloperPage.tsx` / `pages/EnvelopeDetailPage.tsx`：API Key/Webhook 操作与法律保全设置/解除套 `withStepUp`。
- `pages/SigningPage.tsx`：完成确认弹窗展示意图声明与必选复选框，未勾选禁用提交；完成请求携带 `intent_confirmed`。
- `App.tsx` 挂载 `StepUpProvider`；`index.css` 新增 R4 样式与响应式规则。

### 2.4 测试更新

- 新增 `backend/tests/test_r4_governance.py`：配置/权限矩阵校验、留存资格边界、报表区间与指标（含队列口径、时长、按日、按发起人）、台账导出哈希、审计链摘要篡改识别、证据包生成/校验/篡改/路径穿越/离线脚本。
- 新增 `backend/tests/r4_api_check.py`：容器内真实 API 集成验证（见 §4）。
- 新增 `e2e/r4-governance.mjs`：UI 级报表页与 CSV 导出、成员邀请/停用/恢复、设置页留存与披露卡、审计页链校验与导出、权限矩阵页签保存/恢复、移动端报表布局。
- 适配既有 E2E（未放宽原有业务断言，仅适配新增强制安全交互）：`flow/mobile-sign/r3/r3-iter2/access-control/reviewer-signature` 完成签署前勾选意图声明；`advanced/r3/r3-iter2/access-control/r2/account-recovery/integrations` 在需要 step-up 的保存/配置/邀请/法律保全/密钥操作处通过再认证弹窗或携带 `X-Step-Up-Token`；`advanced` 的同意接口携带 `version_id`；`integrations`/`account-recovery` 忽略预期内的 403 控制台网络日志（step-up 挑战）。

## 3. 关键实现说明

### 3.1 权限边界（A1/A2/A5 + 与 `envelopeAccessControl` 的关系）

- **两层控制**：权限矩阵决定“能否调用某类接口/看到入口”；`envelopeAccessControl` 继续决定“能看哪些信封”。二者同时生效：无 `audit.view` 即使 owner? owner 恒有；admin 被移除 `config.manage` 后配置接口 403 且 `/auth/me.permissions` 立即为 false；`reports`/`retention`/`audit export` 复用 `visibility_clause`，sender 的报表与留存操作只能覆盖自己发起/受托/获授权的信封。
- **owner 不可被矩阵削减**：`has_permission("owner", …)` 恒真；`permissions` 配置只接受 `admin/sender/auditor` 三个键，owner 键会被校验拒绝。
- **停用/移除吊销**：`revoke_member_credentials` 在成员状态变更同一事务中批量更新会话/可信浏览器/API Key/Webhook/step-up 令牌；会话立即失效（401），重新登录（密码/可信浏览器/通行密钥）返回 403 `member_suspended`；停用成员的查看申请审批人解析自动跳过（`active_membership`）。
- **所有者不变量**：停用、降级、移除所有者前检查在职所有者数量 ≥ 2；不能停用/移除/向自己转让；管理员对所有者任何处置 403；转让为原子操作（目标升 owner、操作者降 admin）并审计 `member.owner_transferred`。

### 3.2 敏感操作再认证（D1）

- 令牌 32 字节随机值仅签发一次，DB 存 `sha256(token)`，绑定 `user_id + session_id`，有效期 `params.stepUpMinutes`（默认 10 分钟），修改密码时全部撤销；跨会话使用无效。
- 强制接口：配置保存/重置/Logo 上传、消息服务保存/SMTP/短信测试、邀请创建/撤销、成员角色/停用/恢复/移除/转让、披露声明发布、法律保全设置/解除、留存执行、审计导出、API Key/Webhook 新建/撤销/测试。
- 失败计入 `auth.step_up_failed` 审计，窗口内（`authLockMinutes`）超过 `authMaxAttempts` 返回 423；成功写 `auth.step_up_succeeded`。
- 前端 `withStepUp` 仅在一次请求收到 `step_up_required` 后弹窗，成功后缓存令牌自动附带，用户取消则原样抛出错误。

### 3.3 审计日志完整性（E4）

- **仅追加**：`trg_audit_logs_immutable` 对 `UPDATE/DELETE` 抛 `42501`；应用与迁移均无法改写历史行（迁移回填在创建不可变触发器之前完成）。
- **哈希链**：`trg_audit_logs_chain` 在 `BEFORE INSERT` 以 `pg_advisory_xact_lock(hashtext(workspace_id))` 按工作区串行，取同工作区上一条 `hash` 作为 `prev_hash`（首条为 64 个 `0`）；`meta_hash = sha256(metadata::text)`；`hash = sha256(prev_hash || '\n' || id || '\n' || workspace_id || '\n' || actor_type || '\n' || actor_id || '\n' || action || '\n' || resource_type || '\n' || resource_id || '\n' || result || '\n' || ip || '\n' || user_agent || '\n' || request_id || '\n' || created_at(UTC, 微秒) || '\n' || meta_hash)`。
- **校验**：`GET /audit-logs/verify` 用单条 SQL 窗口函数重算 `meta_hash/hash` 与期望 `prev_hash`，返回 `valid/entries/head_hash/first_invalid_id/reason` 并写入 `audit.chain_verified`；模拟历史篡改（删触发器改单行）可定位到该行 `hash_mismatch`，恢复后重新有效。
- **导出**：`GET /audit-logs/export?format=csv|json` 需 `audit.export` + step-up；响应头 `X-Export-SHA256/X-Export-Count/X-Chain-Valid/X-Chain-Head`；JSON 清单含筛选条件、条数、`entries_sha256` 与导出前整条链校验结果（导出行随后追加 `audit.exported`）。

### 3.4 身份核验与签署合规（D2/D3/D5/D6）

- **D2**：`_identity_policy_errors` 作用于发送前检查与更正保存；level 1 禁止行动参与方 `none`，level 2 要求 `email_otp`；错误定位 `recipients.N.auth_method`。
- **D3**：访问码/OTP 失败写 `signing.auth_failed`（含参与方、方式、次数、剩余次数），达到上限写 `signing.auth_locked` 并设置 `auth_locked_until`；通过写 `signing.auth_passed`；OTP 失败同时累计 `otp.attempts` 与收件人 `auth_fail_count`，任一达到 `authMaxAttempts` 即锁定，锁定期间 `auth/otp/send` 直接 423；锁定期满后重发重置计数。
- **D5**：`ConsentIn.version_id` 必填且必须等于信封创建时锁定的 `disclosure_version_id`，请求体 `body_sha256` 若提供需与信封锁定哈希一致；同意事件写入 `disclosure_version_id/version/body_sha256/consented_at/ip/user_agent`；`PUT /workspace/disclosure` 只追加新版本并切换 active，历史版本永久保留并写 `disclosure.version_published`。
- **D6**：`signingIntent=true` 时 `/signing/complete` 缺 `intent_confirmed` 返回 422 `intent_required`；证据事件 `recipient.intent_recorded` 记录 `intent_version=intent-v1`、意图文案 SHA-256、确认时间、时区、IP、UA、同意版本，且写入顺序早于 `recipient.completed`。

### 3.5 证据包（E1）

- ZIP 条目：`manifest.json`（`package_format=qiyin-evidence-package-v1`、生成时间/人、信封摘要、链摘要 `valid/finalized/entries/head_hash`、`files` 逐文件 SHA-256 与大小、声明）、`events.json`（有序事件与哈希链字段）、`certificate.pdf`、`combined.pdf`（若已生成）、`VERIFY.txt`、`verify_evidence_package.py`。
- 校验：校验 ZIP 路径安全 → 逐文件 SHA-256/大小 → 重算 `sha256(prev_hash|seq|type|occurred_at|sha256(canonical_json(payload)))` → 校验序号连续、链头与 `manifest.chain.head_hash`/信封 `evidence_head_hash` 一致、已封存时末事件为 `evidence.finalized` → 条目数与 manifest 一致。API 与离线脚本逻辑一致，篡改 `events.json` 不改 manifest 会被识别。
- 权限：复用信封查看权（`_require_view`），导出写 `evidence.package_exported` 审计；声明明确不构成 CA 签名/可信时间戳/合格电子签名。

### 3.6 留存（E2）

- 资格：`retentionDays>0`、状态 ∈ `completed/declined/voided`、未删除、未清理、非法律保全、终态时间 + `retentionDays` ≤ 当前时间；终态时间 = `completed_at` / `voided_at` / `declined_at`（历史数据缺失时回退 `updated_at`）。
- 执行需 `retention.manage` + step-up + `confirm=true`；`dry_run=true` 仅返回计划。清理在同一事务内删除对象引用、OTP、签署会话/令牌、字段值、附件、产物、签章素材、字段、评论、查看申请、通知、作业、文档、参与方，并仅对无剩余引用的 Blob 删除对象存储对象；信封保留 id、原状态、关键时间戳、事件链与证据哈希，标题替换为占位、正文/原因清空，写 `retention.purged` 审计（条数、ID、汇总）。
- 报表/台账以 `purged` 标记已清理，但 `status` 与时间口径不变，历史统计不会漂移。

### 3.7 报表（F1/F3）

- 口径写在接口响应 `definitions` 与页面「口径说明」：期内创建队列、完成/拒绝/作废率分母为期内创建数；平均/中位完成时长取完成时间落在区间且 `sent_at` 非空且 `completed_at > sent_at` 的信封；按日趋势分别按各自时间戳 UTC 日切；按发起人基于创建队列。
- 台账 23 列包含状态、`purged`、各节点时间、发起人、行动/完成参与方数、验证方式集合、法律保全、证据链头/封存时间、应清理时间、合并 PDF/证书 SHA-256、披露声明哈希；UTF-8 BOM CSV 或 JSON（附清单与哈希）；`X-Report-Count`/`X-Report-Sha256`；导出写 `report.exported`。

## 4. 验证结果（2026-12-20）

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| 后端单测 | `docker exec wkbd10-esign-api sh -lc "cd /app && python -m pytest -q"` | **69 passed**（原 60 + 新增 9：`test_r4_governance.py`） |
| 空库迁移 | 新建 `qiyin_r4_fresh` 后 `alembic upgrade head` | 升级到 `0011_r4_governance`，**42 张表**，随后删库 |
| API 集成验证 | `docker exec wkbd10-esign-api sh -lc "cd /app && python tests/r4_api_check.py"` | **`R4_API_OK`（12 组）**：见下表 |
| 证据包离线验证 | `python3 scripts/verify_evidence_package.py /tmp/r4_evidence_sample.zip` | `valid=true, chain_valid=true, files_verified=3, event_count=9`；与包内 `VERIFY_SCRIPT` 字节一致 |
| 新增 R4 UI E2E | `node e2e/r4-governance.mjs` | `R4_GOVERNANCE_E2E_OK`（截图 120–127；含 390px 报表页无横向溢出） |
| 既有 E2E 回归（13 个） | flow / advanced / mobile-sign / pages / r2 / r2-iter2 / r3 / r3-iter2 / reviewer-signature / field-gate / account-recovery / integrations / access-control | 全部通过（`FLOW_OK`、`ADVANCED_OK`、`MOBILE_SIGN_OK`、`PAGES_OK`、`R2_E2E_OK`、`R2_ITER2_E2E_OK`、`R3_E2E_OK`、`R3_ITER2_E2E_OK`、`REVIEWER_SIGNATURE_E2E_OK`、`FIELD_GATE_E2E_OK`、`ACCOUNT_RECOVERY_E2E_OK`、`INTEGRATIONS_E2E_OK`、`ACCESS_CONTROL_E2E_OK`）；回归期间临时关闭 DB SMTP 回退 Mailpit（integrations 用真实配置且无邮件产生），结束后已恢复启用 |

API 集成 12 组断言摘要：

1. setup：注册工作区所有者，`/me` 权限由矩阵派生并含 `step_up`。
2. D1：无令牌保存/重置配置 403 `step_up_required`；错误密码 400 且写 `auth.step_up_failed`；令牌仅存哈希；跨会话/跨用户使用失败。
3. A2 setup：4 个成员通过邀请直加入（admin/sender/auditor/manager）。
4. A1：移除 admin `config.manage` 后配置接口 403 `permission_denied`、`/me` 立即 false、审计仍可用；owner 恒可；auditor 发送 403 但报表 200；sender 配置 403；恢复矩阵即时生效。
5. A2/A5：管理员停用所有者 403；停用 admin 后其会话 401、登录 403 `member_suspended`、API Key 已撤销；恢复后可登录；不能停用/移除自己；所有者转让往返成功；移除成员会话失效。
6. D2：level 1 拦截 `none`、放行 `access_code`；level 2 拦截 `access_code`、放行 `email_otp`；均有 `recipients.0.auth_method` 错误路径。
7. D3：访问码 5 次错误后 423 且正确码亦被拒，审计 `signing.auth_failed=5`、`signing.auth_locked=1`；邮箱 OTP 5 次错误锁定，锁定后重发 423，`signing.auth_locked` 已记录。
8. D5/D6：发布两版披露声明后历史版本保留且旧信封版本不变；同意缺版本 422、错版本 409、正确版本 200 且证据事件含版本/哈希/IP；缺意图 422 `intent_required`，带意图完成成功，`recipient.intent_recorded` 位于 `recipient.completed` 之前；产物与证据链封存生成。
9. E4：链校验 valid；直接 SQL UPDATE/DELETE 均被触发器拒绝；模拟改单行后校验定位 `first_invalid_id=该行, hash_mismatch`，还原后恢复 valid；导出无 step-up 403，CSV/JSON 文件哈希与响应头/清单一致且写 `audit.exported`。
10. E1：证据包 ZIP 86KB 级，API 校验 valid（files_verified=3）、篡改 `events.json` 后 invalid、离线脚本退出码 0 校验通过；导出写 `evidence.package_exported`。
11. F1/F3：报表 created/completed/完成率与数据库逐项一致；sender 视角 `scope=restricted` 且仅统计本人 1 封；非法日期 422；台账行数=数据库当日创建数、头部哈希一致、JSON 状态筛选与产物/证据哈希列正确；`report.exported` 已记录。
12. E2：预览只纳入超期完成/拒绝信封，法律保全信封进入 `held` 且不纳入；执行无 step-up 403、无 confirm 422、dry-run 不删除；执行后清除信封的文档/参与方/字段为 0、事件数不变、原状态与完成时间不变、标题占位、保全信封文档保留；`retention.purged` 已记录；清理后审计链仍 valid、报表与数据库一致。

## 5. 已知限制与待确认事项

1. **step-up 因子**：当前仅校验账号密码（换 10 分钟令牌）；是否要求高危操作（如所有权转让、留存清理）升级为通行密钥/短信二次因子，待确认。
2. **留存自动清理**：当前仅提供预览 + 手动执行（需 confirm + step-up），未在 Worker 中启用定时自动清理；默认 `retentionDays=0`（不清理）。是否开启默认可清理天数与定时任务需业务确认（涉及不可逆数据删除）。
3. **审计链外部锚定**：链由本系统数据库触发器维护；拥有数据库超级权限者可先删除触发器再篡改（测试即以此模拟并验证检测能力）。如需抗内部管理员篡改，建议将链头定期写入外部不可变存储/对象存储 Object Lock 或第三方时间戳，待确认。
4. **证据包效力**：仅证明包内文件完整性与事件链一致，不含 CA 数字签名、可信时间戳或合格电子签名资质；如客户要求 QES/eIDAS/ESIGN 审计级证明，需接入持牌 CA/TSA。
5. **角色与权限范围**：权限矩阵只覆盖内置角色 `admin/sender/auditor` 的 13 个权限点，不支持自定义角色；模板修改/删除仍保留“创建者或 owner/admin”的资源归属判断；查看类接口（如成员列表）仍对登录成员开放。
6. **`signerAuthMinLevel` 语义**：等级 2 仅认 `email_otp`；若关闭 `emailOtp` 功能或需要将通行密钥/短信纳入核验等级，需下一轮定义等级映射。
7. **合规台账 step-up**：F3 台账导出当前只要求 `reports.export` 并写审计，未强制 step-up（D1 清单只列了审计导出）；如认为台账同样敏感可加入。
8. **历史数据**：`0011` 迁移不回填历史 `declined_at`（拒绝报表回退 `updated_at`，若该信封在迁移前被修改/清理过，拒绝日期可能偏移到最近更新时间）；R4 之前创建且未绑定披露版本的信封在同意时会返回 409 `disclosure_unavailable`。
9. **真实外部通道**：真实 SMTP/短信/通行密钥的真实终端验证沿用上一轮遗留项（本次仅在关闭 DB SMTP 回退 Mailpit 下验证 OTP 锁定与流程，不产生真实外发；短信真实验证码登录待本人手机号实测）。
10. **审计日志体量**：每次校验/导出/敏感状态变更均追加审计行，长期需结合归档/外部汇聚（不在本轮范围）；审计日志本轮回填后不可删除，留存清理不裁剪审计。
11. **依赖与部署**：无新增 Python/Node 依赖（离线校验脚本仅用标准库，`rfc8785` 可选）；重新构建 `api/worker/web` 镜像并执行迁移 `0011_r4_governance` 后生效。

## 6. 文档更新

- 新增：`docs/09-r4/R4-SCOPE-AND-REQUIREMENTS-v1.0.md`、`docs/09-r4/R4-ITERATION1-v1.0.md`、`scripts/verify_evidence_package.py`。
- 更新：`README.md`、`docs/README.md`、`docs/05-config/CONFIG-DESIGN-v1.0.md`（§14）、`docs/06-implementation/IMPL-NOTES-v1.0.md`（v1.6）、`.workbuddy/memory/2026-12-19.md`。
