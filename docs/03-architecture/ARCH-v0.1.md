# 契印电子签名系统 · 架构设计说明书（ARCH）

| 项目 | 内容 |
| --- | --- |
| 文档编号 | QIYIN-ARCH-001 |
| 版本 | v1.0（v0.1 基线 + 阶段一架构更新） |
| 日期 | 2026-12-20（v0.1：2026-12-19） |
| 状态 | **阶段一已完成并验收**；当前实现架构以本文件「v1.0 当前架构更新」为准 |
| 上游文档 | `docs/01-business/BRD-v0.1.md`、`docs/02-product/PRD-v0.1.md` |
| 下游文档 | `docs/04-functional/FD-v0.1.md` |

## 0. v1.0 当前架构更新（2026-12-20）

### 0.1 运行拓扑

- 8 容器：`web`（Nginx 静态站点 + 反代）、`api`（FastAPI）、`worker`（同后端镜像 `python -m app.worker`）、`db`（PostgreSQL 19）、`minio`（MinIO 对象存储）、`mail`（Mailpit，开发捕获）、`gotenberg`（DOCX→PDF，仅内网）、`clamav`（附件病毒扫描，仅内网）；网络 `wkbd10-esign-net`。
- 存储桶：主内容桶 `qiyin`（内容寻址）+ 审计锚定桶 `<bucket>-audit-anchors`（Object Lock / GOVERNANCE 3650 天）。
- API 启动前自动执行 Alembic `upgrade head`（head `0013_reading_attachments`，空库 45 张表）；Nginx 对入口 HTML 禁缓存并修正 `.mjs/.wasm` MIME。

### 0.2 代码模块与端点（当前实现）

- 后端 `backend/app/routers/`：`auth`、`invites`、`misc`（成员/工作区/披露/IP/审计/锚定/存储/验证/CA/证据包/演示收件箱）、`config`（配置中心与管理描述符、消息服务）、`envelopes`（信封/文档/字段/发送/更正/阅读附件/法律保全/产物重试）、`signing`（签署仪式/OTP/step-up 上下文/完成/拒绝/附件/查看/阅读附件/前序预览）、`access`（查看申请/审批/交接/参与列表）、`templates`、`comments`、`developer`（API Key/Webhook/公共 API/嵌入）、`reports`、`retention`、`webauthn`。
- 领域服务/模块：`envelope_service`（路由推进/完成/作废/更正/通知）、`evidence`、`pdf_service`、`pdf_signing`（PDF 追加证书 + CMS 签名 + OpenSSL 验签）、`worker`（任务调度）、`config_service`、`permissions`、`access_service`、`member_service`、`retention_service`、`store_crypto`、`mail`、`human_verification`、`sms_service`、`webhook_sender`、`ca_service`（自建 CA 签发/轮换/签名包）。
- 模型新增（相较 v0.1）：`EnvelopeReadingAttachment`、`EnvelopeAccessRequest`、`AuditAnchor`、`CaKey`、`StepUpToken(level)`、`ConfigRevision`、`SystemConfig`、`IntegrationSetting`、`DisclosureVersion`、`Invite`、`PasswordResetToken`、`WebhookEndpoint/Delivery`、`ApiKey`、`Notification`、`RecipientAttachment`、`Template`、`Comment`、`Report/Retention` 相关结构等（以迁移 `0003`–`0013` 为准）。
- 前端 `frontend/src/pages/` 新增：`TemplatesPage`、`AccessRequestsPage`、`AccessReviewPage`、`ReportsPage`、`DeveloperPage`、`ManualPage` 等；`AppShell` 分组侧栏（五组按角色排序、折叠持久化、深链与移动端复用）；`StepUpProvider` 统一处理 403 `step_up_required`/`step_up_strong_required` 弹出再认证并重试；`main.tsx` 入口版本探测安全刷新。

### 0.3 关键机制更新

- **身份与再认证**：可信浏览器 + WebAuthn Passkey 双轨；step-up 令牌绑定用户与会话、仅存 SHA-256、默认 10 分钟、`password`/`strong` 两级；强再认证用 WebAuthn 断言；高风险操作（所有权转让、留存执行、审计导出）要求 strong。
- **权限**：配置驱动 13 权限点矩阵（`permissions` 段），owner 恒全部；`/auth/me.permissions` 派生布尔标志；路由/服务端统一 `require_permission_ctx`；成员停用/移除触发凭证吊销。
- **查看权限**：`access_service.visibility_clause` 控制列表/详情/下载/评论/模板/API；交接人权限仅在原发起人非在职时生效；查看申请通过邮件令牌与站内审批，批准授予临时查看时限。
- **证据与锚定**：`envelope_events` 哈希链 + 审计日志数据库级仅追加触发器与工作区哈希链；外部 Object Lock 锚定（Worker 每 5 分钟/手动）；独立证据包 ZIP + 自建 CA 对 manifest 与合并 PDF 签名。
- **异步 Worker**：产物生成（含证书/PDF 数字签名/自动电子签名回退）、DOCX 转换、ClamAV 附件扫描、Webhook 投递、邮件/OTP、提醒、到期作废、更正超时、留存自动清理（每 30 分钟）、审计锚定（每 5 分钟）。
- **配置与消息服务**：`config/default-config.json` 唯一真源（35 features / 36 params / 847 copy / 10 fieldDefinitions / 7 displayRules / dataMappings / permissions）；管理 API + 配置中心 UI；SMTP/阿里云 PNVS 敏感配置独立 `integration_settings`（AES-256-GCM，AAD 隔离、脱敏回显、不进公开配置/恢复默认），Worker 每批读取生效配置。
- **部署与生产前提**：`APP_ENV=production` 校验 SECRET_KEY/HTTPS/Cookie/HTTP-only/真实 SMTP/`APP_ENC_KEY`；WebAuthn 需稳定 HTTPS 域名；备份/恢复脚本保留；多实例部署前需将内存限流迁移共享存储（列 R5）。

## 1. 架构目标与约束

1. **正确性优先**：路由推进、完成、作废、更正必须在单个数据库事务内保持信封一致性；证据事件只追加。
2. **模块化单体**：R1 用“模块化单体 + 独立 Worker”交付，避免过早微服务化；按领域边界组织代码，保留拆出通知/PDF 服务的可能。
3. **证据不可变**：发送快照、终态产物、事件链写入后不可更新；对象存储内容寻址。
4. **安全默认**：私有对象、最小权限、令牌只存哈希、租户隔离、CSRF/XSS/SSRF 防护、限流、审计。
5. **本地一体化**：`docker compose up` 即可运行完整系统；不依赖外部 SaaS（真人验证/邮件/对象存储均提供本地适配器）。
6. **可演进**：R2 的模板、嵌入签署、Webhook、DOCX 转 PDF 作为新适配器/新模块接入，不推倒 R1。

### 1.1 技术栈（R1）

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 控制台前端 | React + TypeScript + Vite | SPA；React Router 数据路由；TanStack Query；Zustand（仅设计器本地态）；React Hook Form + Zod |
| 样式与组件 | Tailwind CSS v4 + 自定义 Design Tokens + Radix Primitives | 无通用 UI 套件默认皮肤；Radix 仅提供可访问行为 |
| 字体 | Fraunces（拉丁标题/数字）+ Noto Serif SC（中文标题）+ Noto Sans SC（正文） | 自托管 woff2 子集，避免运行时外网字体请求 |
| PDF 前端 | PDF.js（`pdfjs-dist`） | 仅渲染 PDF；Canvas + 文本层；字段覆盖层为独立绝对定位 DOM |
| 动效 | Motion（React） | 仅用于关键转场与印章完成动效，尊重 `prefers-reduced-motion` |
| API | Python（最新稳定版）+ FastAPI + Uvicorn + Pydantic v2 | 自动生成 OpenAPI 3.1；`/api/v1` 版本化 |
| 数据访问 | SQLAlchemy 2（async）+ asyncpg + Alembic | 仓储适配器封装；迁移版本化 |
| 后台任务 | 同代码库 Worker 进程 + PostgreSQL 任务表（`FOR UPDATE SKIP LOCKED`） | R1 不引入 Redis/Celery；至少一次执行 + 幂等 |
| 数据库 | PostgreSQL（最新稳定版） | 事务、JSONB、RLS 纵深防御、全文/模糊检索（简单 `ILIKE` + 索引） |
| 对象存储 | MinIO（本地，S3 兼容）；生产可换 S3 | 内容寻址键；桶私有；预签名/流式下载 |
| 邮件 | Mailpit（开发捕获）；生产 SMTP Provider | 端口/适配器可替换 |
| PDF 后端 | pikepdf + ReportLab + pypdf；Pillow（签名资产） | 覆盖层生成与合并；字体嵌入；不依赖 AGPL 库 |
| 认证 | 服务端会话 Cookie；Argon2id（`argon2-cffi`）；WebAuthn（`py_webauthn` 或等价库）；自研/开源真人验证适配器 | 会话不透明令牌；WebAuthn 用于可信设备免密 |
| 反向代理/静态 | Nginx（稳定版） | 同源托管 SPA、反代 `/api`、安全响应头、上传大小限制 |
| 测试 | pytest + pytest-asyncio + httpx；Vitest + Testing Library；Playwright（TypeScript） | 真浏览器 E2E 为主验收 |
| 日志 | structlog（JSON） | 请求 ID、租户/信封 ID 上下文字段，敏感字段脱敏 |

> **版本锁定门禁（开发第 0 步）**：上表所有组件在拉取镜像/安装依赖前，必须从产品官网下载页或官方 Release 确认当时最新稳定版并写入 `.tool-versions` / 镜像 tag / `package.json` / `pyproject.toml` 锁文件；禁止使用 beta/RC/旧主版本。官方核验入口：python.org/downloads、nodejs.org/en/download、postgresql.org/download、react.dev/versions、vite.dev、fastapi.tiangolo.com、tailwindcss.com、nginx.org、min.io/download、github.com/axllent/mailpit/releases。

## 2. 系统上下文与容器视图

```mermaid
flowchart TB
    subgraph UserLayer[参与者]
        S[发件人/管理员/审计员]
        R[签署人/审批人/抄送人]
    end

    subgraph Edge[入口容器 web]
        NG[Nginx + React SPA 静态资源]
    end

    subgraph App[应用容器]
        API[api: FastAPI 模块化单体]
        WK[worker: 任务与定时扫描]
    end

    subgraph Data[数据容器]
        DB[(db: PostgreSQL)]
        OBJ[(object-storage: MinIO)]
        MAIL[mail: Mailpit 开发]
    end

    S -->|HTTPS/HTTP 控制台| NG
    R -->|签署链接/verify| NG
    NG -->|/api/v1 反向代理| API
    API -->|事务/行锁/RLS| DB
    API -->|对象读写| OBJ
    WK -->|任务领取/状态推进| DB
    WK -->|PDF/证书/清理| OBJ
    WK -->|SMTP 发送| MAIL
    API -->|入队 outbox/tasks| DB
```

**容器清单（容器名待用户确认，默认前缀 `wkbd10-esign-`）**

| 服务 | 容器名（建议） | 端口（宿主机） | 说明 |
| --- | --- | --- | --- |
| `web` | `wkbd10-esign-web` | `8080:8080` | Nginx 提供 SPA 与 `/api` 反代；无需单独暴露前端开发端口 |
| `api` | `wkbd10-esign-api` | 仅内网 8000 | FastAPI；生产不直接暴露；本地调试可绑 `127.0.0.1:8000` |
| `worker` | `wkbd10-esign-worker` | 无 | PDF 处理、邮件、提醒、到期、清理 |
| `db` | `wkbd10-esign-db` | 仅内网 5432 | PostgreSQL + 持久卷 |
| `object-storage` | `wkbd10-esign-minio` | `127.0.0.1:9000/9001` | MinIO API/控制台；仅本机可访问 |
| `mail` | `wkbd10-esign-mail` | `127.0.0.1:8025` | Mailpit Web UI；SMTP 1025 仅内网 |

网络：`wkbd10-esign-net`（bridge）。卷：`wkbd10-esign-pgdata`、`wkbd10-esign-minio`、`wkbd10-esign-mailpit`。所有资源位于项目目录下的 Compose 配置中。

## 3. 模块分解

### 3.1 后端限界上下文（模块化单体）

| 模块 | 职责 | 关键用例 |
| --- | --- | --- |
| `identity` | 用户、密码、会话、可信设备、WebAuthn、真人验证、改密 | register, login, passkey login, enroll/revoke device, change password |
| `workspace` | 工作区、成员、角色、邀请、IP 规则、系统设置、披露版本 | create workspace, invite, change role, update settings, check IP |
| `envelope` | 信封草稿、文档、收件人、字段、快照、列表/详情 | create draft, upload, place fields, validate, send, void, correct, resend |
| `routing` | 纯领域路由计算：当前轮次、推进、完成判定 | activate next group, advance, resolve terminal |
| `signing` | 签署凭证、访问控制、OTP、披露同意、签名采用、字段值、完成/拒绝/暂存 | enter, verify, consent, adopt, save values, complete, decline |
| `evidence` | 事件追加与哈希链、校验、证书/合并 PDF 编排、产物登记 | append event, finalize chain, generate artifacts, verify |
| `notification` | 模板渲染、邮件入队、发送状态、演示收件箱 | enqueue email, send, record result |
| `storage` | Blob 元数据、引用、上传校验、清理队列、用量统计 | put blob, add ref, schedule purge, run purge |
| `audit` | 安全/管理审计日志写入与查询 | record security event, list audit logs |

模块之间只通过应用服务接口与领域事件交互；禁止跨模块直接改表。`routing` 不依赖 FastAPI/数据库，可作为纯函数库单测。

### 3.2 后端目录（Clean/Hexagonal 落地）

```
backend/
├── app/
│   ├── domain/                 # 实体、值对象、枚举、领域事件、端口（Protocol/ABC）
│   │   ├── identity/
│   │   ├── envelope/
│   │   ├── routing/            # 纯路由算法
│   │   ├── signing/
│   │   ├── evidence/
│   │   └── shared/
│   ├── application/            # 用例编排、事务边界、DTO、权限校验
│   │   ├── identity/
│   │   ├── envelope/
│   │   ├── signing/
│   │   ├── evidence/
│   │   ├── notification/
│   │   ├── storage/
│   │   └── audit/
│   ├── adapters/
│   │   ├── db/                 # SQLAlchemy 模型、仓储实现、迁移调用
│   │   ├── pdf/                # 页面信息、覆盖层、合并、证书、压平
│   │   ├── object_storage/     # MinIO/S3 适配器
│   │   ├── mail/               # SMTP 适配器
│   │   ├── security/           # Argon2、令牌、WebAuthn、真人验证、加密
│   │   └── http/               # FastAPI 路由、依赖、Problem Details 异常处理
│   ├── worker/                 # 任务处理器与调度扫描
│   ├── config.py
│   └── main.py
├── migrations/                 # Alembic
├── tests/                      # unit / integration
└── pyproject.toml
```

依赖规则：`adapters → application → domain`；`domain` 不导入 SQLAlchemy/FastAPI；`application` 通过端口接口调用外部能力。

### 3.3 前端目录（按 feature 切分）

```
frontend/
├── src/
│   ├── app/                    # 入口、路由、Providers、全局样式
│   ├── design-system/          # tokens.css、基础组件、Radix 包装、图标
│   ├── features/
│   │   ├── auth/
│   │   ├── dashboard/
│   │   ├── envelopes/          # 列表、详情、时间线
│   │   ├── builder/            # 文档、收件人、PDF 字段设计器、预览
│   │   ├── signing/            # 签署仪式、采用签名、完成/拒绝
│   │   ├── verify/
│   │   ├── audit/
│   │   ├── storage/
│   │   └── settings/           # 设置、成员、IP、个人资料
│   ├── lib/                    # api client、query keys、日期/格式化、i18n
│   └── styles/                 # 全局 CSS、纸张纹理、动效
├── public/
└── e2e/                        # Playwright 用例（或独立根目录 e2e/）
```

## 4. 数据模型

### 4.1 核心实体关系

```mermaid
erDiagram
    WORKSPACES ||--o{ WORKSPACE_MEMBERS : has
    USERS ||--o{ WORKSPACE_MEMBERS : joins
    WORKSPACES ||--o{ ENVELOPES : owns
    ENVELOPES ||--|{ ENVELOPE_DOCUMENTS : contains
    ENVELOPES ||--|{ ENVELOPE_RECIPIENTS : routes
    ENVELOPE_RECIPIENTS ||--o{ ENVELOPE_FIELDS : owns
    ENVELOPE_DOCUMENTS ||--o{ ENVELOPE_FIELDS : hosts
    ENVELOPE_FIELDS ||--o| ENVELOPE_FIELD_VALUES : filled
    ENVELOPE_RECIPIENTS ||--o{ SIGNING_TOKENS : authenticates
    ENVELOPE_RECIPIENTS ||--o{ SIGNATURE_ASSETS : adopts
    ENVELOPES ||--o{ ENVELOPE_EVENTS : evidences
    ENVELOPES ||--o{ ENVELOPE_ARTIFACTS : produces
    BLOBS ||--o{ OBJECT_REFERENCES : referenced
```

### 4.2 表设计要点

| 表 | 关键字段 | 约束/索引 |
| --- | --- | --- |
| `users` | id(uuidv7), email(citext), password_hash, name, timezone, status, created_at | unique(email) |
| `workspaces` | id, name, settings(jsonb), settings_version, created_at | — |
| `workspace_members` | workspace_id, user_id, role, status, created_at | PK(workspace_id,user_id); 至少保留一个 active owner（应用+延迟约束） |
| `sessions` | id, user_id, token_hash, ip, user_agent, expires_at, revoked_at, last_seen_at | unique(token_hash); index(user_id) |
| `trusted_devices` | id, user_id, label, credential_id, public_key, sign_count, transports, fingerprint_hash, device_cookie_hash, last_used_at, revoked_at | unique(credential_id) |
| `webauthn_challenges` | id, user_id, challenge_hash, purpose, expires_at, consumed_at | index(user_id, expires_at) |
| `human_verifications` | id, challenge_id, provider, subject_hash, expires_at, consumed_at | 一次性票据 |
| `ip_rules` | id, workspace_id, effect(allow/deny), cidr, note, created_by, created_at | index(workspace_id); 校验 CIDR 合法性 |
| `disclosure_versions` | id, workspace_id, version, body_md, body_sha256, active, created_by, created_at | unique(workspace_id, version) |
| `blobs` | sha256(PK), size_bytes, mime, storage_key, created_at | 内容寻址；写入幂等 |
| `object_references` | id, blob_sha256, owner_type, owner_id, created_at | unique(blob_sha256, owner_type, owner_id) |
| `envelopes` | id, workspace_id, sender_user_id, title, email_subject, email_message, status, resume_status, routing_mode, void_reason_code, void_reason, decline_reason, declined_by_recipient_id, expires_at, reminder_policy(jsonb), reminder_count, next_reminder_at, sent_at, delivered_at, completed_at, voided_at, snapshot_hash, evidence_head_hash, evidence_finalized_at, verification_code_hash, version, created_at, updated_at, deleted_at | index(workspace_id,status,updated_at); index(status,next_reminder_at); index(status,expires_at); `version` 乐观锁；`evidence_head_hash` 在终态为封存链头 |
| `envelope_documents` | id, envelope_id, blob_sha256, display_name, order_index, page_count, is_snapshot, created_at | unique(envelope_id, order_index)（应用维护） |
| `envelope_recipients` | id, envelope_id, role, name, email, routing_order, status, auth_method, access_code_hash, auth_fail_count, auth_locked_until, last_notified_at, viewed_at, completed_at, declined_at, decline_reason, approval_decision, approval_comment, created_at, updated_at | index(envelope_id, routing_order); index(envelope_id, email); 同信封内不强制邮箱唯一 |
| `signing_tokens` | id, envelope_id, recipient_id, token_hash, expires_at, revoked_at, last_used_at, created_at | unique(token_hash); index(recipient_id, revoked_at) |
| `envelope_fields` | id, envelope_id, document_id, recipient_id, type, page_number, x, y, width, height, required, readonly, label, placeholder, default_value, validation(jsonb), options(jsonb), group_key, tab_order | CHECK 坐标 0..1 且 x+width≤1, y+height≤1; index(envelope_id, recipient_id) |
| `envelope_field_values` | id, envelope_id, field_id, recipient_id, value(jsonb), filled_at, updated_at | unique(field_id); 仅在该字段归属收件人轮次内写入 |
| `signature_assets` | id, envelope_id, recipient_id, kind(signature/initial), method(typed/drawn/uploaded), blob_sha256, width, height, is_active, created_at | 部分唯一索引 `unique(envelope_id, recipient_id, kind) WHERE is_active`；重新采用时旧行置 false，历史资产保留 |
| `signing_sessions` | id, token_id, recipient_id, mode(edit/readonly), session_token_hash, csrf_hash, auth_passed_at, auth_method, consented_at, disclosure_version_id, timezone, lock_expires_at, last_seen_at, expires_at, revoked_at | 用于签署会话、访问控制通过状态、同意状态、只读模式与单标签锁；令牌/CSRF 只存哈希 |
| `otp_codes` | id, recipient_id, code_hash, expires_at, attempts, consumed_at, created_at | 只存哈希；重发使旧码失效 |
| `envelope_events` | id bigserial, envelope_id, seq, type, actor_type, actor_id, payload(jsonb), occurred_at, prev_hash, hash | unique(envelope_id, seq); 只插入；由应用在同一事务内取 `MAX(seq)+1` 并加信封行锁 |
| `envelope_artifacts` | id, envelope_id, kind(combined_pdf/certificate_pdf), blob_sha256, size_bytes, created_at | unique(envelope_id, kind); 只插入 |
| `envelope_corrections` | id, envelope_id, actor_user_id, before(jsonb), after(jsonb), created_at | 明细供 UI 展示，事件中保留摘要 |
| `jobs` | id bigserial, kind, payload(jsonb), status, attempts, max_attempts, run_at, locked_at, locked_by, last_error, created_at, finished_at | index(status,run_at); SKIP LOCKED 领取 |
| `notifications` | id, workspace_id, envelope_id, recipient_id, channel, template, to_email, status, provider_message_id, error, attempts, created_at, sent_at | index(envelope_id); index(status) |
| `email_otp_challenges` | 归入 `otp_codes` / `human_verifications` | — |
| `audit_logs` | id bigserial, workspace_id, actor_type, actor_id, action, resource_type, resource_id, result, ip, user_agent, request_id, metadata(jsonb), created_at | index(workspace_id,created_at); 只插入 |
| `purge_queue` | id, target_type, target_id, blob_sha256, reason, state, run_after, created_at, completed_at, error | index(state,run_after) |
| `idempotency_keys` | key, scope, response_hash, created_at, expires_at | 防重复发送/完成 |

**通用约定**

- 主键使用 UUIDv7（应用生成，时间有序）；事件/审计/任务表用 bigserial 自增或 UUID，兼顾顺序与索引。
- 时间统一 `timestamptz`（UTC）；所有表含 `created_at`，可变表含 `updated_at`。
- JSONB 仅用于结构多变的属性（字段校验、提醒策略、事件载荷），核心查询列保持关系化。
- 租户表启用 PostgreSQL RLS（按 `app.workspace_id` 会话变量），应用仓储同时强制 `workspace_id` 条件，形成双保险。
- 追加表（`envelope_events`、`envelope_artifacts`、`audit_logs`）对应用角色只授予 `INSERT/SELECT`，不授予 `UPDATE/DELETE`；清理通过独立受限角色与受控函数完成。

### 4.3 证据哈希链格式（固定规范）

对每个信封，事件序号从 1 连续递增：

```
canonical_payload = RFC8785(payload)                     # UTF-8
payload_hash      = SHA-256(canonical_payload)
occurred_at       = UTC ISO-8601，毫秒精度，形如 2026-12-19T07:31:00.123Z
hash_input        = prev_hash_hex + "|" + seq + "|" + type + "|" + occurred_at + "|" + payload_hash_hex
hash              = SHA-256(hash_input)                  # hex 小写
prev_hash(seq=1)  = 64 个 "0"
```

- `payload` 中禁止放入原始令牌、密码、OTP、访问码或签名图片字节；只放哈希/资产 ID/摘要。
- 收件人完成、更正、拒绝、作废、完成封存等必须与事件写入处于同一数据库事务。
- **封存时点（R1 固定规则）**：最后一个必办收件人完成时，在同一数据库事务内依次追加 `recipient.completed`、`envelope.completed`、`evidence.finalized`（`evidence.finalized` 为信封事件链最后一条），并把 `evidence_head_hash` 更新为 `evidence.finalized.hash`。此后该信封**不再追加任何事件**：Worker 生成产物只写 `envelope_artifacts` 与 `audit_logs`（包括生成失败、重试、成功），不改变链头。证书展示的链头即 `evidence_head_hash`。
- 校验接口按 `seq` 重算每条 `hash` 与链接关系，并核对最终链头等于 `evidence_head_hash`；任何对事件、`evidence_head_hash` 或产物哈希的改动都会导致校验失败。

## 5. 关键流程设计

### 5.1 发送（Send）

1. API 鉴权（工作区成员 + 角色 + 信封归属/范围）。
2. 开启事务，`SELECT envelope FOR UPDATE`；校验状态 `draft`。
3. 领域校验：文档 ≥1、必办收件人 ≥1、字段归属/边界/类型/选项合法、必办收件人具备必填字段（Approver 除外）、提醒/到期策略合法。
4. 计算 `snapshot_hash`（文档哈希+字段布局+收件人+披露版本+邮件主题/消息的规范化 JSON 哈希）；写入快照标记（R1 无独立快照表，发送后应用禁止修改上述记录；字段/收件人变更只经 Correct 用例）。
5. 计算 `routing_mode`（sequential/parallel/mixed）；激活最小 `routing_order` 组。
6. 为全部收件人生成 `signing_tokens`（仅此时或首次激活时生成均可；R1 发送时统一生成，令牌明文不落库）。
7. 追加 `envelope.sent` 与各激活收件人事件（必办 `recipient.invited`；CC `recipient.copy_sent`）；写 `notifications` 与 `jobs`（同一事务 outbox）。
8. 提交；Worker 异步发邮件。邮件失败重试 3 次，不影响信封状态；失败更新通知状态并可选写事件（`notification.failed`）。

### 5.2 收件人完成与推进（核心事务）

```
BEGIN
  lock envelope FOR UPDATE (by id)
  load recipient FOR UPDATE; verify status in (sent, delivered) and its routing_order == current_min_order
  verify field values completeness + validations in domain
  verify approval decision (for approver)
  upsert field values; write signature_assets already adopted
  recipient.status = completed; completed_at = now()
  append recipient.completed event
  advance_routing(envelope):
      pending_action = recipients where role in (signer,approver) and status not in (completed,cancelled)
      if none -> complete_envelope(): envelope.status=completed, completed_at=now(); append envelope.completed; append evidence.finalized; set evidence_head_hash=finalized.hash, evidence_finalized_at=now; enqueue artifact job (最终通知与 CC 最终副本由产物任务就绪后入队)
      else:
          next_order = min(routing_order of pending_action)
          # 先处理 routing_order < next_order 的待办 CC（发当前副本并置 sent）
          activate group next_order: pending -> sent; enqueue invitation; CC with routing_order == next_order -> send current copy
          # 详细规则与伪代码以 FD-03 4.8 为准
  refresh_delivered(envelope): if all non-cancelled action recipients are in (viewed, completed) and none in (pending, sent) -> status = delivered, delivered_at = now()
COMMIT
```

- **收件人“已查看”**：签署会话完成访问码/OTP 验证与披露同意，且 PDF 首屏成功渲染上报后，服务端将 `sent → viewed`（只写一次 `recipient.viewed` 事件）。仅打开入口页不算已查看。

- **幂等**：完成接口要求 `Idempotency-Key`；若收件人已 `completed` 且同一 key，返回 200 当前结果；不同 key 对已完成收件人返回 `409 recipient_already_completed`。
- **并发**：同一收件人两标签几乎同时提交，由信封行锁串行化；后到者看到已完成后返回幂等/冲突，不重复推进。

### 5.3 拒绝（Decline）

1. 事务锁信封；校验调用者属于当前轮次必办收件人且状态允许。
2. 写 `decline_reason`、`declined_at`；收件人状态 `declined`；信封 `declined`；其余未完成收件人 `cancelled`。
3. 追加 `recipient.declined` + `envelope.declined` 事件；通知发件人与已完成收件人入队；撤销被取消的未完成收件人令牌（已完成收件人令牌保留，入口仅显示终态说明）。
4. 终态，不可更正/作废。

### 5.4 作废与到期

- **人工作废**：锁信封，允许 `sent/delivered/correcting`；写 `void_reason_code=sender_voided`、原因；状态 `voided`；未完成收件人 `cancelled` 并撤销其令牌（已完成收件人令牌保留但入口只读显示终态说明，不提供文档）；事件 + 通知。
- **自动到期**：Worker 每分钟扫描 `status in (sent, delivered, correcting)` 且 `expires_at <= now()`；R1 作废时若处于 `correcting` 也允许到期。条件更新防并发；同一路径置 `void_reason_code=expired`；事件 `envelope.expired`；通知。

### 5.5 提醒

- Worker 每分钟扫描 `status in (sent, delivered)` 且 `next_reminder_at <= now()` 且 `reminder_count < max_reminders` 且 `now() < expires_at` 的信封。
- 只向当前最小轮次未完成 Signer/Approver 发提醒；入队成功则 `reminder_count += 1`、`last_notified_at = now()`、`next_reminder_at = now() + interval`；达到最大次数置 `NULL`；写 `envelope.reminder_sent` 事件。
- 轮次自然推进不重置计数（以发送时间为基准）；**更正保存后**清零并重算下次提醒；**手动重发不重置**（见 FD-06 7.1/7.2/7.5）。

### 5.6 受限更正（Correct）

1. `POST /envelopes/{id}/correction/start` → 状态 `correcting`，`resume_status` 记录原状态；写 `envelope.correction_started` 事件；记录 `correction_started_at`。
2. 更正期间：签署入口与写接口返回 423 `envelope_correcting`；到期任务与作废仍可执行；可保存或取消更正。
3. 允许修改：未完成收件人的 name/email/routing_order/auth_method（含重置访问码）；删除未完成收件人（其字段级联移除）；新增 **CC 或无需字段的 Approver**。禁止修改：文档、字段、已完成收件人、终态信封；**R1 不支持新增 Signer**（需要新增签署人时走作废并新建）。
4. 令牌：邮箱/认证方式变更或重置访问码 → 旧令牌与签署会话失效，保存后按新轮次生成新令牌并邀请；仅姓名/顺序变化 → 令牌保留，按新顺序重算等待/激活状态；新增 CC/Approver 在轮次到达时发副本/邀请。
5. 保存：`PUT /envelopes/{id}/correction`；重算当前待办与 `status`（完成条件满足则直接封存；否则存在 pending/sent 为 `sent`；仅全部已查看/完成为 `delivered`）；重置提醒计数/下次时间；写 `envelope.corrected`（含 before/after 摘要）；发受影响通知。
6. 取消：`POST /envelopes/{id}/correction/cancel` → 恢复 `resume_status`，写 `envelope.correction_cancelled`（reason=manual），不发通知、不重置提醒。
7. 超时：Worker 每分钟检查，`correcting` 超过 `correct_timeout_minutes`（默认 30）无保存 → 自动取消并恢复，写 `envelope.correction_cancelled`（reason=timeout）。
> 精确步骤、边界与字段变更规则以 FD-06 7.5 为准。

### 5.7 完成产物生成

- 触发：`envelope.completed` 事务提交时写 `jobs(kind=generate_artifacts)`。
- Worker 幂等处理（同一信封仅一个任务；已存在产物则跳过）：
  1. 加载快照数据（文档、字段、值、签名资产、收件人、事件）。若产物已存在则直接复用。
  2. 生成合并 PDF：对每份源 PDF 逐页叠加字段外观（签名/首字母图片、日期/文本等嵌入字体），追加页眉 Envelope ID 与页码；按文档顺序合并。坐标按“显示页面”归一化基准换算，并处理 `/Rotate` 与 CropBox。
  3. 生成证书 PDF：按 FD-05 版式写入表格与时间线；长文本自动换行分页；附哈希链头与文档指纹。
  4. 写对象存储（内容寻址），插入 `envelope_artifacts`（唯一键 `envelope_id + kind`）；写 `audit_logs`（`artifact.generated`）；入队完成通知（给发件人与全部收件人）。
  5. 任一步失败：任务重试（指数退避，最多 5 次）；持续失败进入 `failed`，写 `audit_logs` 并在管理端可见、允许手动重试；信封保持 `completed`，详情页显示“副本生成中/生成失败待重试”，不丢失签署数据。
- **链封闭规则**：`evidence.finalized` 已在完成事务中写入（见 4.3 与 5.2），是事件链最后一条；产物生成与通知不追加信封事件。证书中打印 `evidence_head_hash` 与 `evidence.finalized` 序号，二者必须与数据库一致，否则校验页报错。FD-05 按此规则细化。

## 6. API 设计

### 6.1 约定

- 前缀 `/api/v1`；JSON UTF-8；时间 ISO-8601 UTC；ID 为 UUID 字符串。
- 控制台认证：`HttpOnly; Secure; SameSite=Lax` 会话 Cookie；写请求需 `X-CSRF-Token`（Double Submit，服务端校验与会话绑定）。
- 签署认证：`/sign/enter/{token}` 校验后写 `HttpOnly` 签署会话 Cookie（作用域 `/api/v1/signing`），随后 302 到 `/sign`；API 不接收裸令牌；Cookie 会话绑定 CSRF。
- 错误：RFC 9457 `application/problem+json`：`type`、`title`、`status`、`detail`、`code`、`requestId`、`errors[]`（字段级）。
- 幂等：发送、完成、拒绝、作废、更正保存要求 `Idempotency-Key` 头（UUID）；重复键返回首次成功结果。
- 并发：可变资源响应带 `version`；更新请求带 `If-Match: "<version>"` 或 body.version，冲突 409 `version_conflict`。
- 分页：列表用 `page`/`page_size`（默认 20，最大 100），响应 `items,total,page,page_size`；事件时间线用 `before_seq` 游标分页。
- 限流：登录、真人验证、签署入口、OTP、访问码验证按 IP + 账号/令牌维度；返回 429 + `Retry-After`。
- OpenAPI 3.1 自动生成于 `/api/docs` 与 `/api/openapi.json`；生产可关。

### 6.2 端点目录（R1）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/v1/auth/register` | 注册用户并创建首个工作区（需真人验证票据） |
| `POST /api/v1/auth/login` | 邮箱+密码登录（需真人验证票据；可信设备直接走 passkey 登录） |
| `POST /api/v1/auth/passkey/login/options` / `verify` | 可信浏览器免密登录 |
| `POST /api/v1/auth/human-verification/challenge` / `verify` | 获取/校验真人验证票据（或由适配器内嵌） |
| `POST /api/v1/auth/logout` | 退出当前会话 |
| `GET /api/v1/me` | 当前用户、工作区、角色、权限、CSRF |
| `PATCH /api/v1/me` | 更新姓名/时区 |
| `POST /api/v1/me/password` | 修改密码（旧密码 + 强度校验；吊销其他会话） |
| `GET/POST /api/v1/me/trusted-devices`、`POST .../options|verify`、`DELETE .../{id}` | 可信设备注册/列表/撤销 |
| `GET /api/v1/workspace`、`PATCH /api/v1/workspace` | 工作区信息与设置（敏感项需确认密码或真人验证票据） |
| `GET/POST/PATCH/DELETE /api/v1/members`、`POST /api/v1/invites`、`POST /api/v1/invites/{token}/accept` | 成员与邀请 |
| `GET/POST/DELETE /api/v1/ip-rules`、`POST /api/v1/ip-rules/preview` | IP 规则与影响预估 |
| `GET /api/v1/dashboard` | 首页统计与最近信封 |
| `GET/POST /api/v1/envelopes` | 列表、创建草稿 |
| `GET/PATCH/DELETE /api/v1/envelopes/{id}` | 详情、更新草稿、删除草稿 |
| `POST /api/v1/envelopes/{id}/documents` | 上传 PDF（multipart，支持多文件或逐份） |
| `DELETE /api/v1/envelopes/{id}/documents/{docId}`、`POST .../reorder` | 草稿移除/排序 |
| `PUT /api/v1/envelopes/{id}/recipients` | 整体保存草稿收件人列表（带 version） |
| `PUT /api/v1/envelopes/{id}/fields` | 整体保存草稿字段（带 version） |
| `POST /api/v1/envelopes/{id}/preview` | 返回某收件人视角字段（只读，不落事件） |
| `POST /api/v1/envelopes/{id}/send` | 校验并发送（幂等）；响应含 `access_codes` 仅当次明文（若启用） |
| `GET /api/v1/envelopes/{id}/events` | 时间线（游标分页） |
| `GET /api/v1/envelopes/{id}/files/{documentId}` | 预览 PDF 流（草稿/发送后）；`download=1` 附件 |
| `GET /api/v1/envelopes/{id}/artifacts/{kind}` | 下载合并 PDF/证书（终态 302 预签名或流式） |
| `POST /api/v1/envelopes/{id}/resend`、`POST .../void`、`POST .../correction/start`、`PUT .../correction`、`POST .../correction/cancel` | 发送后操作（均要求幂等键/If-Match，写事件与审计） |
| `PATCH /api/v1/envelopes/{id}` | 更新草稿（标题、主题、消息、提醒/到期覆盖、version 并发控制） |
| `GET /api/v1/sign/enter/{token}` | 校验链接并写签署 Cookie，302 `/sign`（或返回状态页） |
| `GET /api/v1/signing/context` | 当前签署会话上下文：收件人、信封、文档列表、字段、状态、同意版本、锁定信息 |
| `POST /api/v1/signing/verify-access-code`、`POST /api/v1/signing/otp/send`、`POST /api/v1/signing/otp/verify` | 访问码/邮箱 OTP 验证 |
| `POST /api/v1/signing/consent` | 同意披露（版本/哈希记录） |
| `POST /api/v1/signing/viewed` | 首屏渲染成功后标记已查看（幂等，`sent→viewed`） |
| `POST /api/v1/signing/signature-adoptions` | 采用签名/首字母（multipart 或 JSON base64；仅接受一次/覆盖需记录新事件） |
| `PATCH /api/v1/signing/values` | 保存字段草稿值（Finish Later） |
| `POST /api/v1/signing/complete` | 完成当前收件人（幂等、服务端校验、推进路由） |
| `POST /api/v1/signing/decline` | 拒绝并终止信封 |
| `POST /api/v1/signing/approval` | 审批人同意/拒绝（可并入 complete/decline，API 二选一实现） |
| `GET /api/v1/signing/lock` / `POST /api/v1/signing/lock/heartbeat` | 单标签编辑锁 |
| `POST /api/v1/verify` | 公开证据校验（Envelope ID + 证书校验码；限流；只返回链校验与产物哈希，不含 PII/文档） |
| `POST /api/v1/envelopes/{id}/artifacts/retry` | 产物生成失败后手动重试（发件人/Admin） |
| `GET /api/v1/audit-logs` | 管理/安全审计查询 |
| `GET /api/v1/storage/usage`、`GET /api/v1/storage/purge-queue`、`POST /api/v1/storage/purge` | 存储统计与清理（清理需确认参数） |
| `GET /healthz`、`GET /readyz`（根路径，经 Nginx 反代至 API） | 健康检查；`/readyz` 校验 DB 与对象存储 |

> 实际实现时端点可按资源粒度调整，但必须保持：签署令牌不进入 API 路径/日志、写操作幂等与并发控制、错误格式统一。

## 7. 安全架构

### 7.1 认证与会话

- 密码：Argon2id（内存/时间成本按 OWASP 当前建议，参数化）；最小 10 位或口令短语，拒绝常见弱密码；登录错误统一文案，按账号+IP 限流。
- 会话：登录后生成 256-bit 随机令牌，DB 只存 SHA-256；Cookie `HttpOnly; Secure; SameSite=Lax; Path=/`；空闲超时与绝对超时可配；改密/撤销设备/停用账号即吊销相关会话。
- CSRF：会话绑定 CSRF secret，前端从 `/me` 获取 token 并放 `X-CSRF-Token`；所有非 GET 校验；SameSite 作为纵深防御。
- 点击劫持：`X-Frame-Options: DENY` / CSP `frame-ancestors 'none'`；签署页与证书下载同样禁止被嵌入。
- 安全响应头：严格 CSP（self + 必要 data/blob 用于 PDF/签名预览）、`Referrer-Policy: no-referrer`、`Permissions-Policy` 最小化。

### 7.2 可信浏览器免密（关键设计）

> 用户基线要求“相同浏览器指纹免密免真人验证”。纯浏览器指纹可被伪造，不能单独作为认证因子；本设计将其实现为：**WebAuthn Passkey（平台生物识别/设备 PIN）作为认证器 + 浏览器指纹哈希与设备 Cookie 作为“同一浏览器”绑定信号 + 首次密码与真人验证作为注册前置**。满足相同浏览器免密且不降低认证强度。

流程：

1. 首次登录：邮箱+密码 → 真人验证票据校验 → 登录成功。
2. 引导“记住此浏览器”：服务端生成 WebAuthn 注册 options（`residentKey=preferred`, `userVerification=required`, `authenticatorAttachment=platform`）；前端收集浏览器指纹（Canvas/WebGL/时区/语言/屏幕等稳定特征集合的哈希，不上传原始特征）；验证 attestation 后保存凭证公钥、credentialId、signCount、fingerprint_hash，并写设备 Cookie（`HttpOnly` 随机令牌，DB 存哈希）。
3. 再次访问：前端展示“以 [姓名] 身份继续”；调用 WebAuthn assertion；服务端校验签名、计数器、挑战、fingerprint_hash 与设备 Cookie 哈希一致、设备未撤销、账号有效；通过即建会话，**不要求密码与真人验证**。
4. 任一条件不满足（指纹变化、Cookie 丢失、设备撤销、WebAuthn 不支持）：回退密码 + 真人验证；不得仅凭指纹哈希登录。
5. 个人设置列出设备（名称、最近使用、IP、创建时间），支持撤销；撤销即吊销该设备相关会话。
6. 签署链接**永不**使用可信浏览器豁免：访问码/OTP 校验独立作用于签署会话。

### 7.3 真人验证（Human Verification）

- 端口 `HumanVerificationPort`：`issueChallenge()` → 前端渲染/完成 → `verify(token, action, context)` → 返回一次性票据（5 分钟有效，绑定 action 与主体哈希）。
- 本地默认适配器：自托管挑战（如 ALTCHA 工作量证明 + 交互挑战），无外网依赖；生产可切换 Cloudflare Turnstile 等，由环境变量配置。
- 触发场景：注册、登录失败 ≥3 次后的登录、忘记密码、创建/修改敏感设置（IP 规则、演示模式、清理执行）时的再验证（R1 可与密码确认二选一）。
- 服务端必须校验票据签名/一次性消费/过期/动作匹配；不能只靠前端隐藏按钮。

### 7.4 授权与租户隔离

- 每次请求解析会话 → 用户 → 工作区成员关系（R1 单用户可属于多个工作区时用 `X-Workspace-Id` 或路由前缀选择；为简化，R1 支持多工作区但 UI 顶部切换，服务端按请求工作区校验，默认首个）。
- 资源访问统一通过 `authorize(user, action, resource)` 策略函数；列表查询强制 `workspace_id = current`。
- RLS：事务开始 `SET LOCAL app.workspace_id = :ws`；策略 `USING (workspace_id = current_setting('app.workspace_id')::uuid)`；无工作区上下文的系统任务使用受限 `worker` 角色并显式按 ID 查询。
- 跨租户访问返回 404（不泄露存在性），同时写安全审计 `tenant.access_denied`。

### 7.5 签署凭证与访问控制

- 令牌：`secrets.token_urlsafe(32)`（256-bit），仅邮件中出现一次；DB 存 SHA-256；入口校验后换签署会话，302 去掉 URL 令牌；Nginx 访问日志对 `/sign/enter/` 路径脱敏或不记录查询/路径后半段。
- 令牌撤销：邮箱/认证方式更正、收件人取消（作废、到期、拒绝、被删除）时撤销该未完成收件人令牌；重发不更换令牌（旧邮件仍可用）。信封 `completed` 时已完成收件人与 CC 的令牌**保留为只读访问**（需通过原访问控制，可下载产物至 `expires_at`），不用于再编辑；`declined/voided` 下入口仅显示终态说明，不提供文档下载。
- 访问码：发送者设定 6–12 位字母数字，Argon2id 哈希；错误 5 次锁定 15 分钟（写事件）；发件人可重置（重置后旧码失效，新码仅展示一次）。
- 邮箱 OTP：6 位数字，10 分钟有效，最多 5 次尝试；重发间隔 60 秒，旧码失效；哈希存储；发送到收件人邮箱；演示模式在演示收件箱可读。
- OTP/访问码校验成功写 `auth.passed` 事件并绑定到签署会话；若收件人邮箱被更正，签署会话全部失效并要求重新验证。
- 单标签锁：签署会话首次进入填写时获取 30 分钟编辑锁；心跳续期；其他标签只读；过期自动释放；写 `session.lock_acquired/released`（可仅审计日志）。

### 7.6 上传与 PDF 安全

- 仅接受 `application/pdf` 且魔数 `%PDF-`；大小 ≤ 25MB/份、≤ 20 份/信封；文件名净化（去除路径、控制字符，限长 200）。
- 上传后使用 `pikepdf` 重新打开并另存为规范化副本（去除脚本、嵌入文件、XFA、外部链接动作），失败则拒绝；重新计算哈希（以规范化副本为准）。
- 预览只通过应用流式接口，设置 `Content-Type: application/pdf`、`Content-Disposition: inline`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`；PDF.js `isEvalSupported=false`、禁用自动外链。
- SSRF：R1 不接受远程 URL 导入文档；对象存储访问使用固定内网端点。
- 上传临时文件在请求结束清理；失败分片进清理队列。

### 7.7 签名资产与隐私

- 仅接受 PNG/JPG/WebP ≤ 2MB、像素 ≤ 2000×1000；服务端用 Pillow 重新编码为带透明通道 PNG，剥离 EXIF/元数据；拒绝 SVG（防脚本）。
- 资产按信封+收件人+kind 存储，不跨信封复用；对象键不可猜测且桶私有。
- 日志与事件中不写签名图片、令牌、OTP、访问码明文、密码；错误详情不返回堆栈。

## 8. 存储、生命周期与磁盘压降

### 8.1 对象键规范

```
blobs/<sha256[0:2]>/<sha256>                  # 内容寻址，不可变
exports/<workspace_id>/<envelope_id>/<kind>-<sha256>.pdf   # 可选：产物也走 blobs 引用
```

R1 所有对象统一存 `blobs/<前2位>/<sha256>`，数据库 `blobs` 表记录 mime/size；同一字节只存一份（原文档、页面预览、导出复用）。

### 8.2 引用与清理

- `object_references(blob_sha256, owner_type, owner_id)` 登记引用：`envelope_document`、`signature_asset`、`envelope_artifact`。
- 清理候选：
  1. 草稿创建后 30 天未发送（可配）→ 自动软删并进清理队列。
  2. 手动删除草稿 → 立即软删，宽限 7 天后清理对象与元数据。
  3. 终态信封超过保留期（默认 365 天，可配 30–3650）→ 仅当工作区策略允许时清理文档与产物，保留最小审计元数据；操作前 14 天在存储页提示（R1 提示 + 入队，不写邮件）。
  4. 失败上传/孤立临时对象：每日扫描无引用且超过 24 小时的 blob。
  5. 过期会话、挑战、OTP、幂等键、通知日志：每日清理元数据。
- 删除顺序：先删引用 → 若无引用则入 `purge_queue` → Worker 删除对象存储对象 → 删除 `blobs` 行 → 写 `audit_logs`（purge 记录）。任何失败保留队列并重试；不删除仍有引用的 blob。
- 清理执行必须二次确认（前端输入工作区名称；API 需 `confirm` 等于工作区名称）；写审计。

### 8.3 压降措施

- 内容寻址去重：重复模板/同一 PDF 跨信封复用自动节省。
- PDF 规范化时剔除冗余元数据/未使用对象（`pikepdf` 保存压缩）；预览不让服务端生成缩略图（前端 PDF.js 渲染），减少服务端缓存对象。
- 完成 PDF 字体子集嵌入（ReportLab 默认子集），避免整字体嵌入导致体积膨胀。
- 不保存原始上传的重复副本；数据库只存摘要与指针。
- 存储页展示：原始字节、物理唯一字节、去重节省、清理队列可回收字节。

## 9. 异步任务与一致性

| 任务 kind | 触发 | 幂等策略 | 重试 |
| --- | --- | --- | --- |
| `process_document` | 上传完成 | 以 document_id+sha256 为幂等键；重复则跳过 | 3 次退避 |
| `send_email` | 通知入队 | notification_id 状态机 `queued→sending→sent/failed`；发送前检查非终态 | 3 次退避 |
| `generate_artifacts` | 信封完成 | 唯一索引 `(envelope_id,kind)`；已存在跳过 | 5 次退避 |
| `scan_reminders` | Worker 定时（60s） | 条件更新 `next_reminder_at <= now()` 防重复领取 | 不适用 |
| `scan_expirations` | Worker 定时（60s） | 条件更新状态由非终态→voided | 不适用 |
| `scan_correction_timeouts` | Worker 定时（60s） | 条件 `status=correcting AND timeout` | 不适用 |
| `cleanup` | Worker 定时（每小时）+ 手动 | 队列状态机 + 引用复查 | 5 次退避 |

- 事务 Outbox：业务事务内同时写 `jobs`/`notifications`，Worker 通过 `SELECT ... FOR UPDATE SKIP LOCKED` 领取并置 `locked_at/locked_by`；超时锁回收（5 分钟）。
- 邮件发送失败不改变业务状态；产物生成失败不改变 `completed`，只影响副本可用性并告警。
- Worker 多实例安全：领取使用 `FOR UPDATE SKIP LOCKED`；同一信封关键路径仍由行锁串行化。

## 10. 部署与配置

- `compose.yaml` 定义 6 服务；`.env.example` 提供全部变量；生产通过环境变量/Secret 注入，不入库明文。
- 关键环境变量：`APP_ENV`、`APP_BASE_URL`、`SECRET_KEY`（会话/票据 HMAC，≥32 字节）、`DATABASE_URL`、`S3_ENDPOINT`、`S3_ACCESS_KEY`、`S3_SECRET_KEY`、`S3_BUCKET`、`SMTP_HOST`、`SMTP_PORT`、`DEMO_MODE`、`WEBAUTHN_RP_ID`、`WEBAUTHN_ORIGIN`、`HUMAN_VERIFICATION_PROVIDER`、`UPLOAD_MAX_BYTES`、`SESSION_TTL_HOURS`。
- 启动顺序：`db`、`object-storage`、`mail` 健康 → `api` 执行迁移（或独立 `migrate` 一次性容器）→ `worker` → `web`。
- 持久化卷命名 `wkbd10-esign-pgdata` 等；备份以 `pg_dump` + 对象存储同步为主，恢复流程写入 README。
- 生产：TLS 由外层 LB/反向代理终止；`DEMO_MODE=false`；MinIO 换 S3 或启用 TLS；数据库备份与对象存储版本化。

## 11. 可观测性与非功能落地

- 日志：JSON 字段 `ts, level, service, request_id, workspace_id, envelope_id, actor_type, actor_id, event, latency_ms`；敏感字段过滤器。
- 健康：`/healthz` 仅进程；`/readyz` 检查 DB `SELECT 1` 与对象存储 `head_bucket`；Worker 写心跳到 `worker_heartbeats`（或 jobs 表）供检查。
- 指标（P1）：请求延迟/错误率、登录失败、令牌验证失败、任务队列深度与失败数、产物生成耗时、存储唯一字节。
- 性能措施：列表索引；事件按信封分页；PDF 解析/生成只在 Worker；API 不阻塞重任务；大文件流式上传与下载；前端 PDF.js 分页懒加载。

## 12. 测试策略

| 层 | 工具 | 重点 |
| --- | --- | --- |
| 领域单测 | pytest | 路由算法（顺序/并行/混合/CC/拒绝/更正重算）、哈希链、字段校验、坐标换算 |
| 应用集成 | pytest + 事务回滚测试库 + 临时 MinIO/本地存储适配器 | 发送事务、完成并发（双请求）、作废/到期、更正、清理引用 |
| API 契约 | httpx + OpenAPI 校验 | Problem Details、幂等键、If-Match、权限矩阵、跨租户 404 |
| 前端单测 | Vitest + Testing Library | 字段属性面板、校验提示、签署字段组件 |
| E2E | Playwright（Chromium 为主，WebKit 冒烟） | 主流程（创建/发送/签署/完成/下载/校验）、顺序与并行、拒绝、作废、更正、提醒/到期（可控时钟或测试接口）、可信浏览器（WebAuthn 虚拟认证器）、IP 规则、RBAC、移动视口 |
| 安全专项 | 手工 + 自动化 | 令牌重放/枚举、CSRF、XSS、IDOR、上传畸形 PDF、限流、日志脱敏 |

E2E 使用真实浏览器操作（符合“优先真人使用习惯”的验收要求）；测试数据由 API/工厂创建，关键路径不 mock 业务服务。

## 13. 架构决策记录（ADR 摘要）

| ADR | 决策 | 理由 | 代价/缓解 |
| --- | --- | --- | --- |
| ADR-01 | 模块化单体 + Worker，而非微服务 | R1 交付速度、事务简单；领域边界清晰 | 后续可按 evidence/notification 拆分；端口已隔离 |
| ADR-02 | 直接用 PostgreSQL 任务表，不引入 Redis/Celery | 减少容器与运维；事务 outbox 天然一致 | 高并发轮询可用 LISTEN/NOTIFY 优化（P1） |
| ADR-03 | 令牌换签署 Cookie，而非 API 传 token | 避免令牌进入日志/Referer/前端存储 | 需处理 Cookie 作用域与 CSRF |
| ADR-04 | 可信浏览器 = WebAuthn + 指纹绑定，而非纯指纹 | 纯指纹不是安全认证因子 | 首次注册需 WebAuthn 支持；不支持则回退密码 |
| ADR-05 | 完成证据采用自哈希链 + 完成证书，不宣称 QES | 无 CA/TSA 资质；诚实边界 | 预留 TSA/PAdES 适配器与 R3 集成 |
| ADR-06 | R1 Correct 不改正文/字段 | 保护发送快照与证据一致性，降低复杂度 | 正文错误走“作废并新建” |
| ADR-07 | 内容寻址对象存储 + 引用表 | 自动去重与安全清理 | 删除需引用复查 |
| ADR-08 | 后端 PDF 用 pikepdf/ReportLab，不用 PyMuPDF | 避免 AGPL 许可风险 | 需自行实现坐标与旋转换算，配专项测试 |

## 14. 待确认事项

见 BRD 第 10 节。特别需要确认：容器/网络命名（Q-04）、本地端口（Q-05）、技术栈（Q-03）、R1 范围与偏离（Q-02）。

## 15. 版本记录

| 版本 | 日期 | 变更摘要 | 状态 |
| --- | --- | --- | --- |
| v0.1 | 2026-12-19 | 首版：技术栈、容器、模块、数据模型、关键流程、API、安全、存储、测试与 ADR | 待评审（历史基线） |
| v1.0 | 2026-12-20 | 阶段一架构更新：8 容器、当前路由/服务/模型、step-up/强再认证、权限矩阵、查看权限、审计锚定、自建 CA/PDF 签名、Worker 任务与配置/消息服务 | 阶段一完成 |
