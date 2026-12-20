# 契印（Qiyin）· R2 迭代二规格与验收（模板、批量、评论、需查看）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-R2-ITER2-001 |
| 版本 | v1.0（已实施并验收） |
| 日期 | 2026-12-19 |
| 上游基线 | R2 迭代一 v1.0、BRD/PRD/ARCH/FD v0.1、CONFIG v1.0 |
| 范围原则 | 用户指令：**业务功能优先，合规需求优先级调低，本轮不做**。本轮不涉及 CA/TSA、eKYC、等保/密评、WORM、短信/真实 SMTP 等合规或外部采购项 |
| 验收 | 后端 pytest + API 冒烟 + Playwright 真实 Chrome + 全部旧回归 |

## 1. 本轮范围

| 编号 | 能力 | 优先级 | 验收标准 |
| --- | --- | --- | --- |
| R2-8 | 模板与从模板创建 | P1 | 草稿可另存为模板；模板列表/详情/重命名/删除；按模板创建草稿（覆盖标题与各槽位参与方姓名/邮箱/访问码）；文档、角色、字段、邮件设置完整复制；模板不保存访问码哈希 |
| R2-9 | 批量发送 | P1 | 通过模板 + CSV 一次创建并发送最多 100 封；支持 `title`、`slot{n}_name`、`slot{n}_email`、访问码模板 `slot{n}_code`；逐行返回成功/失败与原因；失败行不影响成功行；提供 CSV 模板下载 |
| R2-10 | 内部评论 | P1 | 仅工作区成员可见；Owner/Admin/Sender 可新增、解决/重开、删除（作者或管理员）；Auditor 只读；写审计；不进入签署证据链 |
| R2-11 | Certified Delivery（需查看/送达证明） | P1 | 新增非阻塞角色 `certified_delivery`；与抄送人同样不阻塞路由、不分配字段、不豁免访问验证；打开签署页即记录 `recipient.delivery_viewed`（IP/UA/时间）；完成后可下载最终副本；更正允许新增该角色 |
| R2-12 | 配置驱动补充 | — | 新增 `features.templates/bulkSend/comments/certifiedDelivery`、角色映射、事件映射与文案键；关闭开关后入口与后端接口均关闭 |

**本轮不做**：附件字段、嵌入式签署、API Key、Webhook、自定义品牌增强、WebAuthn 升级、DOCX 转换、条件路由、以及全部合规基础设施。

## 2. 数据模型

| 表/列 | 说明 |
| --- | --- |
| `envelope_templates` | id, workspace_id, name, description, snapshot(jsonb), created_by, created_at, updated_at, deleted_at；索引 workspace_id、`(workspace_id, name)` |
| `envelope_comments` | id, workspace_id, envelope_id, author_user_id, author_name, body, resolved_at, resolved_by, created_at |
| `envelope_recipients.role` | 由 `varchar(16)` 扩为 `varchar(32)` 以容纳 `certified_delivery` |
| 迁移 | `0003_r2_iter2_business` 新建模板/评论表；`0004_role_len` 扩展角色列并回退 `certified_delivery→cc` |

**模板快照**（`snapshot` JSON，版本 1）：
- 信封设置：title、email_subject、email_message、routing_mode、expire_days、reminder_enabled/first/interval/max；
- `documents[]`：slot、display_name、blob_sha256、order_index、page_count、page_sizes、size_bytes；
- `recipients[]`：slot（1 起）、role、name、email、routing_order、auth_method（**不保存** access_code_hash/明文）；
- `fields[]`：document_slot、recipient_slot、type、page_number、x/y/width/height、required、readonly、label、placeholder、default_value、validation、options、group_key、tab_order。

模板保存与实例化时：文档对象通过对象引用表关联 `template_document` / `envelope_document`（共享内容寻址 blob）；字段按槽位重新映射到新文档与新参与方 ID。

## 3. API 契约

| 方法与路径 | 权限 | 行为 |
| --- | --- | --- |
| `POST /api/v1/templates/from-envelope/{env_id}` | Owner/Admin/Sender，CSRF | 仅草稿且通过发送前校验；重名 409 `template_name_exists`；保存快照并写审计 |
| `GET /api/v1/templates?q=` | 工作区成员 | 模板摘要列表（文档/参与方/字段数量） |
| `GET /api/v1/templates/{id}` | 工作区成员 | 模板详情含槽位与快照 |
| `PATCH /api/v1/templates/{id}` | 创建者或 Owner/Admin | 修改名称/说明；重名 409；写审计 |
| `DELETE /api/v1/templates/{id}` | 创建者或 Owner/Admin | 软删除（`deleted_at`）；不影响已创建信封；写审计 |
| `POST /api/v1/templates/{id}/use` | Owner/Admin/Sender，CSRF | `{title?, recipients:[{slot,name?,email?,auth_method?,access_code?}]}`；创建草稿并返回信封详情；标题变化时同步替换主题中的旧标题 |
| `GET /api/v1/templates/{id}/bulk-template` | 工作区成员（启用 bulkSend） | 下载按模板槽位生成的 CSV 表头与示例行 |
| `POST /api/v1/templates/{id}/bulk` | Owner/Admin/Sender，CSRF，multipart `file` | CSV ≤1MB、≤100 行；支持 UTF-8(BOM)/GB18030；逐行创建并发送；返回 `total/sent/failed/items/errors`；写审计 `template.bulk_sent` |
| `GET /api/v1/envelopes/{env_id}/comments` | 工作区成员 | 返回评论列表与 `can_write` |
| `POST /api/v1/envelopes/{env_id}/comments` | Owner/Admin/Sender，CSRF | 新增评论（1–2000 字），写审计 |
| `PATCH /api/v1/comments/{id}` | Owner/Admin/Sender，CSRF | `{resolved: bool}` 解决/重开，写审计 |
| `DELETE /api/v1/comments/{id}` | 作者或 Owner/Admin，CSRF | 删除评论，写审计 |

### 3.1 批量发送 CSV 规则

- 可选表头：`title`（省略时沿用模板标题）；必需表头：每个槽位的 `slot{n}_name`、`slot{n}_email`；模板槽位 `auth_method=access_code` 时还需 `slot{n}_code`（6–12 位字母数字）。
- 表头大小写不敏感、两端空白忽略；空行跳过；缺少列返回 422 并列出缺失列名。
- 每行独立事务：先实例化草稿、执行发送前校验，再复用 `dispatch_envelope` 冻结快照并启动路由；校验或实例化失败时回滚当前行并记录错误，其他行继续。
- 批量发送不返回访问码明文；需要访问码模板时请使用已知 CSV 中的 `slot{n}_code` 自行留存。

### 3.2 Certified Delivery 行为

- 角色与 `cc` 同属 `NON_ACTION_ROLES`：不参与 `next_action_order`、不阻塞路由、不分配字段、无需披露同意；同样按轮次接收当前副本，完成后 `complete_envelope` 将其状态置 `completed` 并发送完成通知。
- 签署入口：`stage=cc_current` 只读查看器；访问验证仍生效；页面渲染文档后调用 `POST /api/v1/signing/viewed`，服务端写入 `recipient.delivery_viewed` 事件（payload：recipient_id、ip、user_agent）并将状态置 `viewed`；重复打开不重复记录事件。
- 完成后 `stage=completed` 时可下载合并 PDF 与完成证书（若配置了访问验证仍需先通过）。
- 更正流程允许新增 `certified_delivery`（需功能开关开启）；已有参与方角色不可改；字段不能归属该角色。

## 4. 配置驱动补充

- `features` 新增：`templates`、`bulkSend`、`comments`、`certifiedDelivery`（默认 true）；关闭后前端隐藏导航/入口，后端模板/评论接口返回 404，角色选项不可用，发送校验拒绝该角色。
- `dataMappings.roles.certified_delivery = "需查看（送达证明）"`；`dataMappings.events["recipient.delivery_viewed"] = "需查看方已查阅"`。
- 新增文案键：`nav.templates`、`templates.*`、`comments.*`；缺键回退内置默认。
- 默认配置真源仍为 `config/default-config.json`（构建时复制到前端静态兜底）。

## 5. 验收记录（2026-12-19）

| 项 | 结果 |
| --- | --- |
| 后端单测 | `docker compose exec -T api pytest -q` → **28 passed**（新增模板快照槽位/访问码脱敏、Certified Delivery 非阻塞路由测试） |
| 迁移 | 现有库升级至 `0004_role_len`；`envelope_recipients.role` 长度 32 |
| API 冒烟 | `R2_ITER2_SMOKE_OK`：模板保存/列表/使用（标题与主题替换、字段归属重映射）/删除；批量 3 行 2 成功 1 失败；评论新增/列表/解决/删除；Certified Delivery 查看事件、签署完成、最终副本下载 |
| 浏览器 E2E | `e2e/r2-iter2.mjs` → `R2_ITER2_E2E_OK`：UI 新建草稿→另存为模板→使用模板→评论添加/解决→CSV 批量发送 2 封→需查看方打开页面并记录送达查阅事件 |
| 回归 | `flow.mjs` FLOW_OK、`advanced.mjs` ADVANCED_OK、`mobile-sign.mjs` MOBILE_SIGN_OK、`pages.mjs` PAGES_OK、`r2.mjs` R2_E2E_OK |
| 截图走查 | 模板卡片、批量结果表、评论面板、需查看只读签署页布局正常，无横向溢出/页面错误 |

### 顺带修复

- `PATCH /api/v1/envelopes/{id}` 在替换草稿参与方时会因外键级联删除既有字段；本轮修复为在重建参与方后按原归属恢复保留参与方的字段，避免“按模板创建后修改参与方导致字段丢失”。

## 6. 尚未开始（后续 R2 业务与合规）

- 附件字段、嵌入式签署、API Key/Webhook、DOCX/图片转 PDF、自定义品牌增强、WebAuthn Passkey 升级。
- 合规与外部基础设施（本轮明确不做）：CA/TSA、eKYC、等保/密评、短信、WORM/PITR、SIEM 等。
