# R4 范围确认与需求澄清（治理与合规增强）

版本：v1.0（2026-12-20）
定位：在 R3 迭代七（信封查看权限控制）之后，按上一轮「DocuSign 企业级能力 vs 基础电子签署」清单中**用户点名的 15 个条目**立项。未列明条目本轮不处理。

## 1. 本轮条目口径（唯一范围基线）

> 编号沿用上一轮清单的分组（A 组织与权限管理 / D 身份核验与合规 / E 审计追踪与留存 / F 报表分析）。

| 编号 | 条目 | 本轮实现口径（需求优化后） | 优先级 |
| --- | --- | --- | --- |
| A1 | 角色权限矩阵 | 新增配置段 `permissions`：`admin` / `sender` / `auditor` 三个角色到权限点集合的映射，`owner` 固定拥有全部权限且不可在界面增删。权限点：`envelopes.send`、`members.manage`、`config.manage`、`integrations.manage`、`developer.manage`、`templates.manage`、`audit.view`、`audit.export`、`reports.view`、`reports.export`、`storage.view`、`storage.cleanup`、`retention.manage`。后端全部相关路由改用 `require_permission`；`/auth/me` 返回的 `permissions` 由矩阵派生；配置中心新增「权限矩阵」页签可视化勾选。 | P0 |
| A2 | 成员停用/移除与访问吊销 | `memberships.suspended_at`。新增停用、恢复接口；停用或移除成员时在同一事务内吊销该成员在当前工作区的全部登录会话、可信浏览器，撤销其创建且仍有效的 API Key，并停用其创建的 Webhook。停用/移除会立即吊销其全部会话（已登录请求返回 401），重新登录（密码/可信浏览器/通行密钥）返回 403 `member_suspended`；被停用成员名下待审批的查看申请审批人回退到交接受让人。 | P0 |
| A5 | 所有权转让与管理员边界 | 新增所有者转让接口（仅所有者可用）：目标须为在职且未停用成员；原子地将目标升为所有者、操作者降为管理员，并计数/记录审计。任何时刻至少保留一位**在职**所有者；管理员不得修改、停用、移除所有者，也不得授予所有者角色。 | P1 |
| D1 | 敏感操作再认证（step-up） | 新增一次性短期再认证令牌（默认 10 分钟，绑定用户 + 当前会话，服务端仅存 SHA-256）。`POST /api/v1/auth/step-up` 校验当前账号密码后签发，请求头 `X-Step-Up-Token` 提交。强制覆盖：配置保存/重置、消息服务保存/测试、成员角色/停用/恢复/移除/所有权转让、披露声明发布、法律保全设置/解除、留存清除执行、审计导出、API Key 与 Webhook 的新建/撤销/测试。缺令牌返回 403 `step_up_required`；失败/成功均写审计。 | P0 |
| D2 | 收件人最低身份核验策略 | 新增参数 `signerAuthMinLevel`：`0` 不限制（保持现状）、`1` 行动参与方（签署/审批/审阅）不得使用 `none`、`2` 行动参与方必须使用 `email_otp`。发送与更正保存时由后端校验，违规返回 422 并定位到 `recipients.N.auth_method`。 | P1 |
| D3 | 访问验证防暴力与审计 | 访问码与邮箱验证码的失败/锁定/通过统一写入全局审计日志（动作 `signing.auth_failed`、`signing.auth_locked`，含参与方、方式、次数、IP、UA）。邮箱验证码失败次数跨“重新发送”累计到收件人维度（`auth_fail_count`），达到 `authMaxAttempts` 即锁定 `authLockMinutes`，锁定期间禁止重发。 | P1 |
| D5 | 电子记录与签名同意版本化 | 同意接口必须携带 `disclosure.version_id` 且与信封创建时锁定的版本一致（缺失 422、版本不一致 409、信封未绑定版本 409）。同意时记录 `consent_ip`、`consent_user_agent` 到签署会话，并在证据链事件 `recipient.consent_accepted` 中写入 IP/UA/时间/版本 ID/声明 SHA-256。新增披露声明发布接口：只追加新版本并切换 active，旧版本永久保留，写审计。 | P1 |
| D6 | 签署意图确认 | 新增功能开关 `signingIntent`。`POST /signing/complete` 必须显式提交 `intent_confirmed: true`，否则 422 `intent_required`；前端完成确认弹窗展示意图声明文案并要求勾选后方可提交。提交时先写证据事件 `recipient.intent_recorded`（意图文案版本与 SHA-256、时区、IP、UA、时间），再写 `recipient.completed`。 | P0 |
| E1 | 独立可验证证据包 | 新增 `GET /envelopes/{id}/evidence-package` 导出 ZIP：`manifest.json`（格式版本、信封摘要、各文件 SHA-256/大小、事件链头、链校验结果）、`events.json`、`certificate.pdf`、`combined.pdf`、`VERIFY.txt`。新增公开接口 `POST /verify/evidence-package` 与仓库内零依赖脚本 `scripts/verify_evidence_package.py`，离线即可重算文件哈希与事件链（RFC 8785 规范化）。不宣称 CA/时间戳/合格电子签名。 | P0 |
| E2 | 留存策略与法律保留 | 新增参数 `retentionDays`（0 = 不自动清理，默认 0）与功能开关 `retentionPolicy`。留存期限从信封终态时间起算（完成→`completed_at`；作废→`voided_at`；拒绝→`updated_at`），**法律保全中的信封永不纳入**。提供留存预览与执行接口（执行需 step-up）：清除文档、字段值、附件、签章素材、产物及独占对象存储对象，信封行保留为占位（标题替换、原 `status` 不变以保障历史报表口径一致）并记录 `purged_at`/原因，证据链与审计日志保留。 | P1 |
| E4 | 审计日志完整性 | 数据库层保证 `audit_logs` 仅追加：触发器拒绝 UPDATE/DELETE；插入时按工作区串行（advisory lock）计算 `meta_hash`、`prev_hash`、`hash` 哈希链（SHA-256），迁移为历史行回填。新增链校验接口（输出有效、条数、链头、首个异常行）与导出接口（CSV/JSON，附筛选条件、条数、链头、导出内容 SHA-256；导出本身写审计）。 | P0 |
| F1 | 运营分析报表 | 新增 `GET /reports/overview?from&to`（UTC 日期，默认近 30 天，最长 366 天）。返回：期内创建量/完成量/拒绝量/作废量、完成率（期内创建且已完成 ÷ 期内创建）、拒绝率、作废率、平均与中位完成时长（期内完成、且完成时间晚于发送时间）、按日趋势、按发起人分布（仅统计有权限查看的信封，复用 `visibility_clause`）。响应内附口径说明。 | P0 |
| F3 | 合规明细台账导出 | 新增 `GET /reports/envelopes.csv`（`format=json` 可选）：按时间与状态筛选，受可见性范围约束，包含状态、发起人、各节点时间、参与方完成数、验证方式、法律保全、证据链头/封存时间、留存可清理时间、产物 SHA-256。带 BOM 的 UTF-8 CSV，响应头给出条数/SHA-256；导出写审计。 | P1 |

## 2. 需求澄清与优化决策（默认按此执行，列于待确认事项）

1. **step-up 方式**：本轮以账号密码作为再认证因子（不依赖外部短信/OTP 通道，避免与真实短信计费耦合）；令牌绑定当前会话，退出/改密/会话吊销即失效。后续可扩展通行密钥断言。
2. **默认不改变既有行为**：权限矩阵默认值与现状一致（owner 全部；admin 除发信/模板外的管理类；sender 发信与看自己的报表；auditor 只读审计/报表/存储）；`signerAuthMinLevel=0`、`retentionDays=0`、`signingIntent=true` 中仅意图确认新增确认动作（前端弹窗默认需勾选），其余保持原流程。
3. **权限与可见性是两层控制**：权限矩阵决定“能否进入某功能/调用某类接口”，`envelopeAccessControl` 仍决定“能看哪些信封”，两者同时生效、互不替代。租户隔离（workspace_id）不受矩阵影响。
4. **审计范围**：`audit_logs` 的链按工作区独立；`workspace_id` 为空的系统级审计归入独立“无工作区”链；不可篡改由数据库触发器兜底，应用层仍统一经 `add_audit` 写入。
5. **留存清除与证据**：清除后信封保留原有终态 `status` 与关键时间戳，因此历史报表口径不变；报表以 `purged` 标记是否已清理内容并单独统计 `purged_in_cohort`。审计日志与已封存证据链不随留存清理删除；法律保全通过现有接口设置/解除，本轮并入 step-up 与 `retention.manage` 权限校验。
6. **报表时间口径**：全部边界以 UTC 日切；完成率采用“期内创建”队列口径，避免跨期完成造成 >100%；时长仅统计 `completed_at > sent_at` 的已完成信封。
7. **证据包“独立可验证”含义**：脱离本服务即可用任意 SHA-256 工具与附带脚本验证文件完整性与事件链一致性；不构成 CA 数字签名、可信时间戳或法律意见。
8. **不做项（明确排除）**：SSO/SCIM、用户组/部门、KMS 托管密钥、第三方 CA/时间戳/ID 证件核验、数据驻留与多区域、合同条款库/AI 审查、CLM、计费、移动端原生 SDK 等上一轮清单中未点名的条目，本轮不实现、不新增入口。

## 3. 验收标准（摘要）

- **权限边界**：通过配置矩阵关闭某角色单个权限后，对应 API 立即 403 且前端入口隐藏；owner 始终可操作；停用成员既有会话立即失效、其 API Key 失效、Webhook 不再投递；最后一位在职所有者不可被移除/停用/降级。
- **身份核验合规**：`signerAuthMinLevel` 违规发送被拦截并定位字段；访问码/验证码失败写审计并锁定；同意必须带正确版本且事件含版本哈希；未显式确认意图无法完成签署，确认事件先于完成事件入链。
- **审计完整性**：链校验通过；直接 SQL 篡改任意审计行被触发器拒绝；若模拟历史篡改（关触发器后改行）校验接口能定位首个异常行；导出内容哈希可复算。
- **报表准确性**：以固定时间戳夹具核对 F1 各项指标与 F3 行数/字段，与数据库逐项一致；sender 仅统计自己发起（及交接受托/授权）的信封。
- **回归**：既有 pytest 全部通过，新增 R4 单元与集成测试通过，前端构建成功，核心 E2E 回归通过，空库迁移到 `0011_r4_governance` 成功。
