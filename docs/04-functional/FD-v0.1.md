# 契印电子签名系统 · 功能设计说明书（FD）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-FD-001 |
| 版本 | v1.0（v0.1 基线 + 阶段一功能修订汇总） |
| 日期 | 2026-12-20（v0.1：2026-12-19） |
| 状态 | **阶段一已完成并验收**；v0.1 功能基线保留，凡与下文修订冲突处以「v1.0 功能修订汇总」为准 |
| 上游文档 | `docs/01-business/BRD-v0.1.md`、`docs/02-product/PRD-v0.1.md`、`docs/03-architecture/ARCH-v0.1.md` |

> 阅读顺序：FD-01 身份与安全 → FD-02 工作区与参数 → FD-03 信封构建与路由 → FD-04 签署仪式 → FD-05 证据与产物 → FD-06 发送后操作 → FD-07 通知 → FD-08 存储与清理 → FD-09 页面与视觉规范 → FD-10 测试与追踪。
> 本文与 ARCH 冲突时，以评审后的最新版本为准，并在变更记录中注明。

## 0. v1.0 功能修订汇总（2026-12-20）

阶段一（R2/R3/R4 及跟进修复）在 v0.1 基础上落地以下功能与规则修订，按功能域列出（原文章节中不一致的早期口径以本节及迭代记录为准）：

| 功能域 | 当前实现/修订（覆盖早期 FD 对应条目） |
| --- | --- |
| 身份与权限 | 新增 `reviewer` 审阅人、`certified_delivery` 需查看方；控制台权限改为配置驱动 13 权限点矩阵；成员停用/恢复/移除、所有权转让、最后一位在职所有者保护；step-up 再认证（10 分钟会话绑定、`password`/`strong` 两级、强再认证用 WebAuthn）；忘记密码邮箱重置、邀请新用户设密直加入、WebAuthn 双轨登录、可信浏览器与指纹绑定 |
| 配置与消息 | 35 功能开关/36 参数/847 文案/10 字段/7 展示规则/权限矩阵；配置中心 UI 与版本化修订；SMTP 与阿里云 PNVS 独立加密配置（脱敏、测试发送）；短信验证码用于登录/注册真人验证（未接入签署访问验证） |
| 信封与字段 | 支持 DOCX/图片转 PDF（后台转换、失败重试、不递增草稿版本）；阅读附件（信封级只读附件，无需字段/签字，ClamAV 扫描）；新信封不预设标题、发送必填；每位签署方（签字/审阅/审批）至少 1 个归属本人的 `signature` 字段（仅点击「检查并发送」时校验，无实时校验；发送/更正同口径）；字段拖拽/缩放/属性/删除、日期 10 格式、签章 `standard`/`detailed`、签署方专属配色；可无签署人（仅审阅/仅审批）发送 |
| 路由与参与方 | 顺序/并行/混合 + 抄送/需查看不阻塞；同一人多角色/多轮次；更正后重算轮次；单标签编辑锁（默认 30 分钟）；最低核验等级 `signerAuthMinLevel`（0/1/2） |
| 签署仪式 | 访问码/邮箱 OTP/无验证（OTP 10 分钟、失败跨重发累计、锁定审计）；披露版本固定 + 同意 IP/UA/哈希；签署意图确认（`intent_confirmed`/`recipient.intent_recorded`）；**不强制手写签名**：未手写时按姓名与已验证身份自动生成电子签名记录（事件+审计），用户仍可手写/键入/上传；审阅人「确认已审阅」、审批人同意/拒绝+意见；前序签署预览；完成签署行锁+幂等，自动签名失败显式报错 |
| 发送后操作 | 重发（60 秒）、自动/手动提醒、受限更正（仅未完成参与方或新增抄送/无字段审批/需查看；暂停 30 分钟超时自动取消；参与方 PATCH 保留字段 ID/日期格式/签名样式）、作废（原因必填）、删除草稿、到期自动作废 |
| 查看权限与申请 | 开启 `envelopeAccessControl` 后 owner/auditor 全量，admin/sender 仅见自己发起/交接/获授权信封；签署完成后行动参与方不可直接下载，需提交查看申请（2–500 字）；每封申请独立邮件（主题含申请人、唯一 Message-ID、同意/拒绝链接）；审批需登录审批人，批准授予默认 72 小时查看下载；发起人交接仅在原发起人非在职后生效；全量查看/下载审计含操作者与对象标识 |
| 模板/批量/协作 | 模板另存/使用/删除（快照不含访问码哈希）；CSV 批量发送 ≤100 行/≤1MB；内部评论（不进入证据链）；需查看（`certified_delivery`）记录 `recipient.delivery_viewed` 且完成后可下载最终副本 |
| 产物与证据 | 合并 PDF 压平字段与签名并**追加完成证书页**；自建 CA（根 RSA-3072 + 签名证书 RSA-2048）写入 `/adbe.pkcs7.detached` CMS 签名（随机 8192B 占位、OpenSSL `cms -verify` 校验）；独立证据包 ZIP（manifest/events/certificate/combined/脚本/manifest.sig/CA 链）；公开 `/verify`、上传校验与 `/verify/ca`；旧产物可重试生成（需再认证；已留存清理不可重建） |
| 审计/留存/报表 | `audit_logs` 仅追加触发器 + 工作区哈希链 + 链校验/导出（强再认证）；外部 Object Lock 锚定桶（5 分钟/手动）；留存 `retentionDays` 默认 3650 + Worker 30 分钟自动清理（法律保全排除、保留占位/状态/事件链/审计）；报表（UTC 区间、完成/拒绝率、耗时、每日趋势）与 23 列合规台账 CSV/JSON |
| 存储与运维 | 内容寻址去重、孤儿对象清理（工作区名称+再认证）；`/metrics`、生产配置守卫、备份脚本；8 容器（新增 Gotenberg/ClamAV）；高 DPI PDF 预览修复；操作手册 `/app/manual` + 文档 |
| 证据与合规边界 | 不宣称公共信任/持牌 CA/TSA/QES/“可靠电子签名”；自建 CA 根需用户导入信任；未实现项与 R5 候选见 `docs/11-roadmap/R5-CANDIDATES-v1.0.md` |

## 1. 模块与编号约定

| 代码 | 功能域 | 主要来源需求 |
| --- | --- | --- |
| FD-01 | 身份、认证、可信浏览器、会话、RBAC | AUTH-01~05、WS-01/02/04 |
| FD-02 | 工作区设置、IP 黑白名单、披露版本 | WS-01/03/04、SIGN-03 |
| FD-03 | 信封草稿、文档、收件人、字段、发送、路由 | ENV-01~10、ENV-17 |
| FD-04 | 签署仪式、访问控制、签名采用、填写、完成/拒绝 | SIGN-01~13 |
| FD-05 | 事件链、合并 PDF、完成证书、校验 | CERT-01~05、AUD-01 |
| FD-06 | 重发、更正、作废、到期、提醒 | ENV-13~17 |
| FD-07 | 邮件与演示收件箱 | PRD 4.5 |
| FD-08 | 存储用量、清理队列、审计查询 | STO-01~03、AUD-02、OPS |
| FD-09 | 页面结构、视觉系统、交互细节 | 前端设计套件 |
| FD-10 | 验收用例、错误码、追踪矩阵 | 全部 |

---

## 2. FD-01 身份、认证与安全

### 2.1 注册

- 入口 `/register`；字段：姓名（1–50 字）、邮箱（≤254）、密码（10–128 字符，至少包含字母与数字，拒绝常见弱密码列表前 1000 项）、工作区名称（1–60）。
- 必须完成真人验证：前端先向 `POST /api/v1/auth/human-verification/challenge` 获取挑战，完成后携票据调用注册；票据 5 分钟有效、一次性、动作绑定 `register`。
- 成功：事务内创建 `users`、`workspaces`、`workspace_members(role=owner)`、默认设置（合并 FD-02 默认值）、默认披露版本 v1、写入 `audit_logs(auth.registered)`；创建会话并返回 `/me`。
- 邮箱已存在：返回通用错误“该邮箱无法注册或已存在，请直接登录或找回密码”（防枚举）；同时写一条不带密码的失败审计。

### 2.2 登录

1. 用户输入邮箱+密码；前端完成真人验证后提交 `{email, password, human_verification_token}`。
2. 服务端校验票据 → 查用户 → Argon2id 校验（用户不存在时执行一次哑校验，避免时序枚举）→ 检查状态。
3. 失败：统一 401 `invalid_credentials`；写 `audit_logs(auth.login_failed)`；同一邮箱+IP 连续失败 3 次后，后续登录**强制要求**真人验证（即使前端未带也拒绝并提示）。
4. 成功：创建会话，写 `auth.login_succeeded`；返回 `/me` 与 CSRF Token。
5. 支持登录后选择/切换工作区（R1 用户可属于多个工作区）。

### 2.3 可信浏览器免密

**前置**：`trusted_browser_enabled=true`，浏览器支持 WebAuthn 平台认证器（Touch ID / Windows Hello / 设备 PIN）。

**绑定流程（已登录状态）**：

1. 个人设置或登录成功后的非阻断提示点击“记住此浏览器”。
2. `POST /api/v1/me/trusted-devices/options` → 服务端生成 WebAuthn 注册选项（`rp.id=WEBAUTHN_RP_ID`，`userVerification=required`，`residentKey=preferred`，`excludeCredentials` 为已绑定凭证），挑战入库（5 分钟有效）；同时返回 `device_nonce`（写入 `HttpOnly` 设备 Cookie，DB 存哈希）。
3. 前端上报浏览器指纹哈希 `fp_hash`（由屏幕、时区、语言、Canvas/WebGL 稳定特征拼接后 SHA-256；不含原始值），并调用 `navigator.credentials.create`。
4. `POST /api/v1/me/trusted-devices/verify` 提交 attestation；服务端校验挑战、origin、rpId、attestation、凭证公钥，保存 `credential_id/public_key/sign_count/fingerprint_hash/device_cookie_hash`，写 `audit_logs(trusted_device.added)`。
5. 成功返回设备 ID；前端提示“此浏览器已可信”。

**免密登录**：

1. 登录页顶部显示“以 [姓名] 的身份继续”，调用 `POST /api/v1/auth/passkey/options`（带设备 Cookie；服务端按 Cookie 定位设备并返回 `allowCredentials` 与挑战）。
2. 浏览器完成断言；`POST /api/v1/auth/passkey/verify` 提交签名。
3. 服务端校验：挑战一次性且未过期；凭证存在且未撤销；WebAuthn 签名与 `sign_count` 合法（计数器回退视为异常并拒绝）；`fingerprint_hash` 与请求头上报值一致；设备 Cookie 哈希一致；用户与工作区成员状态有效。
4. 通过：更新 `sign_count/last_used_at`，创建会话，写 `auth.passkey_login`；**不要求密码与真人验证**。
5. 任一项失败：返回 401 `trusted_device_failed`，前端回退密码+真人验证；连续失败 5 次自动撤销该设备并写审计。
6. 撤销：`DELETE /api/v1/me/trusted-devices/{id}` → 设 `revoked_at`，吊销该设备关联的会话与设备 Cookie；写审计。

**限制**：签署页不读取/不信任可信浏览器状态；不提供“仅凭指纹免密”；登录页不显示用户邮箱列表，设备 Cookie 仅用于定位已绑定设备。

### 2.4 修改密码

- 入口：个人设置 → 修改密码。字段：旧密码、新密码、确认新密码。
- 服务端校验旧密码与新密码策略；更新哈希；**吊销该用户除当前会话外的全部会话**；写 `audit_logs(password.changed)`；可选提供“退出其他设备”按钮。
- 成功提示并保持当前会话有效；失败 400/422，旧密码错误不区分“用户不存在”。

### 2.5 会话

- 登录/注册生成 256-bit 随机令牌；DB 存 `SHA-256(token)`；Cookie 名 `qiyin_session`，`HttpOnly; Secure; SameSite=Lax; Path=/`。
- 空闲超时默认 120 分钟，绝对有效期默认 12 小时（系统设置可配）；每次请求滑动续期（最多每 5 分钟更新一次 `last_seen_at`）。
- 写请求必须带 `X-CSRF-Token`（与会话绑定的随机值，`/me` 返回）。
- 退出：吊销当前会话并清 Cookie；写审计。

### 2.6 RBAC 与访问控制

- 角色：`owner/admin/sender/auditor`；权限点常量在领域层集中定义，用例入口统一 `require_permission(actor, action, resource)`。
- 规则：
  - 非成员访问任何工作区资源 → 404 `not_found`。
  - `auditor` 只读；所有写接口 403 `forbidden`。
  - `sender` 不能访问成员管理、设置、IP 规则、审计页；信封访问受 `sender_scope` 限制（`workspace` 全部 / `own` 仅自己创建）。
  - `admin` 不可修改或移除 `owner`，不可把他人设为 `owner`，不可移除自己（除移交）；不可移除/降级最后一个 `owner`。
  - `owner` 可管理除“移除唯一 owner”之外全部。
- 每个写操作写 `audit_logs`；越权尝试写 `security.access_denied` 并返回 404/403（资源存在但无权限返回 403；跨租户一律 404）。

### 2.7 真人验证适配器

- 本地默认：`LocalPowAdapter`（ALTCHA 风格工作量证明：`GET challenge` 返回盐、难度、算法；前端计算 nonce；`verify` 后签发 HMAC 票据，5 分钟、一次性、绑定动作与 `subject_hash`）。票据格式：`base64url(payload).hex(hmac_sha256)`；密钥来自 `SECRET_KEY` 派生。
- 复用位置：注册、登录失败 ≥3 次的登录、敏感设置修改（IP 规则保存、演示模式相关、清理执行）可要求“重新验证”：使用已登录会话 + 一次性真人验证票据或重新输入密码（R1 采用真人验证票据）。
- 生产可切 `TurnstileAdapter` 等，接口不变；未配置密钥时的行为在启动日志中明确提示。

### 2.8 IP 黑白名单

- 数据：`effect`（allow/deny）、CIDR（IPv4/IPv6，支持单 IP 即 `/32` 或 `/128`）、备注、创建人、时间。
- 匹配：仅对控制台会话与 `/api/v1`（除 `/api/v1/signing/*`、`/api/v1/verify`、`/healthz`、`/readyz`、静态资源）生效；从 `X-Forwarded-For` 最左可信代理后的客户端 IP 或直连 `remote_addr` 获取（Nginx 设置可信代理并覆盖该头，防伪造）。
- 规则：同 IP 同时命中 allow 与 deny → **deny 优先**；存在 allow 规则时，仅 allow 中列出的地址可访问（白名单模式）；否则默认允许。
- 保存前预览：`POST /api/v1/ip-rules/preview` 返回 `would_block_current_user`、`affected_rule`；前端必须提示；若会封禁当前用户，二次确认后允许保存（用户自行负责），保存后立即生效。
- 保存写 `audit_logs(ip_rule.created/deleted)`；被拦截请求返回 403 `ip_blocked` 并写 `security.ip_blocked`（同一 IP 每分钟聚合一条）。

---

## 3. FD-02 工作区与参数

### 3.1 默认设置（写入 `workspaces.settings`，版本化）

| 键 | 默认值 | 合法范围 | 说明 |
| --- | --- | --- | --- |
| `envelope_expire_days` | 120 | 1–999 | 信封自发送起有效天数（对齐 DocuSign 默认 120 天） |
| `expiry_warning_days` | 3 | 0–30 | 距到期 ≤ N 天显示“即将到期” |
| `reminder_enabled` | true | bool | 自动提醒总开关（新账号默认开启） |
| `first_reminder_days` | 3 | 1–999，且 < 到期天数 | 首次提醒等待天数 |
| `reminder_interval_days` | 3 | 0–999 | 0 表示仅提醒一次 |
| `max_reminders` | 3 | 1–999 | 最大提醒次数 |
| `access_code_min_length` | 6 | 6–12 | 访问码长度下限；上限固定 12 |
| `otp_ttl_minutes` | 10 | 5–30 | 邮箱 OTP 有效期 |
| `otp_max_attempts` | 5 | 3–10 | OTP 最大尝试 |
| `auth_lock_minutes` | 15 | 5–60 | 凭证连续失败锁定时间 |
| `session_idle_minutes` | 120 | 15–1440 | 控制台会话空闲超时 |
| `session_absolute_hours` | 12 | 1–72 | 控制台会话绝对有效期 |
| `signing_session_idle_minutes` | 120 | 15–1440 | 签署会话空闲超时 |
| `signing_lock_minutes` | 30 | 5–120 | 单标签编辑锁 |
| `correct_timeout_minutes` | 30 | 5–120 | 更正超时自动取消 |
| `upload_max_mb` | 25 | 1–100 | 单 PDF 大小上限 |
| `upload_max_docs` | 20 | 1–50 | 单信封文档数上限 |
| `draft_ttl_days` | 30 | 1–120 | 草稿保留天数（自创建） |
| `purge_grace_days` | 7 | 1–30 | 软删到物理清理宽限 |
| `retention_days` | 365 | 30–3650 | 终态信封产物保留天数（到期仅入队提示，R1 不自动清终态，需管理员确认清理） |
| `sender_scope` | `workspace` | `workspace`/`own` | Sender 可管理的信封范围 |
| `trusted_browser_enabled` | true | bool | 是否允许绑定可信浏览器 |
| `require_consent` | true | bool（锁定 true） | 披露声明同意必选，R1 不提供关闭 |
| `disclosure_version_id` | 工作区 v1 | 必须为 active | 当前披露版本 |

- 修改设置：`PATCH /api/v1/workspace`；校验类型/范围；合并后整体写入并 `settings_version += 1`；写审计（仅记录变更键与前后值，不记敏感）。
- 提醒参数跨字段校验：`first_reminder_days < envelope_expire_days`；若新到期天数 ≤ 首次提醒天数，返回 422 `invalid_settings` 并指出字段。
- 发件人在草稿可覆盖：到期天数、提醒开关/首次/间隔/最大次数、访问控制方式（按默认值初始化）；覆盖值保存于信封 `reminder_policy` 与 `expires_at`。

### 3.2 披露声明（Electronic Record and Signature Disclosure）

- 每个工作区至少一个 `disclosure_versions`；注册时生成 v1 默认文本（占位但完整：同意电子记录、可索取纸质副本、可撤回同意方式、需 PDF 阅读器与邮箱、系统记录保存说明）。
- Admin 可在设置中编辑并“发布新版本”（不可编辑已发布版本）；`active` 仅一个；版本号自增；保存 `body_sha256`。
- 发送时记录 `disclosure_version_id` 与 `body_sha256` 到信封快照；签署端展示该版本内容，不展示工作区后续新版本。
- 保存版本和切换 active 均写审计。

### 3.3 成员与邀请

- Admin/Owner 可创建邀请：`{email, role}` → 生成一次性邀请令牌（7 天有效，DB 存哈希）→ 通知入队（开发环境在 Mailpit/演示收件箱可见）。被邀请人接受后创建用户（若不存在）并加入工作区；若已是用户则直接加入（需登录为对应邮箱）。
- R1 简化：Owner/Admin 也可直接添加已注册用户到工作区（按邮箱查找，未注册则提示走邀请）。角色修改、移除成员、邀请创建/接受/过期均写审计。

---

## 4. FD-03 信封构建与路由

### 4.1 草稿生命周期

- 创建：`POST /api/v1/envelopes`，默认标题“未命名信封”，`status=draft`，`version=1`。不写 `envelope_events`（事件链从发送开始），只写 `audit_logs(envelope.created)`。
- 自动保存：前端在文档排序、收件人、字段、主题/消息变化后 800ms 防抖调用对应 PUT/PATCH，携带 `If-Match`（当前 version）；成功后更新本地 version；冲突（409）提示“内容已在其他页面更新”并提供刷新。
- 草稿编辑不产生证据链事件；写 `audit_logs(envelope.draft_updated`（可仅记一次/会话或按操作类型，避免每 800ms 写审计：R1 按 `envelope.updated` 记录，保留 30 天，可只对结构变化记录）。
- 离开未保存提示：有未提交变更或请求进行中时拦截路由跳转与 `beforeunload`。
- 删除草稿：软删（`deleted_at`），写审计并入 `purge_queue`；仅 `draft` 可删；删除后详情 404。

### 4.2 文档上传

1. 前端预检扩展名 `.pdf`、大小 ≤ 设置上限；分片/单请求 multipart 上传至 `POST /api/v1/envelopes/{id}/documents`（字段 `file`，可选 `display_name`）。
2. 服务端：大小限制（Nginx 与 API 双重）；读前 5 字节确认 `%PDF-`；`pikepdf.open` 打开并规范化保存（去脚本/嵌入文件/外部动作），失败 422 `invalid_pdf`；加密/需密码 PDF 拒绝（422 `pdf_password_protected`）；页数 1–500；用规范化后的字节计算 `sha256`、`size_bytes`。
3. 写 `blobs`（幂等：同 sha256 不重复写对象）+ `object_references(owner_type=envelope_document)`；`envelope_documents` 记录 `order_index = max+1`、`page_count`、`display_name`（净化后，默认原文件名）；写审计。
4. 返回文档 DTO；前端刷新 PDF.js 预览（前端直接请求预览流）。
5. 失败上传：不产生文档记录；临时对象由请求清理/每日清理兜底。

### 4.3 文档排序/移除

- `POST /api/v1/envelopes/{id}/documents/reorder`：`{document_ids: [...]}` 必须为当前文档全集排列；`order_index` 重写；写版本 +1。
- 删除：`DELETE .../documents/{docId}`；删除记录与引用；若已有字段属于该文档，一并删除字段（提示影响字段数）；无引用 blob 进入清理（草稿宽限）。
- 所有操作 `draft` 状态限定；非草稿返回 409 `envelope_not_draft`。

### 4.4 收件人

- `PUT /api/v1/envelopes/{id}/recipients` 整体提交数组（含 `id` 表示已有行；无 `id` 为新增；缺失的旧行删除）。字段：`role ∈ {signer, approver, cc}`、`name`（1–60）、`email`（合法邮箱，≤254，转小写存储，展示原值）、`routing_order`（1–999）、`auth_method ∈ {none, access_code, email_otp}`、`access_code`（仅当 `auth_method=access_code` 且新增/重置时提供，6–12 位字母数字；不返回明文）。
- 校验：
  - 至少 1 个 `signer` 或 `approver`；CC 可单独存在但发送校验会拦截。
  - 同一信封内 `role+email+routing_order` 不完全重复（返回 422 并定位行）。
  - 不强制邮箱全局唯一（允许同一人多次/多角色）。
  - 删除已有收件人时，其字段级联删除（前端先提示影响）。
- 访问码：服务端 Argon2id 哈希存 `access_code_hash`；明文仅在发送成功的响应 `access_codes[]`（recipient_id + 明文）中返回一次；此后无法查看，只能“重置访问码”（仅草稿/发送前有效？发送后也可重置：重置旧码失效，生成新码并仅展示一次，写事件/审计，通知重发）。
- 收件人 DTO 永远不返回 `access_code_hash`。

### 4.5 字段模型与坐标规范

**字段属性**

| 属性 | 规则 |
| --- | --- |
| `type` | `signature/initial/date/text/email/number/checkbox/radio/dropdown` |
| `document_id` | 必须属于当前信封 |
| `recipient_id` | 必须属于当前信封且角色为 Signer/Approver（CC 无字段） |
| `page_number` | 1..文档页数；越界 422 |
| `x,y,width,height` | 0..1 归一化浮点（保留 6 位小数）；`width>0,height>0`；`x+width≤1`、`y+height≤1` |
| `required` | bool；`date` 固定为 true（自动填） |
| `readonly` | bool；`signature/initial/date` 不允许 readonly=true |
| `label` | 1–60 字符（默认按类型生成，如“签名”） |
| `placeholder` | ≤80 字符 |
| `default_value` | 类型匹配；非必填可空；只读字段常用预填 |
| `validation` | `{maxLength?, pattern?, min?, max?}`；文本最大 500；正则长度 ≤200 且服务端用安全正则引擎（或拒绝灾难性回溯模式）；数值 min/max |
| `options` | dropdown/radio 必填，1–50 项，每项 1–80 字符且不重复 |
| `group_key` | 仅 radio 使用，同信封内同组收件人一致；未提供自动生成 |
| `tab_order` | 整数 ≥0；默认按 `(order_index,page,y,x)` 生成；可整体重排（P0 允许保存顺序） |

**坐标定义**

- 基准：PDF.js 渲染出的**可见页面**（已应用 `/Rotate` 与 CropBox），左上角为原点，x 向右、y 向下；宽高按可见页面归一化。
- 前端：PDF.js viewport（scale=1）页面尺寸为 `(vw,vh)`；字段 CSS 定位：`left = x*100%`, `top = y*100%`, `width = width*100%`, `height = height*100%`；覆盖层与 Canvas 同尺寸、随缩放变换。
- 后端：Worker 以 `pikepdf` 读取页面 `MediaBox`/`CropBox`/`Rotate`，构造“显示坐标→PDF 用户空间”的仿射变换生成透明覆盖层并合并；必须覆盖 `Rotate ∈ {0,90,180,270}`、CropBox 偏移、非零原点测试。
- 默认尺寸（归一化）：signature `0.22×0.07`；initial `0.10×0.05`；date `0.16×0.035`；text/email/number/dropdown `0.20×0.035`；checkbox `0.025×0.025`；radio `0.18×0.035`。最小 `0.02×0.02`；签名类缩放锁定 3:1 宽高比。
- 放置：拖入页面时以指针位置为字段中心；若超出边界则平移回界内；释放后若 `x+width>1` 自动吸附到右/下边界。字段完全在页内才能保存成功。
- 重叠：不阻止保存，但发送检查给出警告（“N 处字段重叠，可能影响可读性/填写”），需发件人确认“仍然发送”。

### 4.6 发送校验（服务端与前端共用清单）

| 序号 | 校验 | 错误码/提示 |
| --- | --- | --- |
| 1 | 状态为 `draft` | `envelope_not_draft` |
| 2 | 文档数 1..upload_max_docs | `documents_required` / `too_many_documents` |
| 3 | 至少 1 个 Signer/Approver；Signer 至少 1 个 | `recipients_required` |
| 4 | 每个 Signer 至少 1 个必填字段；每个 Approver 允许无字段（审批动作即必办）；CC 无必填要求 | `recipient_missing_required_field` |
| 5 | 所有字段归属有效、页/坐标合法、类型属性合法、radio 组有选项、signer 不得含 CC 字段 | `invalid_field` |
| 6 | 标题 1–150、邮件主题 1–150、消息 ≤2000 | `invalid_envelope_metadata` |
| 7 | 到期天数 1–999；提醒开启时 `first_reminder_days < expire_days`、间隔 ≥0、最大次数 ≥1 | `invalid_reminder_policy` |
| 8 | 访问码配置合法（有哈希或随发送提交明文）；OTP 无需额外配置 | `invalid_auth_method` |
| 9 | 未删除草稿；版本匹配（`If-Match`） | `version_conflict` |
| 10 | 字段重叠仅警告（请求带 `acknowledge_warnings=true` 可继续） | `warnings_unacknowledged` |

### 4.7 发送事务

与 ARCH 5.1 一致，补充确定规则：

1. 锁信封；再次执行 4.6 全部校验（服务端权威）。
2. `sent_at = now()`；`expires_at = sent_at + expire_days`（覆盖值）；`reminder_count=0`；`next_reminder_at = sent_at + first_reminder_days`（若启用且合法）；`status=sent`；`routing_mode` 计算：所有必办同序=`parallel`，均不同序=`sequential`，否则 `mixed`（仅 1 个必办视为 `parallel`？R1 定义：单必办也记 `sequential` 以简化；文档说明）。
3. 快照哈希 `snapshot_hash = SHA-256(RFC8785({documents:[{id,sha256,order,page_count}], recipients:[{id,role,email,routing_order,auth_method}], fields:[{id,document_id,recipient_id,type,page,x,y,w,h,required,readonly,default,validation,options,group_key}], disclosure_version_id, disclosure_sha256, email_subject, email_message}))`；写入信封。
4. 为所有收件人生成 `signing_tokens`（32 字节随机，DB 存哈希，过期时间 = `expires_at`；CC 同）；明文只在内存中用于渲染邮件。
5. 初始化路由：`start_routing`（见 4.8）——序号早于首个必办组或与其同序号的待办 CC 收到当前副本并置 `sent`（写 `recipient.copy_sent`）；首个必办组内 `pending` 必办置 `sent`，入队邀请并写 `recipient.invited`。更高序号的 CC 保持 `pending`。
6. 追加 `envelope.sent`（seq=1）— 实际顺序：先 `envelope.sent`，再各 `recipient.invited`；全部在同一事务。
7. 返回 `{envelope, access_codes?: [...]}`；若启用访问码，前端在成功弹窗展示并支持复制，关闭后不再可见。

### 4.8 路由算法（权威伪代码）

```python
ACTION_ROLES = {"signer", "approver"}
UNFINISHED_ACTION = {"pending", "sent", "viewed"}

def next_action_order(rs):
    return min((r.routing_order for r in rs
                if r.role in ACTION_ROLES and r.status in UNFINISHED_ACTION), default=None)

def send_cc_before(rs, order):
    """轮次序号严格早于下一个必办组的待办 CC：先收当前副本，不阻塞。"""
    for c in rs where role == "cc" and status == "pending" and routing_order < order:
        c.status = "sent"; enqueue copy email; append recipient.copy_sent(stage="current")

def activate_group(rs, order):
    # 与必办组同序号的待办 CC 一起收到当前副本；它们不阻塞推进
    for c in rs where role == "cc" and status == "pending" and routing_order == order:
        c.status = "sent"; enqueue copy email; append recipient.copy_sent(stage="current")
    # 激活组内全部 pending 必办
    for r in rs where role in ACTION_ROLES and status == "pending" and routing_order == order:
        r.status = "sent"; enqueue invitation; append recipient.invited

def start_routing(rs):
    order = next_action_order(rs)      # 发送校验保证存在
    send_cc_before(rs, order)
    activate_group(rs, order)

def advance_after_recipient_completed(envelope, rs, now):
    """调用方持有信封行锁；仅推进，不负责完成当前收件人。"""
    order = next_action_order(rs)
    if order is not None:
        send_cc_before(rs, order)
        activate_group(rs, order)
        refresh_delivered(envelope, rs)
        return "in_progress"
    # 全部必办完成：CC 全部置 completed（最终副本由产物任务发送）
    for c in rs where role == "cc" and status != "completed":
        c.status = "completed"
    envelope.status = "completed"; envelope.completed_at = now
    append envelope.completed
    append evidence.finalized(event_count_before=current_seq, finalized_at=now)
    envelope.evidence_head_hash = finalized.hash
    envelope.evidence_finalized_at = now
    enqueue job generate_artifacts       # 最终通知/CC 最终副本由任务在产物就绪后入队
    return "completed"

def refresh_delivered(envelope, rs, now):
    if envelope.status not in ("sent", "delivered"): return
    actions = [r for r in rs if r.role in ACTION_ROLES and r.status != "cancelled"]
    all_viewed = bool(actions) and all(r.status in ("viewed", "completed") for r in actions)
    if all_viewed:
        if envelope.status == "sent": envelope.status = "delivered"
        envelope.delivered_at = envelope.delivered_at or now
        if not delivered_event_exists(envelope): append envelope.delivered
    elif envelope.status == "delivered":
        envelope.status = "sent"         # 典型场景：更正新增/重新激活了待办
```

**规则澄清**

- `next_action_order` 只看必办；CC 的 `routing_order` 不影响推进，只影响“当前副本”的发送时机：序号小于下一必办组的待办 CC 立即发送并跳过；与必办组同序号的 CC 随该组激活一起发送；在全部必办完成时仍为 `pending` 的 CC 直接随完成置 `completed`，由产物任务发最终副本。
- `refresh_delivered` 在首次查看、每次完成、更正保存后调用；`envelope.delivered` 事件同一信封最多一次（以 `delivered_at` 是否为空判断）。
- 收件人状态 `viewed` 由 `POST /api/v1/signing/viewed` 触发；同一收件人只写一次事件。
- 同一收件人若出现在多个 routingOrder：各自独立行、独立凭证；前一行的完成不影响后一行，后一行在其序号被激活时正常邀请并重新验证。
- **拒绝**：不调用 `advance`，走 FD-06/5.9 的终止路径。

### 4.9 状态机枚举

- 信封：`draft`, `sent`, `delivered`, `correcting`, `completed`, `declined`, `voided`；`void_reason_code ∈ {sender_voided, expired}`；`resume_status ∈ {sent, delivered}`；`correction_started_at`、`evidence_finalized_at`。
- 收件人：`pending`, `sent`, `viewed`, `completed`, `declined`, `cancelled`；`autoresponded` 作为独立布尔 `delivery_failed`（不覆盖主状态），避免状态枚举膨胀。
- 允许的收件人迁移：`pending→sent`、`sent→viewed`、`viewed→sent`（更正后要求重验时可保持 viewed？R1 邮箱变更导致新令牌、状态重置为 `sent`）、`sent/viewed→completed`、`sent/viewed→declined`、`pending/sent/viewed→cancelled`、`sent→sent`（重发不变）；CC：`pending→sent→completed` 或 `pending→completed`（最终副本）、`pending/sent→cancelled`。

---

## 5. FD-04 签署仪式

### 5.1 入口与会话

1. 邮件链接：`/sign/enter/{token}`（前端路由或 Nginx 反代到 API）。API 校验令牌哈希存在、未撤销、`expires_at > now`。
   - 令牌无效/不存在 → 渲染“链接无效”页（HTTP 200 或 410 统一文案，不区分原因防枚举；写安全审计 `signing.token_invalid`）。
   - 收件人 `cancelled` 或信封 `voided/declined/expired` → 终端说明页（不展示文档）。
   - 信封 `correcting` → “发件人正在更正，请稍后再试”页（423 `envelope_correcting`）。
   - 收件人已 `completed`：若信封 `completed` → 只读完成页（可下载产物）；若信封仍在进行 → “您已完成，等待其他参与人”页（不提供下载）。
   - CC：若信封 `completed` 且 CC `completed` → 只读完成页（可下载产物）；若信封进行中且 CC `sent` → 只读当前副本页（见 5.10）；若 CC `pending` → 等待页。
   - 收件人 `pending` 且未轮到 → 等待页（不展示文档、不泄露其他收件人）。
2. 有效且收件人为当前轮次必办（`status in {sent, viewed}`）：创建/复用签署会话（`signing_sessions`），写 `HttpOnly; Secure; SameSite=Lax; Path=/api/v1/signing` Cookie（令牌 256-bit，DB 存哈希；有效期 = min(now + signing_session_idle_minutes, token.expires_at)），302 到 `/sign`（URL 不含令牌）。CC 进入只读页时同样建立只读签署会话（记录 `mode=readonly`）。
3. 令牌已换成会话后，所有签署 API 用 Cookie 鉴权；接口返回上下文前必须校验：会话未过期、令牌未撤销、收件人状态仍为 `sent/viewed`、信封未暂停/终结、收件人仍为当前轮次。
4. 网络/刷新：刷新页面重新拉取上下文；若本地有未保存改动，前端提示后恢复服务端草稿值。

### 5.2 访问控制（访问码 / 邮箱 OTP）

- `auth_method=none`：直接进入同意阶段。
- `access_code`：输入框（6–12 位）；`POST /api/v1/signing/verify-access-code`。
  - 正确：写 `recipient.auth_passed`（method=access_code），签署会话 `auth_passed_at=now`，清失败计数。
  - 错误：`auth_fail_count += 1`，写 `recipient.auth_failed`（payload 只含 attempt，不含输入）；返回 400 `access_code_invalid` + `attempts_remaining`。
  - 连续失败达 5 次（统一 `auth_max_attempts=5`，访问码与 OTP 相同）：锁至 `now + auth_lock_minutes`，返回 423 `auth_locked` + `locked_until`；写 `recipient.auth_locked` 事件。
  - 解锁方式：锁定到期自动解除；发件人“重置访问码”会生成新码并清零失败计数与锁定（写审计/事件）；手动“重发邀请”**不**自动解锁；正确输入新访问码或新 OTP 验证通过后清零计数并解锁。
- `email_otp`：进入后自动/点击发送 6 位数字到收件人邮箱；`otp_codes` 存 Argon2id 或 HMAC-SHA256+盐哈希；10 分钟有效；60 秒内不可重发；最多 5 次尝试；重发使旧码失效。
  - 校验成功：写 `recipient.auth_passed`（method=email_otp）、清码、绑定会话。
  - 失败同访问码计数/锁定逻辑。
  - 开发环境 OTP 邮件进入 Mailpit/演示收件箱；**禁止**在 API 响应或页面直接显示 OTP（演示收件箱读取邮件内容属于演示模式能力）。
- 同一签署会话内通过一次后不再重复要求，除非：收件人邮箱被更正、会话失效、更换浏览器/设备。

### 5.3 披露同意

- 上下文返回 `disclosure:{version, body_md, sha256}` 与 `consent:{required:true, accepted:false}`。
- 未同意前，不加载文档内容也不渲染字段：文档区仅显示纸纹占位与“请先阅读并同意披露声明”遮罩，字段面板锁定；同意后才请求文档流与上下文字段数据。
- 弹窗/整页阅读器展示披露全文（可滚动）；底部复选框“我已阅读并同意《电子记录与签名披露声明》”+ 主按钮“同意并继续”；另有“不同意并退出”。
- `POST /api/v1/signing/consent {version_id, accepted:true, body_sha256?}`：服务端核对版本与哈希，写 `recipient.consent_accepted`（payload: version_id, body_sha256, locale）并设会话 `consented_at`。
- 取消：只写 `audit_logs(signing.consent_declined)`（若需证据可写 `recipient.consent_declined` 事件），返回入口/退出，不改变收件人状态。
- 同意后进入文档视图；PDF 首屏渲染成功时调用 `POST /api/v1/signing/viewed`（幂等）：收件人 `sent→viewed`，`viewed_at=now`，写 `recipient.viewed`；随后 `refresh_delivered`。

### 5.4 文档阅读器

- 布局：桌面端左侧文档区（可滚动连续页或单页翻页；R1 采用“单页 + 页码导航 + 缩略图可选”以降低复杂度），右侧 360px 字段/操作栏；移动端文档区全宽，字段面板为底部抽屉，底部固定“完成签署”按钮。
- 工具栏：当前页/总页数、上一页/下一页、缩放（−/百分比/＋/适应宽度）、下载/打印禁用（未完成前不提供原文件下载；浏览器打印不保证，PDF 以 Canvas 渲染，R1 不做强制 DRM）。
- PDF.js 配置：`cMapUrl` 本地提供中文 CMap，`standardFontDataUrl` 本地；禁止外网 CDN；`isEvalSupported:false`；渲染失败显示重试。
- 字段覆盖层：仅渲染当前收件人的字段为可交互控件；其他收件人字段不显示（减少泄露与干扰）；只读字段显示预填值/只读样式；必填字段有红点标识；已填字段显示完成态。
- 点击字段：滚动到可见并聚焦；必填未填字段提交失败时高亮抖动（尊重 reduced motion，改为描边脉冲）。

### 5.5 采用签名与首字母

- 触发：首次点击/聚焦签名或首字母字段且该 kind 尚未采用；或点击字段上“更改签名”。
- 弹窗三页签：**键入**（默认选中；输入姓名或昵称，≤40 字符；提供 3 种手写风格，用服务端字体渲染预览）；**绘制**（Canvas 2D，指针事件 + `pointerdown/move/up`，平滑曲线；清空；撤销上一笔；画布固定 3:1 签名、首字母 2:1）；**上传**（PNG/JPG/WebP ≤2MB，预览，自动裁边）。
- 确认：前端将 typed 文本/绘制 PNG dataURL/上传文件提交 `POST /api/v1/signing/signature-adoptions`（multipart 或 JSON；建议 multipart 字段：`kind`, `method`, `typed_text?`, `file?`）。
- 服务端：验证 kind/method；typed 用内置手写字体生成透明 PNG；drawn/upload 用 Pillow 验证尺寸与像素上限（≤2000×1000）、裁掉透明边距并留 8px、重编码 PNG、剥离元数据；存 `blobs` + `object_references` + `signature_assets`（每次采用为新行，`is_active=true`，同 kind 旧行置 false；部分唯一索引保证一个 active）；写 `recipient.signature_adopted`（method、asset_id、sha256，不写字节）；返回资产预览 URL/元数据。
- 采用后：所有同 kind 字段显示该签名；点击“更改”可重新采用（生成新资产/事件，旧资产保留供审计，完成 PDF 使用 active 版本）。
- 签名字段的“完成”状态 = 该 kind 存在 active 资产；即使用户未逐个点击签名字段，只要采用过即视为可渲染（符合 DocuSign 体验）。

### 5.6 字段填写规则

| 类型 | 交互 | 草稿保存值 | 完成校验 |
| --- | --- | --- | --- |
| signature / initial | 只读展示已采用资产；点击未采用则弹采用弹窗 | 不存值，完成时引用 active asset | 必须有 active asset |
| date | 只读文本，显示“完成时自动填入”或实时收件人时区日期 | 不存 | 服务端写入 `YYYY-MM-DD`（收件人时区，默认工作区时区；存 ISO 时间用于证据） |
| text | 单行输入 | 字符串 | 必填：trim 后非空；maxLength；pattern 匹配 |
| email | 单行输入（inputmode=email） | 字符串 | 必填 + 合法邮箱 + maxLength |
| number | 单行输入（inputmode=decimal） | 数字字符串/数值 | 必填 + 可解析数字 + min/max |
| checkbox | 勾选 | bool | 必填：true |
| radio | 单选组（同 group_key 的选项字段作为组渲染；数据模型仍每项一行，选中的有值） | 选中项字段 ID/值 | 组必填：组内恰有一个被选中 |
| dropdown | 原生/自定义下拉（可访问） | 选项值 | 必填：值 ∈ options |
| approver 动作 | 审批面板：意见 textarea（≤1000）；“同意并完成”/“拒绝”（原因必填） | 意见草稿 | 同意：decision=approved；拒绝转 Decline 流程 |

- 输入中文不触发快捷键冲突；Enter 在文本字段跳到下一字段（textarea 除外）；Tab 顺序遵循 `tab_order`。
- **实时校验**：失焦校验 + 提交前全量校验；错误显示在字段旁与字段清单；错误文案具体（如“请输入有效邮箱地址”“此字段必填”）。
- **只读/预填**：`readonly=true` 显示值不可改；`default_value` 在发送时若字段无值即作为初始值显示；发件人预填值不作为收件人输入证据。
- **日期时区**：收件人时区优先取签署会话浏览器 `Intl.DateTimeFormat().resolvedOptions().timeZone` 上报，服务端校验 IANA 名称合法性并存入收件人字段/会话，默认工作区时区。

### 5.7 暂存并退出（Finish Later）

- 点击“暂存并退出”：先本地校验不阻塞（允许未完成）；`PATCH /api/v1/signing/values` 提交 `{values:{field_id: value}, idempotency_key}`；服务端只接受当前收件人、可编辑、非签名字段值并校验类型（非法则 422，不保存该项）；写 `envelope_field_values`，写 `recipient.finish_later` 事件（payload: saved_count）；释放编辑锁；前端显示“已保存，可从原邮件链接继续”并允许关闭。
- 再次进入：上下文返回已保存值并回填；若之前已采用签名仍有效。
- 节流：前端自动本地防抖保存不作为证据；只有显式“暂存并退出”或完成时写事件。R1 不提供自动服务端草稿同步（除暂存与完成）。

### 5.8 完成签署事务（核心）

**请求**：`POST /api/v1/signing/complete`，头 `Idempotency-Key`，体 `{values?: {...}, attest: true}`（以服务端已保存值 + 本次提交值为准，本次提交在事务内先保存再校验）。

**步骤（一个事务）**：

1. 由签署会话解析收件人/信封；`SELECT envelope FOR UPDATE`；`SELECT recipient FOR UPDATE`。
2. 状态校验：会话有效、信封 `status in (sent, delivered)`、收件人 `status in (sent, viewed)` 且 `routing_order == current_order`；否则 409/423（幂等重放除外，见 6）。
3. 安全前置：若配置了访问控制，会话必须 `auth_passed_at` 非空；必须 `consented_at` 非空且披露版本/哈希匹配；否则 403 `auth_required` / `consent_required`。
4. 合并保存本次 `values`（仅属于该收件人的可编辑字段；非法字段 ID 或归属错误 → 422 `invalid_field_value`，不泄露他人字段信息）。
5. 校验全部字段（按 5.6 表）：必填、类型、格式、选项；Approver 需 decision。收集 `errors[]`，任一失败 → 422 `validation_failed`，事务回滚（包括本次 values 不保存；草稿值保留上一次成功暂存）。
6. 写入/更新值：`envelope_field_values`；date 写入服务端日期（`value` 存 ISO date 字符串，payload 记时区）；签名/首字母不写文本值，完成渲染时引用 active asset。
7. 若 Approver：写 `approval_decision='approved'` 与 `approval_comment`；`recipient.completed` 事件 payload 含 `approval:{decision:"approved"}`。
8. 收件人：`status=completed`、`completed_at=now`；写 `recipient.completed` 事件（payload：fields_count、signature_methods 摘要或 asset ids）。
9. 释放编辑锁；`refresh_delivered` 视情况（此时若有后续组 pending 则不满足 delivered）。
10. `advance`：
    - 若仍有未完成必办：激活下一组（邀请入队 + `recipient.invited` 事件）；返回 `envelope_status`（`sent`/`delivered`）。
    - 若全部必办完成：CC 全部置 `completed`（最终副本随产物就绪后由任务发送）；`envelope.status=completed`、`completed_at=now`；追加 `envelope.completed`；追加 `evidence.finalized`（payload：`{event_count_before, finalized_at}`；随后 `evidence_head_hash = finalized.hash`、`evidence_finalized_at=now`）；写 `jobs(generate_artifacts)`；**完成通知与 CC 最终副本由产物任务就绪后入队（见 6.6）**；返回 `completed`。
11. 写幂等记录（key + scope + response 摘要）与 `audit_logs`（可省，事件已记）；提交。
12. 响应：`{recipient_status:"completed", envelope_status, completed_at?, artifacts_status:"generating"|"ready"?, idempotent_replay:false}`。

**幂等重放**：同一 `Idempotency-Key` 且收件人已 completed → 返回 200，首次响应体 + `idempotent_replay:true`；不同 key 对已完成收件人 → 409 `recipient_already_completed`。24 小时内有效（`idempotency_keys`）。

**失败示例**：必填缺失 → 422 `{code:"validation_failed", errors:[{field_id, code:"required", message}]}`；状态过期 → 409 `envelope_state_changed` 并提示刷新。

### 5.9 拒绝与审批拒绝

- **Signer 拒绝**：`POST /api/v1/signing/decline` 体 `{reason}`（trim 后 10–500 字；<10 或空 → 422 `decline_reason_required`）。事务锁信封；校验收件人为当前轮次必办且 `sent/viewed`；置收件人 `declined`、`declined_at`、`decline_reason`；信封 `declined`、`decline_reason`、`declined_by_recipient_id`、`completed_at` 不设；其余 `pending/sent/viewed` 收件人（含 CC）置 `cancelled`；其令牌全部撤销；已完成收件人保留 completed 与只读完成页（在 declined 信封下只读页不提供文档，仅状态说明）；追加 `recipient.declined`、`envelope.declined`；通知发件人 + 已完成收件人（不含拒绝人？R1 也通知发件人与已完成参与人；拒绝人页面确认即可）；释放锁；提交。
- **Approver 拒绝**：同路径，原因必填；写 `recipient.declined` payload `{role:"approver", reason}`；`approval_decision='denied'`；`envelope.declined`。
- 终态后：任何完成/拒绝/更正/作废请求返回 409 `envelope_terminal`；签署入口显示拒绝说明页。不可恢复。

### 5.10 只读访问（已完成收件人 / CC）

- **已完成 Signer/Approver（信封未完成）**：入口显示“您已完成，等待其他参与人”状态页，不展示文档、不提供下载、拒绝任何写接口（409 `recipient_already_completed`）。
- **信封 `completed` 后的已完成 Signer/Approver 与 CC**：使用原链接进入只读完成页，展示完成时间与下载按钮（合并 PDF、完成证书；产物未就绪时展示“生成中”并提供刷新/重试）。仍需通过访问控制（若配置）验证后才可查看/下载；同意记录不重复要求。
- **CC 当前副本（信封进行中且 CC `sent`）**：入口校验令牌与访问控制（若该 CC 配置了访问码/OTP）后直接进入只读副本页，不要求披露同意、无字段、无签署动作；仅可查看当前文档（Canvas 渲染，不提供原文件下载）；页面提示“最终版本将在全部签署完成后提供”。此访问不改变 CC 状态，不写 `recipient.viewed`（避免与必办“已查看”口径混淆），仅写 `audit_logs(cc.copy_viewed)`。
- **终态 `declined/voided/expired`**：所有入口仅显示终态说明与时间/原因摘要，不提供文档访问与下载。
- 产物访问通过 `/api/v1/signing/artifacts/{kind}`（签署会话鉴权，校验收件人已完成或 CC）或控制台 `/api/v1/envelopes/{id}/artifacts/{kind}`；不暴露对象存储直链。下载行为写 `audit_logs(artifact.downloaded)`。

### 5.11 单标签编辑锁与并发

- 进入可签署状态且完成访问控制/同意后，前端调用 `POST /api/v1/signing/lock` 获取锁（`signing_sessions.lock_expires_at=now+lock_minutes`）；成功则可编辑；已有其他会话持锁 → 423 `recipient_lock_held` + `locked_until`，当前标签只读并显示“已在其他标签/窗口打开”+“接管”按钮（接管需确认，原会话变只读）。
- 心跳：每 60 秒 `POST /api/v1/signing/lock/heartbeat` 续期；页面隐藏/关闭时 `navigator.sendBeacon` 释放（失败则 30 分钟自然过期）。
- 完成/拒绝/暂存退出时释放锁。
- `PATCH /values`、`complete`、`decline` 均要求调用方持有当前编辑锁；无锁或锁已过期返回 423 `recipient_lock_held`（需重新获取/接管）；提交版本冲突返回 409 `version_conflict`，前端刷新上下文。

### 5.12 移动端与可访问性

- 375px 宽：无横向滚动；工具栏可折叠；字段面板底部抽屉高度 ≤70vh；签名字段点击区域 ≥44px；签名画布 `touch-action:none` 防误滚动。
- 键盘：所有弹窗焦点捕获、Esc 关闭（采用签名弹窗 Esc 需确认放弃）；可见焦点环；错误用 `aria-live` 播报；颜色不作为唯一状态标识。

---

## 6. FD-05 证据链与完成产物

### 6.1 事件写入规则

- 事件仅在信封 `sent` 及之后产生；每条事件 `seq = 当前信封最大 seq + 1`，写入时必须持有信封行锁（`SELECT ... FOR UPDATE`），保证串行与连续。
- `occurred_at` 由应用取 UTC 时间，序列化为毫秒 ISO-8601 `YYYY-MM-DDTHH:mm:ss.sssZ`。
- `payload` 规范化 JSON（RFC 8785）后计算哈希；载荷字段只放必要证据，不放秘密/图片字节。
- 事件一旦插入不更新、不删除；DB 权限与应用层双重禁止；`envelope_events` 只追加到 `evidence.finalized` 为止。

### 6.2 事件目录（R1）

| type | 触发 | actor | payload 关键字段（非穷尽） |
| --- | --- | --- | --- |
| `envelope.sent` | 发送事务首条 | sender | `sent_at, expires_at, routing_mode, snapshot_hash, disclosure:{version_id,sha256}, document_count, recipient_count` |
| `recipient.invited` | 发送/推进/更正激活 | system/sender | `recipient_id, role, routing_order, auth_method` |
| `recipient.copy_sent` | CC 轮次到达，当前副本入队 | system | `recipient_id, routing_order, stage:"current"`（最终副本阶段在链封存后，只记通知与审计） |
| `recipient.auth_passed` | 访问码/OTP 通过 | recipient | `recipient_id, method, session_id` |
| `recipient.auth_failed` | 凭证错误 | recipient | `recipient_id, method, attempt`（不含输入） |
| `recipient.auth_locked` | 达到失败上限 | system | `recipient_id, locked_until` |
| `recipient.viewed` | 首次查看文档 | recipient | `recipient_id, ip, user_agent`（IP/UA 是否只放事件？是；会话也存） |
| `recipient.consent_accepted` | 同意披露 | recipient | `recipient_id, disclosure_version_id, body_sha256` |
| `recipient.signature_adopted` | 采用签名/首字母 | recipient | `recipient_id, kind, method, asset_id, asset_sha256` |
| `recipient.finish_later` | 暂存退出 | recipient | `recipient_id, saved_count` |
| `recipient.completed` | 完成自己动作 | recipient | `recipient_id, field_count, signature_asset_ids?, approval?` |
| `recipient.declined` | 拒绝 | recipient | `recipient_id, role, reason, approval?` |
| `recipient.cancelled` | 因拒绝/作废/到期/更正删除 | system/sender | `recipient_id, reason_code` |
| `envelope.resent` | 手动重发 | sender | `recipient_ids, source:"manual"` |
| `envelope.reminder_sent` | 自动提醒 | system | `recipient_ids, reminder_count, max_reminders` |
| `envelope.delivered` | 首次满足全员查看 | system | `delivered_at`（同一信封最多一次） |
| `envelope.correction_started` | 开始更正 | sender | `resume_status` |
| `envelope.corrected` | 保存更正 | sender | `changes:[{recipient_id, before:{...}, after:{...}}]`（邮箱记录哈希或脱敏？证据需可读，记录新邮箱明文可以接受，证书本身已含邮箱；旧邮箱也属证据）、`added_recipient_ids` |
| `envelope.correction_cancelled` | 放弃/超时 | sender/system | `reason:"manual"|"timeout"` |
| `envelope.voided` | 人工作废 | sender | `reason_code:"sender_voided", reason` |
| `envelope.expired` | 到期 | system | `expired_at, previous_status` |
| `envelope.completed` | 全部必办完成 | system | `completed_at, completed_recipient_count` |
| `evidence.finalized` | 完成事务最后一条 | system | `event_count_before, finalized_at`；写入后 `evidence_head_hash = 本条 hash`，不再追加事件 |

### 6.3 哈希链算法

```
prev_hash = "0"*64             # seq = 1
canonical = RFC8785(payload)   # UTF-8 bytes
payload_hash = hex(SHA256(canonical))
input = prev_hash + "|" + str(seq) + "|" + type + "|" + occurred_at + "|" + payload_hash
hash = hex(SHA256(input.encode("utf-8")))
```

- 响应与校验使用小写十六进制；`occurred_at` 必须按 6.1 毫秒格式。
- 校验：按 seq 升序重算；检查 seq 从 1 连续、`prev_hash` 等于上一条 `hash`、最后一条 `type == "evidence.finalized"`、最后一条 `hash == envelopes.evidence_head_hash`；若证书提供 `verification_code` 与文档/产物哈希，一并比对。
- 若校验失败：返回 `chain_valid:false`，指出首个异常 `seq` 与原因；不得返回伪造的“有效”。

### 6.4 合并 PDF 生成

- 输入：快照文档（按 `order_index`）、字段、完成值、active 签名资产、收件人姓名/时区。输出：单一 PDF（A4 或其他原页面尺寸不变）。
- 页眉：每页顶部叠加小号文字 `Envelope ID: <id>` 与 `Page <n> of <N>`（7pt，灰色 `#6B6459`）；若检测到内容密集，加 60% 不透明白色底衬；不改变页面尺寸/旋转/裁剪框。
- 字段渲染：
  - Signature/Initial：将 PNG 按字段矩形等比 contain 绘制（透明背景），保持宽高比；若资产为空（理论上不会）报错并重试。
  - Date/Text/Email/Number/Dropdown/Radio 选中值：ReportLab 字体（Noto Sans SC Regular/Medium）嵌入，自动缩小字号至适配矩形（最小 6pt），颜色近黑 `#171512`；文本不换行（溢出省略号并记录告警，不截断证据数据——值仍在表单数据与证书中）。
  - Checkbox：绘制勾选符号（矢量）于矩形内；未勾选且非必填留空。
  - 预填/只读字段：同样渲染（值来自 field value 或 default_value）。
- 页序：文档 1..n 顺序拼接；不插入空白页；保留原书签可选（P1）。
- 输出写入 `blobs`（内容寻址）；`envelope_artifacts(kind="combined_pdf")` 只插入一次。

### 6.5 完成证书（Certificate of Completion）

A4 纵向，边距 18mm；自动分页；页脚 `Envelope ID: <id> · Page X of Y · 本证书由契印系统自动生成`。结构：

1. **抬头**：`CERTIFICATE OF COMPLETION`（Fraunces/衬线大写，字距放大）与中文副标“电子签署完成证书”；右侧朱砂色印章图形（矢量，非位图素材）；下方细线。
2. **信封摘要**：Envelope ID、校验码（10 位大写字母数字，随机生成，DB 存哈希与证书一致）、主题、状态（已完成/已拒绝/已作废/已过期，均生成证书）、发件人（姓名/邮箱/工作区）、发送时间、完成/终止时间（UTC + 工作区时区）、到期时间、路由模式。
3. **文档清单**：序号、文件名、页数、字节数、SHA-256（可换行等宽字体）。
4. **收件人表**：姓名、邮箱、角色、顺序、验证方式、状态、首次查看、完成/拒绝时间、IP、User-Agent（截断 120 字符换行）；CC 标“已抄送”。
5. **签署与同意摘要**：披露版本/哈希/同意时间；每个签署人的采用方式（typed/drawn/uploaded）、资产哈希；审批决定与意见。
6. **事件时间线**：seq、时间（UTC）、事件（本地化名称+原始 type）、操作者、关键详情；完整不省略（长内容换行）。
7. **完整性声明**：哈希算法、公式简述、事件总数、链头 `evidence_head_hash`、封存时间、校验指引（`/verify` 与校验码）；声明“本证书证明系统记录，不构成对签名法律效力的独立鉴定；可靠电子签名/合格电子签名需符合适用法律及具备资质服务”。
8. **终止证书**：对 `declined/voided/expired` 也生成证书（状态、原因、拒绝人/作废人、事件线），用于留档；`kind="certificate_pdf"` 相同。

### 6.6 产物生成任务与失败处理

- 任务 `generate_artifacts` 在完成事务中入队；Worker 幂等键为信封 ID；若 `envelope_artifacts` 两个 kind 均已存在则跳过并直接触发完成通知（若尚未发）。
- 产物命名：`<信封标题净化前50字>-<EnvelopeID前8位>-signed.pdf`、`...-certificate.pdf`（`Content-Disposition` 提供中文文件名用 `filename*`）。
- 生成失败：记录 `audit_logs(artifact.failed, error_class)`；退避重试（30s/2m/10m/30m/2h，最多 5 次）；仍失败置 `jobs.status=failed`；信封详情显示“副本生成失败，点击重试”（发件人/管理员可触发 `POST /api/v1/envelopes/{id}/artifacts/retry`，新增幂等任务）；完成通知延后到产物就绪后发送（若失败则不发错误链接）。
- 产物就绪后：写 `notifications` 最终副本邮件（发件人 + 全部收件人；CC 最终副本）；展示在详情页与完成页。通知失败不回滚产物。
- 只读保全：产物记录与对象不可改；校验页核对 `envelope_artifacts.sha256` 与对象实际字节哈希一致。

### 6.7 校验页与 API

- 页面 `/verify`：输入 Envelope ID + 校验码（或粘贴证书中的校验码），点击校验。
- `POST /api/v1/verify` 体 `{envelope_id, verification_code}`（无需登录，限流 10 次/分钟/IP）：
  - 校验码用常量时间比较哈希；不匹配统一返回 404 `verification_failed`。
  - 成功返回：`envelope_id, status, completed_or_terminated_at, event_count, evidence_head_hash, chain_valid, first_invalid_seq?, artifacts:[{kind, sha256}]`；**不返回**姓名、邮箱、文档内容、标题（避免 PII 泄露）。
- 限流与失败写安全审计（聚合）。

### 6.8 审计日志（`audit_logs`）事件最小集

`auth.registered, auth.login_succeeded, auth.login_failed, auth.passkey_login, auth.passkey_failed, auth.logout, password.changed, trusted_device.added/removed, human_verification.issued/verified/failed, workspace.created, workspace.settings_updated, member.invited/joined/role_changed/removed, ip_rule.created/deleted, ip_blocked, envelope.created/draft_updated/deleted/sent/corrected/voided, signing.token_invalid, signing.consent_declined, signing.lock_acquired/taken_over, artifact.generated/failed, purge.queued/started/completed, demo_inbox.viewed, verification.failed`。每条含 `request_id, ip, user_agent, workspace_id?, actor, resource, result, metadata`。

---

## 7. FD-06 发送后操作

### 7.1 重发（Resend）

- 权限：发件人/Admin；信封 `sent/delivered`（`correcting` 不可重发，先保存/取消更正）。
- 目标：当前轮次未完成必办（`sent/viewed`）；可选定单个收件人或全部。
- 限频：同一收件人 60 秒内只能触发一次（`last_notified_at`）；超限 429 `resend_too_soon` + `retry_after`。
- 行为：旧令牌**不撤销**、不更换；重新渲染邀请/提醒模板并入队邮件；`last_notified_at=now`；追加 `envelope.resent` 事件（payload 含 recipient_ids）；写审计。不改变收件人状态/计数/提醒计划。

### 7.2 提醒（自动）

- 发送时若启用：`next_reminder_at = sent_at + first_reminder_days`，`reminder_count=0`；发件人可在草稿覆盖。
- Worker 每分钟：条件 `status in (sent, delivered) AND next_reminder_at <= now() AND reminder_count < max_reminders AND now() < expires_at`；加锁/条件更新防重复。
- 目标：当前轮次 `status in (sent, viewed)` 的必办收件人。入队提醒邮件（不要求重新验证；邮件链接沿用）。
- 每次执行 `reminder_count += 1`，`next_reminder_at = (count < max and now + interval_days < expires_at) ? now + interval_days : NULL`；追加 `envelope.reminder_sent` 事件；写通知记录。
- 更正保存后：重置 `reminder_count=0`、`next_reminder_at=now+first_reminder_days`（若启用且未过期），与 DocuSign“更正后重新计时”一致；手动重发不重置。
- 到 `expires_at`：到期任务优先，提醒任务条件 `now < expires_at` 不再触发。

### 7.3 到期（自动作废）

- Worker 每分钟：`status in (sent, delivered, correcting) AND expires_at <= now()`。
- 事务锁信封；置 `status=voided`、`void_reason_code=expired`、`voided_at=now`、`void_reason="签署请求已到期"`；`resume_status=NULL`；所有未完成收件人（含 CC、含 correcting 中新增）置 `cancelled`；撤销未完成令牌；追加 `envelope.expired`（`previous_status`）；通知发件人 + 所有未取消参与者（已完成收件人告知结果，未完成告知已过期；CC 告知已过期）；写审计。
- 已完成收件人状态保持 completed；入口显示过期说明，不提供文档。
- 到期为终态，不可更正/作废。

### 7.4 人工作废（Void）

- 入口：详情页“作废”；仅 `sent/delivered/correcting`；弹窗必填原因（10–500 字）并明确不可恢复；输入/确认。
- 事务：锁信封；状态校验；`status=voided`、`void_reason_code=sender_voided`、`void_reason`、`voided_at=now`、`resume_status=NULL`；未完成收件人 `cancelled`；撤销未完成令牌；追加 `envelope.voided`；通知发件人（回执）+ 已完成收件人 + 当前/未完成参与者（R1 通知所有未取消收件人，告知作废与原因为宜）；写 `audit_logs`；提交。
- `correcting` 中作废允许，直接终止。

### 7.5 受限更正（Correct）

**开始**：

- 允许状态：`sent/delivered`（非 `correcting`）；权限：发件人/Admin。
- 事务：锁信封；`resume_status=status`；`status=correcting`；`correction_started_at=now`；追加 `envelope.correction_started` 事件；写审计；提交。入口此后返回 423。

**更正模式允许的操作**：

- 修改未完成收件人（`pending/sent/viewed`）的 `name`、`email`、`routing_order`、`auth_method`；若改为 `access_code` 或重置访问码，可在本次更正提交新码。
- 新增收件人：**仅允许 CC 或无需签名字段的 Approver**（无字段）。R1 不支持在更正模式新增 Signer、放置/修改字段或将已有字段改归属。
- 删除未完成收件人（`pending/sent/viewed`）：置 `cancelled` 并撤销令牌；其名下字段随收件人级联移除（仅此情况允许字段减少，变更前后 ID 记入事件）；若删除后无必办收件人，保存时 422 `recipients_required`。
- 认证方式变化：邮箱变化、认证方式变化或重置访问码 → 旧令牌与服务端签署会话失效、`auth_fail_count/auth_locked_until/accessed_at` 清零、`viewed_at=NULL`；仅姓名/顺序变化 → 保留令牌与已通过验证状态。
- 禁止：修改文档（替换/增删/排序）、修改任何保留字段的布局/类型/归属/必填属性、修改已完成收件人、修改邮件主题/消息、修改披露版本。需要上述变更时走“作废并新建信封”。

**保存**：

- 请求 `PUT /api/v1/envelopes/{id}/correction`，带 `If-Match` 与 `changes`（完整目标收件人列表 + 新增项）。
- 校验：状态 `correcting`；仅允许字段；至少保留 1 个 Signer/Approver 且至少 1 个 Signer；已完成收件人（`completed/declined`）不可变；邮箱合法且同轮次同角色不重复；routingOrder 1..999；新增仅 CC/Approver 且不带字段；禁止请求体携带文档/字段/已完成收件人修改。
- 应用变化：先按上面规则更新/新增收件人；被删除者 `cancelled`；随后重算必办待办：
  - 若不存在未完成必办 → 直接执行完成封存流程（`advance` 的全员完成分支，写 `envelope.corrected` 后再写 `envelope.completed`、`evidence.finalized`）。
  - 否则取 `next_order = 未完成必办的最小 routing_order`；将 `status=pending` 且 `routing_order == next_order` 的必办置 `sent` 并发送邀请；此前为 `sent/viewed` 但新顺序大于 `next_order` 的未完成必办置 `pending` 并保留令牌（进入等待页）；新顺序等于 `next_order` 的已存在未完成必办应在保存前已是激活状态；新增 CC 在其顺序轮到时发副本，新增 Approver 按组激活。
  - 邮箱/认证方式变化者：状态先置 `pending`，若其顺序等于 `next_order` 则随即 `sent` 并发新邀请（新令牌）；否则保持 `pending`。
- 恢复状态：`resume_status` 仅在保存时用于状态约束；保存后按实际进度重算 `status`：无未完成必办 → `completed`（封存）；否则若存在 `pending/sent` 必办或未完成组 → `sent`（即使原为 `delivered`）；仅当所有未取消必办均 `viewed/completed` 时才为 `delivered`。`correction_started_at=NULL`、`resume_status=NULL`。
- 重置提醒：若提醒启用且 `now < expires_at`，`reminder_count=0`、`next_reminder_at=now+first_reminder_days`。
- 追加 `envelope.corrected` 事件（changes 含修改项 before/after、新增 ID、删除 ID 及删除字段 ID）；写审计；提交。

**取消**：

- `POST /api/v1/envelopes/{id}/correction/cancel`：`status=resume_status`、`correction_started_at=NULL`、`resume_status=NULL`；追加 `envelope.correction_cancelled`（reason=`manual`）；不重发、不重置提醒；提交。
- 超时：Worker 每分钟检查 `correcting` 且 `correction_started_at + correct_timeout_minutes <= now()` → 同取消，reason=`timeout`。

**并发**：更正期间其他写操作（重发/作废除外）拒绝；作废可执行（直接终态）；到期任务可执行。已打开签署页的收件人下一次心跳/保存返回 423 `envelope_correcting`，前端切到暂停页。

### 7.6 重发/更正/作废对令牌的影响矩阵

| 操作 | 已完成收件人令牌 | 未完成收件人令牌 | CC 令牌 |
| --- | --- | --- | --- |
| 重发 | 不变 | 不变 | 不变 |
| 更正-仅姓名/顺序变化 | 不变（只读） | 令牌不变；顺序后移则进入等待页 | 不变 |
| 更正-邮箱/认证方式变化 | 不适用（禁止改已完成） | 旧令牌撤销，生成新令牌 | 若改邮箱则同左 |
| 更正-删除收件人 | 禁止 | 撤销并 cancelled | 撤销并 cancelled |
| 作废/到期 | 保留但入口显示终态只读说明（不提供文档） | 撤销 | 撤销 |
| 拒绝 | 保留但入口显示终态说明 | 撤销；未完成者 cancelled | 撤销 |
| 完成 | 保留可只读下载产物（受访问控制） | — | 保留可只读下载产物 |

---

## 8. FD-07 通知

### 8.1 邮件模板

| 模板 key | 触发 | 收件人 | 主题（示例） | 正文要点 |
| --- | --- | --- | --- | --- |
| `invitation` | 激活邀请 | 当前组必办 | `{{sender.name}} 请你在《{{envelope.title}}》上签署` | 发件人、标题、到期时间、主按钮“查看并签署”、提示访问码/OTP 另行告知（若启用）、不要转发链接 |
| `reminder` | 自动提醒 | 当前组未完成必办 | `提醒：《{{envelope.title}}》等待你的处理` | 剩余到期日、按钮 |
| `copy_current` | 轮次到达 CC/当前副本 | 该轮 CC | `《{{envelope.title}}》副本（当前进度）` | 说明尚未完成、当前副本查看按钮 |
| `declined_sender` | 拒绝 | 发件人 | `《{{envelope.title}}》已被拒绝` | 拒绝人、原因、时间、终态说明 |
| `declined_participant` | 拒绝 | 已完成收件人 | `《{{envelope.title}}》签署已终止` | 原因摘要 |
| `voided` | 人工作废 | 发件人回执 + 未取消收件人 | `《{{envelope.title}}》已作废` | 原因、时间、链接失效说明 |
| `expired` | 到期 | 发件人 + 未取消收件人 | `《{{envelope.title}}》已过期` | 到期时间、需发件人重新发起 |
| `corrected` | 更正保存 | 受影响（新增/邮箱或认证变更/新激活） | `《{{envelope.title}}》签署信息已更新` | 变更摘要与新的行动按钮（旧链接失效时明确告知） |
| `completed` | 产物生成成功 | 发件人 + 全部收件人 | `《{{envelope.title}}》已完成签署` | 完成时间、下载合并 PDF/证书按钮（带身份访问控制）、CC 最终副本 |
| `member_invite` | 成员邀请 | 被邀请邮箱 | `{{workspace.name}} 邀请你加入` | 邀请链接（7 天有效） |

- 所有链接使用 `APP_BASE_URL`；签名链接 `/sign/enter/{token}`（token 仅出现在邮件与首次跳转，日志脱敏）。
- 邮件含纯文本与 HTML 双版本；HTML 内联样式、无外部图片/跟踪像素；品牌色与产品一致（纸白、墨黑、朱砂仅按钮）。
- 占位符严格转义（HTML escape、防止邮件头注入；主题去除 CR/LF）。
- 发送：Worker 渲染并入队 `notifications(queued)` → SMTP 发送成功记 `sent` + `provider_message_id`；失败重试 3 次（10s/1m/5m），最终 `failed`；详情页显示失败状态，发件人可重发。
- 大附件策略：R1 完成邮件不直接附 PDF，仅给安全链接（避免邮箱大小限制与证据外泄）；下载需通过入口验证（若配置访问控制）。

### 8.2 演示收件箱（仅 `DEMO_MODE=true`）

- 开发环境 `/app/demo-inbox`：按时间倒序列出最近 100 封系统邮件（收件人、主题、正文纯文本/HTML 预览、点击链接）；仅已登录的 Owner/Admin 可见；读取写 `audit_logs(demo_inbox.viewed)`。
- 不提供生产环境入口；`DEMO_MODE` 由环境变量控制且启动日志显著提示；UI 顶部显示“演示模式”标识。

---

## 9. FD-08 存储、清理与审计查询

### 9.1 Blob 写入与引用

- `put_blob(bytes, mime)`：计算 SHA-256；若 `blobs` 已存在直接返回；否则写对象存储（键 `blobs/<前2位>/<sha256>`，`Content-Type` 白名单），再插 `blobs`（先写对象后写元数据，失败由重试/清理兜底）；同 sha 并发插入用 `ON CONFLICT DO NOTHING`，对象写入幂等。
- 引用：`object_references(blob_sha256, owner_type, owner_id)` 唯一；删除引用后若该 blob 无引用，根据 owner 场景决定立即或宽限入 `purge_queue`。
- 引用类型：`envelope_document`（owner_id=document_id）、`signature_asset`（asset_id）、`envelope_artifact`（artifact_id）。

### 9.2 清理任务

| 来源 | 触发 | 宽限 | 动作 |
| --- | --- | --- | --- |
| 草稿超过 `draft_ttl_days` 未发送 | Worker 每日 | 直接软删（`deleted_at=now()`）并入队 | 写审计 `envelope.auto_deleted`；后续按软删清理 |
| 用户删除草稿 | 手动 | `purge_grace_days` | 到期后清理全部关联 blob/记录/字段/收件人；保留审计日志 |
| 终态信封超过 `retention_days` | Worker 每日标记（不自动清） | 存储页列出“可清理”，管理员确认后入队 | R1 不自动删除终态证据；手动清理需输入工作区名称确认；清文档/产物/签名资产，保留信封最小元数据（ID、状态、时间、哈希）与审计 |
| 无引用 blob（上传失败/异常） | Worker 每日 | 创建 >24h 且无引用 | 入队删除 |
| 过期元数据：sessions、webauthn_challenges、human_verifications、otp_codes、signing_sessions、idempotency_keys、notifications（>90 天） | Worker 每日 | 过期即清 | 仅删除元数据；不影响证据 |

- **清理执行**：`POST /api/v1/storage/purge` 体 `{confirm_name}` 必须等于工作区名称，且操作者 Owner/Admin；写 `purge.queued` 审计；返回队列项。Worker 处理 `purge_queue`：再次确认无有效引用 → 删除对象 → 删除 `object_references`/`blobs` 行（若允许）→ 标记 done；失败保留错误并重试（最多 5 次，状态 failed 可重试）。
- **安全**：清理只作用于本工作区；跨租户 ID 拒绝；不物理删除 `envelope_events`、`audit_logs`（终态信封最小证据保留）。

### 9.3 存储用量页

- 指标：对象总数、物理总字节、逻辑总字节（按引用汇总）、去重节省（逻辑-物理）、已用配额（R1 无硬配额，仅展示）、待清理队列数量/可回收字节、Top 10 信封占用、按类型分布（原文档/产物/签名资产）。
- 操作：刷新、查看队列、触发清理（二次确认输入工作区名）、查看最近清理审计。
- 计算开销：按 `blobs` 聚合与引用计数查询；R1 实时查询可接受；量大时缓存（P1）。

### 9.4 审计日志页

- 仅 Owner/Admin/Auditor；筛选：时间范围、操作者、动作类别、资源类型/ID、结果；游标分页（最近 100 条/页）；行展开显示 metadata（脱敏）。
- 结果不可编辑/删除；导出 CSV 为 P1。

---

## 10. FD-09 页面与视觉规范

### 10.1 设计方向：Editorial Notary（纸墨公证处）

- **气质**：像一份装帧考究的契约档案，而不是通用后台。纸白底、墨黑字、朱砂印章为唯一强调色；大字号衬线标题与精确的表格数字形成对比；充足留白；细线分隔代替厚重卡片阴影。
- **记忆点**：完成时的“落印”动效——朱砂方印从 1.15 倍轻压到 1.0 并带 0.5° 回正，随后状态文字由“签署中”翻转为“已完成”；全局品牌符号为方印 + 单字“契”。
- **禁止**：紫色渐变、玻璃拟态堆叠、无意义大圆角、通用 Inter/Arial 默认风、每页同一种卡片网格。

### 10.2 Design Tokens（CSS 变量）

```
--paper: #F4F0E8;        /* 页面底色 */
--surface: #FBF9F4;      /* 面板/单据 */
--surface-2: #EEE7DA;    /* 次级面板/悬浮 */
--ink: #171512;          /* 主文字 */
--ink-2: #4D473E;        /* 次级文字 */
--ink-3: #7C7467;        /* 弱文字/占位 */
--line: #D8D0C0;         /* 细边线 */
--line-strong: #B9AE9A;
--seal: #B53A2D;         /* 朱砂：完成/品牌强调/危险主行动 */
--seal-deep: #8A2A20;
--indigo: #1F3A4D;       /* 进行中/信息 */
--teal: #2F6B5E;         /* 已送达/成功 */
--amber: #A96A16;        /* 更正/即将到期 */
--muted: #8C8578;        /* 作废/停用 */
--focus: #1F3A4D;
--radius-sm: 2px; --radius-md: 4px; --radius-lg: 6px;
--shadow-paper: 0 1px 0 rgba(23,21,18,.06), 0 12px 32px -20px rgba(23,21,18,.25);
```

- 深色主题 R1 不提供（保持纸墨一致性）；后续可扩展“夜墨”主题，但需保持对比度。
- 状态色仅用于状态点、标签边线与小幅强调；正文与主按钮仍以墨色为主，主按钮墨黑底纸白字，朱砂用于“完成签署/落印/危险确认”等不可逆主行动与品牌印章。

### 10.3 字体与排版

- 标题：`Fraunces`（拉丁，光学尺寸/软衬线）+ `Noto Serif SC`（中文，600/700）；用于页面大标题、信封标题、证书抬头、完成状态。
- 正文/控件：`Noto Sans SC`（400/500/600）；数字用 `font-variant-numeric: tabular-nums`；等宽哈希用 `ui-monospace`/`JetBrains Mono`（仅哈希与 ID）。
- 字号阶梯：12 / 13 / 14 / 16 / 20 / 26 / 34 / 48；页面标题桌面 34–40，移动 26；正文 14–16；行高 1.5–1.65。
- 中文标点与中英混排：标题可加宽字距（0.02em–0.06em），避免全大写英文滥用。

### 10.4 布局与页面要点

- **全局外壳**：左侧 220px 竖向导航（墨黑底或纸白底 + 细线，品牌印章在顶部；当前项以朱砂短竖线标记）；顶部细条显示工作区切换、演示模式徽标、用户菜单；主内容最大宽 1280px，非居中卡片堆叠，而是“页头 + 主列 + 侧栏”编辑式栅格。
- **工作台首页**：页头大标题“今日待办，落印为凭”+ 日期；主行动“新建信封”墨黑大按钮；下方 4 格统计（进行中/等待他人/已完成/需处理）用大号衬线数字与细线分隔；最近信封表格；右侧“存储用量”窄栏与产品提示。背景纸纹 + 极淡的大号“契”字水印。
- **信封列表**：状态页签做成排印式下划线而非胶囊；表格行高 56px，悬停整行浅纸色；状态用色点 + 文字；空状态有手写感短句与“新建信封”按钮。
- **信封设计器**（核心页面）：
  - 顶部：返回、标题（可原位编辑）、保存状态（“已保存 14:32”/“保存中…”）、步骤锚点（文档/收件人/字段/检查）、主按钮“检查并发送”。
  - 左栏 280px：文档缩略列表（可排序）或收件人列表/字段面板（按当前步骤切换）。
  - 中间：PDF 纸页置于浅灰纸台（`#E6DFD2`）上，带轻微投影；顶部工具条缩放/页码/预览收件人切换。
  - 右栏 300px：属性面板（字段属性或收件人属性）；空态给出下一步提示。
  - 字段在页面上以半透明朱砂/靛蓝描边块显示，标签贴在块上方；选中时出现四角手柄与删除按钮；必填用朱砂小点。
  - 步骤可采用单页四区切换（非强制线性），左栏顶部显示 4 步进度；发送前检查以侧滑抽屉列出通过/警告/错误项，点击定位。
- **签署页**：去掉控制台侧栏；顶部细条仅品牌印章 + 信封标题 + 进度（“第 2 位 / 共 3 位”不暴露其他收件人姓名）；文档区占比 ≥ 62%；右侧字段卡片按 `tab_order` 排列，当前字段高亮；底部行动栏固定（纸白磨砂不透明 + 上边线）：左侧“暂存并退出”与“拒绝”文本按钮，右侧墨黑“完成签署”与朱砂小印章提示；完成弹窗再次确认“签署即代表你同意以上内容”，确认按钮为朱砂。
- **信封详情**：页头大标题 + 状态大字（衬线）；左侧收件人进度用竖向“路线图”表示轮次（同序号并排节点，完成节点盖朱砂小圆印，当前节点靛蓝呼吸点，未到节点空心）；右侧操作区（重发/更正/作废/下载）；下方文档卡片 + 时间线（左侧细竖线 + 时间点 + 事件文本，最新在上）；只读预览可点开 PDF。
- **完成证书**：网页内嵌 PDF 预览；下载按钮主次分明；校验码用等宽字展示并支持复制；顶部“落印”动效。
- **登录/注册**：左右分栏；左侧大号衬线标语“每一笔签署，都有据可查。” + 印章图形与细线装饰；右侧纸面表单；可信浏览器入口置于表单上方，带钥匙/指纹图标与用户姓名；真人验证嵌入在提交前。
- **动效**：页面进入 240ms 淡入 + 12px 上移，子项 40ms 错峰；弹窗 160ms；按钮按下 120ms；落印 420ms；`prefers-reduced-motion` 时全部改为无位移淡入。

### 10.5 组件与可访问性

- 基础组件：Button（primary/seal/ghost/text/danger）、Input/Textarea/Select/Checkbox/Radio、Field wrapper（label+help+error）、Dialog/Drawer、Popover、Toast、Tabs、Table、Badge/StatusDot、Timeline、ProgressRail、EmptyState、ConfirmDialog、CopyButton、FileDropzone、PdfViewer、SignaturePad。
- 焦点：`:focus-visible` 2px `--focus` 外描边 + 2px 偏移；弹窗焦点陷阱与返回触发元素；Toast `role=status`，错误 `role=alert`。
- 触控目标 ≥44×44px；文本对比度 ≥4.5:1，大号文本 ≥3:1；状态不能仅靠颜色。
- 响应式断点：`<640` 移动、`640–1023` 平板、`≥1024` 桌面、`≥1440` 宽屏；设计器与签署页在 `<1024` 改为抽屉/单栏。

---

## 11. 错误码与 HTTP 映射（摘要）

| HTTP | code | 场景 |
| --- | --- | --- |
| 400 | `invalid_request` | 参数格式错误 |
| 401 | `unauthenticated` / `invalid_credentials` / `trusted_device_failed` | 未登录、登录失败、可信设备失败 |
| 403 | `forbidden` / `ip_blocked` / `auth_required` / `consent_required` / `human_verification_required` | 权限/策略拦截 |
| 404 | `not_found` / `verification_failed` | 跨租户或不存在；校验码错误 |
| 409 | `version_conflict` / `envelope_not_draft` / `envelope_invalid_state` / `envelope_terminal` / `recipient_already_completed` / `artifact_not_ready` | 状态与并发冲突 |
| 422 | `validation_failed` / `invalid_pdf` / `pdf_password_protected` / `invalid_settings` / `decline_reason_required` | 业务校验失败（含 `errors[]`） |
| 423 | `envelope_correcting` / `auth_locked` / `recipient_lock_held` | 资源被锁定/暂停 |
| 429 | `rate_limited` / `resend_too_soon` | 限流；附 `Retry-After` |
| 500 | `internal_error` | 未预期错误（带 requestId，不泄露堆栈） |

所有错误响应体见 ARCH 6.1 Problem Details；`code` 稳定可供前端分支；`detail` 可本地化但服务端返回中文基础文案。

---

## 12. FD-10 验收用例与追踪矩阵

### 12.1 关键验收用例（E2E 必做）

| 用例 | 场景 | 关键断言 |
| --- | --- | --- |
| E2E-01 | 注册 → 登录 → 创建信封（2 份 PDF 含旋转页）→ 2 收件人并行 → 放置全部字段 → 发送 | 状态 `sent`；两封邀请；事件 seq 连续；`snapshot_hash` 非空 |
| E2E-02 | 顺序/并行/混合路由（含 CC 与仅 CC 轮次） | 各轮次通知时机、状态迁移、`delivered/completed` 正确；CC 不阻塞 |
| E2E-03 | 签署人访问码错误 5 次 → 锁定 → 等待/重置后成功 → 同意披露 → 采用绘制签名 → 填写校验错误 → 修正 → 完成 | 失败/锁定/通过事件；422 字段错误；完成后 PDF 含签名且值正确 |
| E2E-04 | Finish Later → 新开浏览器重新进入 → 值回填 → 完成 | 草稿值保存；事件 `finish_later`；只读请求正常 |
| E2E-05 | 并行组一人拒绝（原因必填） | 信封 `declined`；另一人取消且链接失效；通知；证书含原因 |
| E2E-06 | 发送后更正（改邮箱/顺序/新增 CC）→ 旧链接失效/新链接可用 → 恢复 | 更正期间 423；事件 before/after；旧令牌撤销；提醒重置 |
| E2E-07 | 人工作废、到期自动作废 | 终态；链接失效/说明页；`void_reason_code` 正确；只读证据保留 |
| E2E-08 | 自动提醒（测试时钟或可配短周期）+ 最大次数 | 仅当前组未完成必办收到；次数上限后停止；事件记录 |
| E2E-09 | 完成 → 合并 PDF + 证书 → 下载 → `/verify` 校验 → 篡改事件后校验失败 | 产物字节哈希稳定；链校验通过/失败定位 |
| E2E-10 | 可信浏览器：绑定 → 退出 → 一键登录；换指纹/Cookie 失效；撤销设备 | 免密成功；失效回退；签署仍要求访问码/OTP |
| E2E-11 | 修改密码、吊销其他会话、改密后旧会话失效 | 当前会话保留，其余 401 |
| E2E-12 | RBAC 权限矩阵与跨租户访问 | 各角色允许/拒绝符合 2.1；跨租户 404 |
| E2E-13 | IP 黑白名单：预览封禁自己 → 确认 → 拦截 → 删除规则恢复 | deny 优先；仅控制台生效；签署链接不受影响 |
| E2E-14 | 存储：上传重复 PDF 去重 → 删草稿 → 宽限期后清理 | 物理字节只存一份；队列状态；清理需确认；审计完整 |
| E2E-15 | 移动端视口签署全流程（375×812） | 无横向滚动；字段/签名/完成可用；触控目标达标 |
| E2E-16 | 完成产物生成失败注入 → 重试成功 | 信封保持 completed；重试后产物/通知补齐；无误完成状态 |

### 12.2 追踪矩阵（BRD/PRD → FD）

| 需求 | 功能设计 | 验收 |
| --- | --- | --- |
| BG-01 / ENV-01~11 | FD-03 全部 | E2E-01、E2E-02 |
| BG-02 / SIGN-01~13 | FD-04 全部 | E2E-03、E2E-04、E2E-15 |
| BG-03 / ENV-13~17 | FD-03 路由、FD-06 | E2E-02、E2E-05~08 |
| BG-04 / CERT-01~05 | FD-05 | E2E-09、E2E-16 |
| BG-05 / AUTH-01~05、WS-01~03、AUD | FD-01、FD-02、FD-08 | E2E-10~13 |
| BG-06 / OPS-01~02 | ARCH 10–11、FD-08 | 部署冒烟（compose up + 主流程） |
| BG-07 / STO-01~03、WS-04 | FD-02、FD-08 | E2E-08、E2E-14 |

---

## 13. 待确认与版本记录

### 13.1 需要在开发前确认的细节

1. R1 更正范围已按“受限模式”起草：**不新增 Signer、不改文档/字段；仅修改/删除未完成收件人，新增 CC 或无字段 Approver**（BRD 5.2、PRD 3.1/4.2/5.4、ARCH 5.6 已同步）。请确认是否接受。
2. 自动提醒默认值：采用“开启，首次 3 天、间隔 3 天、最多 3 次”（与 DocuSign 新账号默认接近）；是否接受？
3. 完成邮件仅提供安全链接不直接附 PDF（R1）；是否接受？
4. 模板、嵌入签署、DOCX 转换均排 R2；是否接受？
5. 项目名、容器/网络命名与端口待确认（见 BRD Q-01~Q-05）。

### 13.2 版本记录

| 版本 | 日期 | 变更摘要 | 状态 |
| --- | --- | --- | --- |
| v0.1 | 2026-12-19 | 首版：身份安全、参数、构建与路由、签署仪式、证据产物、发送后操作、通知、存储、页面规范、验收与错误码 | 待评审（历史基线） |
| v1.0 | 2026-12-20 | 阶段一功能修订汇总：角色/权限/step-up、字段门槛与配色、签署免手写自动签名、阅读附件/扫描、查看申请与交接、PDF 数字签名/证据包、审计链/锚定/留存/报表、操作手册 | 阶段一完成 |
